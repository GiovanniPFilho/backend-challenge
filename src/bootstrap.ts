import "reflect-metadata";
import { Module, type INestApplication } from "@nestjs/common";
import { APP_GUARD, NestFactory } from "@nestjs/core";
import express from "express";
import helmet from "helmet";
import { randomUUID } from "node:crypto";
import { Database } from "./infrastructure/database";
import type { Configuration } from "./infrastructure/config";
import { Runtime } from "./runtime";
import {
  ApiController,
  ApiGuard,
  ApiErrors,
  type ApiRequest,
} from "./interfaces/http";
@Module({})
class ApplicationModule {}
export async function createApplication(
  config: Configuration,
): Promise<INestApplication> {
  const db = await Database.connect(config.databaseUrl);
  const runtime = new Runtime(config, db);
  try {
    await runtime.rate.connect();
  } catch (error) {
    await runtime.onApplicationShutdown();
    throw error;
  }
  const app = await NestFactory.create(
    {
      module: ApplicationModule,
      controllers: [ApiController],
      providers: [
        { provide: Runtime, useValue: runtime },
        { provide: APP_GUARD, useClass: ApiGuard },
      ],
    },
    { bodyParser: false, logger: false },
  );
  app.use(helmet());
  app.use(
    (req: ApiRequest, res: express.Response, next: express.NextFunction) => {
      const candidate = req.headers["x-correlation-id"];
      req.correlationId =
        typeof candidate === "string" && /^[0-9a-f-]{36}$/i.test(candidate)
          ? candidate
          : randomUUID();
      res.setHeader("X-Correlation-Id", req.correlationId);
      res.setHeader("Cache-Control", "no-store");
      if (
        ["POST", "PUT", "PATCH"].includes(req.method) &&
        !req.is("application/json")
      ) {
        res.status(415).json({
          code: "UNSUPPORTED_MEDIA_TYPE",
          correlationId: req.correlationId,
        });
        return;
      }
      next();
    },
  );
  app.use(express.json({ limit: "16kb", strict: true }));
  app.useGlobalFilters(new ApiErrors(runtime));
  app.enableShutdownHooks(["SIGTERM", "SIGINT"]);
  await app.init();
  const server = app.getHttpServer();
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  server.setTimeout(15000, (socket: import("node:net").Socket) =>
    socket.destroy(),
  );
  if (config.workers) runtime.workers.start();
  return app;
}
