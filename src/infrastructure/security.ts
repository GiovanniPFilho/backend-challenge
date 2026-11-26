import {
  createRemoteJWKSet,
  jwtVerify,
  errors,
  type JWTVerifyGetKey,
} from "jose";
import { createHash } from "node:crypto";
import { Redis } from "ioredis";
import { AppError } from "../domain/errors";
import type { Actor } from "../application/identity";
import { logger } from "./telemetry";
interface IdentityOptions {
  authMode: "oidc" | "demo";
  issuer: string;
  audience: string;
  jwksUrl: string;
}
export class IdentityProvider {
  private readonly keys?: JWTVerifyGetKey;
  constructor(
    private readonly options: IdentityOptions,
    keys?: JWTVerifyGetKey,
  ) {
    const resolver =
      keys ??
      (options.authMode === "oidc"
        ? createRemoteJWKSet(new URL(options.jwksUrl), {
            timeoutDuration: 3000,
            cooldownDuration: 30_000,
          })
        : undefined);
    if (resolver)
      this.keys = async (...args) => {
        try {
          return await resolver(...args);
        } catch (error) {
          if (error instanceof errors.JWKSNoMatchingKey) throw error;
          throw new AppError("IDENTITY_UNAVAILABLE", 503);
        }
      };
  }
  async authenticate(authorization?: string): Promise<Actor> {
    if (this.options.authMode === "demo")
      return { subject: "local-demo", playerIds: [], roles: ["operator"] };
    if (!authorization?.startsWith("Bearer ") || authorization.length > 8192)
      throw new AppError("UNAUTHORIZED", 401);
    try {
      const { payload } = await jwtVerify(authorization.slice(7), this.keys!, {
        issuer: this.options.issuer,
        audience: this.options.audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "sub"],
        clockTolerance: 5,
      });
      const access = payload.realm_access as { roles?: unknown } | undefined;
      const roles = Array.isArray(access?.roles)
        ? access.roles.filter(
            (role): role is string =>
              typeof role === "string" &&
              ["operator", "provider"].includes(role),
          )
        : [];
      if (!payload.sub || !roles.length)
        throw new Error("Missing authorized role");
      const players = Array.isArray(payload.player_ids)
        ? payload.player_ids.filter(
            (id): id is string => typeof id === "string" && id.length <= 128,
          )
        : [];
      const providerId =
        typeof payload.provider_id === "string" &&
        payload.provider_id.length <= 128
          ? payload.provider_id
          : undefined;
      if (roles.includes("provider") && !providerId)
        throw new Error("Missing provider identity");
      return { subject: payload.sub, roles, playerIds: players, providerId };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("UNAUTHORIZED", 401);
    }
  }
}
// One atomic check for all quota dimensions. TTL bounds key retention; Redis owns the clock.
const consumeScript = `
local now = redis.call('TIME')
local keys = {}
for i = 1, #ARGV, 3 do
 local duration = tonumber(ARGV[i+1])
 local key = KEYS[1] .. ':' .. ARGV[i] .. ':' .. math.floor(tonumber(now[1]) / duration)
 local count = tonumber(redis.call('GET', key) or '0')
 if count >= tonumber(ARGV[i+2]) then return duration - (tonumber(now[1]) % duration) end
 table.insert(keys, {key, duration})
end
for _, entry in ipairs(keys) do
 redis.call('INCR', entry[1])
 redis.call('EXPIRE', entry[1], entry[2] + 1)
end
return 0
`;
export type RatePolicy = "transaction" | "read" | "create" | "reconcile";
export class RateLimiter {
  readonly redis: Redis;
  constructor(
    url: string,
    private readonly secondLimit = 100,
    private readonly minuteLimit = 3000,
  ) {
    this.redis = new Redis(url, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      retryStrategy: (times) => Math.min(times * 1000, 5000),
      enableOfflineQueue: false,
    });
    this.redis.on("error", () =>
      logger.warn({ component: "rate-limiter" }, "Redis connection failed"),
    );
  }
  async connect(): Promise<void> {
    await this.redis.connect();
  }
  async consumeIngress(ip: string): Promise<void> {
    const key = createHash("sha256").update(ip).digest("hex");
    const retry = await this.check("rate:ingress:" + key, [
      "second",
      1,
      1000,
      "minute",
      60,
      10000,
    ]);
    if (retry > 0)
      throw Object.assign(new AppError("RATE_LIMIT_EXCEEDED", 429), {
        retryAfter: retry,
      });
  }
  async consume(
    actor: Actor,
    policy: RatePolicy,
    walletId?: string,
  ): Promise<void> {
    const identity =
      policy === "transaction"
        ? (actor.providerId ?? actor.subject)
        : actor.subject;
    const digest = createHash("sha256").update(identity).digest("hex");
    const dimensions: Array<string | number> =
      policy === "transaction"
        ? ["second", 1, this.secondLimit, "minute", 60, this.minuteLimit]
        : ["minute", 60, policy === "read" ? 300 : 10];
    const retry = await this.check("rate:" + policy + ":" + digest, dimensions);
    if (retry > 0)
      throw Object.assign(new AppError("RATE_LIMIT_EXCEEDED", 429), {
        retryAfter: retry,
      });
    if (policy === "reconcile" && walletId) {
      const retryWallet = await this.check(
        "rate:wallet-reconcile:" + walletId,
        ["minute", 60, 1],
      );
      if (retryWallet > 0)
        throw Object.assign(new AppError("RATE_LIMIT_EXCEEDED", 429), {
          retryAfter: retryWallet,
        });
    }
  }
  private async check(
    key: string,
    dimensions: Array<string | number>,
  ): Promise<number> {
    try {
      return Number(
        await this.redis.eval(consumeScript, 1, key, ...dimensions),
      );
    } catch {
      throw new AppError("RATE_LIMIT_UNAVAILABLE", 503);
    }
  }
  async close(): Promise<void> {
    this.redis.disconnect();
  }
}
