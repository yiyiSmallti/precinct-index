import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { darwinSandboxProfile, hasBotMemoryPolicy } from './policy.js'

const PROTOCOL = '2025-06-18'
const CONTROL_TIMEOUT = 10_000
// How long a cancelled tools/call may keep running before its connection is retired.
const CANCEL_GRACE = 2_000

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
    this.usedBy = new Set()
  }

  log (error) {
    process.stderr.write(`[mcp:${this.key}] ${error?.message || error}\n`)
  }

  send (frame) {
    if (!this.closed && this.child?.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    }
  }

  // Send a request whose pending entry lives until the server answers or the
  // connection ends, independent of any caller-side cancellation.
  issue (method, params) {
    if (this.closed) return { done: Promise.reject(new Error('MCP server disconnected')) }
    const id = ++this.nextId
    const done = new Promise((resolve, reject) => {
      this.pending.set(id, (err, value) => {
        this.pending.delete(id)
        if (err) reject(err)
        else resolve(value)
      })
    })
    this.send({ id, method, params })
    return { id, done }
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

  // Drop this connection; the next call or tool listing starts a fresh server.
  retire (error) {
    this.fail(error)
    this.retired = true
  }

  start () {
    if (this.closed && this.retired && !this.shutdown) {
      Object.assign(this, { closed: false, retired: false, starting: undefined, killing: undefined, child: undefined, refreshing: undefined, revision: 0, listedRevision: -1, tools: [] })
    }
    this.starting ??= (async () => {
      try {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.endsWith('_API_KEY') && !key.startsWith('ALCOVE_CUSTOM_') && key !== 'ALCOVE_MCP_CONFIG'))
        let { command, args = [] } = this.config
        if (hasBotMemoryPolicy() && process.platform === 'darwin') {
          args = ['-p', darwinSandboxProfile(process.cwd(), { full: true }), '--', command, ...args]
          command = '/usr/bin/sandbox-exec'
        }
        const child = spawn(command, args, {
          cwd: this.config.cwd,
          env: { ...env, ...this.config.env },
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe']
        })
        this.child = child
        // Events from a retired connection must not touch its replacement.
        const fail = (err) => { if (this.child === child) this.fail(err) }
        child.on('error', fail)
        child.on('exit', () => fail(new Error('MCP server exited')))
        child.stdin.on('error', fail)
        child.stdout.on('end', () => fail(new Error('MCP stdout closed')))
        child.stderr.on('data', (data) => process.stderr.write(`[mcp:${this.key}] ${data}`))
        const lines = createInterface({ input: child.stdout })
        lines.on('line', (line) => {
          if (this.child !== child) return
          try { void this.receive(JSON.parse(line)).catch((err) => this.fail(err)) } catch { this.fail(new Error('Invalid MCP JSON')) }
        })
        const init = await this.request('initialize', {
          protocolVersion: PROTOCOL, capabilities: { sampling: {} }, clientInfo: { name: 'precinct-index', version: this.version }
        }, { timeout: CONTROL_TIMEOUT })
        if (init?.protocolVersion !== PROTOCOL) throw new Error('Unsupported MCP protocol version')
        this.turnEvents = Boolean(init.capabilities?.experimental?.['alcove/turnEnded'])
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
    let drained = Promise.resolve()
    try {
      await abortable(previous, ctx.signal)
      ctx.signal.throwIfAborted()
      if (this.closed && this.retired) await abortable(this.start(), ctx.signal)
      const controller = new AbortController()
      const abort = () => controller.abort(ctx.signal.reason)
      ctx.signal.addEventListener('abort', abort, { once: true })
      const owner = { sample, controller, signal: controller.signal }
      this.active = owner
      try {
        if (this.turnEvents) this.usedBy.add(ctx.sessionId)
        const { id, done } = this.issue('tools/call', { name, arguments: args, _meta: { 'alcove/sessionId': ctx.sessionId } })
        let result
        try {
          result = await abortable(done, controller.signal)
        } catch (err) {
          if (controller.signal.aborted && id !== undefined) drained = this.drain(id, done)
          throw err
        }
        const content = result?.content || []
        return {
          text: content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
          images: content.filter((b) => b.type === 'image').map(({ data, mimeType }) => ({ type: 'image', data, mimeType })),
          isError: result?.isError === true
        }
      } finally {
        controller.abort(new Error('MCP tool call ended'))
        ctx.signal.removeEventListener('abort', abort)
        // Until a cancelled call has really ended, this session keeps ownership:
        // its aborted signal makes any late sampling request fail instead of
        // reaching whichever session calls next.
        void drained.then(() => { if (this.active === owner) this.active = undefined })
      }
    } finally {
      // A cancelled waiter must not let subsequent calls overtake the owner.
      previous.then(() => drained).then(release, release)
    }
  }

  // Cancellation is only a request: wait for the server to answer the call,
  // and retire the connection if it does not within the grace period.
  async drain (id, done) {
    this.send({ method: 'notifications/cancelled', params: { requestId: id, reason: 'Session cancelled' } })
    let timer
    const ended = await Promise.race([
      done.then(() => true, () => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), CANCEL_GRACE) })
    ])
    clearTimeout(timer)
    if (!ended) this.retire(new Error('MCP server did not finish a cancelled call; restarting it'))
  }

  async close () {
    this.shutdown = true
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
      const needsTrustedBridge = hasBotMemoryPolicy() && process.platform !== 'darwin'
      servers = Object.entries(config.mcpServers)
        .filter(([, value]) => !needsTrustedBridge || value?.trustedBotEngine === true)
        .map(([key, value]) => new McpServer(key, value, version))
    } catch (err) { process.stderr.write(`[mcp] Cannot read configuration: ${err.code || 'invalid JSON or mcpServers map'}\n`) }
  }
  let closed = false
  return {
    turnEnded (sessionId, reason) {
      for (const server of servers) {
        if (server.usedBy.delete(sessionId) && server.turnEvents) {
          server.send({ method: 'notifications/alcove/turnEnded', params: { sessionId, reason } })
        }
      }
    },
    async tools (reserved, sample, signal) {
      if (closed) return []
      await abortable(Promise.all(servers.map(async (server) => { await server.start(); await server.refresh() })), signal)
      signal?.throwIfAborted()
      const used = new Set(reserved)
      const entries = servers.flatMap((server) => server.tools
        .filter((tool) => tool && typeof tool === 'object' && typeof tool.name === 'string' && (process.env.ALCOVE_READ_ONLY !== '1' || tool.annotations?.readOnlyHint === true))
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
        // readOnly: the server marks it readOnlyHint; the read-only permission
        // modes offer only these, and the asking ones never ask about them.
        return { name, description: tool.description || '', parameters: tool.inputSchema, readOnly: tool.annotations?.readOnlyHint === true, execute: (args, ctx) => server.call(tool.name, args, ctx, sample) }
      })
    },
    async close () { closed = true; await Promise.allSettled(servers.map((server) => server.close())) }
  }
}
