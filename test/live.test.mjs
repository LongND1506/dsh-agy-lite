/**
 * Live AGY probe: real `agy models`, one print turn, and the quota route.
 * Not part of `npm test`.
 *
 *   node test/live.test.mjs
 */
import assert from 'node:assert/strict'
import { apply } from '../index.js'

const assemblerUrl = process.env.DSH_ASSEMBLER_URL
const BlockAssembler = assemblerUrl === undefined ? undefined : (await import(assemblerUrl)).BlockAssembler

const routes = []
const holder = {}
const ctx = {
  get() { return undefined },
  llm: {
    registerAdapter(providers, adapter) {
      holder.providers = providers
      holder.adapter = adapter
      return () => {}
    },
  },
  effect(fn) { fn() },
  inject(deps, callback) {
    if (deps.includes('webServer')) {
      callback({
        effect(fn) { fn() },
        webServer: { register(route) { routes.push(route); return () => {} } },
      })
    }
  },
}

apply(ctx, { timeoutMs: 120000 })

assert.deepEqual(holder.providers, ['antigravity'])
const models = await holder.adapter.listModels('antigravity')
console.log('models:', models.map(model => `${model.id} [${model.name}]`).join(', '))
assert.ok(models.length >= 6)
assert.ok(models.some(model => model.id === 'gemini-4-neon' && model.name === 'Gemini Neon'))

const info = await holder.adapter.resolveModel('antigravity', 'gemini-4-neon')
console.log('resolved:', JSON.stringify(info))
assert.equal(info.context.contextWindow, 1048576)
assert.deepEqual(info.reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh'])

const pricing = holder.adapter.imageRequestPricing('antigravity', 'claude-opus-5-5')
assert.equal(typeof pricing.priceImages, 'function')
const prices = pricing.priceImages([{
  type: 'image',
  attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 10, width: 1, height: 1, name: 'shot.png' },
}])
assert.equal(prices[0].visualTokens, 0)
assert.match(prices[0].text, /text only/)
const target = holder.adapter.imageRequestTarget('antigravity', 'claude-opus-5-5', { width: 640, height: 480 })
assert.equal(target.width, 640)
assert.equal(target.height, 480)

const chunks = []
for await (const chunk of holder.adapter.stream({
  provider: 'antigravity',
  model: 'gemini-4-neon',
  reasoningEffort: 'medium',
  maxTokens: 64,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: agy-lite-ok' }] }],
})) chunks.push(chunk)

const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
const usage = chunks.find(chunk => chunk.type === 'usage')?.usage
console.log('reply:', JSON.stringify(text), 'usage:', JSON.stringify(usage), 'finish:', JSON.stringify(chunks.at(-1)))
assert.ok(text.toLowerCase().includes('agy-lite-ok'))
assert.ok(usage !== undefined && usage.inputTokens > 0 && usage.outputTokens > 0)
assert.equal(chunks.at(-1).type, 'finish')
assert.equal(chunks.at(-1).reason.kind, 'stop')

if (BlockAssembler !== undefined) {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  const blocks = assembler.blocks()
  assert.ok(blocks.some(block => block.type === 'text' && block.text.length > 0))
  console.log('assembled blocks:', JSON.stringify(blocks).slice(0, 300))
}

const route = routes.find(entry => entry.path === '/agy-lite/quota')
assert.ok(route, 'quota route registered')
assert.equal(route.auth, 'required')
const response = await route.resource(new Request('http://localhost/agy-lite/quota?refresh=1'))
assert.equal(response.status, 200)
const quota = await response.json()
console.log('quota:', JSON.stringify(quota).slice(0, 500))
assert.equal(quota.ok, true)
assert.ok(Array.isArray(quota.groups) && quota.groups.length >= 2)
assert.ok(quota.groups.some(group => group.id === 'gemini'))
assert.ok(quota.groups.some(group => group.id === 'claude'))

console.log('AGY LIVE OK')
