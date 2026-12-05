import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createBridge } from './bridge.js'
import { createOriel } from './oriel.js'
import { buildSystemPrompt, createRuntimeContextReader, loadSoulOnce, skillInvocations, userContent } from './context.js'
import { createBuiltinTools } from './tools.js'
import { createLlmRegistry } from './llm.js'
import { createWebTools } from './web.js'
import { createMcp } from './mcp.js'

const ORG_BLOCK_ENVS = [
  'PRECINCT_GATEWAY_URL',
  'PRECINCT_READ_ONLY',
  'PRECINCT_CREDENTIALS_FILE',
  'PRECINCT_ORG_BLOCKED',
  'DSH_PERMISSION_MODE'
]

const CONTINUE_TEXT = 'Your previous response hit the output length limit before it finished, so nothing in it was carried out. Continue the task from where things stand without repeating earlier text.'

function safeSessionName (id) {
  return id.replace(/[^A-Za-z0-9._-]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()}`).slice(0, 140)
}

function invalidParams (message) {
  return Object.assign(new Error(message), { code: -32602 })
}

function readModelRoute (key) {
  if (!process.env[key]) return undefined
  let route
  try { route = JSON.parse(process.env[key]) } catch {}
  if (!route || typeof route.provider !== 'string' || !route.provider || typeof route.model !== 'string' || !route.model ||
      (route.reasoningEffort !== undefined && typeof route.reasoningEffort !== 'string')) {
    throw invalidParams(`${key} must be {provider, model, reasoningEffort?}`)
  }
  return route
}

function validateAgent (agent) {
  if (!agent || typeof agent !== 'object' || Array.isArray(agent) ||
      (agent.systemPrompt !== undefined && typeof agent.systemPrompt !== 'string') ||
      (agent.tools !== undefined && !(Array.isArray(agent.tools) && agent.tools.every(name => typeof name === 'string'))) ||
      (agent.model !== undefined && !['default', 'tool'].includes(agent.model))) {
    throw invalidParams('Invalid session agent')
  }
}

function checkOrgBlocked () {
  // Attached workspaces are fine since ADR 0008 决定 8: only an explicit
  // block refuses startup; read-only is enforced per tool.
  const why = process.env.PRECINCT_ORG_BLOCKED
  if (why) {
    throw Object.assign(new Error(`Index runtime is blocked in this workspace: ${why}`), { code: -32030 })
  }
}

export function startIndexServer ({ homeDir, version }) {
  const mcp = createMcp({ version })
  let webTools = []
  let webError
  // Consume the key before anything can spawn, but report bad configuration
  // through initialize so the host receives a useful RPC error.
  try { webTools = createWebTools() } catch (err) { webError = err }
  const soul = loadSoulOnce()
  const oriel = createOriel()
  const readRuntimeContext = createRuntimeContextReader()
  const sessions = new Map()

  let defaultCwd = process.cwd()
  let defaultProvider = 'deepseek-official'
  let defaultModel = 'deepseek-v4-flash'
  let defaultEffort = ''
  let llmPromise
  let toolRoute
  let subagentRoute

  const ensureLlm = () => {
    llmPromise ??= createLlmRegistry()
    return llmPromise
  }

  function sendNotification (method, params) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }

  function sendResponse (id, result) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }

  function sendError (id, code, message) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
  }

  const bridge = createBridge({
    onCancel: async (sessionId) => {
      const s = sessions.get(sessionId)
      if (!s || (!s.running && s.queue.length === 0)) return false
      cancelSession(s)
      return true
    }
  })

  function cancelSession (s) {
    s.queue.length = 0
    s.steering.length = 0
    s.abortController?.abort()
    for (const child of s.children) cancelSession(child)
  }

  function sessionLogPath (sessionId) {
    return path.join(homeDir, 'sessions', safeSessionName(sessionId), 'events.jsonl')
  }

  function getOrCreateSession (sessionId, mustExist = false) {
    let s = sessions.get(sessionId)
    if (s) return s
    const logFile = sessionLogPath(sessionId)
    if (mustExist && !existsSync(logFile)) return undefined
    s = {
      id: sessionId,
      cwd: defaultCwd,
      seq: 0,
      turn: 0,
      titled: false,
      running: false,
      queue: [],
      steering: [],
      messageIds: new Set(),
      waiters: [],
      abortController: null,
      messages: [],
      defaultRoute: { provider: defaultProvider, model: defaultModel, reasoningEffort: defaultEffort },
      children: new Set(),
      lastContextTokens: 0,
      logFile
    }
    s.route = s.defaultRoute

    sessions.set(sessionId, s)
    return s
  }

  // The engine may seed the log after setting cwd or resuming, up to the first prompt.
  function loadHistory (s) {
    if (s.historyLoaded) return
    if (existsSync(s.logFile)) restoreFromLog(s)
    s.historyLoaded = true
  }

  function restoreFromLog (s) {
    const raw = readFileSync(s.logFile, 'utf8')
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (typeof ev.seq === 'number' && Number.isInteger(ev.seq) && ev.seq > s.seq) {
        s.seq = ev.seq
      }
      if (ev.type === 'session/title' && ev.data?.title) s.titled = true
      if (ev.type === 'session/agent') applyAgent(s, ev.data)
      if (ev.type === 'user/message' && ev.data?.id) s.messageIds.add(ev.data.id)
      if (ev.type === 'user/message' && ['user', 'plugin'].includes(ev.data?.source?.kind)) {
        const text = (ev.data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
        // Replay the skills as expanded at the time: the directory and skill files may have changed since.
        const skills = Array.isArray(ev.data.skills) ? ev.data.skills.filter((t) => typeof t === 'string') : []
        s.messages.push({ role: 'user', content: userContent(text, skills), timestamp: Date.now() })
      } else if (ev.type === 'assistant/message' && ev.data?.message) {
        s.turn = Math.max(s.turn, Number(ev.data.turn) || 0)
        const content = (ev.data.message.content || []).map((b) => {
          if (b.type === 'text') return { type: 'text', text: b.text || '' }
          if (b.type === 'reasoning') return { type: 'thinking', thinking: b.text || '' }
          if (b.type === 'tool-call') {
            let parsed = {}
            try { parsed = JSON.parse(b.arguments || '{}') } catch {}
            return { type: 'toolCall', id: b.id, name: b.name, arguments: parsed }
          }
          return null
        }).filter(Boolean)
        s.messages.push({
          role: 'assistant',
          content,
          api: 'openai-completions',
          provider: defaultProvider,
          model: defaultModel,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: content.some((b) => b.type === 'toolCall') ? 'toolUse' : 'stop',
          timestamp: Date.now()
        })
      } else if (ev.type === 'tool/result' && ev.data?.message) {
        const m = ev.data.message
        const content = (m.modelContent || m.content || []).filter((b) => b.type === 'text' || b.type === 'image')
        s.messages.push({
          role: 'toolResult',
          toolCallId: m.toolCallId,
          toolName: m.toolName || 'tool',
          content,
          isError: Boolean(m.modelIsError ?? m.isError),
          timestamp: Date.now()
        })
      }
    }
  }

  function emitDurable (s, type, data) {
    const seq = ++s.seq
    const event = { type, seq, time: new Date().toISOString(), data }
    mkdirSync(path.dirname(s.logFile), { recursive: true })
    appendFileSync(s.logFile, JSON.stringify(event) + '\n', 'utf8')
    sendNotification('session.event', { sessionId: s.id, event })
    return seq
  }

  function emitLiveChunk (s, turn, step, frac, chunk) {
    const seq = s.seq + Math.min(0.9999, frac * 0.0001)
    sendNotification('session.event', {
      sessionId: s.id,
      event: {
        type: 'assistant/live-chunk',
        seq,
        time: new Date().toISOString(),
        data: { turn, step, chunk }
      }
    })
  }

  function setStatus (s, status) {
    s.running = status === 'running'
    sendNotification('session.status', { sessionId: s.id, status })
    if (!s.running && s.queue.length === 0) {
      const waiters = s.waiters.splice(0)
      for (const w of waiters) w()
    }
  }

  async function maybeCompact (s, llm, signal) {
    let cfg = { auto: true, thresholdRatio: 0.8, retainRatio: 0.16 }
    try { cfg = { ...cfg, ...JSON.parse(process.env.ALCOVE_COMPACTION || '{}') } } catch {}
    if (!cfg.auto || s.messages.length < 6) return
    const model = llm.resolveModel(s.route.provider, s.route.model)
    const windowTokens = model.contextWindow || 262144
    if (s.lastContextTokens < windowTokens * cfg.thresholdRatio) return

    const compactionId = randomUUID()
    emitDurable(s, 'compaction/start', { compactionId })
    try {
      const keepCount = Math.max(2, Math.floor(s.messages.length * Math.min(0.5, Math.max(0.1, cfg.retainRatio))))
      const head = s.messages.slice(0, s.messages.length - keepCount)
      const tail = s.messages.slice(s.messages.length - keepCount)
      const digestText = head.map((m) => {
        const body = typeof m.content === 'string'
          ? m.content
          : (m.content || []).map((b) => b.text || b.thinking || (b.name ? `[tool ${b.name}]` : '')).join(' ')
        return `${m.role}: ${body.slice(0, 2000)}`
      }).join('\n\n')
      let streamed = ''
      const { message } = await llm.streamStep({
        providerId: s.route.provider,
        modelId: s.route.model,
        systemPrompt: 'Summarize the conversation progress, key file changes, decisions, and remaining work concisely.',
        messages: [{ role: 'user', content: [{ type: 'text', text: digestText }], timestamp: Date.now() }],
        tools: [],
        sessionId: s.id,
        signal,
        onDelta: (c) => {
          if (c.type === 'text-delta') {
            streamed += c.text
            bridge.live({ sessionId: s.id, kind: 'compaction', compactionId, call: 1, text: c.text })
          }
        }
      })
      const summary = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim() || streamed
      emitDurable(s, 'compaction/summary', { compactionId, summary: [{ type: 'text', text: summary }] })
      emitDurable(s, 'compaction/end', { compactionId, error: null })
      s.messages = [
        { role: 'user', content: [{ type: 'text', text: `[Earlier conversation summary]\n${summary}` }], timestamp: Date.now() },
        ...tail
      ]
      s.lastContextTokens = 0
    } catch (err) {
      emitDurable(s, 'compaction/end', { compactionId, error: String(err?.message ?? err) })
    }
  }

  function subagentTool (parent) {
    return {
      name: 'subagent',
      description: 'Run a task in a fresh context with built-in tools and the same permissions. Plugin MCP tools are not available to subagents. Waits for completion and returns the final answer. Include all context the task needs in prompt.',
      parameters: {
        type: 'object',
        properties: { prompt: { type: 'string', description: 'Self-contained task for the subagent' } },
        required: ['prompt']
      },
      execute: async (args, ctx) => {
        if (typeof args?.prompt !== 'string' || !args.prompt.trim()) throw new Error('prompt is required')
        ctx.signal.throwIfAborted()
        const child = getOrCreateSession(randomUUID())
        loadHistory(child)
        child.isSubagent = true
        child.cwd = parent.cwd
        child.defaultRoute = subagentRoute || parent.route
        applyAgent(child, { tools: parent.agent?.tools })
        child.parentSignal = ctx.signal
        parent.children.add(child)
        const ids = { parentSessionId: parent.id, childSessionId: child.id }
        sendNotification('subagent.started', ids)
        try {
          child.queue.push({ messageId: randomUUID(), blocks: [{ type: 'text', text: args.prompt }] })
          await runQueue(child)
          return { agentId: child.id, text: child.answer || child.error || (child.outcome === 'ok' ? '' : 'Subagent aborted'), isError: child.outcome !== 'ok' }
        } finally {
          sendNotification('subagent.finished', {
            ...ids,
            agentId: child.id,
            status: child.outcome === 'ok' ? 'ok' : 'error',
            stopReason: child.outcome === 'ok' ? 'completed' : (child.outcome || 'error'),
            lastAssistantMessage: child.answer ? [{ type: 'text', text: child.answer }] : [],
            ...(child.error ? { error: child.error } : {})
          })
          parent.children.delete(child)
        }
      }
    }
  }

  function applyAgent (s, agent) {
    validateAgent(agent)
    s.agent = agent
    s.route = agent.model === 'tool' && toolRoute ? toolRoute : s.defaultRoute
  }

  function appendPrompt (s, item) {
    if (item.agent !== undefined) {
      emitDurable(s, 'session/agent', item.agent)
      applyAgent(s, item.agent)
    }
    const userText = item.blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
    const skills = skillInvocations(userText, s.cwd)

    emitDurable(s, 'user/message', {
      id: item.messageId,
      role: 'user',
      content: [{ type: 'text', text: userText }],
      source: item.source ?? { kind: 'user' },
      ...(skills.length ? { skills } : {})
    })
    s.messageIds.add(item.messageId)
    if (!s.titled && userText.trim()) {
      s.titled = true
      const firstLine = userText.trim().split('\n')[0].slice(0, 60)
      emitDurable(s, 'session/title', { title: firstLine })
    }

    s.messages.push({
      role: 'user',
      content: userContent(userText, skills),
      timestamp: Date.now()
    })
  }

  async function runQueue (s) {
    if (s.running) return
    while (s.queue.length > 0) {
      const item = s.queue.shift()
      const ac = new AbortController()
      s.abortController = ac
      const onParentAbort = () => cancelSession(s)
      s.parentSignal?.addEventListener('abort', onParentAbort, { once: true })
      if (s.parentSignal?.aborted) ac.abort()
      s.answer = ''
      s.error = ''
      s.outcome = 'error'
      setStatus(s, 'running')
      const turn = ++s.turn
      try {
        appendPrompt(s, item)

        const llm = await ensureLlm()
        const baseTools = [...createBuiltinTools({ getCwd: () => s.cwd, bridge, oriel }), ...webTools, subagentTool(s)]

        await maybeCompact(s, llm, ac.signal)

        let step = 0
        let continues = 0
        while (true) {
          ac.signal.throwIfAborted()
          step++
          const pluginTools = s.isSubagent ? [] : await mcp.tools(
            baseTools.map((t) => t.name),
            (params, signal) => llm.sample({ ...params, providerId: s.route.provider, modelId: s.route.model, sessionId: s.id, signal }),
            ac.signal
          )
          for (const pending of s.steering.splice(0)) appendPrompt(s, pending)
          const tools = [...baseTools, ...pluginTools].filter(t => !s.agent?.tools || s.agent.tools.includes(t.name))
          const toolMap = new Map(tools.map((t) => [t.name, t]))
          const systemPrompt = s.agent?.systemPrompt ?? buildSystemPrompt({ soul, cwd: s.cwd, hasOriel: Boolean(oriel) })
          const runtimeCtx = readRuntimeContext(s.cwd)
          const stepMessages = runtimeCtx
            ? [...s.messages, { role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${runtimeCtx}\n</system-reminder>` }], timestamp: Date.now() }]
            : s.messages

          let chunkSeq = 0
          const { message } = await llm.streamStep({
            providerId: s.route.provider,
            modelId: s.route.model,
            reasoningEffort: s.route.reasoningEffort || undefined,
            systemPrompt,
            messages: stepMessages,
            tools,
            sessionId: s.id,
            signal: ac.signal,
            onDelta: (chunk) => emitLiveChunk(s, turn, step, ++chunkSeq, chunk)
          })

          s.messages.push(message)
          const usage = {
            inputTokens: message.usage?.input || 0,
            outputTokens: message.usage?.output || 0,
            cacheReadTokens: message.usage?.cacheRead || 0,
            cacheWriteTokens: message.usage?.cacheWrite || 0
          }
          s.lastContextTokens = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens

          const wireBlocks = []
          const toolCalls = []
          for (const b of message.content) {
            if (b.type === 'text') {
              wireBlocks.push({ type: 'text', text: b.text })
            } else if (b.type === 'thinking') {
              wireBlocks.push({ type: 'reasoning', text: b.thinking })
            } else if (b.type === 'toolCall') {
              const argStr = JSON.stringify(b.arguments ?? {})
              wireBlocks.push({ type: 'tool-call', id: b.id, name: b.name, arguments: argStr })
              toolCalls.push({ id: b.id, name: b.name, args: b.arguments ?? {}, argStr })
            }
          }

          emitDurable(s, 'assistant/message', {
            turn,
            step,
            message: { role: 'assistant', content: wireBlocks },
            usage
          })

          if (toolCalls.length === 0) {
            if (s.steering.length) continue
            if (message.stopReason === 'length' && continues < 2) {
              continues++
              s.messages.push({ role: 'user', content: [{ type: 'text', text: CONTINUE_TEXT }], timestamp: Date.now() })
              continue
            }
            s.answer = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
            s.outcome = 'ok'
            emitDurable(s, 'turn/end', { reason: { kind: 'completed' } })
            break
          }

          continues = 0
          for (const call of toolCalls) {
            ac.signal.throwIfAborted()
            emitDurable(s, 'tool/call', { callId: call.id, name: call.name, arguments: call.argStr })
            const impl = toolMap.get(call.name)
            let resultText = ''
            let images = []
            let isError = false
            let agentId
            if (!impl) {
              isError = true
              resultText = `Unknown tool: ${call.name}`
            } else {
              try {
                const result = await impl.execute(call.args, { sessionId: s.id, callId: call.id, signal: ac.signal })
                ac.signal.throwIfAborted()
                agentId = result?.agentId
                resultText = typeof result?.text === 'string' ? result.text : String(result)
                images = result?.images || []
                isError = result?.isError === true
              } catch (err) {
                if (ac.signal.aborted) throw err
                isError = true
                resultText = String(err?.message ?? err)
              }
            }
            const resMsg = {
              role: 'tool',
              toolCallId: call.id,
              toolName: call.name,
              // Alcove's startedAgent accepts only the marker; the model and
              // resume need the actual answer. Lifecycle status carries failures.
              isError: agentId ? false : isError,
              content: [{ type: 'text', text: agentId ? `started subagent ${agentId}` : resultText }, ...images],
              ...(agentId ? { modelContent: [{ type: 'text', text: resultText }], modelIsError: isError } : {})
            }
            emitDurable(s, 'tool/result', { message: resMsg })
            s.messages.push({
              role: 'toolResult',
              toolCallId: call.id,
              toolName: call.name,
              content: [{ type: 'text', text: resultText }, ...images],
              isError,
              timestamp: Date.now()
            })
          }
        }
      } catch (err) {
        if (ac.signal.aborted) {
          s.outcome = 'aborted'
          emitDurable(s, 'turn/end', { reason: { kind: 'aborted', by: 'user' } })
        } else {
          s.error = String(err?.message ?? err)
          emitDurable(s, 'turn/end', { reason: { kind: 'error', message: String(err?.message ?? err) } })
        }
      } finally {
        s.parentSignal?.removeEventListener('abort', onParentAbort)
        s.abortController = null
        // A failed step cannot consume steering. Keep accepted messages ahead of queued turns.
        if (s.steering.length) s.queue.unshift(...s.steering.splice(0))
        if (s.queue.length === 0) setStatus(s, 'idle')
      }
    }
  }

  async function handleRequest (method, params = {}) {
    switch (method) {
      case 'initialize': {
        checkOrgBlocked()
        if (webError) throw webError
        if (typeof params.cwd === 'string' && params.cwd) defaultCwd = params.cwd
        if (typeof params.provider === 'string' && params.provider) defaultProvider = params.provider
        if (typeof params.model === 'string' && params.model) defaultModel = params.model
        defaultEffort = typeof params.reasoningEffort === 'string' ? params.reasoningEffort : ''
        subagentRoute = readModelRoute('ALCOVE_DEFAULT_MODEL')
        toolRoute = readModelRoute('ALCOVE_TOOL_MODEL')
        await ensureLlm()
        return { serverInfo: { name: 'precinct-index', version } }
      }
      case 'session/prompt': {
        const sessionId = String(params.sessionId || '')
        if (!sessionId) throw Object.assign(new Error('sessionId is required'), { code: -32602 })
        const blocks = Array.isArray(params.contentBlocks) ? params.contentBlocks : []
        const s = getOrCreateSession(sessionId, false)
        loadHistory(s)
        const { messageId = randomUUID(), mode = 'queue', source, agent } = params
        if (typeof messageId !== 'string' || !messageId) throw invalidParams('messageId must be a nonempty string')
        if (s.messageIds.has(messageId) || s.queue.some(item => item.messageId === messageId) ||
            s.steering.some(item => item.messageId === messageId)) return { messageId, duplicate: true, running: s.running || s.queue.length > 0 }
        if (!['queue', 'steer', 'inject'].includes(mode)) throw invalidParams('Unknown prompt mode')
        if (source !== undefined && !['user', 'plugin'].includes(source?.kind)) throw invalidParams('Unknown prompt source')
        if (agent !== undefined) validateAgent(agent)
        const item = { messageId, blocks, source, agent }
        if (mode !== 'queue' && s.running && !s.abortController?.signal.aborted) {
          s.steering.push(item)
        } else if (mode === 'inject' && !s.running) {
          appendPrompt(s, item)
        } else {
          s.queue.push(item)
          void runQueue(s)
        }
        return { messageId, running: s.running || s.queue.length > 0 }
      }
      case 'session/wait': {
        const sessionId = String(params.sessionId || '')
        const s = sessions.get(sessionId)
        if (!s || (!s.running && s.queue.length === 0)) return null
        await new Promise((resolve) => s.waiters.push(resolve))
        return null
      }
      case 'session/resume': {
        const sessionId = String(params.sessionId || '')
        if (!sessionId) throw Object.assign(new Error('sessionId is required'), { code: -32602 })
        const s = getOrCreateSession(sessionId, true)
        if (!s) throw Object.assign(new Error(`session ${sessionId} not found`), { code: -32004 })
        return null
      }
      case 'session/working-directory/set': {
        const sessionId = String(params.sessionId || '')
        const nextPath = String(params.path || '')
        if (!sessionId || !nextPath) throw Object.assign(new Error('sessionId and path are required'), { code: -32602 })
        const s = getOrCreateSession(sessionId, false)
        s.cwd = path.resolve(nextPath)
        return { cwd: s.cwd }
      }
      case 'shutdown': {
        await close()
        setImmediate(() => process.exit(0))
        return null
      }
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 })
    }
  }

  let stdinBuf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    stdinBuf += chunk
    let nl
    while ((nl = stdinBuf.indexOf('\n')) >= 0) {
      const line = stdinBuf.slice(0, nl).replace(/\r$/, '')
      stdinBuf = stdinBuf.slice(nl + 1)
      if (!line) continue
      let req
      try { req = JSON.parse(line) } catch { continue }
      if (req.id !== undefined && typeof req.method === 'string') {
        const id = req.id
        Promise.resolve()
          .then(() => handleRequest(req.method, req.params))
          .then(
            (res) => sendResponse(id, res),
            (err) => sendError(id, err?.code ?? -32603, String(err?.message ?? err))
          )
      }
    }
  })
  let closing
  function close () {
    closing ??= (async () => {
      for (const s of sessions.values()) cancelSession(s)
      await mcp.close()
      // A host may never acknowledge its handshake. Process shutdown must not
      // wait on that peer after the MCP process trees have been terminated.
      void bridge.close().catch(() => {})
      void oriel?.close().catch(() => {})
    })()
    return closing
  }
  const exit = async () => { await close(); process.exit(0) }
  process.stdin.on('end', exit)
  process.once('SIGTERM', exit)
  process.once('SIGINT', exit)
}
