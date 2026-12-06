import pg from "pg";
import { scoreSubmission, type AnswerKey, type SubmissionAnswers } from "../scoring/scoring-domain.js";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let stopping = false;
process.on("SIGTERM", () => { stopping = true; });
process.on("SIGINT", () => { stopping = true; });

type ScoreJob = {
  id: string; submission_id: string; answer_key_version_id: string; exam_code: string; candidate_id: string; shift_id: string; date_of_birth: string | null; source_chunk_id: string | null; source_chunk_checksum: string | null; source_image_object_key: string | null;
  answers: SubmissionAnswers; submission_hash: string; key: AnswerKey; key_version: number; normalization_version: string; scorer_version: string; change_reason: string;
};

async function claimJob(): Promise<ScoreJob | undefined> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const selected = await client.query(`select j.id, j.submission_id, j.answer_key_version_id, s.exam_code, s.candidate_id, s.shift_id, s.date_of_birth, s.source_chunk_id, c.checksum as source_chunk_checksum, c.object_key as source_image_object_key, s.answers, s.submission_hash, k.answer_key as key, k.version as key_version, k.normalization_version, k.scorer_version, k.change_reason from score_jobs j join candidate_submissions s on s.id=j.submission_id left join scan_chunks c on c.id=s.source_chunk_id join answer_key_versions k on k.id=j.answer_key_version_id where j.status='pending' or (j.status='processing' and j.lease_until < now()) order by j.created_at, j.id for update of j skip locked limit 1`);
    if (!selected.rowCount) { await client.query("commit"); return undefined; }
    const job = selected.rows[0] as ScoreJob;
    await client.query("update score_jobs set status='processing', attempts=attempts+1, lease_until=now()+interval '15 seconds', updated_at=now() where id=$1", [job.id]);
    await client.query("commit");
    return job;
  } catch (error) { await client.query("rollback"); throw error; } finally { client.release(); }
}

async function processJob(job: ScoreJob) {
  const delay = Number(process.env.PROCESSING_DELAY_MS ?? 0);
  if (delay > 0) await sleep(delay);
  const score = scoreSubmission({ answers: job.answers, answerKey: job.key, normalizationVersion: job.normalization_version, scorerVersion: job.scorer_version, changeReason: job.change_reason });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const inserted = await client.query(`insert into score_revisions (submission_id,answer_key_version_id,scorer_version,raw_score,max_score,percentage_basis_points,provenance) values ($1,$2,$3,$4,$5,$6,$7) on conflict (submission_id,answer_key_version_id,scorer_version) do nothing returning id`, [job.submission_id, job.answer_key_version_id, job.scorer_version, score.rawScore, score.maxScore, Math.round(score.percentage * 100), { ...score.provenance, droppedQuestions: score.droppedQuestions, createdFromSubmissionId: job.submission_id, answerKeyVersion: job.key_version, ...(job.source_chunk_id ? { sourceChunkId: job.source_chunk_id, sourceChunkChecksum: job.source_chunk_checksum, sourceImageObjectKey: job.source_image_object_key } : {}) }]);
    let revisionId = inserted.rows[0]?.id as string | undefined;
    if (!revisionId) {
      const existing = await client.query("select id from score_revisions where submission_id=$1 and answer_key_version_id=$2 and scorer_version=$3", [job.submission_id, job.answer_key_version_id, job.scorer_version]);
      revisionId = existing.rows[0]?.id as string | undefined;
    }
    if (!revisionId) throw new Error("score_revision_not_found_after_upsert");
    if (score.reviewReasons.length) await client.query("insert into manual_review_items (score_revision_id,reason,status) select $1, unnest($2::text[]), 'open' on conflict (score_revision_id,reason) do nothing", [revisionId, score.reviewReasons]);
    await client.query("update score_jobs set status='complete',lease_until=null,last_error=null,updated_at=now() where id=$1", [job.id]);
    await client.query("commit");
    console.log(`scored ${job.candidate_id} against key v${job.key_version}`);
  } catch (error) { await client.query("rollback"); throw error; } finally { client.release(); }
}

async function run() {
  console.log(`scoring-worker ${process.env.WORKER_ID ?? "worker"} ready`);
  while (!stopping) {
    let job: ScoreJob | undefined;
    try {
      job = await claimJob();
      if (!job) { await sleep(300); continue; }
      await processJob(job);
    } catch (error) {
      console.error("scoring worker failure", error);
      if (job) await pool.query("update score_jobs set status=case when attempts>=8 then 'failed' else 'pending' end,lease_until=null,last_error=$1,updated_at=now() where id=$2", [error instanceof Error ? error.message : String(error), job.id]).catch(() => undefined);
      await sleep(500);
    }
  }
  await pool.end();
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
