/**
 * dsh-agy-lite — account allowance from `agy usage --json`.
 *
 * Antigravity keeps two groups (Gemini and Claude/GPT) with a weekly and a
 * five-hour bucket each. The Host caches one reading and the composer pill
 * shows the weekly remainder per group, with every bucket on hover.
 */
import { runUsage } from './agy.js'

const CACHE_TTL_MS = 5 * 60 * 1000
const ERROR_TTL_MS = 60 * 1000

function round(value) {
  return Math.round(Number(value) * 10) / 10
}

function groupId(name) {
  const text = String(name ?? '').toLowerCase()
  if (text.includes('gemini')) return 'gemini'
  if (text.includes('claude') || text.includes('gpt')) return 'claude'
  return text.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'other'
}

function groupLabel(name, id) {
  if (id === 'gemini') return 'Gemini'
  if (id === 'claude') return 'Claude'
  return String(name ?? id)
}

function bucketOf(raw) {
  const fraction = Number(raw?.remaining_fraction)
  if (!Number.isFinite(fraction)) return undefined
  const window = typeof raw.window === 'string' ? raw.window : ''
  const name = typeof raw.name === 'string' ? raw.name : window
  return {
    id: typeof raw.id === 'string' ? raw.id : window,
    name,
    window,
    remainingPercent: round(Math.max(0, Math.min(1, fraction)) * 100),
    resetAt: typeof raw.reset_time === 'string' ? raw.reset_time : undefined,
    description: typeof raw.description === 'string' ? raw.description : undefined,
  }
}

/** Parse the `command.data.groups` shape, with the text `response` as fallback. */
export function normalizeUsage(raw) {
  const data = raw?.command?.data ?? raw?.data ?? raw
  const groups = []
  if (Array.isArray(data?.groups)) {
    for (const group of data.groups) {
      if (group === null || typeof group !== 'object') continue
      const id = groupId(group.name)
      const buckets = (Array.isArray(group.buckets) ? group.buckets : []).map(bucketOf).filter(Boolean)
      groups.push({ id, label: groupLabel(group.name, id), buckets })
    }
  }
  if (groups.length === 0 && typeof raw?.response === 'string') {
    const byGroup = new Map()
    for (const line of raw.response.split(/\r?\n/)) {
      const cells = line.split('\t').map(cell => cell.trim())
      if (cells.length < 3) continue
      const [name, bucketName, percentText, resetAt] = cells
      const percent = Number(percentText.replace('%', ''))
      if (!Number.isFinite(percent)) continue
      const id = groupId(name)
      const known = byGroup.get(id) ?? { id, label: groupLabel(name, id), buckets: [] }
      known.buckets.push({
        id: `${id}-${bucketName.toLowerCase().includes('five') ? '5h' : 'weekly'}`,
        name: bucketName,
        window: bucketName.toLowerCase().includes('five') ? '5h' : 'weekly',
        remainingPercent: round(percent),
        ...resetAt === undefined || resetAt.length === 0 ? {} : { resetAt },
      })
      byGroup.set(id, known)
    }
    groups.push(...byGroup.values())
  }
  if (groups.length === 0) return undefined
  return { ok: true, groups, fetchedAt: Date.now() }
}

/** Cache one `agy usage` reading for the pill. */
export class QuotaCache {
  constructor(config) {
    this.config = config
    this.at = 0
    this.payload = undefined
    this.pending = undefined
  }

  async read(force = false) {
    const now = Date.now()
    const ttl = this.payload?.ok === true ? CACHE_TTL_MS : ERROR_TTL_MS
    if (!force && this.payload !== undefined && now - this.at < ttl) return this.payload
    if (this.pending !== undefined) return this.pending
    this.pending = (async () => {
      let payload
      try {
        const raw = await runUsage(this.config.bin, { timeoutMs: this.config.quotaTimeoutMs, cwd: this.config.cwd })
        payload = normalizeUsage(raw) ?? {
          ok: false,
          error: { message: 'agy usage returned no quota groups', code: 'NO_QUOTA' },
          fetchedAt: Date.now(),
        }
      } catch (error) {
        payload = {
          ok: false,
          error: { message: error instanceof Error ? error.message.slice(0, 300) : 'agy usage failed', code: error?.code === 'AUTH' ? 'AUTH' : 'QUOTA_UNAVAILABLE' },
          fetchedAt: Date.now(),
        }
      }
      this.payload = payload
      this.at = Date.now()
      return payload
    })()
    try {
      return await this.pending
    } finally {
      this.pending = undefined
    }
  }
}
