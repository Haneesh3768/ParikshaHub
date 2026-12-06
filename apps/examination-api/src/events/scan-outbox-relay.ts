import amqp, { type ChannelModel, type ConfirmChannel } from "amqplib";
import { and, asc, isNull, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { scanOutboxEvents } from "../db/schema.js";
const EXCHANGE = "parikshahub.events.v1";
let connection: ChannelModel | undefined; let channel: ConfirmChannel | undefined; let active = false;
async function getChannel() {
  if (channel) return channel;
  const url = process.env.AMQP_URL; if (!url) throw new Error("AMQP_URL is required");
  const connected = await amqp.connect(url); const created = await connected.createConfirmChannel(); await created.assertExchange(EXCHANGE, "topic", { durable: true }); await created.assertExchange("parikshahub.dead-letter.v1", "direct", { durable: true }); await created.assertQueue("scan.validation.dlq.v1", { durable: true }); await created.bindQueue("scan.validation.dlq.v1", "parikshahub.dead-letter.v1", "scan.validation.failed"); await created.assertQueue("scan.validation.v1", { durable: true, deadLetterExchange: "parikshahub.dead-letter.v1", deadLetterRoutingKey: "scan.validation.failed" }); await created.bindQueue("scan.validation.v1", EXCHANGE, "scan.chunk.received");
  connection = connected; channel = created; connected.on("close", () => { connection = undefined; channel = undefined; }); connected.on("error", () => { connection = undefined; channel = undefined; }); return created;
}
async function publishPending() {
  if (active) return; active = true;
  try {
    const broker = await getChannel(); const pending = await db.select().from(scanOutboxEvents).where(isNull(scanOutboxEvents.publishedAt)).orderBy(asc(scanOutboxEvents.occurredAt)).limit(50);
    for (const event of pending) {
      const message = { id: event.id, type: event.eventType, schemaVersion: event.schemaVersion, occurredAt: event.occurredAt.toISOString(), data: event.payload };
      broker.publish(EXCHANGE, event.eventType, Buffer.from(JSON.stringify(message)), { contentType: "application/json", persistent: true, messageId: event.id, type: event.eventType, headers: { schemaVersion: event.schemaVersion } }); await broker.waitForConfirms();
      await db.update(scanOutboxEvents).set({ publishedAt: new Date(), attempts: event.attempts + 1 }).where(and(eq(scanOutboxEvents.id, event.id), isNull(scanOutboxEvents.publishedAt)));
    }
  } catch (error) { console.error("scan outbox relay will retry", error); channel = undefined; connection = undefined; }
  finally { active = false; }
}
export function startScanOutboxRelay() { const timer = setInterval(() => void publishPending(), 500); timer.unref(); void publishPending(); return timer; }
export async function stopScanOutboxRelay() { if (channel) await channel.close().catch(() => undefined); if (connection) await connection.close().catch(() => undefined); }
