import { api } from '$lib/api'
import { getStoredAdminKey } from '$lib/admin'
import { toast } from 'svelte-sonner'
import { articleCache } from './articleCache.svelte'

// Manual digest generation runs in the background on the server (queue).
// This store starts a job, polls its status and reports the outcome once,
// shared by every DigestView on the page (mobile + desktop render together).

export type DigestJobStatus = 'queued' | 'running' | 'saved' | 'no_articles' | 'failed'

export interface DigestJob {
  digest_date: string
  job_id: string
  status: DigestJobStatus
  error: string | null
  requested_at: string
  updated_at: string
}

const POLL_MS = 5000
// The server reports a job as failed after 15 minutes; stop a little later.
const MAX_POLL_MS = 16 * 60 * 1000

let _activeDate = $state<string | null>(null)
let timer: ReturnType<typeof setTimeout> | null = null
let pollStartedAt = 0
const resumedDates = new Set<string>()

function isActive(job: DigestJob): boolean {
  return job.status === 'queued' || job.status === 'running'
}

async function fetchStatus(date: string, key: string): Promise<DigestJob | null> {
  const res = await fetch(api(`/api/digest/generate/status?date=${encodeURIComponent(date)}`), {
    headers: { 'X-Admin-Key': key },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `Status request failed (${res.status})`)
  return (data.job ?? null) as DigestJob | null
}

function stop() {
  if (timer) clearTimeout(timer)
  timer = null
  _activeDate = null
}

async function finish(date: string, job: DigestJob) {
  stop()
  if (job.status === 'saved') {
    toast.success('Digest regenerated successfully!')
    await articleCache.forceRefresh(date)
  } else if (job.status === 'no_articles') {
    toast.error('No summarized articles for this day yet, so the digest was not changed.')
  } else {
    toast.error(`Error: ${job.error || 'Failed to regenerate digest'}. The previous digest was kept.`)
  }
}

function poll(date: string) {
  if (timer) clearTimeout(timer)
  _activeDate = date
  pollStartedAt = Date.now()

  const tick = async () => {
    timer = null
    if (_activeDate !== date) return
    const key = getStoredAdminKey()
    if (!key) {
      stop()
      return
    }

    try {
      const job = await fetchStatus(date, key)
      if (_activeDate !== date) return
      if (!job) {
        stop()
        return
      }
      if (!isActive(job)) {
        await finish(date, job)
        return
      }
    } catch (err) {
      // Network hiccup: keep polling until the time limit.
      console.warn('Digest status check failed', err)
    }

    if (Date.now() - pollStartedAt > MAX_POLL_MS) {
      stop()
      toast.error('Digest generation is taking too long. Please check again later.')
      return
    }
    timer = setTimeout(tick, POLL_MS)
  }

  timer = setTimeout(tick, POLL_MS)
}

/** Ask the server to (re)generate the digest for a date, then follow it. */
async function start(date: string) {
  if (!date || _activeDate === date) return
  const key = getStoredAdminKey()
  if (!key) {
    toast.error('Admin key not found.')
    return
  }

  stop()
  _activeDate = date
  // The old digest stays on the server until the new one is saved; dropping the
  // local cache only makes the next visit fetch whatever is current.
  await articleCache.invalidateCache(date)

  try {
    const res = await fetch(api('/api/digest/generate'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': key },
      body: JSON.stringify({ date }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || 'Request failed')

    const job = (data.job ?? null) as DigestJob | null
    if (job && !isActive(job)) {
      await finish(date, job)
      return
    }
    poll(date)
  } catch (err: any) {
    console.error(err)
    stop()
    toast.error(`Error: ${err?.message || 'Failed to regenerate digest'}`)
  }
}

/** After a reload: if a job for this date is still running, keep following it. */
async function resume(date: string) {
  if (!date || _activeDate || resumedDates.has(date)) return
  resumedDates.add(date)
  const key = getStoredAdminKey()
  if (!key) return
  try {
    const job = await fetchStatus(date, key)
    if (job && isActive(job) && !_activeDate) poll(date)
  } catch {
    // Not critical: the admin can press the button again.
  }
}

export const digestJob = {
  get activeDate() {
    return _activeDate
  },
  isRunning(date: string | null | undefined) {
    return !!date && _activeDate === date
  },
  start,
  resume,
}
