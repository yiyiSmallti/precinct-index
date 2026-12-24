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

test('render_html is isolated-only and honors file permissions and cancellation', async () => {
  const args = { page: 'demo/index.html', output: 'shots/menu.png', width: 1280, height: 720, steps: [{ action: 'click_text', value: '菜单' }] }
  const signal = new AbortController().signal
  let calls = 0
  const bridge = {
    approve: async () => 'rejected',
    async renderHtml (options, abort) {
      assert.deepEqual(options, args)
      assert.equal(abort, signal)
      calls++
      return { output: options.output }
    }
  }
  const find = isolatedTask => createBuiltinTools({ getCwd: process.cwd, bridge, isolatedTask }).find(t => t.name === 'render_html')
  assert.equal(find(false), undefined)
  const tool = find(true)
  for (const mode of ['read-only', 'plan', 'ask']) await assert.rejects(tool.execute(args, { mode }))
  await assert.rejects(tool.execute({ ...args, page: '../other/a.html' }, { mode: 'workspace' }))
  await assert.rejects(tool.execute({ ...args, output: '/tmp/other.png' }, { mode: 'full' }))
  assert.equal(calls, 0)
  assert.equal(JSON.parse(await tool.execute(args, { mode: 'workspace', signal })).output, args.output)
  assert.equal(calls, 1)
})
