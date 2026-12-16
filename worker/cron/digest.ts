import { Env, DigestJobMessage } from '../types';
import { ArticleRepo, DigestRepo, DigestJobRepo } from '../db';
import { generateDigest } from '../ai/summarizer';
import { getVnDateString } from '../utils/date';

const { GENERATING_PLACEHOLDER } = DigestRepo;

export type DigestRunResult =
  | { status: 'saved'; date: string; articles: number }
  | { status: 'no_articles'; date: string }
  | { status: 'failed'; date: string; error: string };

/**
 * Cron Digest — Chạy sau mỗi lần scrape (mỗi 3h).
 * Lấy tất cả bài đã summarized trong ngày hiện tại (VN timezone) →
 * tổng hợp digest → INSERT hoặc UPDATE digest cho ngày đó.
 *
 * Digest cũ (nếu có) được giữ nguyên cho tới khi digest mới tạo và lưu
 * thành công; nếu tạo lỗi thì digest cũ vẫn còn. Placeholder 'GENERATING'
 * chỉ được dùng khi ngày đó chưa có digest nào.
 */
export async function scheduledDigest(env: Env, date?: string): Promise<DigestRunResult> {
  console.log(`📰 Digest cron triggered at ${new Date().toISOString()}`);

  const digestDate = date || getVnDateString();

  // Show "generating" to readers only when there is no digest to keep showing.
  await DigestRepo.insertPlaceholderIfAbsent(env.DB, digestDate, GENERATING_PLACEHOLDER);

  // Tính UTC range cho ngày VN
  const dayStartUTC = new Date(`${digestDate}T00:00:00+07:00`);
  const dayEndUTC = new Date(dayStartUTC.getTime() + 24 * 60 * 60 * 1000);

  try {
    const results = await ArticleRepo.findForDigest(
      env.DB,
      dayStartUTC.toISOString(),
      dayEndUTC.toISOString()
    );

    if (results.length === 0) {
      console.log(`📰 No summarized articles for ${digestDate}, skipping digest.`);
      await DigestRepo.deletePlaceholder(env.DB, digestDate, GENERATING_PLACEHOLDER);
      return { status: 'no_articles', date: digestDate };
    }

    console.log(`📰 Generating digest for ${digestDate} from ${results.length} articles...`);

    const digest = await generateDigest(results, env);
    if (!digest) {
      console.log('📰 Digest generation returned null; keeping the previous digest if any.');
      await DigestRepo.deletePlaceholder(env.DB, digestDate, GENERATING_PLACEHOLDER);
      return { status: 'failed', date: digestDate, error: 'AI returned an invalid digest' };
    }

    await DigestRepo.upsert(env.DB, {
      date: digestDate,
      summaryText: digest.digest_text,
      totalFetched: results.length,
    });

    console.log(`📰 Digest saved for ${digestDate} (${digest.digest_text.length} chars, ${results.length} articles)`);
    return { status: 'saved', date: digestDate, articles: results.length };
  } catch (err: any) {
    console.error('❌ Digest generation failed; keeping the previous digest if any:', err.message);
    await DigestRepo.deletePlaceholder(env.DB, digestDate, GENERATING_PLACEHOLDER);
    return { status: 'failed', date: digestDate, error: err?.message || 'Digest generation failed' };
  }
}

/**
 * Queue consumer side of a manual "generate digest" request.
 * Runs the same flow as the cron and records the outcome on the job row,
 * which the frontend polls. Never throws, so the message is not retried
 * into a second generation.
 */
export async function runDigestJob(env: Env, msg: DigestJobMessage): Promise<void> {
  const { date, jobId } = msg;

  let claimed = false;
  try {
    claimed = await DigestJobRepo.markRunning(env.DB, date, jobId);
  } catch (err: any) {
    console.error(`❌ Could not claim digest job ${jobId} for ${date}:`, err?.message);
    return;
  }
  if (!claimed) {
    console.log(`⏭️ Digest job ${jobId} for ${date} was replaced or already started; skipping.`);
    return;
  }

  let result: DigestRunResult;
  try {
    result = await scheduledDigest(env, date);
  } catch (err: any) {
    result = { status: 'failed', date, error: err?.message || 'Digest generation failed' };
  }

  try {
    await DigestJobRepo.finish(
      env.DB,
      date,
      jobId,
      result.status,
      result.status === 'failed' ? result.error : null,
    );
  } catch (err: any) {
    // The job then shows as timed out after DIGEST_JOB_STALE_MS instead of hanging.
    console.error(`❌ Could not record digest job ${jobId} result:`, err?.message);
  }
}
