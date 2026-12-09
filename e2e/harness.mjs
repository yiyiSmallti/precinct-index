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
  // Calls may overlap (two written before either answers): each takes its own
  // response; one read on behalf of another call waits in `answered`.
  const answered = new Map()
  let reading = Promise.resolve()
  async function call (method, params) {
    const my = ++id
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id: my }) + '\n')
    return answer(method, my)
  }
  // batch writes several requests in one write (they reach Index together).
  function batch (requests) {
    const ids = requests.map(() => ++id)
    child.stdin.write(requests.map(([method, params], i) => JSON.stringify({ jsonrpc: '2.0', method, params, id: ids[i] }) + '\n').join(''))
    return Promise.all(requests.map(([method], i) => answer(method, ids[i])))
  }
  async function answer (method, my) {
    for (;;) {
      let message = answered.get(my)
      if (!message) {
        const turn = reading.then(() => answered.has(my) ? null : lines.next())
        reading = turn.catch(() => {})
        const next = await turn
        if (!next) continue
        if (next.done) throw new Error(`Index closed before responding to ${method}`)
        message = JSON.parse(next.value)
        if (message.method === 'session.event') events.push(message.params.event)
        if (message.id === undefined) continue
        if (message.id !== my) { answered.set(message.id, message); continue }
      }
      answered.delete(my)
      if (message.error) throw Object.assign(new Error(message.error.message), message.error)
      if (method === 'shutdown') {
        const [code] = await exited
        assert.equal(code, 0)
      }
      return message.result
    }
  }
  return { call, batch, events, child, exited }
}
