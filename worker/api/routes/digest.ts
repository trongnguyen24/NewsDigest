import { Hono } from 'hono';
import { Env } from '../../types';
import { DigestRepo, DigestJobRepo } from '../../db';
import type { DigestJobMessage } from '../../types';
import { requireAdmin } from '../utils';
import { getVnDateString } from '../../utils/date';

const digest = new Hono<{ Bindings: Env }>();

// ── GET /api/digest ───────────────────────────────────────

/**
 * Trả về digest cho ngày cụ thể (default: hôm nay VN).
 * Query: ?date=YYYY-MM-DD
 */
digest.get('/', async (c) => {
    const dateParam = c.req.query('date');
    const dateStr = dateParam || getVnDateString();

    const result = await DigestRepo.findByDate(c.env.DB, dateStr);

    // A 'GENERATING' placeholder whose run died (crash, CPU limit) would show a
    // spinner forever: drop it once it is older than any live run can be.
    if (result?.summary_text === DigestRepo.GENERATING_PLACEHOLDER) {
        const staleBefore = new Date(Date.now() - DigestJobRepo.DIGEST_JOB_STALE_MS).toISOString();
        if (String(result.updated_at ?? '') < staleBefore) {
            await DigestRepo.deleteStalePlaceholder(c.env.DB, dateStr, staleBefore);
            return c.json({ digest: null });
        }
    }

    return c.json({ digest: result ?? null });
});

// ── POST /api/digest ──────────────────────────────────────

/**
 * Manual digest submission.
 * Body: { digest_date?, summary_text }
 */
digest.post('/', async (c) => {
    const authErr = requireAdmin(c);
    if (authErr) return authErr;

    const { digest_date, summary_text } = await c.req.json();
    if (!summary_text) return c.json({ error: 'summary_text required' }, 400);

    const dateStr = digest_date || getVnDateString();

    await DigestRepo.upsert(c.env.DB, {
        date: dateStr,
        summaryText: summary_text,
        totalFetched: 0,
    });

    return c.json({ ok: true, digest_date: dateStr });
});

// ── POST /api/digest/generate ─────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Queue a digest generation for a date (default: today VN) and return at once.
 * The queue consumer generates it; the old digest stays until the new one is
 * saved. Poll GET /api/digest/generate/status for the outcome.
 * If a job for that date is already queued/running, that job is returned.
 */
digest.post('/generate', async (c) => {
    const authErr = requireAdmin(c);
    if (authErr) return authErr;

    let date = c.req.query('date') || undefined;
    if (!date && c.req.header('content-type')?.includes('application/json')) {
        try {
            const body = await c.req.json();
            date = body.date;
        } catch {}
    }
    const dateStr = date || getVnDateString();
    if (!DATE_RE.test(dateStr)) return c.json({ error: 'date must be YYYY-MM-DD' }, 400);

    const { job, created } = await DigestJobRepo.start(c.env.DB, dateStr);

    if (created) {
        const message: DigestJobMessage = { type: 'digest', date: dateStr, jobId: job.job_id };
        try {
            await c.env.CONTENT_QUEUE.send(message);
        } catch (err: any) {
            const error = `Could not queue digest generation: ${err?.message || err}`;
            await DigestJobRepo.finish(c.env.DB, dateStr, job.job_id, 'failed', error);
            return c.json({ ok: false, error, job: { ...job, status: 'failed', error } }, 500);
        }
    }

    return c.json({ ok: true, job: DigestJobRepo.toView(job) }, 202);
});

// ── GET /api/digest/generate/status ───────────────────────

/**
 * Outcome of the latest manual generation for a date.
 * job.status: queued | running | saved | no_articles | failed (error set).
 */
digest.get('/generate/status', async (c) => {
    const authErr = requireAdmin(c);
    if (authErr) return authErr;

    const dateStr = c.req.query('date') || getVnDateString();
    if (!DATE_RE.test(dateStr)) return c.json({ error: 'date must be YYYY-MM-DD' }, 400);

    const job = await DigestJobRepo.find(c.env.DB, dateStr);
    return c.json({ job: DigestJobRepo.toView(job) });
});

export default digest;
