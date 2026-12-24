import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { createBridge } from './bridge.js'
import { createOriel } from './oriel.js'
import { buildSystemPrompt, createRuntimeContextReader, loadSoulOnce, skillInvocations, userContent } from './context.js'
import { createBuiltinTools } from './tools.js'
import { createLlmRegistry } from './llm.js'
import { createWebTools } from './web.js'
import { createMcp } from './mcp.js'
import { MODE_LABELS, READ_ONLY_MODES, clampMode, isMode } from './modes.js'
import {
  DEGRADED_NOTE, checkSummary, chunks, summaryPieces, compactionPolicy, estimateText, isContextOverflow, planCut,
  slimMessage, spinMessage, SPIN_LIMIT, sumTokens, summaryPrompt, summaryRequest, transcript, truncationNote, validCompaction
} from './compaction.js'
import { FORGET_COMMAND, FORGOTTEN_TEXT, dayBounds, dayRange, dayReach, forgetMessages, forgetPrompt, hasDay, inRanges, markFrom, stripForget, validForget } from './forget.js'
import { addDay, dayGroups, firstRunFocus, pendingNote, withNote } from './backfill.js'

const ORG_BLOCK_ENVS = [
  'PRECINCT_GATEWAY_URL',
  'PRECINCT_READ_ONLY',
  'PRECINCT_CREDENTIALS_FILE',
  'PRECINCT_ORG_BLOCKED',
  'DSH_PERMISSION_MODE'
]

// The permission mode's word to the model, beside the history at every
// step (with the runtime context, not in the system prompt, so switching
// does not throw away the prompt cache).
const PLAN_NOTE = 'Plan mode is on: the person wants a plan before anything changes. Research with read-only tools (read, glob, grep, read-only shell commands, the web); do not try to modify files or run commands with side effects, those tools refuse. When the plan is ready, call exit_plan_mode with it, in Markdown: what changes where, step by step, and how it will be checked. Do not ask for approval in plain text. If the person approves, carry on in the same turn with the permissions they chose; if they ask for changes, revise the plan and call exit_plan_mode again.'
const READ_ONLY_NOTE = 'This session is read-only: read and research only; tools that would change files or run commands with side effects refuse.'

// Tools asked about by mode beyond write, edit and bash (which gate
// themselves): reading the web and browsing in ask; acting in a browser,
// and plugin tools not marked read-only, in ask, accept-edits, and (browser
// only: plugin ones are not offered there) plan and read-only.
const WEB_TOOLS = new Set(['web_search', 'web_fetch', 'browser_open', 'browser_snapshot', 'browser_scroll', 'browser_back', 'browser_screenshot'])
const ACT_TOOLS = new Set(['browser_click', 'browser_type', 'browser_press'])
// Built-in tools that only look. A step that says something or calls any
// other tool (a write, a command, a question, a plugin tool not marked
// read-only) is progress; compactions with none in between are a spin.
const LOOK_TOOLS = new Set(['read', 'glob', 'grep', ...WEB_TOOLS])

// exit_plan_mode's answers: approve into a mode, or keep planning.
const PLAN_OPTIONS = [
  { label: '开始做，自动接受编辑', description: '改文件不再问你，跑命令照问', mode: 'accept-edits' },
  { label: '开始做，每步都问', description: '改文件、跑命令都先问你', mode: 'ask' },
  { label: '接着规划', description: '在下面写上要改什么', mode: '' }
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
      (agent.model !== undefined && !['default', 'tool'].includes(agent.model)) ||
      (agent.context !== undefined && (typeof agent.context !== 'string' || agent.context.length > CONTEXT_MAX)) ||
      !validCompaction(agent.compaction)) {
    throw invalidParams('Invalid session agent')
  }
}

const COMPACT_COMMAND = /^\/compact(?:\s+([\s\S]*))?$/
// agent.context: what the plugin wants beside the history at every step (the
// assistant's memories and today's schedule, ADR 0010 3.1). Never persisted:
// it is recomputed with every prompt and may name what was since forgotten.
const CONTEXT_MAX = 24000

// persistedAgent is what session/agent records: everything but the context.
function persistedAgent (agent) {
  const { context: _context, ...rest } = agent
  return rest
}
const SUMMARY_HEADER = '[之前对话的摘要：更早的原文已压缩，需要时用 history_search / history_read 找]'

function validCheckpoint (d) {
  return d && d.version === 1 && typeof d.summary === 'string' && Number.isInteger(d.throughSeq) &&
    Number.isInteger(d.keepFromSeq) && Array.isArray(d.pinned) && d.pinned.every(Number.isInteger)
}

function checkOrgBlocked () {
  // Attached workspaces are fine since ADR 0008 决定 8: only an explicit
  // block refuses startup; read-only is enforced per tool.
  const why = process.env.PRECINCT_ORG_BLOCKED
  if (why) {
    throw Object.assign(new Error(`Index runtime is blocked in this workspace: ${why}`), { code: -32030 })
  }
}

export function startIndexServer ({ homeDir, version, isolatedTask = false }) {
  const mcp = createMcp({ version })
  let webTools = []
  let webError
  // Consume the key before anything can spawn, but report bad configuration
  // through initialize so the host receives a useful RPC error.
  try { webTools = createWebTools() } catch (err) { webError = err }
  const soul = loadSoulOnce()
  const oriel = createOriel()
  const readRuntimeContext = createRuntimeContextReader()
  // The organization's cap on every session's mode (policy
  // executors.permission.max, from Alcove); "" is none.
  const permissionMax = isMode(process.env.ALCOVE_PERMISSION_MAX) ? process.env.ALCOVE_PERMISSION_MAX : ''
  const sessions = new Map()
  // Per-message bookkeeping kept off the objects handed to the model:
  // {seq, time, turnStart, summary, pinned}.
  const meta = new WeakMap()
  const info = (m) => meta.get(m)
  const tag = (m, data) => { meta.set(m, { ...meta.get(m), ...data }); return m }

  let defaultCwd = process.cwd()
  let defaultProvider = 'deepseek-official'
  let defaultModel = 'deepseek-v4-flash'
  let defaultEffort = ''
  let llmPromise
  let toolRoute
  let subagentRoute

  const ensureLlm = () => {
    llmPromise ??= createLlmRegistry(bridge.chatGPTAccess, bridge.zcodeAccess)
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
      anchor: null,
      summary: '',
      notice: false,
      turnOpen: false,
      // The person's permission mode for this session; a subagent follows
      // its parent's (modeParent) instead.
      permissionMode: null, // the process's (processMode) until set
      modeParent: null,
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

  function messageFromEvent (ev) {
    if (ev.type === 'user/message' && !ev.data?.command && ['user', 'plugin'].includes(ev.data?.source?.kind)) {
      const text = (ev.data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      // Replay the skills as expanded at the time: the directory and skill files may have changed since.
      const skills = Array.isArray(ev.data.skills) ? ev.data.skills.filter((t) => typeof t === 'string') : []
      return { role: 'user', content: userContent(text, skills), timestamp: Date.now() }
    }
    if (ev.type === 'assistant/message' && ev.data?.message) {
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
      return {
        role: 'assistant',
        content,
        api: 'openai-completions',
        provider: defaultProvider,
        model: defaultModel,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: content.some((b) => b.type === 'toolCall') ? 'toolUse' : 'stop',
        timestamp: Date.now()
      }
    }
    if (ev.type === 'tool/result' && ev.data?.message) {
      const m = ev.data.message
      const content = (m.modelContent || m.content || []).filter((b) => b.type === 'text' || b.type === 'image')
      return {
        role: 'toolResult',
        toolCallId: m.toolCallId,
        toolName: m.toolName || 'tool',
        content,
        isError: Boolean(m.modelIsError ?? m.isError),
        timestamp: Date.now()
      }
    }
    return null
  }

  function summaryMessage (summary) {
    return tag({ role: 'user', content: [{ type: 'text', text: `${SUMMARY_HEADER}\n\n${summary}` }], timestamp: Date.now() }, { summary: true })
  }

  // Rebuild from the last complete context/checkpoint: summary, pinned
  // messages, then every message event from keepFromSeq on. Orphaned
  // compaction/start and half-written lines leave the full history in place.
  // Message events inside a context/forget range come back as one placeholder
  // per run, and a day forgotten after the checkpoint leaves its summary.
  function restoreFromLog (s) {
    const raw = readFileSync(s.logFile, 'utf8')
    // A torn last line (killed mid-write) must not swallow the next event.
    if (raw && !raw.endsWith('\n')) appendFileSync(s.logFile, '\n', 'utf8')
    const events = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try { events.push(JSON.parse(line)) } catch {}
    }
    const forgets = events.filter((ev) => ev.type === 'context/forget' && validForget(ev.data)).map((ev) => ({ ...ev.data, seq: ev.seq }))
    const replay = []
    let checkpoint
    let checkpointSeq = 0
    let open = false
    // A degraded checkpoint owes the next reply a notice until one carries it.
    let notice = false
    for (const ev of events) {
      if (typeof ev.seq === 'number' && Number.isInteger(ev.seq) && ev.seq > s.seq) {
        s.seq = ev.seq
      }
      if (ev.type === 'session/title' && ev.data?.title) s.titled = true
      if (ev.type === 'session/agent') applyAgent(s, ev.data)
      if ((ev.type === 'session/permission-mode' || ev.type === 'session/permission-mode/set') && isMode(ev.data?.mode)) s.permissionMode = ev.data.mode
      if (ev.type === 'user/message' && ev.data?.id) s.messageIds.add(ev.data.id)
      if (ev.type === 'assistant/message') {
        s.turn = Math.max(s.turn, Number(ev.data?.turn) || 0)
        if (notice && JSON.stringify(ev.data?.message?.content ?? '').includes(DEGRADED_NOTE)) notice = false
      }
      if (ev.type === 'context/checkpoint' && validCheckpoint(ev.data)) {
        checkpoint = ev.data
        checkpointSeq = ev.seq
        // A degraded first-run day leaves a line in the diary, not a notice.
        if (ev.data.degraded && ev.data.reason !== 'first-run') notice = true
        if (ev.data.backfill && Number.isInteger(ev.data.backfill.done) && Number.isInteger(ev.data.backfill.total)) s.lastBackfill = ev.data.backfill
      }
      if (ev.type === 'turn/end') { open = false; continue }
      const m = messageFromEvent(ev)
      if (!m) continue
      replay.push(tag(m, { seq: ev.seq, time: ev.time, turnStart: m.role === 'user' && !open }))
      open = true
    }
    s.forgets = forgets
    s.messages = []
    if (checkpoint) {
      let summary = checkpoint.summary
      // A forget marked after this checkpoint covers its summary when the day is
      // in it or its range reaches into what the summary took in (undated facts
      // under 在办/已定, or a style without day headings).
      for (const f of forgets) {
        if (f.seq > checkpointSeq && (hasDay(summary, f.day) || markFrom(f) <= checkpoint.throughSeq)) summary = stripForget(summary, f)
      }
      s.summary = summary
      s.checkpoint = checkpoint
      if (summary) s.messages.push(summaryMessage(summary))
      const pinned = new Set(checkpoint.pinned)
      for (const m of replay) {
        if (pinned.has(info(m).seq) && info(m).seq < checkpoint.keepFromSeq && !inRanges(info(m).seq, forgets)) s.messages.push(tag(m, { pinned: true }))
      }
      const slim = new Set(Array.isArray(checkpoint.slimmed) ? checkpoint.slimmed : [])
      for (const m of replay) if (info(m).seq >= checkpoint.keepFromSeq) s.messages.push(slim.has(info(m).seq) ? slimmedCopy(m) : m)
    } else {
      s.messages = replay
    }
    s.messages = forgetMessages(s.messages, forgets, info, forgottenMessage)
    s.turnOpen = open
    s.notice = notice
    s.anchor = null
    s.restored = true
  }

  function forgottenMessage (seq) {
    return tag({ role: 'user', content: [{ type: 'text', text: FORGOTTEN_TEXT }], timestamp: Date.now() }, { seq, forgotten: true, turnStart: true })
  }

  function emitDurable (s, type, data, { sync = false } = {}) {
    const seq = ++s.seq
    const event = { type, seq, time: new Date().toISOString(), data }
    mkdirSync(path.dirname(s.logFile), { recursive: true })
    if (sync) {
      // A checkpoint is the only basis for restore: one appended line, flushed.
      const fd = openSync(s.logFile, 'a')
      try { writeSync(fd, JSON.stringify(event) + '\n'); fsyncSync(fd) } finally { closeSync(fd) }
    } else {
      appendFileSync(s.logFile, JSON.stringify(event) + '\n', 'utf8')
    }
    sendNotification('session.event', { sessionId: s.id, event })
    return event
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

  // A first run planned from a prompt's agent (an old log's session/agent may
  // have no compaction yet) keeps that agent until the prompt applies it.
  function policyOf (s, llm, agent) {
    const windowTokens = llm.resolveModel(s.route.provider, s.route.model).contextWindow || 262144
    return compactionPolicy({ agent: (s.agent?.compaction ? s.agent : agent) ?? s.agent, envJson: process.env.ALCOVE_COMPACTION, windowTokens })
  }

  // Estimate before each step: the last real usage plus what was added since
  // (scaled like the rest of the context); after a restore or compaction (no
  // usage yet) the whole context.
  function contextEstimate (s, fixedTokens) {
    const a = s.anchor
    if (a && a.tokens > 0 && a.count <= s.messages.length && s.messages[a.count - 1] === a.last) {
      return a.tokens + sumTokens(s.messages.slice(a.count)) * tokenScale(s, fixedTokens)
    }
    return fixedTokens + sumTokens(s.messages)
  }

  // tokenScale is how far the last step's real usage runs above the bytes/3
  // estimate of the same context (at least 1): images, reasoning the provider
  // resends and the tokenizer can put it at 2-3x. Plans made in estimated
  // tokens divide the real budget by it; with no usage yet it is 1.
  function tokenScale (s, fixedTokens) {
    const a = s.anchor
    if (!a || !(a.tokens > 0) || a.count > s.messages.length || s.messages[a.count - 1] !== a.last) return 1
    return Math.max(1, a.tokens / Math.max(1, fixedTokens + sumTokens(s.messages.slice(0, a.count))))
  }

  function slimmedCopy (m) {
    const seq = info(m)?.seq
    const out = slimMessage(m, seq !== undefined ? `seq:${seq}` : '（会话日志）')
    if (out !== m) meta.set(out, { ...info(m), slimmed: true })
    return out
  }

  // summarize folds `entries` into `previous` with the summary model, in parts
  // when they do not fit its window. Each try is checked (`checkSummary`, then
  // `check`); a model error or a failed check is retried `attempts` times in
  // all. Gives the summary, or '' with the last failure (`failure.check` when
  // the model answered but its summary did not pass). An abort throws.
  async function summarize (s, llm, { route, style, midTurn = false, capTokens, previous, entries, pinned = [], focus = '', signal, compactionId, check, attempts = 2, backoff = [] }) {
    const summaryWindow = llm.resolveModel(route.provider, route.model).contextWindow || 262144
    const usage = { inputTokens: 0, outputTokens: 0 }
    let summary = ''
    let failure
    for (let attempt = 1; attempt <= attempts && !summary; attempt++) {
      if (attempt > 1 && backoff[attempt - 2]) await sleep(backoff[attempt - 2], undefined, { signal })
      try {
        // The summary model may have a smaller window than the conversation
        // model: a previous summary too large to ride along is fed in as
        // transcript parts instead, so it is rolled in rather than overflowing.
        const room = Math.floor(summaryWindow * 0.5)
        let rolling = previous
        let input = entries
        if (estimateText(rolling) > room / 2) {
          input = [...summaryPieces(rolling, Math.floor(room / 2)), ...entries]
          rolling = ''
        }
        const parts = chunks(input, Math.max(1000, room - estimateText(rolling)))
        for (let p = 0; p < parts.length; p++) {
          const retry = failure?.check ? (/上限/.test(failure.message) ? '上一版太长，这次压到上限以内：更早的天各并成一行。' : `上一版不合要求（${failure.message}），这次改正。`) : ''
          const { message } = await llm.streamStep({
            providerId: route.provider,
            modelId: route.model,
            systemPrompt: summaryPrompt({ style, midTurn, capTokens, focus: [focus, retry].filter(Boolean).join('；') }),
            messages: [{ role: 'user', content: [{ type: 'text', text: summaryRequest({ previous: rolling, entries: parts[p], part: p + 1, parts: parts.length, pinned }) }], timestamp: Date.now() }],
            tools: [],
            sessionId: s.id,
            signal,
            maxRetries: 0,
            onDelta: (c) => {
              if (c.type === 'text-delta') bridge.live({ sessionId: s.id, kind: 'compaction', compactionId, call: attempt, text: c.text })
            }
          })
          usage.inputTokens += message.usage?.input || 0
          usage.outputTokens += message.usage?.output || 0
          rolling = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
          // Each part replaces the earlier ones, so a bad part must not carry on.
          const problem = checkSummary(rolling, { style, capTokens }) || (p === parts.length - 1 && check ? check(rolling) : '')
          if (problem) throw Object.assign(new Error(parts.length > 1 ? `第 ${p + 1}/${parts.length} 段：${problem}` : problem), { check: true })
        }
        summary = rolling
      } catch (err) {
        if (signal?.aborted) throw err
        failure = err
      }
    }
    return { summary, usage, failure }
  }

  // compactSession runs inside the session's turn: slim first (no model call),
  // then summarize what precedes the reserve. The summary is persisted as a
  // context/checkpoint before the in-memory context changes. If summarizing
  // fails while over budget, it truncates mechanically and says so.
  async function compactSession (s, llm, { reason, signal, factor = 1, force = false, focus = '', fixedTokens = 0 }) {
    if (s.backfill) return trimDuringBackfill(s, llm, { reason, factor, fixedTokens })
    const policy = policyOf(s, llm)
    const budget = Math.max(1, Math.floor(policy.budget * factor))
    // budget is in real tokens; planCut and the summary cap work in estimated
    // ones. Without the scale a turn estimated at half its real size "still
    // fits beside the summary", the cut lands at its start and nothing is
    // compacted while real usage climbs to the window.
    const scale = tokenScale(s, fixedTokens)
    // On overflow the model has already said the estimate is too low: keep at
    // most a quarter of what is there now, and always compact.
    const retain = Math.max(1, Math.floor(reason === 'overflow' ? Math.min(policy.retain * factor / scale, sumTokens(s.messages) / 4) : policy.retain * factor / scale))
    const capTokens = Math.max(1, Math.floor(budget * 0.15))
    const plan = planCut(s.messages, info, retain, reason === 'overflow' ? 0 : (budget - capTokens) / scale - fixedTokens)
    const slimAll = reason === 'overflow'
    const slimmed = s.messages.map((m, i) => (i < plan.cut || slimAll) && !info(m)?.summary ? slimmedCopy(m) : m)
    const changedBySlim = slimmed.some((m, i) => m !== s.messages[i])
    if (!plan.head.length && !changedBySlim) return false

    const seqs = (list) => list.map((m) => info(m)?.seq).filter((n) => n !== undefined)
    const throughSeq = Math.max(s.checkpoint?.throughSeq ?? 0, ...seqs(plan.head))
    const kept = slimmed.slice(plan.cut)
    const keepFromSeq = seqs(kept)[0] ?? s.seq + 1
    const compactionId = randomUUID()
    emitDurable(s, 'compaction/start', { compactionId, turn: s.turn, throughSeq, keepFromSeq, reason })

    // Judge "still over" with the same estimate that triggered this compaction.
    const current = contextEstimate(s, fixedTokens)
    const over = () => reason === 'overflow' || current - (sumTokens(s.messages) - sumTokens(slimmed)) * scale > budget
    if (!force && (!plan.head.length || !over())) {
      s.messages = slimmed
      s.anchor = null
      emitDurable(s, 'compaction/end', { compactionId, turn: s.turn, error: null, outcome: 'slimmed' })
      return true
    }
    if (!plan.head.length) {
      s.messages = slimmed
      s.anchor = null
      emitDurable(s, 'compaction/end', { compactionId, turn: s.turn, error: null, outcome: changedBySlim ? 'slimmed' : 'nothing' })
      return changedBySlim
    }

    const byOriginal = new Map(s.messages.map((m, i) => [m, slimmed[i]]))
    const head = plan.head.map((m) => byOriginal.get(m))
    const route = policy.model === 'tool' && toolRoute ? toolRoute : s.route
    const { summary: written, usage, failure } = await summarize(s, llm, {
      route, style: policy.style, midTurn: plan.midTurn, capTokens, previous: s.summary, entries: transcript(head, info), pinned: transcript(plan.pinned, info), focus, signal, compactionId
    })
    let summary = written

    let degraded = false
    if (!summary) {
      if (!over() && reason !== 'overflow') {
        emitDurable(s, 'compaction/end', { compactionId, turn: s.turn, error: String(failure?.message ?? failure), outcome: 'failed' })
        return false
      }
      degraded = true
      // Keep the previous summary only as far as the cap allows.
      const note = `## 没能总结\n- ${truncationNote(head, info)}`
      const room = Math.max(0, capTokens * 3 - Buffer.byteLength(note) - 2)
      const previous = Buffer.from(s.summary, 'utf8').subarray(0, room).toString('utf8').replace(/\uFFFD+$/, '')
      summary = [previous, note].filter(Boolean).join('\n\n')
    }
    for (const m of plan.pinned) tag(m, { pinned: true })
    const pinned = plan.pinned.map((m) => byOriginal.get(m) ?? m)
    emitDurable(s, 'context/checkpoint', {
      compactionId,
      throughSeq,
      keepFromSeq,
      summary,
      pinned: seqs(pinned),
      // Every kept message that differs from its log original, including ones
      // slimmed by an earlier compaction: restore reads only this checkpoint.
      slimmed: seqs(kept.filter((m) => info(m)?.slimmed)),
      model: `${route.provider}/${route.model}`,
      usage,
      reason,
      style: policy.style,
      ...(degraded ? { degraded: true } : {}),
      version: 1
    }, { sync: true })
    emitDurable(s, 'compaction/summary', { compactionId, turn: s.turn, summary: [{ type: 'text', text: summary }] })
    s.summary = summary
    s.checkpoint = { throughSeq, keepFromSeq }
    s.messages = [summaryMessage(summary), ...pinned.map((m) => tag(m, { pinned: true })), ...kept]
    s.anchor = null
    if (degraded) s.notice = true
    emitDurable(s, 'compaction/end', {
      compactionId,
      turn: s.turn,
      error: degraded ? String(failure?.message ?? failure) : null,
      outcome: degraded ? 'truncated' : 'summarized'
    })
    return true
  }

  // modeOf is the mode s's tools run at now: its own, or its parent's for
  // a subagent, within the organization's cap.
  function modeOf (s) {
    return clampMode(s.modeParent ? modeOf(s.modeParent) : s.permissionMode, permissionMax)
  }

  // setMode puts s in mode. A mode the person picked (a prompt's, the
  // setter's) is logged as session/permission-mode/set when it changes,
  // so a restart resumes it; hosts show only the runtime's own switches
  // (session/permission-mode), which their caller logs.
  function setMode (s, mode, { log = true } = {}) {
    if (!isMode(mode)) throw invalidParams(`Unknown permission mode: ${mode}`)
    if (s.permissionMode === mode) return
    s.permissionMode = mode
    if (log) emitDurable(s, 'session/permission-mode/set', { mode })
  }

  // gateTool asks the person before tool runs where the session's mode
  // (read when it runs: the person may switch mid-turn) says so.
  function gateTool (s, tool, plugin = false) {
    const kind = plugin ? (tool.readOnly ? '' : 'act') : WEB_TOOLS.has(tool.name) ? 'web' : ACT_TOOLS.has(tool.name) ? 'act' : ''
    if (!kind) return tool
    return {
      ...tool,
      execute: async (args, ctx) => {
        const mode = modeOf(s)
        // Not offered in these modes; refused when the mode changed after
        // this step's tools were picked.
        if (kind === 'act' && READ_ONLY_MODES.has(mode)) throw new Error(`${MODE_LABELS[mode]}下不能用会改东西的工具：${tool.name}`)
        if (kind === 'web' ? mode === 'ask' : mode !== 'workspace' && mode !== 'full') {
          let detail = ''
          try { detail = JSON.stringify(args ?? {}) } catch {}
          if (detail.length > 300) detail = detail.slice(0, 300) + '…'
          const reason = `${kind === 'web' ? 'Read the web' : 'Act with tool'} ${tool.name}: ${detail}`
          const outcome = await bridge.approve({
            sessionId: s.id,
            toolName: tool.name,
            callId: ctx.callId,
            reason,
            displayReason: { zh: `${kind === 'web' ? '上网' : '用工具'} ${tool.name}：${detail}`, en: reason }
          }, ctx.signal)
          if (outcome !== 'allowed-once') throw new Error(`Permission denied (${outcome}): ${reason}`)
        }
        return tool.execute(args, ctx)
      }
    }
  }

  // exitPlanTool is how a session in plan mode hands its plan to the
  // person: a question card in Alcove. Approved, the session switches to the
  // chosen mode at once (the turn goes on and may now change things), and a
  // durable session/permission-mode event tells Alcove, which keeps the
  // task's mode and sends it with later prompts.
  function exitPlanTool (s) {
    return {
      name: 'exit_plan_mode',
      description: 'Plan mode only: present your finished plan to the person for approval. Call it once the read-only research is done and the plan is ready. Approved, you continue in this turn and may change things; otherwise you get their notes to revise the plan.',
      parameters: {
        type: 'object',
        properties: { plan: { type: 'string', description: 'The plan in Markdown: what changes where, step by step, and how it will be checked' } },
        required: ['plan']
      },
      execute: async (args, ctx) => {
        const plan = String(args?.plan ?? '').trim()
        if (!plan) throw new Error('plan is required')
        if (modeOf(s) !== 'plan') return `Plan mode is already off (now ${modeOf(s)}): go ahead with the work.`
        const answers = await bridge.askQuestions({
          sessionId: s.id,
          callId: ctx.callId,
          questions: [{
            id: 'plan',
            header: '计划',
            question: '按这个计划开始做吗？',
            detail: plan,
            options: PLAN_OPTIONS.map(({ label, description }) => ({ label, description }))
          }]
        }, ctx.signal)
        if (!answers) throw new Error('The question card is unavailable or was cancelled; the plan is not approved')
        const a = answers.find((x) => x?.id === 'plan') || answers[0] || {}
        const custom = String(a.custom || '').trim()
        const picked = PLAN_OPTIONS.find((o) => Array.isArray(a.selected) && a.selected.includes(o.label))
        if (!custom && picked?.mode) {
          setMode(s, picked.mode, { log: false })
          emitDurable(s, 'session/permission-mode', { mode: picked.mode, reason: 'plan-approved' })
          return `The person approved the plan. Plan mode is off; you now run at「${MODE_LABELS[modeOf(s)]}」(${modeOf(s)}). Carry out the plan now.`
        }
        return `The person did not approve the plan yet${custom ? `; their notes: ${custom}` : '.'} Stay in plan mode, revise the plan, and call exit_plan_mode again.`
      }
    }
  }

  // withContext runs `work` after every earlier one: what writes a checkpoint
  // from the rolling summary (the first run's days, a forget) takes its turn.
  function withContext (s, work) {
    const run = (s.ctxLock ?? Promise.resolve()).then(work)
    s.ctxLock = run.catch(() => {})
    return run
  }

  // The summary message as the model sees it: while the first run has days
  // left, with a line saying which and where to find them.
  function setSummary (s, summary) {
    const live = s.messages.filter((m) => !info(m)?.summary)
    const b = s.backfill
    const left = b ? b.days.slice(b.next) : []
    const text = b ? withNote(summary, pendingNote({ done: b.done, total: b.total, next: left[0]?.day, last: left.at(-1)?.day })) : summary
    s.messages = text ? [summaryMessage(text), ...live] : live
    s.anchor = null
  }

  // While the first run works through the days, a turn over budget does not
  // write a checkpoint of its own (the run's next would start before it): the
  // oldest of the latest part leaves the context in memory only, as mechanical
  // truncation; a restore brings it back and the run takes it in. Pinned
  // messages stay: no summary takes them in meanwhile.
  function trimDuringBackfill (s, llm, { reason, factor, fixedTokens }) {
    if (reason === 'manual') return false
    const policy = policyOf(s, llm)
    const budget = Math.max(1, Math.floor(policy.budget * factor))
    const retain = Math.max(1, Math.floor(reason === 'overflow' ? Math.min(policy.retain * factor, sumTokens(s.messages) / 4) : policy.retain * factor))
    const plan = planCut(s.messages, info, retain, reason === 'overflow' ? 0 : budget - Math.floor(budget * 0.15) - fixedTokens)
    // On overflow what stays is slimmed too (a large tool result in the latest
    // step), as compactSession does; in memory only, like the truncation.
    const kept = s.messages.slice(plan.cut).map((m) => reason === 'overflow' && !info(m)?.summary ? slimmedCopy(m) : m)
    const changedBySlim = kept.some((m, i) => m !== s.messages[plan.cut + i])
    if (!plan.head.length && !changedBySlim) return false
    for (const m of plan.pinned) tag(m, { pinned: true })
    const stays = (m) => info(m)?.summary || (info(m)?.pinned && !plan.pinned.includes(m))
    // What leaves is put back when the run ends (no summary has it yet), so
    // the next compaction takes it in rather than cutting past it.
    s.backfill.trimmed.push(...s.messages.slice(0, plan.cut).filter((m) => !stays(m) && !plan.pinned.includes(m)))
    s.messages = [...s.messages.slice(0, plan.cut).filter(stays), ...plan.pinned, ...kept]
    s.anchor = null
    return true
  }

  // planBackfill decides, right after a restore, whether the main Session has
  // a first run to do: its context is over budget and what precedes the
  // reserve spans more than one day, or nothing was ever summarized. A first
  // run cut short (its last checkpoint has days left) always carries on. If
  // so the model sees the summary so far, the pinned messages and the reserve
  // from now on (mechanical truncation), and the days are summarized in the
  // background.
  function planBackfill (s, llm, agent) {
    if (!s.restored || s.backfill || s.isSubagent) return
    s.restored = false
    const policy = policyOf(s, llm, agent?.compaction ? agent : undefined)
    const resuming = s.lastBackfill && s.lastBackfill.done < s.lastBackfill.total
    // Automatic compaction switched off: no first run either (it is one).
    if (!policy.enabled || policy.style !== 'assistant' || (!resuming && sumTokens(s.messages) <= policy.budget)) return
    const plan = planCut(s.messages, info, policy.retain)
    const from = s.checkpoint?.keepFromSeq ?? 0
    // Messages the checkpoint kept pinned stay verbatim, as does the current
    // turn's request when the cut falls inside it.
    const pinned = [...s.messages.slice(0, plan.cut).filter((m) => info(m)?.pinned && !info(m)?.forgotten && (info(m)?.seq ?? -1) < from), ...plan.pinned]
    const head = plan.head.filter((m) => !info(m)?.forgotten && (info(m)?.seq ?? -1) >= from)
    const days = dayGroups(head, info)
    const kept = s.messages.slice(plan.cut)
    const cutSeq = kept.map((m) => info(m)?.seq).find((n) => n !== undefined) ?? s.seq + 1
    const prior = resuming ? s.lastBackfill.done : 0
    if (!days.length && resuming) return closeBackfill(s, llm, agent, cutSeq)
    if (!days.length || (!resuming && s.checkpoint && days.length < 2)) return
    for (const m of pinned) tag(m, { pinned: true })
    s.backfill = {
      days,
      all: head,
      trimmed: [],
      next: 0,
      done: prior,
      total: prior + days.length,
      cutSeq,
      agent: agent?.compaction ? agent : undefined,
      ac: new AbortController()
    }
    s.messages = [...s.messages.filter((m) => info(m)?.summary), ...pinned, ...kept]
    setSummary(s, s.summary)
  }

  // A first run cut short with nothing left to take in (the rest now fits the
  // reserve): a checkpoint that says it is done, so progress does not hang.
  function closeBackfill (s, llm, agent, cutSeq) {
    const done = s.lastBackfill.done
    const policy = policyOf(s, llm, agent?.compaction ? agent : undefined)
    const route = policy.model === 'tool' && toolRoute ? toolRoute : s.route
    const seqs = (list) => list.map((m) => info(m)?.seq).filter((n) => n !== undefined)
    const live = s.messages.filter((m) => !info(m)?.summary)
    const compactionId = randomUUID()
    const throughSeq = s.checkpoint?.throughSeq ?? 0
    const keepFromSeq = Math.min(s.checkpoint?.keepFromSeq ?? cutSeq, cutSeq)
    const backfill = { day: s.lastBackfill.day, done, total: done }
    emitDurable(s, 'context/checkpoint', {
      compactionId,
      throughSeq,
      keepFromSeq,
      summary: s.summary,
      pinned: seqs(live.filter((m) => info(m)?.pinned && !info(m)?.forgotten)),
      slimmed: seqs(live.filter((m) => info(m)?.slimmed)),
      model: `${route.provider}/${route.model}`,
      usage: { inputTokens: 0, outputTokens: 0 },
      reason: 'first-run',
      style: 'assistant',
      backfill,
      version: 1
    }, { sync: true })
    emitDurable(s, 'compaction/end', { compactionId, turn: s.turn, error: null, outcome: 'nothing', backfill })
    s.lastBackfill = backfill
  }

  // runBackfill summarizes the planned days one at a time, oldest first, each
  // into a checkpoint whose summary has that day in full under 经过. A turn
  // may run meanwhile (the model sees the summary so far); a forget during a
  // day makes that day start over. A model that keeps failing pauses the run
  // until the next prompt; a summary that twice fails its check gives the day
  // one mechanical line instead.
  async function runBackfill (s) {
    const b = s.backfill
    if (!b || b.running) return
    b.running = true
    b.paused = false
    const seqs = (list) => list.map((m) => info(m)?.seq).filter((n) => n !== undefined)
    try {
      const llm = await ensureLlm()
      while (b.next < b.days.length) {
        const g = b.days[b.next]
        const index = b.done + 1
        const throughSeq = g.toSeq
        const keepFromSeq = b.next + 1 < b.days.length ? b.days[b.next + 1].fromSeq : b.cutSeq
        const progress = { day: g.day, index, total: b.total }
        const compactionId = randomUUID()
        emitDurable(s, 'compaction/start', { compactionId, turn: s.turn, throughSeq, keepFromSeq, reason: 'first-run', backfill: progress })
        const policy = policyOf(s, llm, b.agent)
        const route = policy.model === 'tool' && toolRoute ? toolRoute : s.route
        const capTokens = Math.max(1, Math.floor(policy.budget * 0.15))
        let committed = false
        while (!committed) {
          const version = s.ctxVersion ?? 0
          const previous = s.summary
          // A forget takes whole units (a call with its result), which may
          // reach across midnight into this day.
          const alive = new Set(forgetMessages(b.all, s.forgets || [], info, forgottenMessage))
          const live = g.messages.filter((m) => alive.has(m))
          let summary = previous
          let usage = { inputTokens: 0, outputTokens: 0 }
          let degraded = false
          if (live.length) {
            const out = await summarize(s, llm, {
              route,
              style: 'assistant',
              capTokens,
              previous,
              entries: transcript(live, info),
              focus: firstRunFocus(g.day),
              signal: b.ac.signal,
              compactionId,
              check: (text) => hasDay(text, g.day) ? '' : `「经过」里没有「### ${g.day.slice(5)}」这一天`,
              attempts: 3,
              backoff: [2000, 10000]
            })
            usage = out.usage
            if (out.summary) {
              summary = out.summary
            } else if (out.failure?.check) {
              degraded = true
              summary = addDay(previous, g.day, '这天的对话没能总结，可以用 history_search 找。')
            } else {
              emitDurable(s, 'compaction/end', { compactionId, turn: s.turn, error: String(out.failure?.message ?? out.failure), outcome: 'failed', backfill: { ...progress, done: b.done } })
              b.paused = true
              return
            }
          }
          committed = await withContext(s, () => {
            // A forget while this day was summarized: do it again without it.
            if ((s.ctxVersion ?? 0) !== version) return false
            emitDurable(s, 'context/checkpoint', {
              compactionId,
              throughSeq,
              keepFromSeq,
              summary,
              pinned: seqs(s.messages.filter((m) => info(m)?.pinned && !info(m)?.forgotten && (info(m)?.seq ?? Infinity) < keepFromSeq)),
              slimmed: [],
              model: `${route.provider}/${route.model}`,
              usage,
              reason: 'first-run',
              style: 'assistant',
              backfill: { day: g.day, done: index, total: b.total },
              ...(degraded ? { degraded: true } : {}),
              version: 1
            }, { sync: true })
            emitDurable(s, 'compaction/summary', { compactionId, turn: s.turn, summary: [{ type: 'text', text: summary }] })
            s.summary = summary
            s.checkpoint = { throughSeq, keepFromSeq }
            s.lastBackfill = { day: g.day, done: index, total: b.total }
            b.done = index
            b.next++
            if (b.next >= b.days.length) {
              s.backfill = null
              // Messages a turn trimmed meanwhile come back, in log order, for
              // the next compaction to take in.
              if (b.trimmed.length) {
                const back = forgetMessages(b.trimmed, s.forgets || [], info, forgottenMessage).filter((m) => !info(m)?.forgotten)
                const order = (m) => info(m)?.seq ?? Infinity
                s.messages = [...s.messages.filter((m) => info(m)?.summary), ...[...back, ...s.messages.filter((m) => !info(m)?.summary)].sort((a, c) => order(a) - order(c))]
              }
            }
            setSummary(s, summary)
            emitDurable(s, 'compaction/end', {
              compactionId,
              turn: s.turn,
              error: null,
              outcome: degraded ? 'truncated' : 'summarized',
              backfill: { day: g.day, done: index, total: b.total }
            })
            return true
          })
        }
      }
    } catch (err) {
      if (!b.ac.signal.aborted) {
        b.paused = true
        process.stderr.write(`precinct-index: first run of ${s.id} paused: ${err?.message ?? err}\n`)
      }
    } finally {
      b.running = false
    }
  }

  // subagentTool runs a task in a child session. A child never gets this
  // tool: one that lacks what its task needs would pass the task on to a
  // child with the same tools, without end. builtins names the tools it
  // has, so the parent does not hand over work a child cannot do.
  function subagentTool (parent, builtins) {
    const childTools = builtins.filter((name) => !parent.agent?.tools || parent.agent.tools.includes(name))
    return {
      name: 'subagent',
      description: `Run a task in a fresh context with the same permissions. The subagent has only these tools: ${childTools.join(', ') || 'none'}. Do not hand it work that needs any other tool. It cannot use plugin MCP tools or start subagents. Waits for completion and returns the final answer. Include all context the task needs in prompt.`,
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
        child.modeParent = parent
        child.cwd = parent.cwd
        child.defaultRoute = subagentRoute || parent.route
        applyAgent(child, { tools: childTools })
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
      emitDurable(s, 'session/agent', persistedAgent(item.agent))
      applyAgent(s, item.agent)
    }
    const userText = item.blocks
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
    const skills = skillInvocations(userText, s.cwd)

    const ev = emitDurable(s, 'user/message', {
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

    s.messages.push(tag({
      role: 'user',
      content: userContent(userText, skills),
      timestamp: Date.now()
    }, { seq: ev.seq, time: ev.time, turnStart: !s.turnOpen }))
    s.turnOpen = true
  }

  const promptText = (item) => item.blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()

  function compactCommand (item) {
    const m = COMPACT_COMMAND.exec(promptText(item))
    return m ? (m[1] || '').trim() : null
  }

  function forgetCommand (item) {
    return FORGET_COMMAND.exec(promptText(item))?.[1] ?? null
  }

  // /forget YYYY-MM-DD (ADR 0010 3.3): mark the day's message events as
  // forgotten in the log, then take them out of the context the model sees
  // now. When the rolling summary covers the day, a new checkpoint carries a
  // summary without it, so neither the next request nor a restore has it.
  async function forgetDay (s, day, item, signal) {
    // A session's first prompt may be the /forget: no log yet, nothing to forget.
    const raw = existsSync(s.logFile) ? readFileSync(s.logFile, 'utf8') : ''
    const events = raw.split('\n').flatMap((line) => { try { return line.trim() ? [JSON.parse(line)] : [] } catch { return [] } })
    const range = dayRange(events, day)
    emitDurable(s, 'user/message', {
      id: item.messageId, role: 'user', content: [{ type: 'text', text: promptText(item) }], source: item.source ?? { kind: 'user' }, command: 'forget'
    })
    s.messageIds.add(item.messageId)
    if (item.agent !== undefined) {
      emitDurable(s, 'session/agent', persistedAgent(item.agent))
      applyAgent(s, item.agent)
    }
    if (!range) return
    // A call and its results across midnight go together (one unit).
    const reach = dayReach(events, day, range.fromSeq, range.toSeq)
    const mark = { day, fromSeq: range.fromSeq, toSeq: range.toSeq, at: new Date().toISOString(), ...dayBounds(day), ...(reach ? { reach } : {}) }
    const markEvent = emitDurable(s, 'context/forget', mark, { sync: true })
    s.forgets = [...(s.forgets || []), { ...mark, seq: markEvent.seq }]
    // A first-run day being summarized now may hold the forgotten one: it starts over.
    s.ctxVersion = (s.ctxVersion ?? 0) + 1
    s.messages = forgetMessages(s.messages, [mark], info, forgottenMessage)
    s.anchor = null
    await withContext(s, () => forgetSummary(s, mark, signal))
  }

  // The rolling summary loses a forgotten day it covers: a new checkpoint.
  async function forgetSummary (s, mark, signal) {
    const day = mark.day
    const also = mark.reach?.days || []
    const covered = s.summary && s.checkpoint && (hasDay(s.summary, day) || markFrom(mark) <= s.checkpoint.throughSeq)
    if (!covered) return
    s.ctxVersion = (s.ctxVersion ?? 0) + 1

    const compactionId = randomUUID()
    const { throughSeq, keepFromSeq } = s.checkpoint
    emitDurable(s, 'compaction/start', { compactionId, turn: s.turn, throughSeq, keepFromSeq, reason: 'forget' })
    const llm = await ensureLlm()
    const policy = policyOf(s, llm)
    const route = policy.model === 'tool' && toolRoute ? toolRoute : s.route
    const capTokens = Math.max(1, Math.floor(policy.budget * 0.15))
    let summary = ''
    let failure
    const usage = { inputTokens: 0, outputTokens: 0 }
    for (let attempt = 1; attempt <= 2 && !summary; attempt++) {
      try {
        const { message } = await llm.streamStep({
          providerId: route.provider,
          modelId: route.model,
          systemPrompt: forgetPrompt(day, also),
          messages: [{ role: 'user', content: [{ type: 'text', text: s.summary }], timestamp: Date.now() }],
          tools: [],
          sessionId: s.id,
          signal,
          maxRetries: 0
        })
        usage.inputTokens += message.usage?.input || 0
        usage.outputTokens += message.usage?.output || 0
        const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
        const problem = checkSummary(text, { style: policy.style, capTokens }) || (hasDay(text, day) ? `摘要里还有 ${day.slice(5)}` : '')
        if (problem) throw new Error(problem)
        summary = text
      } catch (err) {
        if (signal?.aborted) {
          // The mark is written and the messages are gone: the summary in
          // memory loses the day too, as a restore would strip it.
          s.summary = stripForget(s.summary, mark)
          setSummary(s, s.summary)
          throw err
        }
        failure = err
      }
    }
    // The model could not rewrite it: the day's section and lines go mechanically.
    const fallback = !summary
    if (fallback) summary = stripForget(s.summary, mark)
    const seqs = (list) => list.map((m) => info(m)?.seq).filter((n) => n !== undefined)
    const live = s.messages.filter((m) => !info(m)?.summary)
    emitDurable(s, 'context/checkpoint', {
      compactionId,
      throughSeq,
      keepFromSeq,
      summary,
      pinned: seqs(live.filter((m) => info(m)?.pinned && !info(m)?.forgotten)),
      slimmed: seqs(live.filter((m) => info(m)?.slimmed)),
      model: `${route.provider}/${route.model}`,
      usage,
      reason: 'forget',
      style: policy.style,
      version: 1
    }, { sync: true })
    emitDurable(s, 'compaction/summary', { compactionId, turn: s.turn, summary: [{ type: 'text', text: summary }] })
    s.summary = summary
    setSummary(s, summary)
    emitDurable(s, 'compaction/end', { compactionId, turn: s.turn, error: fallback ? String(failure?.message ?? failure) : null, outcome: fallback ? 'stripped' : 'summarized' })
  }

  function toolSchemas (tools) {
    return JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })))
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
        const forget = forgetCommand(item)
        if (forget !== null) {
          await forgetDay(s, forget, item, ac.signal)
          s.outcome = 'ok'
          emitDurable(s, 'turn/end', { reason: { kind: 'completed' } })
          continue
        }
        const focus = compactCommand(item)
        if (focus !== null) {
          // /compact: a manual compaction in the turn queue, with no model turn.
          emitDurable(s, 'user/message', {
            id: item.messageId,
            role: 'user',
            content: [{ type: 'text', text: item.blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') }],
            source: item.source ?? { kind: 'user' },
            command: 'compact'
          })
          s.messageIds.add(item.messageId)
          if (item.agent !== undefined) {
            emitDurable(s, 'session/agent', persistedAgent(item.agent))
            applyAgent(s, item.agent)
          }
          const llm = await ensureLlm()
          const systemPrompt = s.agent?.systemPrompt ?? buildSystemPrompt({ soul, cwd: s.cwd, hasOriel: Boolean(oriel), tools: s.agent?.tools })
          await compactSession(s, llm, { reason: 'manual', force: true, focus, signal: ac.signal, fixedTokens: estimateText(systemPrompt) })
          s.outcome = 'ok'
          emitDurable(s, 'turn/end', { reason: { kind: 'completed' } })
          continue
        }
        appendPrompt(s, item)

        const llm = await ensureLlm()
        const baseTools = [...createBuiltinTools({ getCwd: () => s.cwd, bridge, oriel, isolatedTask }), ...webTools]
        if (!s.isSubagent) baseTools.push(subagentTool(s, baseTools.map((t) => t.name)))

        let step = 0
        let continues = 0
        let overflowRetried = false
        let starvedRetried = false
        // Compactions inside this turn since its last progress (SPIN_LIMIT).
        let spins = 0
        while (true) {
          ac.signal.throwIfAborted()
          step++
          const pluginTools = s.isSubagent ? [] : await mcp.tools(
            // exit_plan_mode is ours too: a plugin tool of that name gets an alias.
            [...baseTools.map((t) => t.name), 'exit_plan_mode'],
            (params, signal) => llm.sample({ ...params, providerId: s.route.provider, modelId: s.route.model, sessionId: s.id, signal }),
            ac.signal
          )
          // A message the person sends mid-turn is new direction, not a spin.
          for (const pending of s.steering.splice(0)) { appendPrompt(s, pending); spins = 0 }
          // The mode as of this step: plan offers exit_plan_mode, and the
          // read-only modes leave out the browser's clicks and typing and
          // plugin tools that change things.
          const mode = modeOf(s)
          const planning = mode === 'plan' && !s.isSubagent
          const tools = [
            ...baseTools.filter((t) => !READ_ONLY_MODES.has(mode) || !ACT_TOOLS.has(t.name)).map((t) => gateTool(s, t)),
            ...(planning ? [exitPlanTool(s)] : []),
            ...pluginTools.filter((t) => !READ_ONLY_MODES.has(mode) || t.readOnly).map((t) => gateTool(s, t, true))
          ].filter(t => !s.agent?.tools || s.agent.tools.includes(t.name) || t.name === 'exit_plan_mode')
          const toolMap = new Map(tools.map((t) => [t.name, t]))
          const pluginNames = new Set(pluginTools.map((t) => t.name))
          const systemPrompt = s.agent?.systemPrompt ?? buildSystemPrompt({ soul, cwd: s.cwd, hasOriel: Boolean(oriel), tools: s.agent?.tools })
          const modeNote = planning ? PLAN_NOTE : READ_ONLY_MODES.has(mode) ? READ_ONLY_NOTE : ''
          const runtimeCtx = [readRuntimeContext(s.cwd), s.agent?.context, modeNote].filter(Boolean).join('\n\n')
          const fixedTokens = estimateText(systemPrompt) + estimateText(toolSchemas(tools)) + estimateText(runtimeCtx || '')
          const policy = policyOf(s, llm)
          if (policy.enabled && !overflowRetried && contextEstimate(s, fixedTokens) > policy.budget) {
            if (spins >= SPIN_LIMIT) throw new Error(spinMessage(spins))
            // The compaction before the first step folds earlier turns, not this one's work.
            if (await compactSession(s, llm, { reason: 'budget', signal: ac.signal, fixedTokens }) && step > 1) spins++
          }
          const stepMessages = runtimeCtx
            ? [...s.messages, { role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${runtimeCtx}\n</system-reminder>` }], timestamp: Date.now() }]
            : s.messages

          let chunkSeq = 0
          let message
          try {
            ({ message } = await llm.streamStep({
              providerId: s.route.provider,
              modelId: s.route.model,
              reasoningEffort: s.route.reasoningEffort || undefined,
              systemPrompt,
              messages: stepMessages,
              tools,
              sessionId: s.id,
              signal: ac.signal,
              onDelta: (chunk) => emitLiveChunk(s, turn, step, ++chunkSeq, chunk)
            }))
          } catch (err) {
            // Context overflow: compact against half the budget, then retry this step once.
            if (ac.signal.aborted || overflowRetried || !policy.enabled || !isContextOverflow(err)) throw err
            overflowRetried = true
            if (!await compactSession(s, llm, { reason: 'overflow', factor: 0.5, signal: ac.signal, fixedTokens })) throw err
            if (step > 1) spins++
            step--
            continue
          }
          overflowRetried = false

          const final = !message.content.some((b) => b.type === 'toolCall') && !s.steering.length && message.stopReason !== 'length'
          if (final && s.notice) {
            message.content.push({ type: 'text', text: DEGRADED_NOTE })
            s.notice = false
          }
          s.messages.push(message)
          s.turnOpen = true
          const usage = {
            inputTokens: message.usage?.input || 0,
            outputTokens: message.usage?.output || 0,
            cacheReadTokens: message.usage?.cacheRead || 0,
            cacheWriteTokens: message.usage?.cacheWrite || 0
          }
          const total = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
          s.anchor = total > 0 ? { tokens: total, count: s.messages.length, last: message } : null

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

          const assistantEvent = emitDurable(s, 'assistant/message', {
            turn,
            step,
            message: { role: 'assistant', content: wireBlocks },
            usage
          })
          tag(message, { seq: assistantEvent.seq, time: assistantEvent.time })

          if (toolCalls.length === 0) {
            if (s.steering.length) continue
            const answered = message.content.some((b) => b.type === 'text' && b.text.trim())
            const contextTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
            if (message.stopReason === 'length' && !answered && policy.enabled && contextTokens > policy.budget) {
              // A context over budget left the model no room to answer (a
              // reasoning-only step cut at the length limit). Asking it to go
              // on cannot help: summarize the turn so far and retry, once.
              if (starvedRetried || !await compactSession(s, llm, { reason: 'overflow', factor: 0.5, force: true, signal: ac.signal, fixedTokens })) {
                throw new Error(`上下文满了：输入约 ${contextTokens} token，超过预算 ${policy.budget}，整理上下文后模型仍没有空间回答，这一回合先停在这里。再发一条消息会从整理后的上下文接着做。`)
              }
              starvedRetried = true
              s.messages.push({ role: 'user', content: [{ type: 'text', text: CONTINUE_TEXT }], timestamp: Date.now() })
              continue
            }
            if (message.stopReason === 'length' && continues < 2) {
              continues++
              s.messages.push({ role: 'user', content: [{ type: 'text', text: CONTINUE_TEXT }], timestamp: Date.now() })
              continue
            }
            // Cut off with nothing said is not an answer: say why instead of
            // ending the turn as completed with an empty reply.
            if (message.stopReason === 'length' && !answered) {
              throw new Error(`模型的输出到了长度上限，还没有给出回答（输入约 ${contextTokens} token），这一回合先停在这里。再发一条消息会接着做。`)
            }
            s.answer = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
            s.outcome = 'ok'
            emitDurable(s, 'turn/end', { reason: { kind: 'completed' } })
            break
          }

          continues = 0
          starvedRetried = false
          if (message.content.some((b) => b.type === 'text' && b.text.trim())) spins = 0
          for (const call of toolCalls) {
            ac.signal.throwIfAborted()
            emitDurable(s, 'tool/call', { callId: call.id, name: call.name, arguments: call.argStr })
            const impl = toolMap.get(call.name)
            if (impl && !(pluginNames.has(call.name) ? impl.readOnly : LOOK_TOOLS.has(call.name))) spins = 0
            let resultText = ''
            let images = []
            let isError = false
            let agentId
            if (!impl) {
              isError = true
              resultText = `Unknown tool: ${call.name}`
            } else {
              try {
                const result = await impl.execute(call.args, { sessionId: s.id, callId: call.id, signal: ac.signal, mode: modeOf(s) })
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
            const resultEvent = emitDurable(s, 'tool/result', { message: resMsg })
            s.messages.push(tag({
              role: 'toolResult',
              toolCallId: call.id,
              toolName: call.name,
              content: [{ type: 'text', text: resultText }, ...images],
              isError,
              timestamp: Date.now()
            }, { seq: resultEvent.seq, time: resultEvent.time }))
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
        if (!s.isSubagent) mcp.turnEnded(s.id, ac.signal.aborted ? 'aborted' : s.error ? 'error' : 'completed')
        s.parentSignal?.removeEventListener('abort', onParentAbort)
        s.abortController = null
        s.turnOpen = false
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
        return { serverInfo: { name: 'precinct-index', version, ...(isolatedTask ? { isolatedTask: true } : {}) } }
      }
      case 'session/prompt': {
        const sessionId = String(params.sessionId || '')
        if (!sessionId) throw Object.assign(new Error('sessionId is required'), { code: -32602 })
        const blocks = Array.isArray(params.contentBlocks) ? params.contentBlocks : []
        const s = getOrCreateSession(sessionId, false)
        loadHistory(s)
        const { messageId = randomUUID(), mode = 'queue', source, agent, permissionMode } = params
        if (typeof messageId !== 'string' || !messageId) throw invalidParams('messageId must be a nonempty string')
        const duplicate = () => s.messageIds.has(messageId) || s.queue.some(item => item.messageId === messageId) ||
          s.steering.some(item => item.messageId === messageId)
        if (duplicate()) return { messageId, duplicate: true, running: s.running || s.queue.length > 0 }
        if (!['queue', 'steer', 'inject'].includes(mode)) throw invalidParams('Unknown prompt mode')
        if (source !== undefined && !['user', 'plugin'].includes(source?.kind)) throw invalidParams('Unknown prompt source')
        if (agent !== undefined) validateAgent(agent)
        if (permissionMode !== undefined && !isMode(permissionMode)) throw invalidParams(`Unknown permission mode: ${permissionMode}`)
        // 首次整理: the first prompt after a restore may start the days' summaries; a paused run goes on.
        // Only that waits for the model registry, and a resend of the same message may arrive meanwhile.
        if (s.restored) {
          const llm = await ensureLlm()
          if (duplicate()) return { messageId, duplicate: true, running: s.running || s.queue.length > 0 }
          planBackfill(s, llm, agent)
        }
        if (s.backfill && !s.backfill.running) void runBackfill(s)
        // The task's mode as Alcove has it, from this prompt on (the turn
        // already running included, as a mid-turn switch would).
        if (permissionMode !== undefined) setMode(s, permissionMode)
        const item = { messageId, blocks, source, agent }
        // /compact and /forget always wait their turn in the queue, whatever the mode.
        if (compactCommand(item) !== null || forgetCommand(item) !== null) {
          s.queue.push(item)
          void runQueue(s)
        } else if (mode !== 'queue' && s.running && !s.abortController?.signal.aborted) {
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
      case 'session/permission-mode/set': {
        // The person switched the mode in Alcove: it applies from the next
        // tool call, mid-turn included.
        const sessionId = String(params.sessionId || '')
        if (!sessionId) throw invalidParams('sessionId is required')
        if (!isMode(params.mode)) throw invalidParams(`Unknown permission mode: ${params.mode}`)
        // A session not loaded here takes its mode with its next prompt;
        // do not make one up for it.
        const s = sessions.get(sessionId)
        if (!s) return { mode: null }
        loadHistory(s) // its log first: the switch is appended after it
        setMode(s, params.mode)
        return { mode: modeOf(s) }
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
      for (const s of sessions.values()) { cancelSession(s); s.backfill?.ac.abort() }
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
