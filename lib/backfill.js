// 首次整理 (ADR 0010 设计第 2.5 节, I5): a main Session restored from a log far
// over its budget, with no checkpoint yet or a first run left unfinished, has
// what precedes its reserve summarized one calendar day at a time in the
// background. Each day ends in a checkpoint of its own, so the work survives a
// restart and the diary gets every day while it is still the newest. The
// server owns the log and model calls; this module only plans and words it.
import { localDay } from './forget.js'

export const BACKFILL_HEADING = '## 还在整理'

// dayGroups splits messages into calendar days on this machine, in order. A
// message without a time stays with the day before it.
export function dayGroups (messages, meta) {
  const out = []
  for (const m of messages) {
    const info = meta(m) || {}
    const day = localDay(info.time) || out.at(-1)?.day || ''
    if (!day) continue
    if (out.at(-1)?.day !== day) out.push({ day, messages: [], fromSeq: info.seq, toSeq: info.seq })
    const g = out.at(-1)
    g.messages.push(m)
    if (Number.isInteger(info.seq)) {
      g.fromSeq = Number.isInteger(g.fromSeq) ? Math.min(g.fromSeq, info.seq) : info.seq
      g.toSeq = Number.isInteger(g.toSeq) ? Math.max(g.toSeq, info.seq) : info.seq
    }
  }
  // A day only of messages without seq (none in a log) has nothing to cut at.
  return out.filter((g) => Number.isInteger(g.fromSeq))
}

const md = (day) => day.slice(5)

// firstRunFocus tells the summary model which day it is folding in, so the
// rolling summary keeps that day in full and counts its 7 and 30 days from it.
export function firstRunFocus (day) {
  return `这是首次整理：按天回顾以前的对话，这一段是 ${day} 这一天的。「经过」里要有「### ${md(day)}」一节写这一天；7 天、30 天都从 ${md(day)} 往前算，不要按今天算。「在办」只留到 ${md(day)} 为止还没了结的事。`
}

// pendingNote is the line the summary message carries while days are still
// waiting: what the model can see is the summary so far and the latest part.
export function pendingNote ({ done, total, next, last }) {
  const span = next ? (next === last ? `${md(next)} 的对话` : `${md(next)} 到 ${md(last)} 的对话`) : '更早的对话'
  return `${BACKFILL_HEADING}\n- 以前的对话正在按天整理（已整理 ${done} / ${total} 天），${span}还没进摘要，需要时用 history_search / history_read 找。`
}

export function withNote (summary, note) {
  return [summary, note].filter(Boolean).join('\n\n')
}

// addDay puts a mechanical line for `day` under 经过 (newest first), for a day
// whose summary failed the check twice: the diary still has the day, and the
// person learns where its words are.
export function addDay (summary, day, line) {
  const section = `### ${md(day)}\n- ${line}`
  const lines = String(summary || '').split('\n')
  const at = lines.findIndex((l) => /^##\s*经过\s*$/.test(l))
  if (at < 0) {
    const base = summary ? `${summary}\n\n` : '## 在办\n- 无\n\n## 已定\n- 无\n\n'
    return `${base}## 经过\n${section}`
  }
  lines.splice(at + 1, 0, ...section.split('\n'))
  return lines.join('\n')
}
