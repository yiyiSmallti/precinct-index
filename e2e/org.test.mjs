import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBuiltinTools } from '../lib/tools.js'
import { indexProcess, tempHome } from './harness.mjs'

const orgEnv = {
  PRECINCT_GATEWAY_URL: 'http://127.0.0.1:9',
  PRECINCT_READ_ONLY: '1',
  PRECINCT_CREDENTIALS_FILE: 'fixture-credentials.json',
  DSH_PERMISSION_MODE: 'read-only',
  PRECINCT_WORKSPACE_OWNER: '@precinct/cloister',
  ALCOVE_CUSTOM_BASE_URL: 'http://127.0.0.1:9/v1',
  ALCOVE_CUSTOM_MODEL: 'auto'
}

test('organization variables allow Index startup', { timeout: 10000 }, async (t) => {
  const home = tempHome(t)
  const { call } = indexProcess(t, home, orgEnv)
  const { serverInfo } = await call('initialize', { cwd: fileURLToPath(home), provider: 'custom', model: 'auto' })
  assert.equal(serverInfo.name, 'precinct-index')
  await call('shutdown')
})

test('an explicit organization block returns its reason', { timeout: 10000 }, async (t) => {
  const reason = '租约被收回'
  const { call } = indexProcess(t, tempHome(t), { ...orgEnv, PRECINCT_ORG_BLOCKED: reason })
  await assert.rejects(call('initialize'), { code: -32030, message: `Index runtime is blocked in this workspace: ${reason}` })
  await call('shutdown')
})

test('read-only workspaces reject mutations and shell calls', async (t) => {
  const home = tempHome(t)
  const file = new URL('note.txt', home)
  writeFileSync(file, 'original')
  const original = process.env.ALCOVE_READ_ONLY
  process.env.ALCOVE_READ_ONLY = '1'
  t.after(() => {
    if (original === undefined) delete process.env.ALCOVE_READ_ONLY
    else process.env.ALCOVE_READ_ONLY = original
  })
  const tools = createBuiltinTools({ getCwd: () => fileURLToPath(home), bridge: { live () {} } })
  for (const [name, args] of [
    ['write', { file_path: 'note.txt', content: 'replacement' }],
    ['edit', { file_path: 'note.txt', old_string: 'original', new_string: 'replacement' }],
    ['bash', { command: 'echo hello' }]
  ]) {
    const tool = tools.find(tool => tool.name === name)
    await assert.rejects(tool.execute(args, {}), /只读/, name)
  }
  assert.equal(readFileSync(file, 'utf8'), 'original')
})

test('empty write preserves the existing file', async (t) => {
  const home = tempHome(t)
  const file = new URL('note.txt', home)
  writeFileSync(file, 'original')
  const tools = createBuiltinTools({ getCwd: () => fileURLToPath(home) })
  const write = tools.find(tool => tool.name === 'write')
  await assert.rejects(write.execute({ file_path: 'note.txt', content: '' }, {}), /empty content/i)
  assert.equal(readFileSync(file, 'utf8'), 'original')
})
