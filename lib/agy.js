/**
 * dsh-agy-lite — process runner for the Antigravity CLI.
 *
 * Every model call runs `agy` in print mode with the stream-json protocol:
 * the prompt goes over stdin (so a long Session never hits argv limits) and
 * NDJSON events come back on stdout. stderr and `--log-file` stay out of the
 * parsed stream, and the log file is removed when the process exits.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

export class AgyError extends Error {
  constructor(message, code, extra = {}) {
    super(message)
    this.name = 'AgyError'
    this.code = code
    this.detail = extra.detail
    this.exitCode = extra.exitCode
    this.failure = { message, code, ...extra.failure }
  }
}

function logPath() {
  return join(tmpdir(), `dsh-agy-${process.pid}-${randomBytes(4).toString('hex')}.log`)
}

function tail(value, limit = 1600) {
  return String(value ?? '').slice(-limit)
}

function loginHint(stderr, code) {
  const text = `${stderr}\n${code ?? ''}`
  if (/not logged in|login|signed in|sign in/i.test(text)) {
    return ' Antigravity is not signed in on this machine — run `agy login` once in a terminal.'
  }
  return ''
}

/** One finished command, with its captured streams. */
function runOnce(bin, args, { timeoutMs = 30000, signal, cwd = process.cwd(), env = process.env } = {}) {
  const log = logPath()
  const fullArgs = ['--log-file', log, ...args]
  return new Promise((resolve, reject) => {
    const child = spawn(bin, fullArgs, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      finish(new AgyError(`agy ${args[0] ?? ''} did not answer within ${timeoutMs} ms`, 'TIMEOUT'))
    }, timeoutMs)
    const onAbort = () => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      finish(new AgyError('agy request aborted', 'ABORTED'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const finish = async (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try { await rm(log, { force: true }) } catch { /* best effort */ }
      if (error !== undefined) reject(error)
      else resolve(result)
    }

    child.stdout.on('data', chunk => { stdout += chunk.toString() })
    child.stderr.on('data', chunk => { stderr = tail(stderr + chunk.toString()) })
    child.once('error', error => {
      const message = error.code === 'ENOENT'
        ? `agy was not found at ${bin}; install the Antigravity CLI or set AGY_BIN.`
        : `agy could not start: ${error.message}`
      finish(new AgyError(message, 'SPAWN'))
    })
    child.once('close', (code, closeSignal) => {
      finish(undefined, { code, signal: closeSignal, stdout, stderr })
    })
  })
}

/** Query `agy models`; the caller parses the printed rows. */
export async function runModels(bin, options = {}) {
  const result = await runOnce(bin, ['models'], { timeoutMs: 20000, ...options })
  if (result.code !== 0) {
    throw new AgyError(
      `agy models exited with code ${String(result.code)}:${loginHint(result.stderr, '')} ${tail(result.stderr, 600)}`.trim(),
      /not logged in/i.test(result.stderr) ? 'AUTH' : 'CLI',
      { exitCode: result.code, detail: tail(result.stderr) },
    )
  }
  return result.stdout
}

/** Query `agy usage --json`; returns the parsed command payload. */
export async function runUsage(bin, options = {}) {
  const result = await runOnce(bin, ['usage', '--json'], { timeoutMs: 20000, ...options })
  if (result.code !== 0) {
    throw new AgyError(
      `agy usage exited with code ${String(result.code)}:${loginHint(result.stderr, '')} ${tail(result.stderr, 600)}`.trim(),
      'CLI',
      { exitCode: result.code, detail: tail(result.stderr) },
    )
  }
  const start = result.stdout.indexOf('{')
  const end = result.stdout.lastIndexOf('}')
  if (start < 0 || end <= start) throw new AgyError('agy usage returned no JSON object', 'PARSE')
  try {
    return JSON.parse(result.stdout.slice(start, end + 1))
  } catch (error) {
    throw new AgyError(`agy usage returned invalid JSON: ${error.message}`, 'PARSE')
  }
}

/**
 * Run one prompt and yield its NDJSON events.
 * @param {object} options
 * @param {string} options.bin absolute agy executable.
 * @param {string} options.model base model id.
 * @param {string} options.effort one of the model's effort levels.
 * @param {string} options.mode plan | accept-edits | auto.
 * @param {string} options.prompt serialized transcript.
 * @param {number} options.timeoutMs wall-clock limit.
 * @param {AbortSignal} options.signal caller cancellation.
 * @param {string} options.cwd working directory.
 */
export async function* runPrompt({ bin, model, effort, mode, prompt, timeoutMs = DEFAULT_TIMEOUT_MS, signal, cwd = process.cwd(), skipPermissions = false, env = process.env }) {
  if (signal?.aborted === true) throw new AgyError('agy request aborted', 'ABORTED')
  const log = logPath()
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  const args = [
    '--log-file', log,
    '--print-timeout', `${seconds}s`,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--model', model,
    ...effort === undefined ? {} : ['--effort', effort],
    ...mode === undefined ? {} : ['--mode', mode],
    ...skipPermissions ? ['--dangerously-skip-permissions'] : [],
  ]
  const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  let buffer = ''
  let closed = false
  let killedBy = undefined
  const queue = []
  let notify
  const wake = () => { if (notify !== undefined) { const resolve = notify; notify = undefined; resolve() } }

  const timer = setTimeout(() => {
    killedBy = 'TIMEOUT'
    try { child.kill('SIGKILL') } catch { /* gone */ }
  }, timeoutMs)
  const onAbort = () => {
    killedBy = 'ABORTED'
    try { child.kill('SIGKILL') } catch { /* gone */ }
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  child.stdout.on('data', chunk => {
    buffer += chunk.toString()
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line.length === 0 || !line.startsWith('{')) continue
      try { queue.push(JSON.parse(line)) } catch { /* log noise */ }
    }
    wake()
  })
  child.stderr.on('data', chunk => { stderr = tail(stderr + chunk.toString()) })

  const exit = new Promise(resolve => {
    child.once('error', error => resolve({ error }))
    child.once('close', (code, closeSignal) => resolve({ code, signal: closeSignal }))
  })
  child.once('error', () => { closed = true; wake() })
  child.once('close', () => { closed = true; wake() })

  try {
    child.stdin.on('error', () => { /* the process may exit before reading */ })
    child.stdin.write(JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } }) + '\n')
    child.stdin.end()
    while (true) {
      if (queue.length > 0) {
        yield queue.shift()
        continue
      }
      if (closed) break
      await new Promise(resolve => { notify = resolve })
    }
    // Drain anything that arrived without a trailing newline.
    const rest = buffer.trim()
    if (rest.startsWith('{')) {
      try { yield JSON.parse(rest) } catch { /* noise */ }
    }
    const outcome = await exit
    if (outcome.error !== undefined) throw new AgyError(`agy could not start: ${outcome.error.message}`, 'SPAWN')
    if (killedBy === 'TIMEOUT') throw new AgyError(`agy did not finish within ${timeoutMs} ms`, 'TIMEOUT', { detail: tail(stderr) })
    if (killedBy === 'ABORTED') throw new AgyError('agy request aborted', 'ABORTED')
    if (outcome.code !== 0) {
      const auth = /not logged in|login|signed in|sign in/i.test(stderr)
      throw new AgyError(
        `agy exited with code ${String(outcome.code)}:${loginHint(stderr, '')} ${tail(stderr, 900)}`.trim(),
        auth ? 'AUTH' : 'CLI',
        { exitCode: outcome.code, detail: tail(stderr) },
      )
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    if (child.exitCode === null) {
      try { child.kill('SIGKILL') } catch { /* gone */ }
    }
    try { await rm(log, { force: true }) } catch { /* best effort */ }
  }
}
