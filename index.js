/**
 * dsh-agy-lite — Antigravity (agy) models for DeepSeek Harness.
 *
 * A lean, text-only provider bridge. Each model call runs `agy` in print mode
 * with the stream-json protocol, sends the serialized transcript over stdin,
 * maps agent text and usage onto the Harness stream, and ignores agy's own
 * internal tool steps. The catalogue comes from `agy models`; the composer pill
 * reads `agy usage --json` through an authenticated Host route.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AgyError, runModels, runPrompt } from './lib/agy.js'
import {
  defaultEffortOf,
  effortsOf,
  familyOf,
  fallbackCatalogue,
  parseModels,
  resolveEntry,
} from './lib/catalogue.js'
import { buildPrompt } from './lib/prompt.js'
import { QuotaCache } from './lib/quota.js'

const PROVIDER = 'antigravity'
const DISPLAY_NAME = 'Antigravity (agy)'
const CATALOGUE_TTL_MS = 10 * 60 * 1000
const CATALOGUE_ERROR_TTL_MS = 60 * 1000
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh']

function text(value, fallback) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback
}

function integer(value, fallback, min, max) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback
}

function settingsOf(raw = {}) {
  return {
    bin: text(raw.bin, text(process.env.AGY_BIN, join(homedir(), '.local', 'bin', 'agy'))),
    displayName: text(raw.displayName, DISPLAY_NAME),
    mode: ['plan', 'accept-edits', 'auto'].includes(raw.mode) ? raw.mode : 'plan',
    cwd: text(raw.cwd, process.cwd()),
    maxOutputTokens: integer(raw.maxOutputTokens, 32768, 256, 1000000),
    timeoutMs: integer(raw.timeoutMs, 10 * 60 * 1000, 5000, 3600000),
    quotaTimeoutMs: integer(raw.quotaTimeoutMs, 20000, 3000, 120000),
    skipPermissions: raw.skipPermissions === true,
    showQuota: raw.showQuota !== false,
  }
}

function failure(message, code, extra = {}) {
  const error = new Error(message)
  error.code = code
  error.failure = { message, code, ...extra }
  if (extra.status !== undefined) error.status = extra.status
  return error
}

function mappedFailure(error) {
  if (error instanceof AgyError) {
    const code = error.code === 'TIMEOUT' ? 'TIMEOUT' : error.code === 'ABORTED' ? 'ABORTED' : error.code === 'AUTH' ? 'UNAUTHORIZED' : 'AGY'
    return failure(error.message, code, { detail: error.detail, exitCode: error.exitCode })
  }
  return error
}

function effectName(effort) {
  return { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' }[effort] ?? effort
}

export function usageOf(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const input = Number(raw.input_tokens)
  const output = Number(raw.output_tokens)
  if (!Number.isFinite(input) || !Number.isFinite(output)) return undefined
  const cached = Number(raw.cache_read_tokens)
  const cacheReadTokens = Number.isFinite(cached) && cached > 0 ? cached : 0
  const reasoning = Number(raw.thinking_tokens)
  const usage = { inputTokens: Math.max(0, input), outputTokens: Math.max(0, output) }
  // agy reports input_tokens excluding the cached prefix and total_tokens
  // excluding it too; the Harness wants all three buckets separately.
  usage.totalTokens = usage.inputTokens + cacheReadTokens + usage.outputTokens
  if (cacheReadTokens > 0) usage.cacheReadTokens = cacheReadTokens
  if (Number.isFinite(reasoning) && reasoning > 0) usage.reasoningTokens = reasoning
  return usage
}

class AgyAdapter {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.catalogue = undefined
    this.catalogueAt = 0
    this.catalogueErrorAt = 0
    this.catalogueFailed = false
    this.cataloguePending = undefined
    this.quota = new QuotaCache(config)
  }

  providerInfo() {
    return { id: PROVIDER, name: this.config.displayName }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    // Text-only bridge: an image in durable history contributes no visual
    // tokens to this route, and its placeholder is what the model sees. This
    // method must exist even though the model advertises no image input:
    // compaction calls it when switching to this route.
    return {
      priceImages: images => images.map(({ attachment, offloaded }) => {
        const name = typeof attachment?.name === 'string' && attachment.name.length > 0 ? ` "${attachment.name}"` : ''
        return {
          visualTokens: 0,
          text: offloaded === true
            ? `\n[image${name} was offloaded]\n`
            : `\n[image${name} omitted: this route is text only]\n`,
        }
      }),
    }
  }

  imageRequestTarget(_provider, _model, image) {
    // Only used by generic image tooling before it learns the model is text
    // only; return a valid, conservative target so callers never see undefined.
    const sourceWidth = Math.max(1, Number(image?.width) || 1024)
    const sourceHeight = Math.max(1, Number(image?.height) || 1024)
    const scale = Math.min(1, 1024 / Math.max(sourceWidth, sourceHeight))
    const maxImageBytes = 4 * 1024 * 1024
    return {
      width: Math.max(1, Math.round(sourceWidth * scale)),
      height: Math.max(1, Math.round(sourceHeight * scale)),
      maxImageBytes,
      imageTargetBytes: Math.floor(maxImageBytes * 0.75),
    }
  }

  async catalogueFor(force = false) {
    const now = Date.now()
    if (!force && this.catalogue !== undefined) {
      const ttl = this.catalogueFailed ? CATALOGUE_ERROR_TTL_MS : CATALOGUE_TTL_MS
      if (now - this.catalogueAt < ttl) return this.catalogue
    }
    if (this.cataloguePending !== undefined) return this.cataloguePending
    this.cataloguePending = (async () => {
      try {
        const output = await runModels(this.config.bin, { timeoutMs: this.config.quotaTimeoutMs, cwd: this.config.cwd })
        const entries = parseModels(output)
        if (entries.length === 0) throw new AgyError('agy models returned no model rows', 'PARSE')
        this.catalogue = { entries }
        this.catalogueAt = Date.now()
        this.catalogueErrorAt = 0
        this.catalogueFailed = false
        return this.catalogue
      } catch (error) {
        // Keep the last good catalogue; fall back to the static one only when
        // there is nothing better to show.
        this.catalogueErrorAt = Date.now()
        this.catalogueFailed = true
        if (this.catalogue === undefined) this.catalogue = fallbackCatalogue()
        this.catalogueAt = Date.now()
        return this.catalogue
      }
    })()
    try {
      return await this.cataloguePending
    } finally {
      this.cataloguePending = undefined
    }
  }

  async listModels(provider) {
    const catalogue = await this.catalogueFor()
    return catalogue.entries.map(entry => ({
      provider,
      id: entry.id,
      name: entry.name,
      description: 'Antigravity CLI (agy) · plain text · no DSH tool calling',
      inputModalities: ['text'],
      badge: {
        text: { en: entry.family, vi: entry.family },
        tone: entry.family === 'Claude' ? 'info' : 'neutral',
      },
    }))
  }

  async resolveModel(provider, model) {
    const catalogue = await this.catalogueFor()
    const resolved = resolveEntry(catalogue, model)
    if (resolved === undefined) {
      return {
        provider,
        id: model,
        name: model,
        inputModalities: ['text'],
        context: { contextWindow: 1048576 },
        defaultMaxTokens: Math.min(this.config.maxOutputTokens, 1048576),
      }
    }
    const entry = resolved.entry
    const info = {
      provider,
      id: model,
      name: entry.name,
      description: 'Antigravity CLI (agy) · plain text · no DSH tool calling',
      inputModalities: ['text'],
      context: { contextWindow: entry.contextWindow },
      defaultMaxTokens: Math.min(this.config.maxOutputTokens, entry.contextWindow),
    }
    const efforts = effortsOf(entry)
    if (efforts.length > 0) {
      info.reasoning = {
        efforts: efforts.map(id => ({ id, name: effectName(id) })),
        defaultEffort: resolved.effort ?? defaultEffortOf(entry),
      }
    }
    return info
  }

  async prepareCall(provider, model) {
    const info = await this.resolveModel(provider, model)
    return { model: info, stream: options => this.stream(options) }
  }

  cwdFor(options) {
    try {
      if (options?.sessionId === undefined) return this.config.cwd
      const agents = this.ctx.get('agents')
      const workingDirectory = this.ctx.get('workingDirectory')
      if (agents === undefined || workingDirectory === undefined) return this.config.cwd
      const agent = agents.get(options.sessionId)
      const session = agent?.session ?? agent?.ctx?.session
      if (session !== undefined) {
        const cwd = workingDirectory.get(session)
        if (typeof cwd === 'string' && cwd.length > 0) return cwd
      }
    } catch { /* fall back to the configured directory */ }
    return this.config.cwd
  }

  readQuota(force = false) {
    return this.quota.read(force)
  }

  async * stream(options) {
    const catalogue = await this.catalogueFor()
    const resolved = resolveEntry(catalogue, options.model)
    if (resolved === undefined) {
      throw failure(`Antigravity: unknown model "${String(options.model)}"`, 'UNKNOWN_MODEL')
    }
    const entry = resolved.entry
    const efforts = effortsOf(entry)
    const requested = typeof options.reasoningEffort === 'string' ? options.reasoningEffort : undefined
    let effort = requested ?? resolved.effort ?? defaultEffortOf(entry)
    if (efforts.length > 0 && !efforts.includes(effort)) effort = defaultEffortOf(entry)
    if (efforts.length === 0) effort = undefined
    const prompt = buildPrompt(options)
    const requestedTimeout = Number(options.timeoutMs)
    const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(this.config.timeoutMs, requestedTimeout)
      : this.config.timeoutMs

    let textBlock
    let reasoningBlock
    let text = ''
    let reasoning = ''
    let usage
    let result
    let nextIndex = 0

    try {
      for await (const event of runPrompt({
        bin: this.config.bin,
        model: entry.id,
        effort,
        mode: this.config.mode,
        prompt,
        timeoutMs,
        signal: options.signal,
        cwd: this.cwdFor(options),
        skipPermissions: this.config.skipPermissions,
      })) {
        if (event.event === 'step_update') {
          const step = event.step_update ?? {}
          if (step.step_type !== 'agent_response') continue
          if (typeof step.text_delta === 'string' && step.text_delta.length > 0) {
            if (textBlock === undefined) {
              textBlock = nextIndex
              nextIndex += 1
              yield { type: 'block-start', index: textBlock, blockType: 'text' }
            }
            text += step.text_delta
            yield { type: 'text-delta', index: textBlock, text: step.text_delta }
          }
          if (typeof step.thinking_delta === 'string' && step.thinking_delta.length > 0) {
            if (reasoningBlock === undefined) {
              reasoningBlock = nextIndex
              nextIndex += 1
              yield { type: 'block-start', index: reasoningBlock, blockType: 'reasoning' }
            }
            reasoning += step.thinking_delta
            yield { type: 'reasoning-delta', index: reasoningBlock, text: step.thinking_delta }
          }
          if (step.usage !== undefined) usage = usageOf(step.usage) ?? usage
        } else if (event.event === 'result') {
          result = event.result ?? {}
          if (result.usage !== undefined) usage = usageOf(result.usage) ?? usage
        }
      }
    } catch (error) {
      throw mappedFailure(error)
    }

    if (result !== undefined && result.status !== 'SUCCESS') {
      const message = typeof result.error === 'string' && result.error.length > 0
        ? result.error
        : `agy finished with status ${String(result.status ?? 'ERROR')}`
      throw failure(`Antigravity: ${message}`, result.status === 'CANCELED' ? 'ABORTED' : 'AGY')
    }

    if (textBlock === undefined && typeof result?.response === 'string' && result.response.length > 0) {
      textBlock = nextIndex
      nextIndex += 1
      yield { type: 'block-start', index: textBlock, blockType: 'text' }
      text = result.response
      yield { type: 'text-delta', index: textBlock, text }
    }
    if (textBlock === undefined && reasoningBlock === undefined) {
      textBlock = nextIndex
      yield { type: 'block-start', index: textBlock, blockType: 'text' }
    }
    const ordered = []
    if (textBlock !== undefined) ordered.push({ index: textBlock, block: { type: 'text', text } })
    if (reasoningBlock !== undefined) ordered.push({ index: reasoningBlock, block: { type: 'reasoning', text: reasoning } })
    ordered.sort((a, b) => a.index - b.index)
    for (const item of ordered) yield { type: 'block-end', index: item.index, block: item.block }
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export const name = 'dsh-agy-lite'
export const inject = ['llm']

export function apply(ctx, rawConfig = {}) {
  const config = settingsOf(rawConfig)
  const adapter = new AgyAdapter(ctx, config)
  const registration = ctx.llm.registerAdapter([PROVIDER], adapter)
  ctx.effect(() => () => {
    try {
      if (typeof registration === 'function') registration()
      else registration?.dispose?.()
    } catch { /* already disposed */ }
  })

  if (config.showQuota) {
    const route = {
      kind: 'exact',
      path: '/agy-lite/quota',
      auth: 'required',
      resource: async (request) => {
        let force = false
        try { force = new URL(request.url, 'http://dsh.invalid').searchParams.get('refresh') === '1' } catch { /* default */ }
        let payload
        try {
          payload = await adapter.readQuota(force)
        } catch (error) {
          payload = {
            ok: false,
            error: { message: error instanceof Error ? error.message.slice(0, 300) : 'Quota unavailable', code: 'QUOTA_UNAVAILABLE' },
            fetchedAt: Date.now(),
          }
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      },
    }
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => webCtx.webServer.register(route), 'dsh-agy-lite: quota route')
    })
  }
}
