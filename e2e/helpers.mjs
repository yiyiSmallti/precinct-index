import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export async function until (predicate, label = 'condition') {
  const end = Date.now() + 15_000
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await delay(10)
  }
}
export function suite (name) {
  const checks = []
  const traces = []
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `index-${name}-`))
  return {
    temp, traces,
    check (label, condition) {
      const line = `${condition ? 'PASS' : 'FAIL'}  ${label}`
      console.log(line)
      checks.push(line)
      assert.ok(condition, label)
    },
    finish (error) {
      if (error) { console.log(`FAIL  ${name}: ${error.message}`); process.exitCode = 1 }
      const report = path.join(root, 'e2e', 'report')
      fs.mkdirSync(report, { recursive: true })
      fs.writeFileSync(path.join(report, `${name}.json`), JSON.stringify({ checks, error: error?.stack, traces }, null, 2) + '\n')
      fs.rmSync(temp, { recursive: true, force: true })
    }
  }
}
export async function modelServer (handler) {
  const requests = []
  const errors = []
  const server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const body = JSON.parse(raw)
      requests.push(body)
      await handler(body, res, req)
    } catch (err) {
      errors.push(err.message)
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: err.message } }))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`, requests, errors,
    async close () { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)) }
  }
}
export function answer (res, text) { completion(res, { content: text }, 'stop') }
export function call (res, name, args, id = 'call-1') {
  completion(res, { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, 'tool_calls')
}
function completion (res, delta, finish) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'fake', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
  chunk({ role: 'assistant', ...delta }, null)
  chunk({}, finish)
  res.end('data: [DONE]\n\n')
}
export const textOf = (value) => typeof value === 'string' ? value : (value || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
export const userText = (body) => textOf(body.messages.find((m) => m.role === 'user')?.content)
export const toolResults = (body) => body.messages.filter((m) => m.role === 'tool')
export const event = (m, type, id) => m.method === 'session.event' && m.params.event.type === type && (!id || m.params.sessionId === id)

export async function runtime (s, model, env = {}, home = path.join(s.temp, `home-${s.traces.length}`)) {
  fs.mkdirSync(home, { recursive: true })
  const work = path.join(home, 'work')
  fs.mkdirSync(work, { recursive: true })
  const frames = []
  let stderr = ''
  const pending = new Map()
  let nextId = 0
  const child = spawn(process.execPath, [path.join(root, 'bin.js'), '--home', home], {
    cwd: work,
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: os.tmpdir(),
      ...(process.env.ALCOVE_RUNTIME_MODULES ? { ALCOVE_RUNTIME_MODULES: process.env.ALCOVE_RUNTIME_MODULES } : {}),
      ALCOVE_CUSTOM_BASE_URL: model.url, ALCOVE_CUSTOM_MODEL: 'parent-model', ALCOVE_CUSTOM_API: 'openai-completions', ALCOVE_CUSTOM_API_KEY: 'fake-model-key',
      ALCOVE_COMPACTION: '{"auto":false}', ...env
    },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let buffer = ''
  child.stdout.on('data', (data) => {
    buffer += data
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const frame = JSON.parse(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      frames.push(frame)
      if (pending.has(frame.id)) { pending.get(frame.id)(frame); pending.delete(frame.id) }
    }
  })
  child.stderr.on('data', (data) => { stderr += data })
  const trace = { frames }
  s.traces.push(trace)
  const rpc = async (method, params = {}) => {
    const id = ++nextId
    let timer
    try {
      const reply = await Promise.race([
        new Promise((resolve) => {
          pending.set(id, resolve)
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
        }),
        new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`RPC ${method} timed out: ${stderr}`)), 20_000) })
      ])
      if (reply.error) throw new Error(reply.error.message)
      return reply.result
    } finally { clearTimeout(timer); pending.delete(id) }
  }
  const rt = {
    frames, work, home, rpc, get stderr () { return stderr },
    async endInput () {
      const exited = once(child, 'exit')
      child.stdin.end()
      await exited
    },
    prompt: (sessionId, text) => rpc('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }] }),
    wait: (sessionId) => rpc('session/wait', { sessionId }),
    async close () {
      trace.stderr = stderr
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }
  try { await rpc('initialize', { cwd: work, provider: 'custom', model: 'parent-model' }) } catch (err) { await rt.close(); throw err }
  return rt
}

export async function host (s, onApproval = () => null, acknowledgeHello = true, onQuestion = () => null) {
  const socketPath = path.join(s.temp, 'host.sock')
  const frames = []
  const pending = new Map()
  let socket
  let id = 10000
  const send = (frame) => socket.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const server = net.createServer((connection) => {
    socket = connection
    let buffer = ''
    socket.on('data', (data) => {
      buffer += data
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buffer.slice(0, nl))
        buffer = buffer.slice(nl + 1)
        frames.push(msg)
        if (!msg.method) { pending.get(msg.id)?.(msg.result); pending.delete(msg.id); continue }
        if (msg.method === 'host.hello' && acknowledgeHello) send({ id: msg.id, result: {} })
        if (msg.method === 'approval.ask') {
          const outcome = onApproval(msg)
          if (outcome) send({ id: msg.id, result: { outcome } })
        }
        if (msg.method === 'questions.ask') {
          const answers = onQuestion(msg)
          if (answers) send({ id: msg.id, result: { answers } })
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(socketPath, resolve))
  return {
    frames, env: { ALCOVE_BRIDGE_HOST: socketPath, ALCOVE_BRIDGE_HOST_TOKEN: 'fake-host-token' },
    async cancel (sessionId) {
      await until(() => socket, 'bridge connection')
      const requestId = ++id
      const result = new Promise((resolve) => pending.set(requestId, resolve))
      send({ id: requestId, method: 'session.cancel', params: { sessionId } })
      return result
    },
    async close () { socket?.destroy(); await new Promise((resolve) => server.close(resolve)) }
  }
}
