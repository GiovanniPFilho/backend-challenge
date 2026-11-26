import pino from "pino";
import { Registry, Counter, Histogram, Gauge } from "prom-client";
export const logger = pino({
  level: "info",
  redact: {
    paths: [
      "authorization",
      "token",
      "password",
      "secret",
      "body",
      "money",
      "playerId",
      "req.headers.authorization",
    ],
    censor: "[REDACTED]",
  },
});
export class Telemetry {
  readonly registry = new Registry();
  readonly transactions = new Counter({
    name: "wagering_transactions_total",
    help: "Processing outcomes",
    labelNames: ["status"],
    registers: [this.registry],
  });
  readonly duplicates = new Counter({
    name: "wagering_duplicates_total",
    help: "Persistent replays",
    registers: [this.registry],
  });
  readonly retries = new Counter({
    name: "wagering_retries_total",
    help: "Scheduled retries",
    labelNames: ["component"],
    registers: [this.registry],
  });
  readonly dlq = new Counter({
    name: "wagering_dlq_total",
    help: "Messages moved to DLQ",
    registers: [this.registry],
  });
  readonly lockConflicts = new Counter({
    name: "wagering_lock_conflicts_total",
    help: "Lock timeouts and deadlocks",
    registers: [this.registry],
  });
  readonly lag = new Gauge({
    name: "wagering_outbox_lag_seconds",
    help: "Age of oldest unpublished event",
    registers: [this.registry],
  });
  readonly latency = new Histogram({
    name: "wagering_processing_seconds",
    help: "Transaction processing latency",
    buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
    registers: [this.registry],
  });
  readonly security = new Counter({
    name: "wagering_security_rejections_total",
    help: "Rejected API requests",
    labelNames: ["status"],
    registers: [this.registry],
  });
  readonly mismatches = new Counter({
    name: "wagering_reconciliation_mismatches_total",
    help: "Detected ledger mismatches",
    registers: [this.registry],
  });
}
