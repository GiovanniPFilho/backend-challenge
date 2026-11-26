import { randomUUID } from "node:crypto";
export interface EventProps<T> {
  eventId: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: Date;
  data: T;
}
export abstract class IntegrationEvent<T extends object> {
  abstract readonly eventType: string;
  abstract readonly version: number;
  protected readonly props: EventProps<Readonly<T>>;
  protected constructor(props: EventProps<T>) {
    this.props = {
      ...props,
      occurredAt: new Date(props.occurredAt),
      data: Object.freeze(structuredClone(props.data)),
    };
  }
  toJSON(): object {
    return {
      ...this.props,
      data: structuredClone(this.props.data),
      eventType: this.eventType,
      version: this.version,
      occurredAt: this.props.occurredAt.toISOString(),
    };
  }
  get eventId(): string {
    return this.props.eventId;
  }
  get aggregateId(): string {
    return this.props.aggregateId;
  }
}
export class WagerTransactionProcessed extends IntegrationEvent<
  Record<string, unknown>
> {
  readonly eventType = "WagerTransactionProcessed";
  readonly version = 1;
  static from(
    props: EventProps<Record<string, unknown>>,
  ): WagerTransactionProcessed {
    return new WagerTransactionProcessed(props);
  }
}
export class WagerTransactionRejected extends IntegrationEvent<
  Record<string, unknown>
> {
  readonly eventType = "WagerTransactionRejected";
  readonly version = 1;
  static from(
    props: EventProps<Record<string, unknown>>,
  ): WagerTransactionRejected {
    return new WagerTransactionRejected(props);
  }
}
export class WalletBalanceChanged extends IntegrationEvent<
  Record<string, unknown>
> {
  readonly eventType = "WalletBalanceChanged";
  readonly version = 1;
  static from(
    props: EventProps<Record<string, unknown>>,
  ): WalletBalanceChanged {
    return new WalletBalanceChanged(props);
  }
}
export class WagerTransactionPendingReference extends IntegrationEvent<
  Record<string, unknown>
> {
  readonly eventType = "WagerTransactionPendingReference";
  readonly version = 1;
  static from(
    props: EventProps<Record<string, unknown>>,
  ): WagerTransactionPendingReference {
    return new WagerTransactionPendingReference(props);
  }
}
export function eventProps(
  aggregateId: string,
  correlationId: string,
  data: Record<string, unknown>,
  causationId?: string,
): EventProps<Record<string, unknown>> {
  return {
    eventId: randomUUID(),
    aggregateId,
    correlationId,
    causationId,
    occurredAt: new Date(),
    data,
  };
}
export class InboxMessage {
  private constructor(
    readonly consumerName: string,
    readonly messageId: string,
    readonly payloadHash: string,
    private processedAt?: Date,
  ) {}
  static receive(
    consumerName: string,
    messageId: string,
    payloadHash: string,
  ): InboxMessage {
    return new InboxMessage(consumerName, messageId, payloadHash);
  }
  static rehydrate(
    consumerName: string,
    messageId: string,
    payloadHash: string,
    processedAt?: Date,
  ): InboxMessage {
    return new InboxMessage(consumerName, messageId, payloadHash, processedAt);
  }
  isProcessed(): boolean {
    return !!this.processedAt;
  }
  markProcessed(at: Date): void {
    this.processedAt = at;
  }
}
export class OutboxMessage {
  private constructor(
    readonly event: object,
    private attempts: number,
    private nextAttemptAt: Date,
    private publishedAt?: Date,
  ) {}
  static enqueue(
    event: IntegrationEvent<Record<string, unknown>>,
  ): OutboxMessage {
    return new OutboxMessage(Object.freeze(event.toJSON()), 0, new Date());
  }
  static rehydrate(
    event: object,
    attempts: number,
    nextAttemptAt: Date,
    publishedAt?: Date,
  ): OutboxMessage {
    return new OutboxMessage(event, attempts, nextAttemptAt, publishedAt);
  }
  isPending(): boolean {
    return !this.publishedAt;
  }
  isDue(now: Date): boolean {
    return this.isPending() && now >= this.nextAttemptAt;
  }
  markPublished(at: Date): void {
    this.publishedAt = at;
  }
  scheduleRetry(now: Date): Date {
    this.attempts += 1;
    this.nextAttemptAt = new Date(
      now.getTime() +
        Math.min(300_000, 1000 * 2 ** Math.min(this.attempts - 1, 18)),
    );
    return this.nextAttemptAt;
  }
}
