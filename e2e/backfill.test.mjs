// ADR 0010 I5 acceptance (runtime part): 首次整理. A main Session log of 40
// days in the shape the assistant writes (channel headers, tool calls and long
// results, old compaction/summary events without bounds, a forgotten day),
// far over the budget and with no checkpoint, is restored by a new runtime.
// Failure modes covered:
//   the first turn after the upgrade sends the whole history (overflow), or
//   waits for every day to be summarized before answering;
//   days are summarized in one go (no day summaries for the diary) or out of
//   order, or a day is skipped or summarized twice;
//   a forgotten day reaches the summary model or a summary;
//   a summary without the day's section is taken as the day's summary;
//   the progress cannot be followed (no index/total on the events);
//   after the run the context is still over budget, or a restart runs it again;
//   a kill midway starts over from the first day (or loses the count).
// Each case appends its evidence to e2e/report/backfill.md.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test, { after } from 'node:test'
import { indexProcess, tempHome } from './harness.mjs'

const sessionId = 'orchestrator-test'
const SUMMARY_HEADER = '[之前对话的摘要'
const DAYS = 40
const FORGOTTEN = 12
const BAD = 20
const BUDGET = { budgetTokens: 30000, retainTokens: 6000 }
const report = []
const jsonLines = file => existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }) : []
const textOf = m => (typeof m.content === 'string' ? m.content : m.content.map(b => b.text ?? b.thinking ?? (b.type === 'toolCall' ? `<call ${b.id}>` : '')).join(''))
const isSummaryReq = r => !r.tools.length && /滚动摘要|进度摘要/.test(r.systemPrompt)
const tokens = r => Math.ceil(Buffer.byteLength(JSON.stringify(r.messages) + r.systemPrompt) / 3)
const pad = n => String(n).padStart(2, '0')
const localDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const topic = (d, i) => `TOPIC-d${pad(d)}-${i}`

// days[d - 1] is the calendar day of day d (1 = oldest, DAYS = yesterday).
function calendar () {
  const now = new Date()
  return Array.from({ length: DAYS }, (_, i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - DAYS + i, 9, 0))
}

// writeLog writes the old main Session: per day three exchanges, one with a
// tool call and a long result; the old engine's agent without compaction; old
// compaction/summary events; day FORGOTTEN forgotten on its evening.
function writeLog (file) {
  const days = calendar()
  const events = []
  let seq = 0
  let turn = 0
  const at = (d, minutes) => new Date(days[d - 1].getTime() + minutes * 60000).toISOString()
  const push = (type, time, data) => events.push({ type, seq: ++seq, time, data })
  push('session/agent', at(1, 0), { systemPrompt: 'old daily dispatch prompt', tools: ['read'] })
  push('session/title', at(1, 0), { title: '主会话' })
  for (let d = 1; d <= DAYS; d++) {
    const from = seq + 1
    for (let i = 1; i <= 3; i++) {
      const t = at(d, i * 90)
      const stamp = t.slice(5, 10) + ' ' + new Date(t).toTimeString().slice(0, 5)
      turn++
      push('user/message', t, { id: `m-${d}-${i}`, role: 'user', content: [{ type: 'text', text: `[飞书 · ${stamp} · trigger_id lark-${d}-${i}]\n第 ${d} 天第 ${i} 件事 ${topic(d, i)}：` + '帮我看看这份周报的数字对不对，'.repeat(40) }], source: { kind: 'plugin' } })
      if (i === 2) {
        push('assistant/message', t, { turn, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: `c-${d}`, name: 'read', arguments: '{"file_path":"weekly.md"}' }] }, usage: { inputTokens: 900, outputTokens: 20 } })
        push('tool/result', t, { message: { role: 'tool', toolCallId: `c-${d}`, toolName: 'read', isError: false, content: [{ type: 'text', text: `周报 ${topic(d, i)} 原文：` + '本周完成指标若干，'.repeat(400) }] } })
      }
      push('assistant/message', t, { turn, step: i === 2 ? 2 : 1, message: { role: 'assistant', content: [{ type: 'text', text: `看过了，${topic(d, i)} 这件事` + '数字大体没问题，'.repeat(60) }] }, usage: { inputTokens: 1000, outputTokens: 200 } })
      push('turn/end', t, { reason: { kind: 'completed' } })
    }
    if (d % 10 === 0) push('compaction/summary', at(d, 400), { compactionId: `old-${d}`, turn, summary: [{ type: 'text', text: 'old summary without bounds' }] })
    if (d === FORGOTTEN) push('context/forget', at(d, 600), { day: localDay(days[d - 1]), fromSeq: from, toSeq: seq, at: at(d, 600) })
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n')
  return { days, bytes: Buffer.byteLength(readFileSync(file)) }
}

function fixture (t, name) {
  const home = tempHome(t)
  const file = n => fileURLToPath(new URL(n, home))
  const trace = file('model.jsonl')
  const log = join(file('.'), 'sessions', sessionId, 'events.jsonl')
  const evidence = { name, checks: [] }
  report.push(evidence)
  const check = (label, ok, detail) => {
    evidence.checks.push({ label, ok: Boolean(ok), detail })
    assert.ok(ok, `${label}${detail ? `: ${detail}` : ''}`)
  }
  let runs = 0
  const start = async (script) => {
    const scriptFile = file(`script-${++runs}.json`)
    writeFileSync(scriptFile, JSON.stringify(script))
    const rpc = indexProcess(t, home, { MODEL_SCRIPT: scriptFile, MODEL_TRACE: trace })
    await rpc.call('initialize', { provider: 'parent', model: 'main' })
    return rpc
  }
  const agent = { systemPrompt: 'Index test', tools: ['read'], compaction: { style: 'assistant', ...BUDGET } }
  const turn = async (rpc, text) => {
    await rpc.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }], agent })
    await rpc.call('session/wait', { sessionId })
    return jsonLines(log).filter(e => e.type === 'turn/end').at(-1)?.data.reason.kind
  }
  const firstRun = () => jsonLines(log).filter(e => e.type === 'context/checkpoint' && e.data.reason === 'first-run')
  const until = async (ok, ms = 60000) => {
    const end = Date.now() + ms
    while (!ok()) {
      if (Date.now() > end) throw new Error('timed out')
      await delay(50)
    }
  }
  const lastMain = () => jsonLines(trace).filter(r => !isSummaryReq(r)).at(-1)
  return { file, trace, log, start, turn, check, evidence, firstRun, until, lastMain }
}

after(() => {
  const dir = fileURLToPath(new URL('./report/', import.meta.url))
  mkdirSync(dir, { recursive: true })
  const lines = [
    '# ADR 0010 I5 · 首次整理（运行时）端到端验收',
    '',
    `\`node --test e2e/backfill.test.mjs\` · ${process.platform}/${process.arch} · node ${process.version} · ${new Date().toISOString().slice(0, 10)}`,
    '',
    `一份 ${DAYS} 天的旧主会话日志（飞书抬头、工具调用和长结果、旧版无边界的 compaction/summary、第 ${FORGOTTEN} 天已忘掉），没有检查点，远超预算（${BUDGET.budgetTokens} token）。假模型按天写摘要（\`e2e/model-fixture.mjs\` 的 \`summaries: "days"\`），第 ${BAD} 天故意漏掉那一天的节；运行时、RPC、会话日志都是真的。`,
    ''
  ]
  for (const { name, checks } of report) {
    lines.push(`## ${name}`, '')
    for (const c of checks) lines.push(`- ${c.ok ? 'PASS' : 'FAIL'} ${c.label}${c.detail ? `（${c.detail}）` : ''}`)
    lines.push('')
  }
  writeFileSync(join(dir, 'backfill.md'), lines.join('\n'))
})

test('首次整理：按天写摘要、进度可查、期间照常回答、整理完在预算内、重启不再整理', { timeout: 120000 }, async t => {
  const f = fixture(t, '几十天的旧日志升级后第一次恢复')
  const { days, bytes } = writeLog(f.log)
  const estimate = Math.ceil(bytes / 3)
  f.check('旧日志远超预算、没有检查点', estimate > BUDGET.budgetTokens * 5 && !jsonLines(f.log).some(e => e.type === 'context/checkpoint'), `约 ${estimate} token，预算 ${BUDGET.budgetTokens}`)
  const badDay = localDay(days[BAD - 1])
  const rpc = await f.start({ steps: Array(6).fill({ text: '在的' }), summaries: 'days', summaryDelayMs: 150, badDays: [badDay] })

  assert.equal(await f.turn(rpc, 'HELLO-1 在吗'), 'completed')
  const first = f.lastMain()
  const head = textOf(first.messages[0])
  const total = f.firstRun().length
  f.check('升级后第一句话照常回答，不等整理完', total < DAYS - 1, `回答时已整理 ${total} 天`)
  f.check('这一句的请求以摘要消息开头，写明以前的对话正在按天整理、用 history_search 找', head.startsWith(SUMMARY_HEADER) && /以前的对话正在按天整理（已整理 \d+ \/ \d+ 天）/.test(head) && head.includes('history_search'), head.slice(0, 120).replace(/\n/g, ' '))
  f.check('这一句的请求在预算内（机械截断），不带最早几天的原文', tokens(first) < BUDGET.budgetTokens && ![1, 2, 3].some(d => JSON.stringify(first.messages).includes(topic(d, 1))), `约 ${tokens(first)} token`)

  await f.until(() => f.firstRun().length >= 3)
  assert.equal(await f.turn(rpc, 'HELLO-2 整理到哪了'), 'completed')
  const during = f.firstRun().length
  const second = f.lastMain()
  f.check('整理期间再说一句也照常回答', during < DAYS - 1 && tokens(second) < BUDGET.budgetTokens, `回答时已整理 ${during} 天，请求约 ${tokens(second)} token`)
  f.check('整理期间的请求里，摘要已带上整理完的天', /### \d{2}-\d{2}/.test(textOf(second.messages[0])))

  await f.until(() => f.firstRun().some(e => e.data.backfill.done === e.data.backfill.total))
  const events = jsonLines(f.log)
  const starts = events.filter(e => e.type === 'compaction/start' && e.data.reason === 'first-run')
  const checkpoints = f.firstRun()
  const n = checkpoints.at(-1).data.backfill.total
  f.check('每天一个 compaction/start 带进度（第几天 / 共几天），从 1 数到总数', starts.length === n && starts.every((e, i) => e.data.backfill.index === i + 1 && e.data.backfill.total === n), `共 ${n} 天`)
  f.check('每天一个检查点，按日期顺序、天数不重不漏', checkpoints.length === n && checkpoints.every((e, i) => e.data.backfill.done === i + 1) &&
    new Set(checkpoints.map(e => e.data.backfill.day)).size === n && checkpoints.every((e, i) => !i || e.data.backfill.day > checkpoints[i - 1].data.backfill.day))
  f.check('检查点的边界依次推进（throughSeq < keepFromSeq，前一天的 keepFromSeq 不晚于后一天的 throughSeq）',
    checkpoints.every((e, i) => e.data.throughSeq < e.data.keepFromSeq && (!i || checkpoints[i - 1].data.keepFromSeq <= e.data.throughSeq)))
  const summaryReqs = jsonLines(f.trace).filter(isSummaryReq)
  f.check(`忘掉的第 ${FORGOTTEN} 天没发给写摘要的模型，也不在任何摘要里`, !summaryReqs.some(r => JSON.stringify(r.messages).includes(`TOPIC-d${FORGOTTEN}-`)) &&
    !checkpoints.some(e => e.data.summary.includes(`### ${localDay(days[FORGOTTEN - 1]).slice(5)}`)))
  const covered = days.map((d, i) => ({ d: i + 1, day: localDay(d) })).filter(x => x.d !== FORGOTTEN && x.d !== BAD &&
    checkpoints.some(e => e.data.backfill.day === x.day))
  f.check('整理过的每一天，它那一天的检查点摘要里有「### MM-DD」一节、写着那天聊的事', covered.length > 0 && covered.every(x => {
    const own = checkpoints.find(e => e.data.backfill.day === x.day).data.summary
    return own.includes(`### ${x.day.slice(5)}\n- 聊了 ${topic(x.d, 1)}`)
  }), `${covered.length} 天`)
  const bad = checkpoints.find(e => e.data.backfill.day === badDay)
  f.check(`第 ${BAD} 天写摘要的模型两次都漏了那一天：退为一行机械说明（degraded），不算成功`, bad?.data.degraded === true && bad.data.summary.includes(`### ${badDay.slice(5)}\n- 这天的对话没能总结`) &&
    summaryReqs.filter(r => r.systemPrompt.includes(`这一段是 ${badDay}`)).length === 3)

  assert.equal(await f.turn(rpc, 'HELLO-3 整理完了吗'), 'completed')
  const done = f.lastMain()
  f.check('整理完的上下文：摘要开头、不再有「还在整理」、在预算内', textOf(done.messages[0]).startsWith(SUMMARY_HEADER) && !textOf(done.messages[0]).includes('还在整理') && tokens(done) < BUDGET.budgetTokens, `约 ${tokens(done)} token`)
  rpc.child.kill('SIGKILL')
  await rpc.exited

  const again = await f.start({ steps: [{ text: '在的' }], summaries: 'days' })
  assert.equal(await f.turn(again, 'HELLO-4 重启后'), 'completed')
  const restored = f.lastMain()
  f.check('重启后恢复：以摘要开头、在预算内、不再重新整理', textOf(restored.messages[0]).startsWith(SUMMARY_HEADER) && tokens(restored) < BUDGET.budgetTokens &&
    jsonLines(f.log).filter(e => e.type === 'compaction/start' && e.data.reason === 'first-run').length === n, `约 ${tokens(restored)} token`)
  await again.call('shutdown')
})

test('整理到一半被杀：重启后接着整理，不从头来，总天数不变', { timeout: 120000 }, async t => {
  const f = fixture(t, '整理中途强杀再恢复')
  writeLog(f.log)
  const rpc = await f.start({ steps: [{ text: '在的' }], summaries: 'days', summaryDelayMs: 150 })
  assert.equal(await f.turn(rpc, 'HELLO-1'), 'completed')
  await f.until(() => f.firstRun().length >= 5)
  rpc.child.kill('SIGKILL')
  await rpc.exited
  const before = f.firstRun()
  const k = before.at(-1).data.backfill.done
  const total = before.at(-1).data.backfill.total
  const sentBefore = jsonLines(f.trace).filter(isSummaryReq).length

  const again = await f.start({ steps: [{ text: '在的' }], summaries: 'days' })
  assert.equal(await f.turn(again, 'HELLO-2'), 'completed')
  await f.until(() => f.firstRun().some(e => e.data.backfill.done === e.data.backfill.total))
  const after = f.firstRun().slice(before.length)
  const starts = jsonLines(f.log).filter(e => e.type === 'compaction/start' && e.data.reason === 'first-run')
  f.check('重启后第一个整理的是第 k+1 天，总天数和之前一样', after[0]?.data.backfill.done === k + 1 && after.every(e => e.data.backfill.total === total), `杀掉时已整理 ${k} / ${total} 天`)
  const resent = jsonLines(f.trace).filter(isSummaryReq).slice(sentBefore)
  const doneDays = before.map(e => e.data.backfill.day)
  f.check('已整理过的天不再发给写摘要的模型', !resent.some(r => doneDays.some(day => r.systemPrompt.includes(`这一段是 ${day}`))), `重启后写摘要 ${resent.length} 次`)
  f.check('杀掉时那一天只留下孤立的 compaction/start（没有半个检查点），重启后重新整理', starts.length - f.firstRun().length <= 1 && after[0]?.data.backfill.day === starts.findLast(e => e.data.backfill.index === k + 1)?.data.backfill.day)
  await again.call('shutdown')
})
