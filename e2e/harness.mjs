import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

export function tempHome (t) {
  const home = mkdtempSync(join(tmpdir(), 'index-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return pathToFileURL(home + sep)
}

export function indexProcess (t, home, env = {}) {
  const child = spawn(process.execPath, [
    '--import', new URL('./model-fixture.mjs', import.meta.url).href,
    fileURLToPath(new URL('../bin.js', import.meta.url)), '--home', fileURLToPath(home)
  ], {
    cwd: home,
    env: { SystemRoot: process.env.SystemRoot, HOME: fileURLToPath(home), ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
    signal: t.signal
  })
  child.stdin.on('error', () => {})
  const exited = once(child, 'close')
  t.after(async () => {
    child.kill()
    await exited
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const events = []
  let id = 0
  async function call (method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }) + '\n')
    for (;;) {
      const { value, done } = await lines.next()
      if (done) throw new Error(`Index closed before responding to ${method}`)
      const message = JSON.parse(value)
      if (message.method === 'session.event') events.push(message.params.event)
      if (message.id !== id) continue
      if (message.error) throw Object.assign(new Error(message.error.message), message.error)
      if (method === 'shutdown') {
        const [code] = await exited
        assert.equal(code, 0)
      }
      return message.result
    }
  }
  return { call, events, child, exited }
}
