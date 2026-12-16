import { Env } from '../types';
import { ArticleRepo, DigestRepo } from '../db';
import { generateDigest } from '../ai/summarizer';
import { getVnDateString } from '../utils/date';

const GENERATING_PLACEHOLDER = 'GENERATING';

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
