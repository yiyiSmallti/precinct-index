// Context compaction policy and planning (ADR 0010 设计第 2 节). The server
// owns events and model calls; this module only decides what to keep.

export const SLIM_LIMIT = 4000
export const SLIM_KEEP = 800
export const PINNED_CAP = 2000
export const SUMMARY_SHARE = 0.15
export const IMAGE_TOKENS = 1500
export const DEGRADED_NOTE = '刚才整理记忆没成功，更早的细节我得翻记录才想得起来。'
// SPIN_LIMIT is how many times one turn may compact while it only looks
// (reads, searches, browses) and says nothing: past it the turn is going in
// circles, each compaction trimming what it just read so it reads again.
export const SPIN_LIMIT = 6

export function spinMessage (n) {
  return `这一回合在原地打转：上下文满了 ${n} 次，每次整理完又接着翻找，既没有回话，也没有动手做事。先停在这里，免得一直耗着。再发一条消息（最好说清先做哪一步）会从整理后的上下文接着做。`
}

const OVERFLOW = /context[ _-]?(length|window)|maximum context|context_length_exceeded|too many tokens|prompt is too long|input is too long|exceeds? (the )?(model'?s? )?(maximum|context|token)|token limit/i

export function isContextOverflow (err) {
  return OVERFLOW.test(String(err?.message ?? err))
}

// validateCompaction rejects malformed agent.compaction (session/prompt).
export function validCompaction (c) {
  if (c === undefined) return true
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false
  const posInt = (v) => v === undefined || (Number.isInteger(v) && v > 0)
  return posInt(c.budgetTokens) && posInt(c.retainTokens) &&
    (c.budgetTokens === undefined || c.retainTokens === undefined || c.retainTokens < c.budgetTokens) &&
    (c.style === undefined || ['assistant', 'task'].includes(c.style)) &&
    (c.always === undefined || typeof c.always === 'boolean') &&
    (c.model === undefined || ['default', 'tool'].includes(c.model))
}

// policy merges agent.compaction (from the plugin) with ALCOVE_COMPACTION
// (Alcove's global setting). The assistant's main session always compacts.
export function compactionPolicy ({ agent, envJson, windowTokens }) {
  let cfg = { auto: true, thresholdRatio: 0.8, retainRatio: 0.16 }
  try { cfg = { ...cfg, ...JSON.parse(envJson || '{}') } } catch {}
  const c = agent?.compaction
  const threshold = Number(cfg.thresholdRatio) > 0 ? Number(cfg.thresholdRatio) : 0.8
  if (c) {
    const style = c.style ?? 'task'
    const always = c.always ?? style === 'assistant'
    // The main session gets the model's whole window too, at the owner's
    // threshold: Alcove's per-model 上下文上限 scales thresholdRatio, so a
    // cap below the window still holds; there is no fixed ceiling of our own.
    const budget = c.budgetTokens ?? Math.floor(windowTokens * threshold)
    const retain = Math.min(c.retainTokens ?? Math.floor(budget * 0.2), budget - 1)
    return { enabled: always || cfg.auto !== false, budget, retain, style, model: c.model ?? 'default' }
  }
  // Alcove scales both ratios by cap / window when a credential caps the
  // model's context, so the verbatim tail is read against the budget: a
  // 64K cap on a 1M window keeps 20% of 51200, not 5% of the window.
  const share = Number(cfg.retainRatio) > 0 ? Number(cfg.retainRatio) / threshold : 0.2
  const budget = Math.floor(windowTokens * threshold)
  return {
    enabled: cfg.auto !== false,
    budget,
    retain: Math.floor(budget * Math.min(0.5, Math.max(0.05, share))),
    style: 'task',
    model: 'default'
  }
}

// Conservative token estimate: UTF-8 bytes / 3, rounded up.
export function estimateText (text) {
  return Math.ceil(Buffer.byteLength(String(text ?? ''), 'utf8') / 3)
}

export function messageTokens (m) {
  let n = 4
  const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || [])
  for (const b of blocks) {
    if (b.type === 'text') n += estimateText(b.text)
    else if (b.type === 'thinking') n += estimateText(b.thinking)
    else if (b.type === 'toolCall') n += estimateText(b.name) + estimateText(JSON.stringify(b.arguments ?? {}))
    else if (b.type === 'image') n += IMAGE_TOKENS
  }
  return n
}

export const sumTokens = (messages) => messages.reduce((n, m) => n + messageTokens(m), 0)

// units groups an assistant message with its tool results, so a cut never
// separates a call from its result. Every other message is a unit of its own.
export function units (messages) {
  const out = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'toolResult' && out.length && out.at(-1).kind === 'assistant') {
      out.at(-1).end = i + 1
      out.at(-1).tokens += messageTokens(m)
      continue
    }
    out.push({ start: i, end: i + 1, kind: m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : 'other', tokens: messageTokens(m) })
  }
  return out
}

// planCut chooses what stays verbatim: the last `retain` tokens, aligned to a
// turn start; if the current turn alone is larger, aligned to a step inside it,
// with the turn's user messages pinned. meta(m) gives {summary, pinned, turnStart}.
export function planCut (messages, meta, retain, turnLimit = Infinity) {
  const us = units(messages)
  const first = us.findIndex((u) => !meta(messages[u.start])?.summary && !meta(messages[u.start])?.pinned)
  if (first < 0) return { cut: messages.length, head: [], pinned: [], midTurn: false }
  let k = us.length
  let acc = 0
  while (k > first && acc + us[k - 1].tokens <= retain) acc += us[--k].tokens
  // The current turn may start at a message pinned by an earlier mid-turn cut.
  let turn = -1
  for (let i = us.length - 1; i >= 0; i--) {
    const info = meta(messages[us[i].start])
    if (us[i].kind === 'user' && info?.turnStart && !info.summary) { turn = i; break }
  }
  // A current turn that still fits beside the summary is kept whole (ADR 2.4).
  if (turn >= first && k > turn) {
    let turnTokens = 0
    for (let i = turn; i < us.length; i++) turnTokens += us[i].tokens
    if (turnTokens <= turnLimit) k = turn
  }
  let cutUnit
  let midTurn = false
  const boundary = us.findIndex((u, i) => i >= k && i > first && u.kind === 'user' && meta(messages[u.start])?.turnStart)
  if (boundary >= 0 && (turn < 0 || boundary <= turn)) {
    cutUnit = boundary
  } else if (turn >= 0 && k <= turn) {
    cutUnit = turn
  } else {
    // The current turn exceeds the reserve: keep from a completed step boundary.
    // The latest step (an assistant message with its results) always stays.
    const from = Math.max(k, turn + 1, first + 1)
    let lastStep = -1
    for (let i = us.length - 1; i > turn && i >= first; i--) if (us[i].kind === 'assistant') { lastStep = i; break }
    cutUnit = us.findIndex((u, i) => i >= from && u.kind === 'assistant')
    if (cutUnit < 0) cutUnit = lastStep >= 0 ? lastStep : us.length - 1
    cutUnit = Math.min(cutUnit, lastStep >= 0 ? lastStep : us.length - 1)
    midTurn = turn >= 0 && cutUnit > turn
  }
  const cut = us[cutUnit]?.start ?? messages.length
  const pinned = []
  const head = []
  for (let i = 0; i < cut; i++) {
    const m = messages[i]
    const info = meta(m)
    if (info?.summary) continue
    if (midTurn && i >= us[turn].start && m.role === 'user' && info?.seq !== undefined) pinned.push(m)
    else head.push(m)
  }
  // Pinned messages are capped; the oldest overflow into the summary.
  let pinnedTokens = sumTokens(pinned)
  while (pinned.length && pinnedTokens > PINNED_CAP) {
    const m = pinned.shift()
    pinnedTokens -= messageTokens(m)
    head.push(m)
  }
  const order = new Map(messages.map((m, i) => [m, i]))
  head.sort((a, b) => order.get(a) - order.get(b))
  return { cut, head, pinned, midTurn }
}

// slim shortens long tool results and drops reasoning (no model call).
export function slimMessage (m, ref) {
  if (m.role === 'assistant' && m.content.some((b) => b.type === 'thinking')) {
    return { ...m, content: m.content.filter((b) => b.type !== 'thinking') }
  }
  if (m.role !== 'toolResult') return m
  let changed = false
  const content = m.content.map((b) => {
    if (b.type !== 'text' || b.text.length <= SLIM_LIMIT) return b
    changed = true
    const omitted = b.text.length - SLIM_KEEP * 2
    return { type: 'text', text: `${b.text.slice(0, SLIM_KEEP)}\n[已省略 ${omitted} 字，见 history_read ${ref}]\n${b.text.slice(-SLIM_KEEP)}` }
  })
  return changed ? { ...m, content } : m
}

const pad = (n) => String(n).padStart(2, '0')
// localClock is `MM-DD HH:MM` in this machine's time zone: summary days and
// 「忘掉这一天」 are the person's calendar days, not UTC ones.
export function localClock (iso) {
  const d = new Date(iso || '')
  if (Number.isNaN(d.getTime())) return ''
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const day = (iso) => localClock(iso).slice(0, 5)
const clock = localClock

// transcript renders messages for the summary model, one entry per message.
export function transcript (messages, meta) {
  return messages.map((m) => {
    const info = meta(m) || {}
    const at = info.time ? `[${clock(info.time)}] ` : ''
    const cut = (t) => (t.length > 2000 ? t.slice(0, 2000) + '…' : t)
    if (m.role === 'user') {
      const text = (typeof m.content === 'string' ? m.content : m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'))
      return `${at}主人：${cut(text)}`
    }
    if (m.role === 'assistant') {
      const parts = m.content.map((b) => b.type === 'text' ? b.text : b.type === 'toolCall' ? `〔调用 ${b.name} ${cut(JSON.stringify(b.arguments ?? {}))}〕` : '').filter(Boolean)
      return `${at}助手：${cut(parts.join('\n'))}`
    }
    if (m.role === 'toolResult') {
      return `${at}〔${m.toolName} 的结果${m.isError ? '（出错）' : ''}〕${cut(m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'))}`
    }
    return ''
  }).filter(Boolean)
}

// chunks splits transcript entries so each part fits the summary model.
// summaryPieces splits an oversized earlier summary into line groups that
// each fit maxTokens, labelled so the summary model folds them back in.
export function summaryPieces (summary, maxTokens) {
  const out = []
  let cur = []
  let n = 0
  for (const line of summary.split('\n')) {
    const t = estimateText(line) + 1
    if (n + t > maxTokens && cur.length) { out.push(cur); cur = []; n = 0 }
    cur.push(line)
    n += t
  }
  if (cur.length) out.push(cur)
  return out.map((lines, i) => `[之前的摘要 ${i + 1}/${out.length}，合并进新摘要]\n${lines.join('\n')}`)
}

export function chunks (entries, maxTokens) {
  const out = [[]]
  let n = 0
  for (const e of entries) {
    const t = estimateText(e)
    if (n + t > maxTokens && out.at(-1).length) { out.push([]); n = 0 }
    out.at(-1).push(e)
    n += t
  }
  return out
}

export function summaryPrompt ({ style, midTurn, capTokens, focus }) {
  const limit = `全文不超过约 ${capTokens * 2} 个汉字。`
  const extra = focus ? `\n主人这次特别要求：${focus}` : ''
  if (style === 'assistant') {
    return [
      '你在给一个长期对话写滚动摘要，之后的对话只能看到这份摘要和最近的原文。只输出 Markdown，固定包含这几节：',
      '## 在办',
      '- 还没回的话、答应了要做的事、等主人确认的卡片、进行中的任务（带 Ticket id）。每次整节重写。',
      ...(midTurn ? ['## 本回合进展', '- 当前这一回合到目前做了什么、拿到了什么、下一步打算。'] : []),
      '## 已定',
      '- 这段时间里定下的事和主人说过的偏好。',
      '## 经过',
      '### MM-DD',
      '- 按天记，新的一天在前；在上一份摘要的基础上往后追加。7 天前的每天压成一行，30 天前的删掉。',
      '## 去哪找原文',
      '- 被压掉的原文可以用 history_search / history_read 找，写明是哪几天。',
      `${limit}没有内容的节写「- 无」，不要省略标题。${extra}`
    ].join('\n')
  }
  return [
    '你在给一个工作任务写进度摘要，之后只能看到这份摘要和最近的原文。只输出 Markdown，固定包含这几节：',
    '## 目标', '## 改过的文件', '## 做过的决定', '## 试过不行的', '## 剩下的事',
    ...(midTurn ? ['## 本回合进展'] : []),
    `${limit}没有内容的节写「- 无」。${extra}`
  ].join('\n')
}

// pinned is this turn's words from the person, kept verbatim after the
// summary: the summary model sees them so it does not report them missing.
export function summaryRequest ({ previous, entries, part, parts, pinned = [] }) {
  return [
    previous ? `上一份摘要：\n\n${previous}` : '这是第一次摘要。',
    ...(pinned.length ? [`这一回合主人的原话（会原样留在摘要后面，摘要里不用复述，也不要写成找不到；「在办」按它写）：\n\n${pinned.join('\n\n')}`] : []),
    `需要并进摘要的对话${parts > 1 ? `（第 ${part} / ${parts} 段）` : ''}：\n\n${entries.join('\n\n')}`
  ].join('\n\n---\n\n')
}

export function checkSummary (text, { style, capTokens }) {
  if (!text || !text.trim()) return '摘要为空'
  if (estimateText(text) > capTokens) return `摘要超过上限（约 ${estimateText(text)} > ${capTokens} token）`
  if (style === 'assistant') {
    for (const h of ['## 在办', '## 已定', '## 经过']) if (!text.includes(h)) return `摘要缺少「${h.slice(3)}」一节`
  }
  return ''
}

export function truncationNote (head, meta) {
  const times = head.map((m) => meta(m)?.time).filter(Boolean).sort()
  const from = day(times[0])
  const to = day(times.at(-1))
  const span = from && to ? (from === to ? `${from} 的对话` : `${from} 到 ${to} 的对话`) : '更早的对话'
  return `${span}没能总结，可以用 history_search 找。`
}
