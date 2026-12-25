import test from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultEffortOf,
  effortsOf,
  fallbackCatalogue,
  parseModels,
  resolveEntry,
} from '../lib/catalogue.js'
import { normalizeUsage } from '../lib/quota.js'
import { buildPrompt } from '../lib/prompt.js'
import { usageOf } from '../index.js'

const MODELS = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
  'gemini-4-neon-medium\tGemini Neon (Medium)',
  'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-4-carbon-medium\tGemini Carbon (Medium)',
  'gemini-4-carbon-high\tGemini Carbon (High)',
  'gemini-4-carbon-low\tGemini Carbon (Low)',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-helium-xhigh\tGemini Helium (XHigh)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-low\tGemini Helium (Low)',
  'gemini-4-hydrogen-high\tGemini Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
].join('\n')

test('agy models output folds effort variants into one entry per model', () => {
  const entries = parseModels(MODELS)
  const ids = entries.map(entry => entry.id)
  assert.deepEqual(ids, [
    'gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen',
    'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator',
    'claude-opus-5-5', 'claude-sonnet-5-5',
  ])
  const neon = entries[0]
  assert.equal(neon.name, 'Gemini Neon')
  assert.deepEqual(effortsOf(neon), ['low', 'medium', 'high', 'xhigh'])
  assert.equal(defaultEffortOf(neon), 'medium')
  assert.equal(neon.contextWindow, 1048576)
  const opus = entries[6]
  assert.deepEqual(effortsOf(opus), ['low', 'medium', 'high'])
  assert.equal(opus.contextWindow, 262144)
  const orchestrator = entries[4]
  assert.deepEqual(effortsOf(orchestrator), [])
  assert.equal(defaultEffortOf(orchestrator), undefined)
})

test('legacy suffixed model ids resolve to a base entry and effort', () => {
  const catalogue = { entries: parseModels(MODELS) }
  assert.equal(resolveEntry(catalogue, 'gemini-4-neon-high').entry.id, 'gemini-4-neon')
  assert.equal(resolveEntry(catalogue, 'gemini-4-neon-high').effort, 'high')
  assert.equal(resolveEntry(catalogue, 'claude-opus-5-5').entry.id, 'claude-opus-5-5')
  assert.equal(resolveEntry(catalogue, 'missing-model'), undefined)
})

test('fallback catalogue is enough to start without the CLI', () => {
  const entries = fallbackCatalogue()
  assert.ok(entries.length >= 8)
  assert.ok(entries.some(entry => entry.id === 'gemini-4-neon'))
  assert.ok(entries.some(entry => entry.id === 'gemini-pro-orchestrator-neon'))
})

test('agy usage JSON becomes weekly and five-hour groups', () => {
  const payload = {
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.98, reset_time: '2026-12-30T15:09:00Z' },
              { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.95, reset_time: '2026-12-25T05:34:39Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [{ id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 }],
          },
        ],
      },
    },
  }
  const quota = normalizeUsage(payload)
  assert.equal(quota.ok, true)
  assert.equal(quota.groups.length, 2)
  assert.equal(quota.groups[0].id, 'gemini')
  assert.equal(quota.groups[0].label, 'Gemini')
  assert.equal(quota.groups[0].buckets[0].remainingPercent, 98)
  assert.equal(quota.groups[0].buckets[1].remainingPercent, 95)
  assert.equal(quota.groups[1].id, 'claude')
  assert.equal(normalizeUsage({ command: { data: { groups: [] } } }), undefined)
})

test('prompt keeps the system block, roles, tool traffic and image note', () => {
  const prompt = buildPrompt({
    system: 'SYS',
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'DEV' }] },
      { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'image', attachment: { name: 'shot.png' } }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'calling' }, { type: 'tool-call', id: 't1', name: 'read', arguments: '{"path":"a"}' }],
      },
      { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: 'content' }] },
      { role: 'system', content: [{ type: 'text', text: 'later' }] },
    ],
  })
  assert.match(prompt, /Bridge/)
  assert.match(prompt, /=== SYSTEM ===\nSYS\n\nDeveloper: DEV/)
  assert.match(prompt, /User: hello/)
  assert.match(prompt, /\[image omitted: this route is text only\]/)
  assert.match(prompt, /Assistant: calling[\s\S]*\[called tools: read\(\{"path":"a"\}\)\]/)
  assert.match(prompt, /Tool result: content/)
  assert.match(prompt, /System: later/)
})

test('agy usage splits the cached prefix from uncached input', () => {
  const usage = usageOf({ input_tokens: 2978, cache_read_tokens: 19226, output_tokens: 57, thinking_tokens: 53, total_tokens: 3035 })
  assert.deepEqual(usage, {
    inputTokens: 2978,
    outputTokens: 57,
    totalTokens: 22261,
    cacheReadTokens: 19226,
    reasoningTokens: 53,
  })
})
