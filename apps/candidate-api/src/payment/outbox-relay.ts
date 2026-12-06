import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import { and, asc, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { outboxEvents } from "../db/schema.js";

const EXCHANGE = "parikshahub.events.v1";
let connection: ChannelModel | undefined;
let channel: ConfirmChannel | undefined;
let active = false;

async function getChannel(): Promise<ConfirmChannel> {
  if (channel) return channel;
  const url = process.env.AMQP_URL;
  if (!url) throw new Error("AMQP_URL is required");

  const newConnection = await amqp.connect(url);
  const newChannel = await newConnection.createConfirmChannel();
  await newChannel.assertExchange(EXCHANGE, "topic", { durable: true });
  connection = newConnection;
  channel = newChannel;
  newConnection.on("close", () => { channel = undefined; connection = undefined; });
  newConnection.on("error", () => { channel = undefined; connection = undefined; });
  return newChannel;
}

async function publishPending(): Promise<void> {
  if (active) return;
  active = true;
  try {
    const broker = await getChannel();
    const pending = await db.select().from(outboxEvents)
      .where(isNull(outboxEvents.publishedAt))
      .orderBy(asc(outboxEvents.occurredAt))
      .limit(50);

    for (const event of pending) {
      const body = Buffer.from(JSON.stringify({
        id: event.id,
        type: event.eventType,
        schemaVersion: event.schemaVersion,
        occurredAt: event.occurredAt.toISOString(),
        data: event.payload,
      }));
      broker.publish(EXCHANGE, event.eventType, body, {
        contentType: "application/json",
        persistent: true,
        messageId: event.id,
        type: event.eventType,
        headers: { schemaVersion: event.schemaVersion },
      });
      await broker.waitForConfirms();
      await db.update(outboxEvents).set({
        publishedAt: new Date(),
        attempts: event.attempts + 1,
      }).where(and(
        eq(outboxEvents.id, event.id),
        isNull(outboxEvents.publishedAt),
      ));
    }
  } catch (error) {
    console.error("outbox relay will retry", error);
    channel = undefined;
    connection = undefined;
  } finally {
    active = false;
  }
}

export function startOutboxRelay(): NodeJS.Timeout {
  const timer = setInterval(() => void publishPending(), 1000);
  timer.unref();
  void publishPending();
  return timer;
}

export async function stopOutboxRelay(): Promise<void> {
  if (channel) await channel.close().catch(() => undefined);
  if (connection) await connection.close().catch(() => undefined);
}