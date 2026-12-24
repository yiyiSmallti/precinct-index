import assert from 'node:assert/strict'
import test from 'node:test'
import { createBuiltinTools } from '../lib/tools.js'

test('host-sandboxed shell retains approval and read-only boundaries', async (t) => {
  if (process.platform === 'win32') return t.skip('no host task sandbox')
  let approvals = 0
  const bridge = { approve: async () => { approvals++; return 'rejected' }, live () {} }
  const bash = createBuiltinTools({ getCwd: process.cwd, bridge, isolatedTask: true }).find(tool => tool.name === 'bash')
  await assert.rejects(bash.execute({ command: 'echo no' }, { mode: 'plan' }), /只读/)
  await assert.rejects(bash.execute({ command: 'echo no' }, { mode: 'ask' }))
  assert.equal(approvals, 1)
  process.env.ISOLATION_TEST_SECRET = 'private'
  try {
    const result = await bash.execute({ command: 'echo "${ISOLATION_TEST_SECRET:-clean}"' }, { mode: 'workspace' })
    assert.match(JSON.stringify(result), /clean/)
  } finally {
    delete process.env.ISOLATION_TEST_SECRET
  }
})
