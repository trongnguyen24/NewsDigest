// ── Queries ───────────────────────────────────────────────────────────────

export async function findByDate(
  db: D1Database,
  date: string
): Promise<Record<string, unknown> | null> {
  const { results } = await db.prepare(
    'SELECT * FROM digests WHERE digest_date = ?'
  ).bind(date).all();
  return results?.[0] ?? null;
}

// ── Mutations ─────────────────────────────────────────────────────────────

export async function upsert(
  db: D1Database,
  params: { date: string; summaryText: string; totalFetched: number }
): Promise<void> {
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO digests (id, digest_date, created_at, updated_at, summary_text, total_fetched)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(digest_date) DO UPDATE SET
       summary_text = excluded.summary_text,
       updated_at = excluded.updated_at,
       total_fetched = excluded.total_fetched`
  ).bind(
    crypto.randomUUID(),
    params.date,
    now,
    now,
    params.summaryText,
    params.totalFetched
  ).run();
}

/**
 * Insert a 'GENERATING' placeholder only when the date has no digest yet.
 * An existing digest is left untouched so readers keep seeing it while a new
 * one is generated. Returns true when a placeholder row was created.
 */
export async function insertPlaceholderIfAbsent(
  db: D1Database,
  date: string,
  placeholder: string,
): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await db.prepare(
    `INSERT INTO digests (id, digest_date, created_at, updated_at, summary_text, total_fetched)
     VALUES (?, ?, ?, ?, ?, 0)
     ON CONFLICT(digest_date) DO NOTHING`
  ).bind(crypto.randomUUID(), date, now, now, placeholder).run();
  return (result.meta?.changes ?? 0) > 0;
}

/** Remove the row for a date only if it is still the given placeholder. */
export async function deletePlaceholder(
  db: D1Database,
  date: string,
  placeholder: string,
): Promise<void> {
  await db.prepare(
    'DELETE FROM digests WHERE digest_date = ? AND summary_text = ?'
  ).bind(date, placeholder).run();
}

export async function deleteOlderThanDate(db: D1Database, cutoffDate: string): Promise<number> {
  const result = await db.prepare(
    'DELETE FROM digests WHERE digest_date < ?'
  ).bind(cutoffDate).run();
  return result.meta?.changes ?? 0;
}

export async function deleteByDate(db: D1Database, date: string): Promise<void> {
  await db.prepare('DELETE FROM digests WHERE digest_date = ?').bind(date).run();
}
