import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { indexProcess, tempHome } from './harness.mjs'

const sessionId = 'conversation'

async function prompt ({ call, events }, text) {
  await call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] })
  await call('session/wait', { sessionId })
  assert.equal(events.at(-1)?.data.reason?.kind, 'completed')
  return events
}

test('unknown session returns a JSON-RPC error and the process accepts the first turn', { timeout: 10000 }, async (t) => {
  const rpc = indexProcess(t, tempHome(t))
  await rpc.call('initialize')
  await assert.rejects(rpc.call('session/resume', { sessionId }), { code: -32004 })
  await prompt(rpc, 'first turn')
  await rpc.call('shutdown')
})

test('live chunks share the final turn and step, with durable integer sequence numbers across restart', { timeout: 10000 }, async (t) => {
  const home = tempHome(t)
  const first = indexProcess(t, home)
  await first.call('initialize')
  const before = await prompt(first, 'first turn')
  const live = before.filter(event => event.type === 'assistant/live-chunk')
  const final = before.find(event => event.type === 'assistant/message')
  assert.equal(live.length, 2)
  assert.ok(live[0].seq < live[1].seq)
  for (const { seq, data } of live) {
    assert.equal(Math.ceil(seq), final.seq)
    assert.ok(seq < final.seq)
    assert.equal(data.turn, final.data.turn)
    assert.equal(data.step, final.data.step)
  }
  assert.deepEqual(final.data.message.content, [{ type: 'text', text: 'fixture reply' }])
  const log = new URL(`sessions/${sessionId}/events.jsonl`, home)
  const durable = before.filter(event => event.type !== 'assistant/live-chunk')
  assert.deepEqual(durable.map(event => event.seq), durable.map((_, index) => index + 1))
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)), durable)
  await first.call('shutdown')

  const resumed = indexProcess(t, home)
  await resumed.call('initialize')
  assert.equal(await resumed.call('session/resume', { sessionId }), null)
  assert.deepEqual(resumed.events, [])
  const after = await prompt(resumed, 'second turn')
  assert.equal(after[0].type, 'user/message')
  assert.equal(after[0].seq, before.at(-1).seq + 1)
  assert.equal(after.some(event => event.type === 'session/title'), false)
  const nextFinal = after.find(event => event.type === 'assistant/message')
  assert.equal(nextFinal.data.turn, final.data.turn + 1)
  assert.deepEqual(nextFinal.data.message.content, [{ type: 'text', text: 'first turn | fixture reply | second turn' }])
  await resumed.call('shutdown')
})
