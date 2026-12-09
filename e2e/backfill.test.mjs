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
//   a run cut short with one day left, or no longer over budget, never
//   finishes (an ordinary budget checkpoint instead);
//   messages a checkpoint kept pinned are summarized or dropped;
//   a forget during the run leaves the other half of a call/result unit that
//   crosses midnight in the next day's summary request;
//   an overflow during the run cannot shorten the latest step's tool result
//   and ends the turn with an error.
//   forgetting the day a call's result came on leaves the call, summarized
//   the day before, in the summary;
//   messages a turn trimmed during the run are gone for good once it ends;
//   the same message sent twice at once is taken twice.
//   after a restart between a call's day and its result's day, forgetting
//   the call's day still sends the result to the summary model;
//   automatic compaction switched off still starts a first run.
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
  const start = async (script, env = {}) => {
    const scriptFile = file(`script-${++runs}.json`)
    writeFileSync(scriptFile, JSON.stringify(script))
    const rpc = indexProcess(t, home, { MODEL_SCRIPT: scriptFile, MODEL_TRACE: trace, ...env })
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

// A small log written event by event: day(d) is the calendar day d days ago.
function builder (file) {
  const now = new Date()
  const day = d => new Date(now.getFullYear(), now.getMonth(), now.getDate() - d, 9, 0)
  const events = []
  let seq = 0
  let turn = 0
  const push = (type, time, data) => { events.push({ type, seq: ++seq, time: time.toISOString(), data }); return seq }
  const at = (d, h, m = 0) => new Date(day(d).getFullYear(), day(d).getMonth(), day(d).getDate(), h, m)
  const exchange = (d, h, text, answer = '好的。') => {
    turn++
    const s = push('user/message', at(d, h), { id: `u-${seq + 1}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
    push('assistant/message', at(d, h, 1), { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: answer }] }, usage: { inputTokens: 900, outputTokens: 20 } })
    push('turn/end', at(d, h, 1), { reason: { kind: 'completed' } })
    return s
  }
  const save = () => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n')
  }
  return { day: d => localDay(day(d)), at, push, exchange, save, seq: () => seq, nextTurn: () => ++turn }
}

test('上次整理到 8/9 天被打断、剩下的已不超预算：接着把第 9 天整理完；检查点钉住的消息一直原样留着', { timeout: 60000 }, async t => {
  const f = fixture(t, '接着整理只剩一天的首次整理，钉住的消息不丢')
  const b = builder(f.log)
  b.push('session/title', b.at(3, 8), { title: '主会话' })
  const pinnedSeq = b.exchange(3, 9, 'PINNED-REQ 每周一早上提醒我交周报', '记下了。')
  b.exchange(3, 10, `${topic(97, 1)} 小事`)
  b.exchange(2, 10, `${topic(98, 1)} 小事`)
  const throughSeq = b.seq()
  const summary = `## 在办\n- 无\n## 已定\n- 无\n## 经过\n### ${b.day(2).slice(5)}\n- 聊了 ${topic(98, 1)}\n### ${b.day(3).slice(5)}\n- 聊了 ${topic(97, 1)}\n## 去哪找原文\n- history_search`
  b.push('context/checkpoint', b.at(2, 23), { version: 1, compactionId: 'cp-8', throughSeq, keepFromSeq: throughSeq + 2, summary, pinned: [pinnedSeq], slimmed: [], reason: 'first-run', style: 'assistant', backfill: { day: b.day(2), done: 8, total: 9 } })
  for (let i = 1; i <= 3; i++) b.exchange(1, 9 + i, `${topic(99, i)} ` + '帮我看看这份周报的数字对不对，'.repeat(80), `看过了 ${topic(99, i)}，` + '数字大体没问题，'.repeat(400))
  b.save()
  const estimate = Math.ceil(Buffer.byteLength(readFileSync(f.log)) / 3)
  f.check('日志里最后一个检查点是首次整理的第 8 / 9 天，剩下的原文已不超预算', estimate < BUDGET.budgetTokens, `约 ${estimate} token`)

  const rpc = await f.start({ steps: [{ text: '在的' }], summaries: 'days' })
  assert.equal(await f.turn(rpc, 'HELLO-1'), 'completed')
  await f.until(() => f.firstRun().some(e => e.data.backfill.done === 9))
  const last = f.firstRun().at(-1)
  const starts = jsonLines(f.log).filter(e => e.type === 'compaction/start')
  f.check('接着整理最后一天：一个 first-run 检查点，第 9 / 9 天、是剩下的那一天', last.data.backfill.done === 9 && last.data.backfill.total === 9 && last.data.backfill.day === b.day(1) &&
    starts.length === 1 && starts[0].data.reason === 'first-run' && starts[0].data.backfill.index === 9, `${last.data.backfill.day} ${last.data.backfill.done}/${last.data.backfill.total}`)
  f.check('没写普通的 budget 检查点', !jsonLines(f.log).some(e => e.type === 'context/checkpoint' && e.data.reason !== 'first-run'))
  f.check('那一天的摘要有它的「### MM-DD」一节', last.data.summary.includes(`### ${b.day(1).slice(5)}\n- 聊了 ${topic(99, 1)}`))
  const summaryReqs = jsonLines(f.trace).filter(isSummaryReq)
  f.check('钉住的消息原样发给对话模型，不发给写摘要的模型', JSON.stringify(f.lastMain().messages).includes('PINNED-REQ') && !summaryReqs.some(r => JSON.stringify(r.messages).includes('PINNED-REQ')))
  f.check('新检查点仍钉着它', last.data.pinned.includes(pinnedSeq), `pinned ${JSON.stringify(last.data.pinned)}`)
  rpc.child.kill('SIGKILL')
  await rpc.exited

  const again = await f.start({ steps: [{ text: '在的' }], summaries: 'days' })
  assert.equal(await f.turn(again, 'HELLO-2'), 'completed')
  f.check('重启后钉住的消息还在请求里，不再整理', JSON.stringify(f.lastMain().messages).includes('PINNED-REQ') &&
    jsonLines(f.log).filter(e => e.type === 'compaction/start').length === 1)
  await again.call('shutdown')
})

test('整理期间忘掉一天：跨午夜的调用和结果整个不发；超窗时最新一步的长工具结果被缩短后重试', { timeout: 60000 }, async t => {
  const f = fixture(t, '整理期间忘掉一天、整理期间超窗')
  const b = builder(f.log)
  b.push('session/title', b.at(6, 8), { title: '主会话' })
  for (let d = 6; d >= 1; d--) {
    for (let i = 1; i <= 3; i++) b.exchange(d, 9 + i, `${topic(d, i)} ` + '帮我看看这份周报的数字对不对，'.repeat(150), `看过了 ${topic(d, i)}，` + '数字大体没问题，'.repeat(300))
    if (d === 4) {
      // A call just before midnight, its result just after: one unit over two days.
      b.exchange(d, 23, 'CROSS-ASK 帮我读一下合同')
      const turn = b.nextTurn()
      b.push('user/message', b.at(d, 23, 50), { id: 'u-cross', role: 'user', content: [{ type: 'text', text: 'CROSS-ASK2 再读一遍' }], source: { kind: 'user' } })
      b.push('assistant/message', b.at(d, 23, 59), { turn, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-cross', name: 'read', arguments: '{"file_path":"contract.md"}' }] }, usage: { inputTokens: 900, outputTokens: 20 } })
      b.push('tool/result', b.at(d - 1, 0, 1), { message: { role: 'tool', toolCallId: 'c-cross', toolName: 'read', isError: false, content: [{ type: 'text', text: 'CROSS-RESULT 合同原文' }] } })
      b.push('assistant/message', b.at(d - 1, 0, 2), { turn, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '读完了。' }] }, usage: { inputTokens: 900, outputTokens: 20 } })
      b.push('turn/end', b.at(d - 1, 0, 2), { reason: { kind: 'completed' } })
    }
  }
  b.save()
  const big = f.file('big.txt')
  writeFileSync(big, Array.from({ length: 800 }, (_, i) => `BIG-LINE-${i} ` + 'x'.repeat(70)).join('\n'))
  const forgotten = b.day(4)
  const overflow = { error: "This model's maximum context length is 2048 tokens. However, your messages resulted in 3100 tokens." }
  const rpc = await f.start({ steps: [{ text: '在的' }, { calls: [{ name: 'read', id: 'call-big', args: { file_path: big } }] }, overflow, { text: 'answered after retry' }], summaries: 'days', summaryDelayMs: 1000 })
  assert.equal(await f.turn(rpc, 'HELLO-1'), 'completed')
  assert.equal(await f.turn(rpc, `/forget ${forgotten}`), 'completed')
  const atForget = f.firstRun().map(e => e.data.backfill.day)
  f.check(`忘掉 ${forgotten} 时整理还没到那一天`, !atForget.includes(forgotten) && !atForget.includes(b.day(3)), `已整理 ${atForget.length} 天`)

  const kind = await f.turn(rpc, 'READ-BIG 读一下 big.txt')
  const during = f.firstRun().length
  const main = jsonLines(f.trace).filter(r => !isSummaryReq(r))
  const [failed, retried] = main.slice(-2)
  const resultOf = r => JSON.stringify(r.messages.filter(m => m.role === 'toolResult'))
  f.check('整理期间超窗：回合照常完成，没有错误的 turn/end', kind === 'completed' && !jsonLines(f.log).some(e => e.type === 'turn/end' && e.data.reason.kind === 'error'), `回答时已整理 ${during} 天`)
  f.check('重试的请求里，最新一步的长工具结果被缩短', resultOf(failed).includes('BIG-LINE-400') && !resultOf(retried).includes('BIG-LINE-400') && resultOf(retried).length < resultOf(failed).length / 4,
    `${resultOf(failed).length} → ${resultOf(retried).length} 字节`)

  await f.until(() => f.firstRun().some(e => e.data.backfill.done === e.data.backfill.total))
  const n = f.firstRun().at(-1).data.backfill.total
  f.check('超窗发生在整理期间', during < n, `${during} / ${n}`)
  const summaryReqs = jsonLines(f.trace).filter(isSummaryReq)
  const sent = JSON.stringify(summaryReqs.map(r => r.messages))
  f.check('跨午夜的调用和它第二天的结果都没发给写摘要的模型', !sent.includes('CROSS-RESULT') && !sent.includes('CROSS-ASK') && !sent.includes(`TOPIC-d${pad(4)}-`))
  f.check('第二天其余的对话照常整理', summaryReqs.some(r => r.systemPrompt.includes(`这一段是 ${b.day(3)}`) && JSON.stringify(r.messages).includes(topic(3, 1))))
  await rpc.call('shutdown')
})

test('整理期间忘掉调用结果所在的一天：前一天已整理进摘要的那次调用一起删；整理期间截掉的消息整理完放回；同一条消息并发重发只收一次', { timeout: 60000 }, async t => {
  const f = fixture(t, '忘掉跨午夜调用的后一天、截掉的消息放回、并发重发')
  const b = builder(f.log)
  b.push('session/title', b.at(6, 8), { title: '主会话' })
  for (let d = 6; d >= 1; d--) {
    for (let i = 1; i <= 3; i++) b.exchange(d, 9 + i, `${topic(d, i)} ` + '帮我看看这份周报的数字对不对，'.repeat(150), `看过了 ${topic(d, i)}，` + '数字大体没问题，'.repeat(300))
    if (d === 4) {
      const turn = b.nextTurn()
      b.push('user/message', b.at(d, 23, 50), { id: 'u-cross', role: 'user', content: [{ type: 'text', text: 'CROSS-ASK 读一下合同' }], source: { kind: 'user' } })
      b.push('assistant/message', b.at(d, 23, 59), { turn, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-cross', name: 'read', arguments: '{"file_path":"TOPIC-secret.md"}' }] }, usage: { inputTokens: 900, outputTokens: 20 } })
      b.push('tool/result', b.at(d - 1, 0, 1), { message: { role: 'tool', toolCallId: 'c-cross', toolName: 'read', isError: false, content: [{ type: 'text', text: 'CROSS-RESULT 合同原文' }] } })
      b.push('assistant/message', b.at(d - 1, 0, 2), { turn, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '读完了。' }] }, usage: { inputTokens: 900, outputTokens: 20 } })
      b.push('turn/end', b.at(d - 1, 0, 2), { reason: { kind: 'completed' } })
    }
  }
  b.save()
  const big = f.file('big.txt')
  writeFileSync(big, Array.from({ length: 800 }, (_, i) => `BIG-LINE-${i} ` + 'x'.repeat(70)).join('\n'))
  const gate = f.file('gate')
  const overflow = { error: "This model's maximum context length is 2048 tokens. However, your messages resulted in 3100 tokens." }
  const rpc = await f.start({
    steps: [{ text: '在的' }, { calls: [{ name: 'read', id: 'call-big', args: { file_path: big } }] }, overflow, { text: 'answered after retry' }, { text: '在的' }],
    summaries: 'days', summaryDelayMs: 50, summaryGate: { day: b.day(3), file: gate }
  })
  const agent = { systemPrompt: 'Index test', tools: ['read'], compaction: { style: 'assistant', ...BUDGET } }
  const prompt = { sessionId, messageId: 'dup-1', contentBlocks: [{ type: 'text', text: 'HELLO-1' }], agent }
  const answers = await rpc.batch([['session/prompt', prompt], ['session/prompt', prompt]])
  await rpc.call('session/wait', { sessionId })
  const ids = jsonLines(f.log).filter(e => e.type === 'user/message' && e.data.id === 'dup-1').length
  f.check('同一条消息两次同时送到：只记一次、只答一次', ids === 1 && answers.filter(a => a.duplicate).length === 1, JSON.stringify(answers))

  await f.until(() => f.firstRun().some(e => e.data.backfill.day === b.day(4)))
  const callDay = f.firstRun().find(e => e.data.backfill.day === b.day(4))
  f.check('调用那天已整理进摘要，摘要里有那次调用的参数', callDay.data.summary.includes('TOPIC-secret'))
  assert.equal(await f.turn(rpc, `/forget ${b.day(3)}`), 'completed')
  const events = jsonLines(f.log)
  const mark = events.find(e => e.type === 'context/forget')
  const forgetCp = events.find(e => e.type === 'context/checkpoint' && e.data.reason === 'forget')
  f.check('遗忘标记记下跨午夜那次调用所在的前一天', mark?.data.reach?.days?.includes(b.day(4)), JSON.stringify(mark?.data.reach))
  f.check('忘掉结果那天时，摘要被重写，那次调用的参数不在了', forgetCp && !forgetCp.data.summary.includes('TOPIC-secret'))

  const kind = await f.turn(rpc, 'READ-BIG 读一下 big.txt')
  f.check('整理期间超窗，回合照常完成', kind === 'completed')
  writeFileSync(gate, '')
  await f.until(() => f.firstRun().some(e => e.data.backfill.done === e.data.backfill.total))
  const after = jsonLines(f.log).filter(e => e.type === 'context/checkpoint' && e.seq > mark.seq)
  f.check('遗忘之后的检查点都没有那次调用的参数', after.length > 0 && after.every(e => !e.data.summary.includes('TOPIC-secret')), `${after.length} 个`)
  const doneAt = jsonLines(f.trace).length
  assert.equal(await f.turn(rpc, '/compact'), 'completed')
  assert.equal(await f.turn(rpc, 'AFTER 整理完了'), 'completed')
  const later = jsonLines(f.trace).slice(doneAt)
  const kept = later.some(r => JSON.stringify(r.messages).includes(topic(1, 3)))
  f.check('超窗时截掉的保留区消息，整理完放回上下文：之后的摘要或请求里有它', kept && JSON.stringify(f.lastMain().messages).includes('READ-BIG'))
  await rpc.call('shutdown')
})

// The 6-day log of the previous case: a call at 23:59 four days ago, its
// result at 00:01 three days ago.
function crossLog (f) {
  const b = builder(f.log)
  b.push('session/title', b.at(6, 8), { title: '主会话' })
  for (let d = 6; d >= 1; d--) {
    for (let i = 1; i <= 3; i++) b.exchange(d, 9 + i, `${topic(d, i)} ` + '帮我看看这份周报的数字对不对，'.repeat(150), `看过了 ${topic(d, i)}，` + '数字大体没问题，'.repeat(300))
    if (d === 4) {
      const turn = b.nextTurn()
      b.push('user/message', b.at(d, 23, 50), { id: 'u-cross', role: 'user', content: [{ type: 'text', text: 'CROSS-ASK 读一下合同' }], source: { kind: 'user' } })
      b.push('assistant/message', b.at(d, 23, 59), { turn, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-cross', name: 'read', arguments: '{"file_path":"TOPIC-secret.md"}' }] }, usage: { inputTokens: 900, outputTokens: 20 } })
      b.push('tool/result', b.at(d - 1, 0, 1), { message: { role: 'tool', toolCallId: 'c-cross', toolName: 'read', isError: false, content: [{ type: 'text', text: 'CROSS-RESULT 合同原文' }] } })
      b.push('assistant/message', b.at(d - 1, 0, 2), { turn, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '读完了。' }] }, usage: { inputTokens: 900, outputTokens: 20 } })
      b.push('turn/end', b.at(d - 1, 0, 2), { reason: { kind: 'completed' } })
    }
  }
  b.save()
  return b
}

test('调用那天整理完、进程重启后再忘掉它：第二天的结果也不发；关掉自动压缩时不整理', { timeout: 60000 }, async t => {
  const f = fixture(t, '跨重启忘掉调用那天、关掉自动压缩')
  const b = crossLog(f)
  const gate = f.file('gate')
  const script = { steps: [{ text: '在的' }], summaries: 'days', summaryDelayMs: 50, summaryGate: { day: b.day(3), file: gate } }
  const rpc = await f.start(script)
  assert.equal(await f.turn(rpc, 'HELLO-1'), 'completed')
  await f.until(() => f.firstRun().some(e => e.data.backfill.day === b.day(4)))
  rpc.child.kill('SIGKILL')
  await rpc.exited
  const cp = f.firstRun().at(-1)
  const keep = jsonLines(f.log).find(e => e.seq === cp.data.keepFromSeq)
  f.check('杀掉时最后一个检查点是调用那天，恢复从第二天的那条结果开始', cp.data.backfill.day === b.day(4) && keep?.type === 'tool/result', `keepFromSeq ${cp.data.keepFromSeq} 是 ${keep?.type}`)

  const again = await f.start({ ...script, steps: [{ text: '在的' }, { text: '在的' }] })
  assert.equal(await f.turn(again, 'HELLO-2'), 'completed')
  const sent = jsonLines(f.trace).length
  assert.equal(await f.turn(again, `/forget ${b.day(4)}`), 'completed')
  const mark = jsonLines(f.log).find(e => e.type === 'context/forget')
  f.check('遗忘标记记下第二天那条结果', mark?.data.reach?.days?.includes(b.day(3)) && mark.data.reach.toSeq >= cp.data.keepFromSeq, JSON.stringify(mark?.data.reach))
  writeFileSync(gate, '')
  await f.until(() => f.firstRun().some(e => e.data.backfill.done === e.data.backfill.total))
  assert.equal(await f.turn(again, 'AFTER'), 'completed')
  const later = jsonLines(f.trace).slice(sent)
  f.check('之后写摘要的请求和对话请求里都没有那条结果', later.length > 0 && !later.some(r => JSON.stringify(r.messages).includes('CROSS-RESULT')), `${later.length} 个请求`)
  await again.call('shutdown')

  const g = fixture(t, '关掉自动压缩')
  crossLog(g)
  const off = await g.start({ steps: [{ text: '在的' }], summaries: 'days' }, { ALCOVE_COMPACTION: JSON.stringify({ auto: false }) })
  await off.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: 'HELLO' }], agent: { systemPrompt: 'Index test', tools: ['read'], compaction: { style: 'assistant', always: false, ...BUDGET } } })
  await off.call('session/wait', { sessionId })
  await delay(300)
  g.check('agent 写 always: false、ALCOVE_COMPACTION 关掉 auto：不开始首次整理，也不调写摘要的模型', !g.firstRun().length && !jsonLines(g.trace).some(isSummaryReq))
  await off.call('shutdown')
})
