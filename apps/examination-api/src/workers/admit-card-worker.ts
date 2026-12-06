import { S3Client, CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import QRCode from "qrcode";
import { createHash, createHmac } from "node:crypto";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const bucket = process.env.S3_BUCKET ?? "parikshahub-documents";
const s3 = new S3Client({ region: "us-east-1", endpoint: process.env.S3_ENDPOINT ?? "http://localhost:8333", forcePathStyle: true, credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "admin", secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "admin" } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let stopping = false;
process.on("SIGTERM", () => { stopping = true; });
process.on("SIGINT", () => { stopping = true; });

async function ensureBucket() { try { await s3.send(new HeadBucketCommand({ Bucket: bucket })); } catch { try { await s3.send(new CreateBucketCommand({ Bucket: bucket })); } catch (error) { const details = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } }; const code = details.Code ?? details.name ?? ""; if (code !== "BucketAlreadyOwnedByYou" && code !== "BucketAlreadyExists" && details.$metadata?.httpStatusCode !== 409) throw error; } } }
async function claimJob() {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const selected = await client.query(`select j.id, j.run_id, j.candidate_id, j.priority, s.center_id, s.shift_id, r.exam_date from admit_card_jobs j join seat_allocations s on s.run_id=j.run_id and s.candidate_id=j.candidate_id join allocation_runs r on r.id=j.run_id where r.is_current=true and (j.status='pending' or (j.status='processing' and j.lease_until < now())) order by j.priority desc, j.created_at, j.candidate_id for update of j skip locked limit 1`);
    if (!selected.rowCount) { await client.query("commit"); return undefined; }
    const job = selected.rows[0];
    await client.query("update admit_card_jobs set status='processing', attempts=attempts+1, lease_until=now()+interval '30 seconds', updated_at=now() where id=$1", [job.id]);
    await client.query("commit");
    return job as { id: string; run_id: string; candidate_id: string; center_id: string; shift_id: string; exam_date: string };
  } catch (error) { await client.query("rollback"); throw error; } finally { client.release(); }
}
async function makePdf(job: { run_id: string; candidate_id: string; center_id: string; shift_id: string; exam_date: string }, version: number, photo?: { bytes: Uint8Array; contentType: string }) {
  const token = createHmac("sha256", process.env.QR_SIGNING_SECRET ?? "local-qr-secret-change-me").update(`${job.run_id}:${job.candidate_id}:${version}`).digest("hex");
  const pdf = await PDFDocument.create(); const page = pdf.addPage([595, 842]); const font = await pdf.embedFont(StandardFonts.Helvetica); const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  page.drawText("PARIKSHAHUB — ADMIT CARD", { x: 48, y: 780, size: 20, font: bold, color: rgb(0.08, 0.2, 0.35) });
  page.drawText(`Candidate ID: ${job.candidate_id}`, { x: 48, y: 710, size: 14, font }); page.drawText(`Exam date: ${job.exam_date}`, { x: 48, y: 680, size: 14, font }); page.drawText(`Center: ${job.center_id}`, { x: 48, y: 650, size: 14, font }); page.drawText(`Shift: ${job.shift_id}`, { x: 48, y: 620, size: 14, font }); page.drawText(`Card version: ${version}`, { x: 48, y: 590, size: 12, font });
  if (photo) {
    const image = photo.contentType === "image/jpeg" ? await pdf.embedJpg(photo.bytes) : await pdf.embedPng(photo.bytes);
    const size = image.scaleToFit(100, 100);
    page.drawImage(image, { x: 430, y: 660, width: size.width, height: size.height });
  }
  const qr = await QRCode.toBuffer(`${process.env.PUBLIC_API_URL ?? "http://localhost:3002"}/admit-cards/verify?token=${token}`, { type: "png", margin: 1, width: 220 });
  page.drawImage(await pdf.embedPng(qr), { x: 188, y: 310, width: 220, height: 220 }); page.drawText(`Verification code: ${token.slice(0, 16)}`, { x: 48, y: 265, size: 10, font, color: rgb(0.3, 0.3, 0.3) });
  return { bytes: await pdf.save(), token };
}
async function processJob(job: { id: string; run_id: string; candidate_id: string; center_id: string; shift_id: string; exam_date: string }) {
  const photoResult = await pool.query("select object_key, version from candidate_photos where candidate_id=$1", [job.candidate_id]);
  const photoVersion = photoResult.rows[0]?.version ?? 0;
  let photo: { bytes: Uint8Array; contentType: string } | undefined;
  if (photoResult.rows[0]) {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: photoResult.rows[0].object_key }));
    if (!object.Body) throw new Error("candidate photo object has no body");
    photo = { bytes: await object.Body.transformToByteArray(), contentType: String(object.ContentType ?? "image/png") };
  }
  const prior = await pool.query("select coalesce(max(version),0)::int as version from admit_cards where candidate_id=$1", [job.candidate_id]);
  const version = prior.rows[0].version + 1;
  const { bytes, token } = await makePdf(job, version, photo);
  const objectKey = `admit-cards/${job.candidate_id}/v${version}.pdf`;
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: objectKey, Body: bytes, ContentType: "application/pdf" }));
  await pool.query("begin");
  try {
    const currentPhoto = await pool.query("select version from candidate_photos where candidate_id=$1", [job.candidate_id]);
    if ((currentPhoto.rows[0]?.version ?? 0) !== photoVersion) {
      await pool.query("update admit_card_jobs set status='pending', priority=100, lease_until=null, updated_at=now() where id=$1", [job.id]);
      await pool.query("commit");
      return;
    }
    const currentRun = await pool.query("select is_current from allocation_runs where id=$1", [job.run_id]);
    if (!currentRun.rows[0]?.is_current) {
      await pool.query("update admit_card_jobs set status='superseded', lease_until=null, updated_at=now() where id=$1", [job.id]);
      await pool.query("commit");
      return;
    }
    await pool.query("update admit_cards set active=false where candidate_id=$1", [job.candidate_id]);
    await pool.query("insert into admit_cards (run_id,candidate_id,center_id,shift_id,version,photo_version,object_key,qr_token,active) values ($1,$2,$3,$4,$5,$6,$7,$8,true) on conflict (run_id,candidate_id,version) do nothing", [job.run_id,job.candidate_id,job.center_id,job.shift_id,version,photoVersion,objectKey,token]);
    await pool.query("update admit_card_jobs set status='complete', lease_until=null, last_error=null, updated_at=now() where id=$1", [job.id]);
    await pool.query("commit");
  } catch (error) { await pool.query("rollback"); throw error; }
}
async function run() {
  await ensureBucket(); console.log(`admit-card-worker ${process.env.WORKER_ID ?? "worker"} ready`);
  while (!stopping) {
    let job: { id: string; run_id: string; candidate_id: string; center_id: string; shift_id: string; exam_date: string } | undefined;
    try { job = await claimJob(); if (!job) { await sleep(500); continue; } console.log(`claimed ${job.id} for ${job.candidate_id}`); const delay = Number(process.env.PROCESSING_DELAY_MS ?? 0); if (delay > 0) await sleep(delay); await processJob(job); }
    catch (error) { console.error("admit-card worker failure", error); if (job) await pool.query("update admit_card_jobs set status=case when attempts>=8 then 'failed' else 'pending' end, lease_until=null, last_error=$1, updated_at=now() where id=$2", [error instanceof Error ? error.message : String(error), job.id]).catch(() => undefined); await sleep(1000); }
  }
  await pool.end(); await s3.destroy();
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
