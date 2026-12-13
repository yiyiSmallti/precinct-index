import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const log = (entry) => appendFileSync(process.env.MCP_TRACE, JSON.stringify({ server: process.env.MCP_LABEL || 'fixture', ...entry }) + '\n')
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const reply = (id, result) => send({ id, result })
const text = (value) => ({ content: [{ type: 'text', text: value }] })
const pending = new Map()
const cancels = new Map()
let changed = false
let invalidated = false
let nextId = 1000
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
log({ kind: 'start', pid: process.pid, descendant: descendant.pid, cwd: process.cwd(), env: {
  inherited: process.env.MCP_INHERITED, configured: process.env.MCP_CONFIGURED,
  host: process.env.ALCOVE_PLUGIN_HOST, tokenPresent: process.env.ALCOVE_PLUGIN_HOST_TOKEN === 'fixture-host-token',
  workspace: process.env.ALCOVE_WORKSPACE_ID, readOnly: process.env.ALCOVE_READ_ONLY,
  credentialKeys: Object.keys(process.env).filter((k) => k.endsWith('_API_KEY') || k.startsWith('ALCOVE_CUSTOM_')),
  configPresent: 'ALCOVE_MCP_CONFIG' in process.env
} })
function request (method, params) {
  const id = ++nextId
  const result = new Promise((resolve) => pending.set(id, resolve))
  send({ id, method, params })
  return result
}
const sampling = (label) => request('sampling/createMessage', {
  maxTokens: 73,
  systemPrompt: 'sampling system prompt',
  messages: [
    { role: 'user', content: { type: 'text', text: 'sampling input ' + label } },
    { role: 'assistant', content: { type: 'text', text: 'sampling prior assistant' } },
    { role: 'user', content: { type: 'text', text: 'sampling final user' } }
  ],
  modelPreferences: { hints: [{ name: 'must-not-be-used' }] }
})
const schema = { type: 'object', properties: { value: { type: 'string', description: 'Echo value' } }, required: ['value'] }
function tools () {
  const names = ['inspect', 'mutate', 'unannotated', 'sample', 'image', 'change', 'slow', 'sampleSlow', 'lateSample', 'read', 'fail', 'envcheck', 'x'.repeat(64), 'x'.repeat(63) + 'y', ...(changed ? ['added'] : ['removed']),
    ...(process.env.MCP_EXTRA_TOOLS ? process.env.MCP_EXTRA_TOOLS.split(',') : [])]
  return names.map((name) => ({ name, description: `MCP fixture ${name}`, inputSchema: schema, ...(name === 'unannotated' ? {} : { annotations: { readOnlyHint: name !== 'mutate' } }) }))
}
createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line)
  log({ kind: 'frame', frame: msg })
  if (!msg.method) { pending.get(msg.id)?.(msg); pending.delete(msg.id); return }
  if (msg.method === 'initialize') {
    if (process.argv.includes('--crash')) process.exit(3)
    if (process.argv.includes('--hang')) return
    reply(msg.id, { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true }, experimental: process.env.MCP_LABEL === 'alpha' ? { 'alcove/turnEnded': {} } : {} }, serverInfo: { name: 'fixture', version: '1' } })
  } else if (msg.method === 'notifications/initialized') {
    const result = await sampling('unsolicited')
    log({ kind: 'unsolicited', response: result })
  } else if (msg.method === 'notifications/cancelled') {
    cancels.get(msg.params.requestId)?.()
  } else if (msg.method === 'tools/list') {
    if (changed && process.argv.includes('--list-error')) {
      setTimeout(() => send({ id: msg.id, error: { code: -32603, message: 'fixture list failure' } }), 200)
      return
    }
    // The first page is deliberately short; invalidate during a later refresh.
    if (changed && !invalidated) {
      invalidated = true
      send({ method: 'notifications/tools/list_changed' })
    }
    reply(msg.id, msg.params.cursor === 'page-2' ? { tools: tools().slice(2) } : { tools: [null, 7, ...tools().slice(0, 2)], nextCursor: 'page-2' })
  } else if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params
    if (name === 'slow') return
    if (name === 'lateSample') {
      // Keep working after cancellation, then ask for sampling as a slow server would.
      await new Promise((resolve) => cancels.set(msg.id, resolve))
      await new Promise((resolve) => setTimeout(resolve, 300))
      const response = await sampling('late')
      log({ kind: 'late-sampling', response })
      reply(msg.id, text(JSON.stringify(response)))
      return
    }
    if (args.value === 'crash-call') process.exit(4)
    if (name === 'sample' || name === 'sampleSlow') {
      const response = await sampling(name === 'sampleSlow' ? 'slow' : args.value)
      reply(msg.id, text(JSON.stringify(response)))
    } else if (name === 'change') {
      changed = true
      send({ method: 'notifications/tools/list_changed' })
      reply(msg.id, text('changed'))
    } else if (name === 'image') {
      reply(msg.id, { content: [{ type: 'text', text: 'pixel' }, { type: 'image', data: png, mimeType: 'image/png' }] })
    } else if (name === 'fail') reply(msg.id, { ...text('fixture tool failure'), isError: true })
    else reply(msg.id, { content: [{ type: 'text', text: name }, { type: 'text', text: args.value }] })
  }
})
