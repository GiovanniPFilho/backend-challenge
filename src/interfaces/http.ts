import {
  Body,
  Controller,
  Get,
  Post,
  Param,
  Query,
  Req,
  Res,
  Inject,
  Injectable,
  type CanActivate,
  type ExecutionContext,
  Catch,
  type ExceptionFilter,
  type ArgumentsHost,
  HttpException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { Runtime } from "../runtime";
import { AppError } from "../domain/errors";
import { requireOperator, type Actor } from "../application/identity";
import { logger } from "../infrastructure/telemetry";
import { sqlState } from "../infrastructure/database";
export interface ApiRequest extends Request {
  actor: Actor;
  correlationId: string;
}
function uuid(value: string): string {
  return z.uuid().parse(value);
}
@Injectable()
export class ApiGuard implements CanActivate {
  constructor(@Inject(Runtime) private readonly runtime: Runtime) {}
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<ApiRequest>();
    if (
      req.method === "GET" &&
      ["/health/live", "/health/ready"].includes(req.path)
    )
      return true;
    await this.runtime.rate.consumeIngress(
      req.ip ?? req.socket.remoteAddress ?? "unknown",
    );
    req.actor = await this.runtime.identity.authenticate(
      req.headers.authorization,
    );
    if (
      req.path === "/metrics" ||
      (req.method === "POST" &&
        (req.path === "/wallets" || req.path.endsWith("/reconciliation")))
    )
      requireOperator(req.actor);
    const policy =
      req.method === "POST"
        ? req.path === "/wallets"
          ? "create"
          : req.path.endsWith("/reconciliation")
            ? "reconcile"
            : "transaction"
        : "read";
    const walletId =
      policy === "reconcile" ? uuid(req.path.split("/")[2] ?? "") : undefined;
    await this.runtime.rate.consume(req.actor, policy, walletId);
    return true;
  }
}
@Catch()
export class ApiErrors implements ExceptionFilter {
  constructor(private readonly runtime: Runtime) {}
  catch(error: unknown, host: ArgumentsHost): void {
    const req = host.switchToHttp().getRequest<ApiRequest>();
    const response = host.switchToHttp().getResponse<Response>();
    const state = sqlState(error);
    const lock = ["55P03", "40P01", "40001"].includes(state ?? "");
    if (lock) this.runtime.metrics.lockConflicts.inc();
    let status = 500;
    let code = "INTERNAL_ERROR";
    if (error instanceof AppError) {
      status = error.httpStatus;
      code = error.code;
    } else if (error instanceof z.ZodError || error instanceof SyntaxError) {
      status = 400;
      code = "INVALID_PAYLOAD";
    } else if (error instanceof HttpException) {
      status = error.getStatus();
      code = status === 404 ? "NOT_FOUND" : "INVALID_REQUEST";
    } else if (
      error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 413
    ) {
      status = 413;
      code = "PAYLOAD_TOO_LARGE";
    } else if (
      state ||
      (error &&
        typeof error === "object" &&
        "code" in error &&
        ["ECONNREFUSED", "ETIMEDOUT"].includes(String(error.code)))
    ) {
      status = 503;
      code = "INFRASTRUCTURE_UNAVAILABLE";
    }
    if (
      status === 429 &&
      error &&
      typeof error === "object" &&
      "retryAfter" in error
    )
      response.setHeader("Retry-After", String(error.retryAfter));
    if (status === 401) response.setHeader("WWW-Authenticate", "Bearer");
    this.runtime.metrics.security.inc({ status: String(status) });
    logger[status >= 500 ? "error" : "warn"](
      {
        correlationId: req.correlationId ?? randomUUID(),
        status,
        code,
        sqlState: state,
      },
      "Request refused",
    );
    response.status(status).json({ code, correlationId: req.correlationId });
  }
}
@Controller()
export class ApiController {
  constructor(@Inject(Runtime) private readonly runtime: Runtime) {}
  @Get("/health/live") live(): object {
    return { status: "ok" };
  }
  @Get("/health/ready") async ready(@Res() response: Response): Promise<void> {
    const ready = await this.runtime.ready();
    response
      .status(ready ? 200 : 503)
      .json({ status: ready ? "ready" : "unavailable" });
  }
  @Get("/metrics") async metrics(@Res() response: Response): Promise<void> {
    response
      .type(this.runtime.metrics.registry.contentType)
      .send(await this.runtime.metrics.registry.metrics());
  }
  @Post("/wallets") async open(
    @Body() body: unknown,
    @Req() req: ApiRequest,
  ): Promise<object> {
    return this.runtime.service.openWallet(body, req.actor);
  }
  @Get("/wallets/:walletId") async wallet(
    @Param("walletId") id: string,
    @Req() req: ApiRequest,
  ): Promise<object> {
    return this.runtime.service.getWallet(uuid(id), req.actor);
  }
  @Get("/wallets/:walletId/ledger") async ledger(
    @Param("walletId") id: string,
    @Query("cursor") cursor: string | undefined,
    @Query("limit") limit: string | undefined,
    @Req() req: ApiRequest,
  ): Promise<object> {
    if (cursor !== undefined && typeof cursor !== "string")
      throw new AppError("INVALID_CURSOR", 400);
    return this.runtime.service.ledger(
      uuid(id),
      cursor,
      limit === undefined ? 50 : Number(limit),
      req.actor,
    );
  }
  @Get("/wagering/transactions/:transactionId") async transaction(
    @Param("transactionId") id: string,
    @Req() req: ApiRequest,
  ): Promise<object> {
    return this.runtime.service.getTransaction(uuid(id), req.actor);
  }
  @Get("/providers/:providerId/wagering/transactions/:externalTransactionId")
  async external(
    @Param("providerId") provider: string,
    @Param("externalTransactionId") external: string,
    @Req() req: ApiRequest,
  ): Promise<object> {
    return this.runtime.service.getProviderTransaction(
      z.string().min(1).max(128).parse(provider),
      z.string().min(1).max(128).parse(external),
      req.actor,
    );
  }
  @Post("/wagering/transactions") async process(
    @Body() body: unknown,
    @Req() req: ApiRequest,
    @Res() response: Response,
  ): Promise<void> {
    const end = this.runtime.metrics.latency.startTimer();
    try {
      const result = await this.runtime.service.process(
        body,
        req.headers["idempotency-key"],
        { actor: req.actor, correlationId: req.correlationId },
      );
      if (!result.idempotentReplay)
        this.runtime.metrics.transactions.inc({ status: result.status });
      if (result.idempotentReplay) this.runtime.metrics.duplicates.inc();
      logger.info(
        {
          correlationId: req.correlationId,
          transactionId: result.transactionId,
          walletId:
            body && typeof body === "object" && "walletId" in body
              ? body.walletId
              : undefined,
          providerId: req.actor.providerId,
          status: result.status,
        },
        "HTTP transaction committed",
      );
      response
        .status(
          result.status === "PENDING_REFERENCE" || result.status === "PENDING"
            ? 202
            : result.status === "REJECTED"
              ? 422
              : result.status === "FAILED"
                ? 500
                : 200,
        )
        .json(result);
    } finally {
      end();
    }
  }
  @Post("/wallets/:walletId/reconciliation") async reconcile(
    @Param("walletId") id: string,
    @Req() req: ApiRequest,
    @Res() response: Response,
  ): Promise<void> {
    const result = await this.runtime.service.reconcile(uuid(id), req.actor);
    if (!result.consistent) {
      this.runtime.metrics.mismatches.inc();
      logger.error(
        { correlationId: req.correlationId, walletId: id },
        "Ledger reconciliation mismatch",
      );
    }
    response.status(200).json(result);
  }
}
