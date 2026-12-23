import amqp, {
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
} from 'amqplib';
import type { EventEnvelope } from '@pariksha/contracts';

export const CORE_EXCHANGE = 'pariksha.events';
export const CORE_DLX = 'pariksha.dlx';

export interface QueueTopologyOptions {
  queueName: string;
  routingKeys: string[];
  retryDelaysMs?: number[];
  maxPriority?: number;
}

export class RabbitMqClient {
  private connection: ChannelModel | null = null;
  private confirmChannel: ConfirmChannel | null = null;
  private consumerChannel: Channel | null = null;
  private connecting: Promise<ConfirmChannel> | null = null;
  private consumerConnecting: Promise<Channel> | null = null;

  constructor(private readonly url: string) {}

  async connect(): Promise<ConfirmChannel> {
    if (this.confirmChannel) {
      return this.confirmChannel;
    }
    if (this.connecting) return this.connecting;
    this.connecting = this.openConnection();
    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private async openConnection(): Promise<ConfirmChannel> {
    const conn = await amqp.connect(this.url);
    conn.on('error', () => {
      // Handled by caller health/reconnect
    });
    conn.on('close', () => {
      this.connection = null;
      this.confirmChannel = null;
      this.consumerChannel = null;
    });
    const channel = await conn.createConfirmChannel();
    await channel.assertExchange(CORE_EXCHANGE, 'topic', { durable: true });
    await channel.assertExchange(CORE_DLX, 'direct', { durable: true });

    this.connection = conn;
    this.confirmChannel = channel;
    channel.on('close', () => {
      if (this.confirmChannel === channel) this.confirmChannel = null;
    });
    return channel;
  }

  async getConsumerChannel(): Promise<Channel> {
    if (this.consumerChannel) return this.consumerChannel;
    if (this.consumerConnecting) return this.consumerConnecting;
    this.consumerConnecting = (async () => {
      await this.connect();
      if (!this.connection) throw new Error('RabbitMQ connection closed during channel setup.');
      const channel = await this.connection.createChannel();
      this.consumerChannel = channel;
      channel.on('close', () => {
        if (this.consumerChannel === channel) this.consumerChannel = null;
      });
      return channel;
    })();
    try {
      return await this.consumerConnecting;
    } finally {
      this.consumerConnecting = null;
    }
  }

  async checkHealth(): Promise<{ ok: boolean; error?: string }> {
    try {
      const ch = await this.connect();
      await ch.checkExchange(CORE_EXCHANGE);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async declareTopology(options: QueueTopologyOptions): Promise<string[]> {
    const ch = await this.connect();
    const retryDelays = options.retryDelaysMs ?? [10_000, 60_000, 300_000];
    const queueArgs: Record<string, unknown> = {};
    if (typeof options.maxPriority === 'number') {
      queueArgs['x-max-priority'] = options.maxPriority;
    }

    await ch.assertQueue(options.queueName, {
      durable: true,
      arguments: queueArgs,
    });

    for (const key of options.routingKeys) {
      await ch.bindQueue(options.queueName, CORE_EXCHANGE, key);
    }

    const dlqName = `${options.queueName}.dlq`;
    await ch.assertQueue(dlqName, { durable: true });
    await ch.bindQueue(dlqName, CORE_DLX, options.queueName);

    const retryQueueNames: string[] = [];
    for (const delayMs of retryDelays) {
      const retryName = `${options.queueName}.retry.${delayMs}ms`;
      await ch.assertQueue(retryName, {
        durable: true,
        arguments: {
          'x-message-ttl': delayMs,
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': options.queueName,
        },
      });
      retryQueueNames.push(retryName);
    }

    return retryQueueNames;
  }

  async publish(
    envelope: EventEnvelope,
    options?: { priority?: number; routingKey?: string },
  ): Promise<void> {
    const ch = await this.connect();
    const routingKey = options?.routingKey ?? envelope.eventType;
    const body = Buffer.from(JSON.stringify(envelope), 'utf8');

    await new Promise<void>((resolve, reject) => {
      ch.publish(
        CORE_EXCHANGE,
        routingKey,
        body,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: envelope.eventId,
          correlationId: envelope.correlationId,
          priority: options?.priority,
          headers: {
            'x-trace-id': envelope.traceId,
            'x-schema-version': envelope.schemaVersion,
            'x-idempotency-key': envelope.idempotencyKey,
          },
        },
        (err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        },
      );
    });
  }

  async sendToQueue(
    queueName: string,
    msg: ConsumeMessage,
    extraHeaders: Record<string, unknown>,
  ): Promise<void> {
    const ch = await this.connect();
    await new Promise<void>((resolve, reject) => {
      ch.sendToQueue(
        queueName,
        msg.content,
        {
          ...msg.properties,
          persistent: true,
          headers: {
            ...(msg.properties.headers ?? {}),
            ...extraHeaders,
          },
        },
        (err) => {
          if (err) reject(err);
          else resolve();
        },
      );
    });
  }

  async sendToDlq(queueName: string, msg: ConsumeMessage, reason: string): Promise<void> {
    const ch = await this.connect();
    await new Promise<void>((resolve, reject) => {
      ch.publish(
        CORE_DLX,
        queueName,
        msg.content,
        {
          ...msg.properties,
          persistent: true,
          headers: {
            ...(msg.properties.headers ?? {}),
            'x-dlq-reason': reason.slice(0, 500),
          },
        },
        (err) => {
          if (err) reject(err);
          else resolve();
        },
      );
    });
  }

  async getChannel(): Promise<ConfirmChannel> {
    return this.connect();
  }

  async close(): Promise<void> {
    try {
      await this.consumerChannel?.close();
    } catch {
      // ignore close errors
    }
    try {
      await this.confirmChannel?.close();
    } catch {
      // ignore close errors
    }
    try {
      await this.connection?.close();
    } catch {
      // ignore close errors
    }
    this.confirmChannel = null;
    this.consumerChannel = null;
    this.connection = null;
  }
}
