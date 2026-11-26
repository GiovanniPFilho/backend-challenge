import type { OnApplicationShutdown } from "@nestjs/common";
import { Database } from "./infrastructure/database";
import type { Configuration } from "./infrastructure/config";
import { IdentityProvider, RateLimiter } from "./infrastructure/security";
import { SqsTransport } from "./infrastructure/sqs";
import { Telemetry } from "./infrastructure/telemetry";
import { Workers } from "./infrastructure/workers";
import { WageringService } from "./application/wagering-service";
export class Runtime implements OnApplicationShutdown {
  readonly service: WageringService;
  readonly identity: IdentityProvider;
  readonly rate: RateLimiter;
  readonly sqs: SqsTransport;
  readonly workers: Workers;
  readonly metrics = new Telemetry();
  constructor(
    readonly config: Configuration,
    readonly db: Database,
  ) {
    this.service = new WageringService(db);
    this.identity = new IdentityProvider(config);
    this.rate = new RateLimiter(
      config.redisUrl,
      config.transactionSecondLimit,
      config.transactionMinuteLimit,
    );
    this.sqs = new SqsTransport(config);
    this.workers = new Workers(this.service, this.sqs, this.metrics);
  }
  private readinessPromise?: Promise<boolean>;
  private readinessExpiresAt = 0;
  async ready(): Promise<boolean> {
    if (this.readinessPromise && Date.now() < this.readinessExpiresAt)
      return this.readinessPromise;
    this.readinessExpiresAt = Number.POSITIVE_INFINITY;
    this.readinessPromise = Promise.allSettled([
      this.db.rows("SELECT 1"),
      this.sqs.ready(),
      this.rate.redis.ping(),
    ])
      .then((results) => results.every((r) => r.status === "fulfilled"))
      .finally(() => {
        this.readinessExpiresAt = Date.now() + 1000;
      });
    return this.readinessPromise;
  }
  async onApplicationShutdown(): Promise<void> {
    await this.workers.close();
    this.sqs.close();
    await this.rate.close();
    await this.db.close();
  }
}
