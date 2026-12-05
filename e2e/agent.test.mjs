// Failure modes: role settings lost on restart, injected history skipped, repeated IDs
// executed, steering delayed to another turn, hidden tools dispatched, MCP loses session.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { indexProcess, tempHome } from './harness.mjs'

const sessionId = 'daily:main'
const agent = { systemPrompt: 'Daily role only', tools: ['inspect'], model: 'tool' }
const source = { kind: 'plugin', plugin: '@precinct/daily' }
const jsonLines = file => readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse)
const prompt = (rpc, text, options) => rpc.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }], ...options })
const wait = rpc => rpc.call('session/wait', { sessionId })
const hasText = (step, text) => step.messages.some(m => m.role === 'user' && m.content.some(b => b.text === text))

function fixture (t) {
  const home = tempHome(t)
  const file = name => fileURLToPath(new URL(name, home))
  const trace = file('model.jsonl')
  const log = join(file('.'), 'sessions', 'daily%3Amain', 'events.jsonl')
  const start = async (steps, env) => {
    writeFileSync(file('steps.json'), JSON.stringify(steps))
    const rpc = indexProcess(t, home, { MODEL_SCRIPT: file('steps.json'), MODEL_TRACE: trace, ...env })
    await rpc.call('initialize', { provider: 'parent', model: 'main' })
    return rpc
  }
  return { file, start, log, trace }
}

test('plugin history and agent survive restart, with model and dispatch restricted to allowed tools', { timeout: 15000 }, async t => {
  const { file, start, trace, log } = fixture(t)
  const mcp = file('mcp.jsonl')
  writeFileSync(file('mcp.json'), JSON.stringify({ mcpServers: { daily: {
    command: process.execPath, args: [fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url))],
    cwd: file('.'), env: { MCP_TRACE: mcp }
  } } }))
  const env = { ALCOVE_MCP_CONFIG: file('mcp.json'), ALCOVE_TOOL_MODEL: JSON.stringify({ provider: 'secondary', model: 'small', reasoningEffort: 'low' }) }
  const first = await start([{ calls: ['read', 'mutate', 'inspect'] }, {}], env)
  await prompt(first, 'notice', { mode: 'inject', messageId: 'notice-id', source, agent })
  await wait(first)
  assert.equal(existsSync(trace), false)
  const injected = jsonLines(log)
  assert.equal(injected.some(e => e.type === 'turn/end'), false)
  assert.deepEqual(injected.find(e => e.type === 'user/message').data.source, source)
  await prompt(first, 'run')
  await wait(first)
  const results = first.events.filter(e => e.type === 'tool/result').map(e => e.data.message)
  assert.deepEqual(results.map(m => [m.toolName, m.isError]), [['read', true], ['mutate', true], ['inspect', false]])
  for (const m of results.slice(0, 2)) assert.match(m.content[0].text, /^Unknown tool:/)
  const calls = jsonLines(mcp).filter(row => row.frame?.method === 'tools/call').map(row => row.frame.params)
  assert.deepEqual(calls, [{ name: 'inspect', arguments: { value: 'fixture' }, _meta: { 'alcove/sessionId': sessionId } }])
  await first.call('shutdown')

  const second = await start([{}], env)
  const before = readFileSync(log, 'utf8')
  assert.deepEqual(await prompt(second, 'retry', { messageId: 'notice-id', agent: {} }), { messageId: 'notice-id', duplicate: true, running: false })
  assert.equal(readFileSync(log, 'utf8'), before)
  await prompt(second, 'after restart')
  await wait(second)
  const requests = jsonLines(trace)
  assert.equal(requests.length, 3)
  for (const req of requests) {
    assert.ok(hasText(req, 'notice'))
    assert.equal(req.systemPrompt, agent.systemPrompt)
    assert.deepEqual(req.tools, ['inspect'])
    assert.deepEqual([req.providerId, req.modelId, req.reasoningEffort], ['secondary', 'small', 'low'])
  }
  await second.call('shutdown')
})

test('steer and running inject enter the next step, while queue and duplicate IDs stay distinct', { timeout: 15000 }, async t => {
  const { file, start, trace, log } = fixture(t)
  const gate = file('release')
  const rpc = await start([{ gate }, {}, {}])
  await prompt(rpc, 'first', { mode: 'steer', agent: { model: 'tool', tools: [] } })
  while (!existsSync(trace)) await delay(10, undefined, { signal: t.signal })
  for (const mode of ['queue', 'steer', 'inject']) {
    await prompt(rpc, mode, { mode, messageId: mode })
    assert.deepEqual(await prompt(rpc, 'retry', { messageId: mode }), { messageId: mode, duplicate: true, running: true })
  }
  writeFileSync(gate, '')
  await wait(rpc)
  const [first, next, queued] = jsonLines(trace)
  assert.equal(first.modelId, 'main')
  assert.ok(hasText(next, 'steer') && hasText(next, 'inject') && !hasText(next, 'queue'))
  assert.ok(hasText(queued, 'queue'))
  assert.deepEqual(jsonLines(log).filter(e => e.type === 'assistant/message').map(e => [e.data.turn, e.data.step]), [[1, 1], [1, 2], [2, 1]])
  await rpc.call('shutdown')
})

test('first prompt restores a daily-engine log and appends after its last sequence', { timeout: 10000 }, async t => {
  const { start, trace, log, file } = fixture(t)
  const rpc = await start([{}, {}], { ALCOVE_TOOL_MODEL: '{"provider":"secondary","model":"small"}' })
  await rpc.call('session/working-directory/set', { sessionId, path: file('.') })
  const time = '2026-12-01T00:00:00Z'
  const seed = [
    { type: 'session/agent', seq: 12, time, data: { ...agent, tools: [] } },
    { type: 'user/message', seq: 13, time, data: { id: 'seed', role: 'user', source, content: [{ type: 'text', text: 'imported notice' }] } }
  ].map(e => JSON.stringify(e)).join('\n') + '\n'
  mkdirSync(dirname(log), { recursive: true })
  writeFileSync(log, seed)
  assert.deepEqual(await prompt(rpc, 'retry', { messageId: 'seed' }), { messageId: 'seed', duplicate: true, running: false })
  assert.equal(readFileSync(log, 'utf8'), seed)
  await prompt(rpc, 'process imported notice')
  await wait(rpc)
  await prompt(rpc, 'switch role', { agent: { model: 'default', tools: ['read'] } })
  await wait(rpc)
  const [imported, changed] = jsonLines(trace)
  assert.ok(hasText(imported, 'imported notice'))
  assert.equal(imported.systemPrompt, agent.systemPrompt)
  assert.equal(imported.modelId, 'small')
  assert.deepEqual(imported.tools, [])
  assert.notEqual(changed.systemPrompt, agent.systemPrompt)
  assert.equal(changed.modelId, 'main')
  assert.deepEqual(changed.tools, ['read'])
  assert.ok(readFileSync(log, 'utf8').startsWith(seed))
  assert.equal(jsonLines(log)[2].seq, 14)
  await rpc.call('shutdown')
})
