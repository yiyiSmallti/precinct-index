import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const PROTOCOL = '2025-06-18'
const CONTROL_TIMEOUT = 10_000

function abortable (promise, signal) {
  if (!signal) return promise
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

class McpServer {
  constructor (key, config, version) {
    this.key = key
    this.config = config
    this.version = version
    this.pending = new Map()
    this.nextId = 0
    this.revision = 0
    this.listedRevision = -1
    this.tools = []
    this.tail = Promise.resolve()
  }

  log (error) {
    process.stderr.write(`[mcp:${this.key}] ${error?.message || error}\n`)
  }

  send (frame) {
    if (!this.closed && this.child?.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    }
  }

  request (method, params, { signal, timeout = 0 } = {}) {
    if (this.closed) return Promise.reject(new Error('MCP server disconnected'))
    signal?.throwIfAborted()
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      let timer
      const settle = (err, value) => {
        this.pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (err) reject(err)
        else resolve(value)
      }
      const abort = () => {
        this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'Session cancelled' } })
        settle(signal.reason)
      }
      this.pending.set(id, settle)
      signal?.addEventListener('abort', abort, { once: true })
      if (timeout) timer = setTimeout(() => settle(new Error(`MCP ${method} timed out`)), timeout)
      this.send({ id, method, params })
    })
  }

  async receive (msg) {
    if (!msg || msg.jsonrpc !== '2.0') return
    if (!msg.method) {
      this.pending.get(msg.id)?.(msg.error ? new Error(msg.error.message || 'MCP request failed') : null, msg.result)
    } else if (msg.method === 'notifications/tools/list_changed') {
      this.revision++
    } else if (msg.id !== undefined) {
      if (msg.method === 'ping') {
        this.send({ id: msg.id, result: {} })
        return
      }
      if (msg.method !== 'sampling/createMessage') {
        this.send({ id: msg.id, error: { code: -32601, message: 'Method not found' } })
        return
      }
      const active = this.active
      if (!active || active.signal.aborted) {
        this.send({ id: msg.id, error: { code: -32600, message: 'Sampling requires an in-flight tools/call' } })
        return
      }
      try {
        const result = await active.sample(msg.params, active.signal)
        active.signal.throwIfAborted()
        this.send({ id: msg.id, result })
      } catch (err) {
        this.send({ id: msg.id, error: { code: -32603, message: String(err?.message || err) } })
      }
    }
  }

  fail (error) {
    if (this.closed) return
    this.closed = true
    this.tools = []
    this.active?.controller.abort(error)
    for (const settle of [...this.pending.values()]) settle(error)
    this.log(error)
    void this.kill()
  }

  kill () {
    this.killing ??= this.killTree()
    return this.killing
  }

  async killTree () {
    const child = this.child
    if (!child?.pid) return
    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        killer.on('error', resolve)
        killer.on('close', resolve)
      })
    } else {
      // Detached group includes descendants even if the server itself already exited.
      try { process.kill(-child.pid, 'SIGKILL') } catch {
        try { child.kill('SIGKILL') } catch {}
      }
    }
  }

  start () {
    this.starting ??= (async () => {
      try {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.endsWith('_API_KEY') && !key.startsWith('ALCOVE_CUSTOM_') && key !== 'ALCOVE_MCP_CONFIG'))
        this.child = spawn(this.config.command, this.config.args || [], {
          cwd: this.config.cwd,
          env: { ...env, ...this.config.env },
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe']
        })
        this.child.on('error', (err) => this.fail(err))
        this.child.on('exit', () => this.fail(new Error('MCP server exited')))
        this.child.stdin.on('error', (err) => this.fail(err))
        this.child.stdout.on('end', () => this.fail(new Error('MCP stdout closed')))
        this.child.stderr.on('data', (data) => process.stderr.write(`[mcp:${this.key}] ${data}`))
        const lines = createInterface({ input: this.child.stdout })
        lines.on('line', (line) => {
          try { void this.receive(JSON.parse(line)).catch((err) => this.fail(err)) } catch { this.fail(new Error('Invalid MCP JSON')) }
        })
        const init = await this.request('initialize', {
          protocolVersion: PROTOCOL, capabilities: { sampling: {} }, clientInfo: { name: 'precinct-index', version: this.version }
        }, { timeout: CONTROL_TIMEOUT })
        if (init?.protocolVersion !== PROTOCOL) throw new Error('Unsupported MCP protocol version')
        this.send({ method: 'notifications/initialized', params: {} })
        await this.refresh()
      } catch (err) { this.fail(err) }
    })()
    return this.starting
  }

  async refresh () {
    if (this.closed) return
    // Share a refresh, but preserve invalidations that arrive while it is in flight.
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      while (!this.closed && this.listedRevision !== this.revision) {
        const revision = this.revision
        const tools = []
        const cursors = new Set()
        let cursor
        do {
          const page = await this.request('tools/list', cursor === undefined ? {} : { cursor }, { timeout: CONTROL_TIMEOUT })
          if (!Array.isArray(page?.tools)) throw new Error('Invalid MCP tools/list result')
          tools.push(...page.tools)
          cursor = page.nextCursor
          if (cursor !== undefined) {
            if (typeof cursor !== 'string' || cursors.has(cursor)) throw new Error('Invalid MCP tools/list cursor')
            cursors.add(cursor)
          }
        } while (cursor !== undefined)
        this.tools = tools
        this.listedRevision = revision
      }
    })().catch((err) => this.fail(err)).finally(() => { this.refreshing = undefined })
    return this.refreshing
  }

  async call (name, args, ctx, sample) {
    // MCP sampling has no parent request id. Serialize calls per server so a
    // reverse request can only use the session that owns that server's call.
    const previous = this.tail
    let release
    this.tail = new Promise((resolve) => { release = resolve })
    try {
      await abortable(previous, ctx.signal)
      ctx.signal.throwIfAborted()
      const controller = new AbortController()
      const abort = () => controller.abort(ctx.signal.reason)
      ctx.signal.addEventListener('abort', abort, { once: true })
      this.active = { sample, controller, signal: controller.signal }
      try {
        const result = await this.request('tools/call', { name, arguments: args }, { signal: controller.signal })
        const content = result?.content || []
        return {
          text: content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
          images: content.filter((b) => b.type === 'image').map(({ data, mimeType }) => ({ type: 'image', data, mimeType })),
          isError: result?.isError === true
        }
      } finally {
        this.active = undefined
        controller.abort(new Error('MCP tool call ended'))
        ctx.signal.removeEventListener('abort', abort)
      }
    } finally {
      // A cancelled waiter must not let subsequent calls overtake the owner.
      previous.then(release, release)
    }
  }

  async close () {
    if (!this.closed) {
      this.closed = true
      this.active?.controller.abort(new Error('MCP shutdown'))
      for (const settle of [...this.pending.values()]) settle(new Error('MCP shutdown'))
    }
    await this.kill()
  }
}

export function createMcp ({ version }) {
  const file = process.env.ALCOVE_MCP_CONFIG
  delete process.env.ALCOVE_MCP_CONFIG
  let servers = []
  if (file) {
    try {
      const config = JSON.parse(readFileSync(file, 'utf8'))
      if (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) throw new Error('Expected mcpServers map')
      servers = Object.entries(config.mcpServers).map(([key, value]) => new McpServer(key, value, version))
    } catch (err) { process.stderr.write(`[mcp] Cannot read configuration: ${err.code || 'invalid JSON or mcpServers map'}\n`) }
  }
  let closed = false
  return {
    async tools (reserved, sample, signal) {
      if (closed) return []
      await abortable(Promise.all(servers.map(async (server) => { await server.start(); await server.refresh() })), signal)
      signal?.throwIfAborted()
      const used = new Set(reserved)
      const entries = servers.flatMap((server) => server.tools
        .filter((tool) => typeof tool.name === 'string' && (process.env.ALCOVE_READ_ONLY !== '1' || tool.annotations?.readOnlyHint === true))
        .map((tool) => ({ server, tool })))
      // Reserve original names before aliases, so a prefix cannot steal another
      // server's original tool name. Truncated aliases also remain unique.
      for (const entry of entries) {
        if (!used.has(entry.tool.name)) { entry.name = entry.tool.name; used.add(entry.name) }
      }
      return entries.map(({ server, tool, name }) => {
        if (!name) {
          const base = `${server.key}__${tool.name}`.slice(0, 64)
          name = base
          let n = 2
          while (used.has(name)) {
            const suffix = `_${n++}`
            name = base.slice(0, 64 - suffix.length) + suffix
          }
          used.add(name)
        }
        return { name, description: tool.description || '', parameters: tool.inputSchema, execute: (args, ctx) => server.call(tool.name, args, ctx, sample) }
      })
    },
    async close () { closed = true; await Promise.allSettled(servers.map((server) => server.close())) }
  }
}
