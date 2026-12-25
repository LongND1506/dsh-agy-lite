/**
 * dsh-agy-lite — model catalogue for the Antigravity CLI.
 *
 * `agy models` prints one `<id>\t<label>` line per concrete model+effort
 * variant, e.g. `gemini-4-neon-high  Gemini Neon (High)`. The catalogue folds
 * those variants into one entry per base model and advertises the effort levels
 * as DSH reasoning levels, so the picker does not show four near-duplicate
 * Gemini Neon rows.
 */

const EFFORT_SUFFIX = /-(low|medium|high|xhigh)$/
const EFFORT_NAME = / \((Low|Medium|High|XHigh)\)$/
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh']

const CONTEXT_WINDOWS = {
  'gemini-4-neon': 1048576,
  'gemini-4-carbon': 1048576,
  'gemini-helium': 1048576,
  'gemini-4-hydrogen': 1048576,
  'gemini-pro-orchestrator': 1048576,
  'gemini-pro-orchestrator-neon': 1048576,
  'claude-opus-5-5': 262144,
  'claude-sonnet-5-5': 262144,
}

const FALLBACK = [
  ['gemini-4-neon', 'Gemini Neon', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-4-carbon', 'Gemini Carbon', ['low', 'medium', 'high']],
  ['gemini-helium', 'Gemini Helium', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-4-hydrogen', 'Gemini Hydrogen', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', []],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', []],
  ['claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high']],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5', ['low', 'medium', 'high']],
]

/** Levels accepted by one entry, lowest first. */
export function effortsOf(entry) {
  return EFFORT_ORDER.filter(effort => (entry.efforts ?? []).includes(effort))
}

/** Default level when the caller names none. */
export function defaultEffortOf(entry) {
  const efforts = effortsOf(entry)
  for (const effort of ['medium', 'high', 'low', 'xhigh']) {
    if (efforts.includes(effort)) return effort
  }
  return undefined
}

/** Context window this entry is known to have. */
export function contextWindowOf(id) {
  return CONTEXT_WINDOWS[id] ?? 1048576
}

/** Family label shown as a badge and used for the quota pill. */
export function familyOf(id) {
  if (String(id).startsWith('claude')) return 'Claude'
  return 'Gemini'
}

function blankEntry(id, name) {
  return {
    id,
    name,
    efforts: [],
    variants: new Map(),
    contextWindow: contextWindowOf(id),
    family: familyOf(id),
  }
}

/**
 * Parse `agy models` stdout into folded entries. Non-row lines ("Fetching
 * available models...", log noise) are ignored, so one command output is the
 * whole catalogue.
 */
export function parseModels(text) {
  const entries = new Map()
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\t(.+)$/.exec(line)
    if (match === null) continue
    const variantId = match[1]
    const label = match[2].trim()
    const suffix = EFFORT_SUFFIX.exec(variantId)
    const effort = suffix?.[1]
    const baseId = effort === undefined ? variantId : variantId.slice(0, -suffix[0].length)
    const baseName = label.replace(EFFORT_NAME, '').trim()
    const entry = entries.get(baseId) ?? blankEntry(baseId, baseName)
    if (effort !== undefined) {
      entry.efforts.push(effort)
      entry.variants.set(effort, variantId)
    }
    entries.set(baseId, entry)
  }
  const result = [...entries.values()]
  for (const entry of result) {
    entry.efforts = [...new Set(entry.efforts)]
    if (entry.efforts.length === 0 && entry.variants.size === 0) entry.variants.set('', entry.id)
  }
  return result
}

/** Static catalogue used when the CLI cannot be queried. */
export function fallbackCatalogue() {
  return FALLBACK.map(([id, name, efforts]) => ({
    id,
    name,
    efforts: [...efforts],
    variants: new Map(efforts.map(effort => [effort, `${id}-${effort}`])),
    contextWindow: contextWindowOf(id),
    family: familyOf(id),
  }))
}

/** Resolve one base id, or a legacy suffixed id, to a catalogue entry. */
export function resolveEntry(catalogue, model) {
  const id = String(model ?? '')
  const direct = catalogue.entries.find(entry => entry.id === id)
  if (direct !== undefined) return { entry: direct, effort: undefined }
  const suffix = EFFORT_SUFFIX.exec(id)
  if (suffix === null) return undefined
  const base = id.slice(0, -suffix[0].length)
  const entry = catalogue.entries.find(candidate => candidate.id === base)
  if (entry === undefined) return undefined
  return { entry, effort: suffix[1] }
}

/** Build the catalogue object used by the adapter and tests. */
export function catalogueFrom(entries) {
  return { entries, byId: new Map(entries.map(entry => [entry.id, entry])) }
}

/** The model id to pass to `agy --model` for one entry. */
export function modelIdOf(entry) {
  return entry.id
}
