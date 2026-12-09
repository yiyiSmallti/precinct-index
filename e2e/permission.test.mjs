// ADR 0018: the task's tier (ALCOVE_PERMISSION) on Index's own tools. Failure modes: ask lets a write or command inside
// the workspace run without asking; a refused ask still writes; full asks anything or keeps the command in the sandbox;
// workspace (the default) changes what it asked before.
import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBuiltinTools } from '../lib/tools.js'
import { tempHome } from './harness.mjs'

function withTier (t, tier) {
  const original = process.env.ALCOVE_PERMISSION
  if (tier) process.env.ALCOVE_PERMISSION = tier
  else delete process.env.ALCOVE_PERMISSION
  t.after(() => {
    if (original === undefined) delete process.env.ALCOVE_PERMISSION
    else process.env.ALCOVE_PERMISSION = original
  })
}

function fixture (t, outcome) {
  const home = tempHome(t)
  writeFileSync(new URL('note.txt', home), 'original')
  const asked = []
  const bridge = { live () {}, approve: async (req) => { asked.push(req.toolName); return outcome } }
  const tools = createBuiltinTools({ getCwd: () => fileURLToPath(home), bridge })
  const run = (name, args) => tools.find(tool => tool.name === name).execute(args, { sessionId: 's', callId: 'c' })
  return { home, asked, run, note: () => readFileSync(new URL('note.txt', home), 'utf8') }
}

test('ask: every write, edit and command inside the workspace is asked about; a refusal changes nothing', async (t) => {
  withTier(t, 'ask')
  const f = fixture(t, 'rejected')
  await assert.rejects(f.run('write', { file_path: 'note.txt', content: 'x' }), /Permission denied/)
  await assert.rejects(f.run('edit', { file_path: 'note.txt', old_string: 'original', new_string: 'x' }), /Permission denied/)
  await assert.rejects(f.run('bash', { command: 'echo hi' }), /Permission denied/)
  assert.deepEqual(f.asked, ['write', 'edit', 'bash'])
  assert.equal(f.note(), 'original')
})

test('workspace (the default): inside the workspace nothing is asked', async (t) => {
  withTier(t, '')
  const f = fixture(t, 'rejected')
  await f.run('write', { file_path: 'note.txt', content: 'changed' })
  assert.deepEqual(f.asked, [])
  assert.equal(f.note(), 'changed')
})

test('full: nothing is asked, also for what the workspace tier asks about', async (t) => {
  withTier(t, 'full')
  const f = fixture(t, 'rejected')
  const outside = fileURLToPath(new URL('../outside-' + process.pid + '.txt', f.home))
  t.after(() => rmSync(outside, { force: true }))
  await f.run('write', { file_path: outside, content: 'x' })
  await f.run('bash', { command: 'echo hi', sandbox_permissions: 'danger-full-access', justification: 'test' })
  assert.deepEqual(f.asked, [])
})
