// 「忘掉这一天」（ADR 0010 设计第 2.5、3.3 节）. The server owns the log and
// model calls; this module decides which messages a forget mark covers and
// how a summary loses a day.
import { localClock, units } from './compaction.js'

export const FORGOTTEN_TEXT = '（这段已按主人要求忘掉）'
export const FORGET_COMMAND = /^\/forget\s+(\d{4}-\d{2}-\d{2})\s*$/
// Only what reaches the model is skipped: checkpoints, agent and title events
// inside a forgotten range still count.
const MESSAGE_EVENTS = new Set(['user/message', 'assistant/message', 'tool/result'])

const pad = (n) => String(n).padStart(2, '0')

// localDay is an event time's calendar day on this machine (YYYY-MM-DD): the
// day the person means when they say 「忘掉这一天」.
export function localDay (iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export { localClock }

// dayBounds is a calendar day's span on this machine as ISO times, midnight
// to the next: a reader in another timezone still knows which messages the
// day held.
export function dayBounds (day) {
  const [y, m, d] = day.split('-').map(Number)
  return { start: new Date(y, m - 1, d).toISOString(), end: new Date(y, m - 1, d + 1).toISOString() }
}

export function validForget (d) {
  return d && typeof d.day === 'string' && Number.isInteger(d.fromSeq) && Number.isInteger(d.toSeq) && d.fromSeq <= d.toSeq
}

export const isMessageEvent = (ev) => MESSAGE_EVENTS.has(ev?.type)

// dayReach is what forgetting `day` (its message events fromSeq..toSeq)
// takes from the days around it: a call made before midnight whose result
// came on the day, or a call of the day whose result came after midnight, go
// with it as one unit. Gives {fromSeq, toSeq, days} of the whole span, or
// undefined when the day's units all start and end on it.
export function dayReach (events, day, fromSeq, toSeq) {
  const msgs = events.filter((ev) => isMessageEvent(ev) && Number.isInteger(ev.seq))
  let i = msgs.findIndex((ev) => ev.seq === fromSeq)
  let j = msgs.findIndex((ev) => ev.seq === toSeq)
  if (i < 0 || j < 0) return undefined
  const first = i
  const last = j
  while (i > 0 && msgs[i].type === 'tool/result') i--
  // A unit is a call with the results after it: the day's last message being
  // a call or a result means results the next day still belong to it.
  if (msgs[j].type !== 'user/message') while (j + 1 < msgs.length && msgs[j + 1].type === 'tool/result') j++
  const days = [...new Set([...msgs.slice(i, first), ...msgs.slice(last + 1, j + 1)].map((ev) => localDay(ev.time)))].filter((d) => d && d !== day)
  return days.length ? { fromSeq: msgs[i].seq, toSeq: msgs[j].seq, days } : undefined
}

// The earliest seq a forget mark takes, with its reach.
export const markFrom = (f) => Math.min(f.fromSeq, Number.isInteger(f.reach?.fromSeq) ? f.reach.fromSeq : Infinity)
// The latest seq a forget mark takes, with its reach.
export const markTo = (f) => Math.max(f.toSeq, Number.isInteger(f.reach?.toSeq) ? f.reach.toSeq : -Infinity)

// inRanges is whether `seq` is in a forget mark's span, its reach included
// (a range without reach is just fromSeq..toSeq).
export function inRanges (seq, ranges) {
  return seq !== undefined && ranges.some((r) => seq >= markFrom(r) && seq <= markTo(r))
}

// dayRange is the first and last seq of the message events on `day`.
export function dayRange (events, day) {
  let fromSeq
  let toSeq
  for (const ev of events) {
    if (!isMessageEvent(ev) || !Number.isInteger(ev.seq) || localDay(ev.time) !== day) continue
    fromSeq = fromSeq === undefined ? ev.seq : Math.min(fromSeq, ev.seq)
    toSeq = toSeq === undefined ? ev.seq : Math.max(toSeq, ev.seq)
  }
  return fromSeq === undefined ? undefined : { fromSeq, toSeq }
}

// forgetMessages replaces every unit (an assistant message with its tool
// results, or a lone message) that touches a forgotten range by one
// placeholder per run, so no call loses its result and nothing of the day is
// left. `meta(m)` gives {seq, summary}; `make(seq)` builds a placeholder.
export function forgetMessages (messages, ranges, meta, make) {
  if (!ranges.length) return messages
  const out = []
  let changed = false
  let run = false
  for (const u of units(messages)) {
    const list = messages.slice(u.start, u.end)
    const hit = list.some((m) => !meta(m)?.summary && inRanges(meta(m)?.seq, ranges))
    if (!hit) {
      out.push(...list)
      run = false
      continue
    }
    changed = true
    if (!run) out.push(make(meta(list[0])?.seq))
    run = true
  }
  return changed ? out : messages
}

const headingOf = (day) => day.slice(5)

// hasDay is whether a rolling summary has a section for `day` under 经过.
export function hasDay (summary, day) {
  const md = headingOf(day)
  return new RegExp(`^###\\s*(?:${day.slice(0, 4)}-)?${md}\\b`, 'm').test(summary || '')
}

// stripDay is the mechanical fallback when the model could not rewrite the
// summary. It cannot tell which undated facts came from the day, so it keeps
// only 经过 without the day's section and lines; every other section becomes
// 「- 无」 until the next compaction rebuilds it from the kept messages.
export function stripDay (summary, day) {
  const md = headingOf(day)
  const heading = new RegExp(`^###\\s*(?:${day.slice(0, 4)}-)?${md}\\b`)
  const out = []
  let keep = false
  let skipping = false
  for (const line of String(summary || '').split('\n')) {
    if (/^##\s/.test(line)) {
      keep = /^##\s*经过/.test(line)
      skipping = false
      out.push(line)
      if (!keep) out.push('- 无')
      continue
    }
    if (!keep) continue
    if (/^###\s/.test(line)) skipping = heading.test(line)
    if (skipping) continue
    if (line.includes(md) && /^\s*[-*]/.test(line)) continue
    out.push(line)
  }
  return out.join('\n')
}

export function forgetPrompt (day, also = []) {
  const md = headingOf(day)
  const earlier = also.map(headingOf).join('、')
  return [
    '你在改一份长期对话的滚动摘要：主人要求把某一天彻底忘掉。只输出改好的 Markdown 摘要，节的结构不变（## 在办、## 已定、## 经过、## 去哪找原文）。',
    `- 删掉「经过」里 ${md} 那一天的整节（### ${md}）。`,
    `- 「在办」「已定」里只源自 ${md} 的条目也删掉；别的条目、别的天一字不改。`,
    `- 摘要里任何地方都不要再出现 ${md} 那天聊过的内容，也不要写「忘掉了什么」。`,
    ...(earlier ? [`- ${earlier} 有一次工具调用和 ${md} 跨了午夜（调用在一天、结果在另一天）：那次调用（做什么、参数、结果）也算 ${md} 的，一起删掉；${earlier} 的其他内容不动。`] : []),
    '没有内容的节写「- 无」，不要省略标题。'
  ].join('\n')
}

// stripForget is stripDay for a forget mark: the day, and the days around it
// its reach touches (their sections go whole: which lines held the call
// cannot be told mechanically).
export function stripForget (summary, f) {
  return [f.day, ...(f.reach?.days || [])].reduce((out, d) => stripDay(out, d), summary)
}
