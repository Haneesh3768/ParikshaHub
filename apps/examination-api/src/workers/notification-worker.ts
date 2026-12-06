import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const simulator = process.env.SIMULATOR_API_URL ?? "http://localhost:3003";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let stopping = false;
process.on("SIGTERM", () => { stopping = true; });
process.on("SIGINT", () => { stopping = true; });
type NotificationJob = { id: string; candidate_id: string; channel: "sms" | "whatsapp"; dedupe_key: string; payload: Record<string, unknown>; status: string; vendor_dropped: boolean };

async function claimJob(): Promise<NotificationJob | undefined> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const selected = await client.query(`select id,candidate_id,channel,dedupe_key,payload,status,vendor_dropped from notification_jobs where available_at<=now() and next_attempt_at<=now() and (status in ('pending','awaiting_receipt') or (status='processing' and lease_until<now())) order by created_at,id for update skip locked limit 1`);
    if (!selected.rowCount) { await client.query("commit"); return undefined; }
    const job = selected.rows[0] as NotificationJob;
    if (job.status === "pending" && job.channel === "sms") {
      await client.query("insert into notification_rate_limits (provider,window_started_at,sent_count) values ('sms',date_trunc('second',now()),0) on conflict (provider) do nothing");
      const rate = await client.query("select date_trunc('second',now()) as bucket,window_started_at,sent_count from notification_rate_limits where provider='sms' for update");
      const bucket = new Date(rate.rows[0].bucket).getTime();
      const window = new Date(rate.rows[0].window_started_at).getTime();
      if (bucket !== window) await client.query("update notification_rate_limits set window_started_at=to_timestamp($1/1000.0),sent_count=1 where provider='sms'", [bucket]);
      else if (Number(rate.rows[0].sent_count) >= 100) {
        await client.query("update notification_jobs set next_attempt_at=to_timestamp($1/1000.0)+interval '1 second' where id=$2", [bucket, job.id]);
        await client.query("commit");
        return undefined;
      } else await client.query("update notification_rate_limits set sent_count=sent_count+1 where provider='sms'");
    }
    await client.query("update notification_jobs set status='processing',attempts=attempts+1,lease_until=now()+interval '30 seconds' where id=$1", [job.id]);
    await client.query("commit");
    return job;
  } catch (error) { await client.query("rollback"); throw error; } finally { client.release(); }
}

async function processJob(job: NotificationJob) {
  const suffix = job.channel === "sms" ? "sms" : "whatsapp";
  if (job.status !== "awaiting_receipt") {
    const send = await fetch(`${simulator}/simulator/vendors/${suffix}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messageId: job.dedupe_key, candidateId: job.candidate_id, body: `Exam result revision ${String(job.payload.revision)} is available.` }) });
    if (send.status === 429) {
      await pool.query("update notification_jobs set status='pending',lease_until=null,next_attempt_at=now()+interval '1 second',last_error='vendor_rate_limited' where id=$1", [job.id]);
      return;
    }
    if (!send.ok) throw new Error(`notification_vendor_rejected:${send.status}`);
    const receiptDelay = job.channel === "sms" ? "1 second" : "300 milliseconds";
    await pool.query(`update notification_jobs set status='awaiting_receipt',next_attempt_at=now()+interval '${receiptDelay}',lease_until=null,last_error=null where id=$1`, [job.id]);
    return;
  }
  const receipt = await fetch(`${simulator}/simulator/vendors/${suffix}/receipts/${encodeURIComponent(job.dedupe_key)}`);
  if (receipt.status !== 404 && !receipt.ok) throw new Error(`notification_receipt_lookup_failed:${receipt.status}`);
  if (receipt.ok) {
    await pool.query("update notification_jobs set status='delivered',delivered_at=now(),lease_until=null,last_error=null where id=$1", [job.id]);
    return;
  }
  if (job.channel === "whatsapp") {
    await pool.query("update notification_jobs set status='awaiting_receipt',lease_until=null,next_attempt_at=now()+interval '300 milliseconds' where id=$1", [job.id]);
    return;
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const payload = { ...job.payload, fallbackFor: job.id, channel: "whatsapp" };
    await client.query(`insert into notification_jobs (event_type,candidate_id,reference_id,channel,dedupe_key,payload,status,available_at,next_attempt_at) values ('candidate.result.published',$1,$2,'whatsapp',$3,$4,'pending',now(),now()) on conflict (dedupe_key) do nothing`, [job.candidate_id, String(job.payload.publicationId), job.dedupe_key.replace(/:sms$/, ":whatsapp"), payload]);
    await client.query("update notification_jobs set status='undelivered',lease_until=null,last_error='vendor_delivery_receipt_missing' where id=$1", [job.id]);
    await client.query("commit");
  } catch (error) { await client.query("rollback"); throw error; } finally { client.release(); }
}

async function run() {
  console.log(`notification-worker ${process.env.WORKER_ID ?? "worker"} ready (SMS cap 100/s)`);
  while (!stopping) {
    let job: NotificationJob | undefined;
    try { job = await claimJob(); if (!job) { await sleep(50); continue; } await processJob(job); }
    catch (error) { console.error("notification worker failure", error); if (job) await pool.query("update notification_jobs set status='pending',lease_until=null,next_attempt_at=now()+interval '1 second',last_error=$1 where id=$2", [error instanceof Error ? error.message : String(error), job.id]).catch(() => undefined); await sleep(300); }
  }
  await pool.end();
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
