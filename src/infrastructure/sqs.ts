import {
  SQSClient,
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  SendMessageCommand,
  ReceiveMessageCommand,
  DeleteMessageCommand,
  ChangeMessageVisibilityCommand,
  type Message,
} from "@aws-sdk/client-sqs";
import type { Configuration } from "./config";
export const QUEUES = {
  commands: "wager-transactions.fifo",
  dlq: "wager-transactions-dlq.fifo",
  events: "wager-events.fifo",
} as const;
export class SqsTransport {
  readonly client: SQSClient;
  private readonly urls = new Map<string, string>();
  constructor(readonly config: Configuration) {
    this.client = new SQSClient({
      region: config.region,
      endpoint: config.sqsEndpoint,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      maxAttempts: 2,
    });
  }
  async url(name: string): Promise<string> {
    const known = this.urls.get(name);
    if (known) return known;
    const result = await this.client.send(
      new GetQueueUrlCommand({ QueueName: name }),
      { abortSignal: AbortSignal.timeout(3000) },
    );
    if (!result.QueueUrl) throw new Error("QUEUE_URL_MISSING");
    this.urls.set(name, result.QueueUrl);
    return result.QueueUrl;
  }
  async initialize(): Promise<void> {
    const dlq = await this.client.send(
      new CreateQueueCommand({
        QueueName: QUEUES.dlq,
        Attributes: { FifoQueue: "true", MessageRetentionPeriod: "1209600" },
      }),
    );
    const attributes = await this.client.send(
      new GetQueueAttributesCommand({
        QueueUrl: dlq.QueueUrl,
        AttributeNames: ["QueueArn"],
      }),
    );
    await this.client.send(
      new CreateQueueCommand({
        QueueName: QUEUES.commands,
        Attributes: {
          FifoQueue: "true",
          VisibilityTimeout: String(this.config.visibilitySeconds),
          RedrivePolicy: JSON.stringify({
            deadLetterTargetArn: attributes.Attributes?.QueueArn,
            maxReceiveCount: String(this.config.maxAttempts),
          }),
        },
      }),
    );
    await this.client.send(
      new CreateQueueCommand({
        QueueName: QUEUES.events,
        Attributes: { FifoQueue: "true" },
      }),
    );
  }
  async send(
    queue: string,
    body: string,
    group: string,
    deduplicationId: string,
  ): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: await this.url(queue),
        MessageBody: body,
        MessageGroupId: group,
        MessageDeduplicationId: deduplicationId,
      }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
  }
  async receive(
    queue: string = QUEUES.commands,
    signal?: AbortSignal,
  ): Promise<Message[]> {
    const response = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: await this.url(queue),
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        VisibilityTimeout: this.config.visibilitySeconds,
        MessageSystemAttributeNames: ["ApproximateReceiveCount"],
      }),
      { abortSignal: signal },
    );
    return response.Messages ?? [];
  }
  async ack(receipt: string): Promise<void> {
    await this.client.send(
      new DeleteMessageCommand({
        QueueUrl: await this.url(QUEUES.commands),
        ReceiptHandle: receipt,
      }),
      { abortSignal: AbortSignal.timeout(3000) },
    );
  }
  async visibility(receipt: string, seconds: number): Promise<void> {
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: await this.url(QUEUES.commands),
        ReceiptHandle: receipt,
        VisibilityTimeout: seconds,
      }),
      { abortSignal: AbortSignal.timeout(3000) },
    );
  }
  async ready(): Promise<void> {
    await this.client.send(
      new GetQueueAttributesCommand({
        QueueUrl: await this.url(QUEUES.commands),
        AttributeNames: ["QueueArn"],
      }),
      { abortSignal: AbortSignal.timeout(2000) },
    );
  }
  close(): void {
    this.client.destroy();
  }
}
