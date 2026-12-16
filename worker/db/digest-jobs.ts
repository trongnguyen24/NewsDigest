// ── Digest jobs ───────────────────────────────────────────────────────────
// One row per digest date: the latest manual "generate digest" request and its
// outcome. The queue consumer does the work; the frontend polls this row.

export type DigestJobStatus = 'queued' | 'running' | 'saved' | 'no_articles' | 'failed';

export interface DigestJob {
  digest_date: string;
  job_id: string;
  status: DigestJobStatus;
  error: string | null;
  requested_at: string;
  updated_at: string;
}

/**
 * A queued/running job not updated for this long is treated as dead.
 * Queue consumers get at most 15 minutes of wall time, so a live job never
 * stays 'running' longer than this.
 */
export const DIGEST_JOB_STALE_MS = 15 * 60 * 1000;

const ACTIVE_STATUSES: DigestJobStatus[] = ['queued', 'running'];

let tableReady: Promise<unknown> | null = null;

/**
 * Created on first use so a deploy works without re-running schema.sql.
 * (The same statement is in schema.sql for fresh setups.)
 */
function ensureTable(db: D1Database): Promise<unknown> {
  if (!tableReady) {
    const ready = db.prepare(
      `CREATE TABLE IF NOT EXISTS digest_jobs (
         digest_date  TEXT PRIMARY KEY,
         job_id       TEXT NOT NULL,
         status       TEXT NOT NULL,
         error        TEXT,
         requested_at TEXT NOT NULL,
         updated_at   TEXT NOT NULL
       )`
    ).run().catch((err) => {
      tableReady = null;
      throw err;
    });
    tableReady = ready;
    return ready;
  }
  return tableReady;
}

export function isActive(job: DigestJob): boolean {
  return ACTIVE_STATUSES.includes(job.status);
}

export function isStale(job: DigestJob, now = Date.now()): boolean {
  return isActive(job) && now - Date.parse(job.updated_at) > DIGEST_JOB_STALE_MS;
}

/** What clients see: a dead queued/running job is reported as failed. */
export function toView(job: DigestJob | null): DigestJob | null {
  if (!job) return null;
  if (isStale(job)) {
    return { ...job, status: 'failed', error: 'Digest generation timed out. Please try again.' };
  }
  return job;
}

export async function find(db: D1Database, date: string): Promise<DigestJob | null> {
  await ensureTable(db);
  const row = await db.prepare('SELECT * FROM digest_jobs WHERE digest_date = ?')
    .bind(date).first<DigestJob>();
  return row ?? null;
}

/**
 * Start a new job for the date unless one is already queued/running and not stale.
 * Atomic: two clicks at once give one job. Returns the job and whether it is new.
 */
export async function start(
  db: D1Database,
  date: string,
): Promise<{ job: DigestJob; created: boolean }> {
  await ensureTable(db);
  const now = new Date();
  const nowIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - DIGEST_JOB_STALE_MS).toISOString();
  const jobId = crypto.randomUUID();

  const result = await db.prepare(
    `INSERT INTO digest_jobs (digest_date, job_id, status, error, requested_at, updated_at)
     VALUES (?, ?, 'queued', NULL, ?, ?)
     ON CONFLICT(digest_date) DO UPDATE SET
       job_id = excluded.job_id,
       status = 'queued',
       error = NULL,
       requested_at = excluded.requested_at,
       updated_at = excluded.updated_at
     WHERE digest_jobs.status NOT IN ('queued', 'running')
        OR digest_jobs.updated_at < ?`
  ).bind(date, jobId, nowIso, nowIso, staleBefore).run();

  const created = (result.meta?.changes ?? 0) > 0;
  const job = await find(db, date);
  if (!job) throw new Error(`Digest job for ${date} could not be saved`);
  return { job, created: created && job.job_id === jobId };
}

/** Claim a queued job for this message. False if the job was replaced or already claimed. */
export async function markRunning(db: D1Database, date: string, jobId: string): Promise<boolean> {
  await ensureTable(db);
  const result = await db.prepare(
    `UPDATE digest_jobs SET status = 'running', updated_at = ?
     WHERE digest_date = ? AND job_id = ? AND status = 'queued'`
  ).bind(new Date().toISOString(), date, jobId).run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function finish(
  db: D1Database,
  date: string,
  jobId: string,
  status: Exclude<DigestJobStatus, 'queued' | 'running'>,
  error: string | null = null,
): Promise<void> {
  await ensureTable(db);
  await db.prepare(
    `UPDATE digest_jobs SET status = ?, error = ?, updated_at = ?
     WHERE digest_date = ? AND job_id = ?`
  ).bind(status, error ? error.slice(0, 500) : null, new Date().toISOString(), date, jobId).run();
}

export async function deleteOlderThanDate(db: D1Database, cutoffDate: string): Promise<number> {
  await ensureTable(db);
  const result = await db.prepare('DELETE FROM digest_jobs WHERE digest_date < ?').bind(cutoffDate).run();
  return result.meta?.changes ?? 0;
}
