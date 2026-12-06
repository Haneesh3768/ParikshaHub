import amqp from "amqplib";
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import pg from "pg";
const EXCHANGE = "parikshahub.events.v1"; const QUEUE = "scan.validation.v1"; const DLX = "parikshahub.dead-letter.v1"; const DLQ = "scan.validation.dlq.v1";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }); const bucket = process.env.S3_BUCKET ?? "parikshahub-documents";
const s3 = new S3Client({ region: "us-east-1", endpoint: process.env.S3_ENDPOINT ?? "http://localhost:8333", forcePathStyle: true, credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "admin", secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "admin" } });
const connection = await amqp.connect(process.env.AMQP_URL ?? "amqp://localhost"); const channel = await connection.createChannel();
await channel.assertExchange(EXCHANGE, "topic", { durable: true }); await channel.assertExchange(DLX, "direct", { durable: true });
await channel.assertQueue(DLQ, { durable: true }); await channel.bindQueue(DLQ, DLX, "scan.validation.failed");
await channel.assertQueue(QUEUE, { durable: true, deadLetterExchange: DLX, deadLetterRoutingKey: "scan.validation.failed" }); await channel.bindQueue(QUEUE, EXCHANGE, "scan.chunk.received"); await channel.prefetch(10);
console.log(`scan-validation-worker ready on ${QUEUE}`);
await channel.consume(QUEUE, async (message) => {
  if (!message) return;
  try {
    const event = JSON.parse(message.content.toString()) as { id: string; type: string; schemaVersion: number; data: { batchId: string; chunkIndex: number; checksum: string; objectKey: string } };
    if (event.type !== "scan.chunk.received" || event.schemaVersion !== 1 || !event.id) throw new Error("unsupported scan event shape");
    const already = await pool.query("select event_id from processed_scan_events where event_id=$1", [event.id]); if (already.rowCount) { channel.ack(message); return; }
    const { batchId, chunkIndex, checksum, objectKey } = event.data;
    const chunk = await pool.query("select checksum, object_key from scan_chunks where batch_id=$1 and chunk_index=$2", [batchId, chunkIndex]);
    if (!chunk.rowCount || chunk.rows[0].checksum !== checksum || chunk.rows[0].object_key !== objectKey) throw new Error("scan chunk event does not match stored manifest");
    await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: objectKey }));
    await pool.query("begin");
    try { await pool.query("insert into processed_scan_events(event_id) values($1) on conflict do nothing", [event.id]); await pool.query("update scan_chunks set verified_at=coalesce(verified_at,now()) where batch_id=$1 and chunk_index=$2 and checksum=$3", [batchId,chunkIndex,checksum]); await pool.query("commit"); } catch (error) { await pool.query("rollback"); throw error; }
    channel.ack(message);
  } catch (error) { console.error("scan validation event sent to dead letter queue", error); channel.nack(message, false, false); }
}, { noAck: false });
const stop = async () => { await channel.close().catch(() => undefined); await connection.close().catch(() => undefined); await pool.end(); await s3.destroy(); process.exit(0); };
process.on("SIGTERM", () => void stop()); process.on("SIGINT", () => void stop());
