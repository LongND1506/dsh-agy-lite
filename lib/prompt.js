/**
 * dsh-agy-lite — one plain-text prompt for one agy print turn.
 *
 * The adapter is a text bridge: DSH owns tools and approvals, agy owns its own
 * agent loop. The prompt therefore states that DSH tools are unavailable and
 * serializes the complete transcript (system, turns, tool calls and results)
 * into the single user message agy accepts on stdin.
 */

const MAX_PROMPT_CHARS = 3_500_000

const BRIDGE_NOTE = [
  '[Bridge] You are acting as a plain text model inside DeepSeek Harness.',
  'No DSH tools are available in this conversation: do not call tools and do not claim you did.',
  'The transcript below is the complete context. Answer the latest user message directly, in plain text.',
].join(' ')

function textOf(content, { notes = false } = {}) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    switch (block.type) {
      case 'text':
        text += typeof block.text === 'string' ? block.text : ''
        break
      case 'image':
        text += notes ? '\n[image omitted: this route is text only]\n' : ''
        break
      case 'file':
        text += notes ? `\n[file: ${block.attachment?.name ?? 'attachment'}]\n` : ''
        break
      case 'tool-addition':
        text += notes ? `\n[tool available: ${block.toolName ?? 'unknown'}]\n` : ''
        break
      case 'tool-removal':
        text += notes ? `\n[tool withdrawn: ${block.toolName ?? 'unknown'}]\n` : ''
        break
      case 'reasoning':
        text += notes ? '\n[reasoning omitted]\n' : ''
        break
      default:
        break
    }
  }
  return text
}

function argumentsOf(block) {
  if (typeof block?.arguments === 'string') return block.arguments.slice(0, 2000)
  if (block?.arguments === undefined || block.arguments === null) return '{}'
  try { return JSON.stringify(block.arguments).slice(0, 2000) } catch { return '{}' }
}

/**
 * Serialize one request into the single user message sent to agy.
 * @param options - the Harness GenerateOptions for this step.
 * @returns prompt text under the configured character ceiling.
 */
export function buildPrompt(options) {
  const systems = []
  const turns = []
  let sawConversation = false
  for (const message of options?.messages ?? []) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    if (role === 'system' || role === 'developer') {
      const text = textOf(message.content, { notes: false }).trim()
      if (text.length > 0) {
        const label = role === 'system' ? 'System' : 'Developer'
        if (sawConversation) turns.push(`${label}: ${text}`)
        else systems.push(`${label}: ${text}`)
      }
      continue
    }
    sawConversation = true
    if (role === 'user') {
      const text = textOf(message.content, { notes: true }).trim()
      if (text.length > 0) turns.push(`User: ${text}`)
      continue
    }
    if (role === 'assistant') {
      let text = textOf(message.content, { notes: false }).trim()
      const calls = []
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'tool-call') calls.push(`${block.name ?? 'tool'}(${argumentsOf(block)})`)
      }
      if (calls.length > 0) text += `${text.length > 0 ? '\n' : ''}[called tools: ${calls.join(', ')}]`
      if (text.length > 0) turns.push(`Assistant: ${text}`)
      continue
    }
    if (role === 'tool') {
      const text = textOf(message.content, { notes: false }).trim()
      if (text.length > 0) turns.push(`Tool result: ${text}`)
      continue
    }
  }
  const system = [options?.system, ...systems].filter(part => typeof part === 'string' && part.trim().length > 0).map(part => part.trim())
  const parts = [BRIDGE_NOTE]
  if (system.length > 0) parts.push(`=== SYSTEM ===\n${system.join('\n\n')}`)
  if (turns.length > 0) parts.push(`=== CONVERSATION ===\n${turns.join('\n\n')}`)
  const prompt = parts.join('\n\n')
  if (prompt.length <= MAX_PROMPT_CHARS) return prompt
  const head = Math.floor(MAX_PROMPT_CHARS / 4)
  const tail = MAX_PROMPT_CHARS - head - 80
  return `${prompt.slice(0, head)}\n\n[... earlier transcript truncated to fit agy's context ...]\n\n${prompt.slice(-tail)}`
}

/** Exposed for tests and for prompt-size diagnostics. */
export const PROMPT_LIMIT = MAX_PROMPT_CHARS
