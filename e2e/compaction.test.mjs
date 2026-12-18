// ADR 0010 I2 acceptance: the long-lived main session's compaction, with a
// scripted model and a small budget. Failure modes covered:
//   restore ignores the checkpoint (full history comes back after restart);
//   a mid-turn cut separates a tool call from its result, or drops the turn's request;
//   a failed summary stalls the session or silently loses history;
//   a kill before the checkpoint leaves a half-compacted context;
//   a context-overflow error ends the turn instead of compacting and retrying;
//   a model capped far below its window (ALCOVE_COMPACTION scaled by cap /
//   window) keeps nearly the whole budget verbatim, so it compacts every turn
//   and /compact does nothing;
//   real usage runs far above the bytes/3 estimate (screenshots, resent
//   reasoning), so a long turn "still fits" by estimate, compaction silently
//   does nothing and the turn ends `completed` with an empty answer at the window;
//   a reasoning-only step cut at the length limit is taken as the answer;
//   a turn that only reads compacts again and again, each compaction trimming
//   what it just read, and never stops (it must stop and say why, and a turn
//   that keeps saying or doing something must not be stopped);
//   a mid-turn summary is written without the turn's request, so it reports
//   the request missing and sends the model to look for it.
//   the main session compacts at a fixed 128K whatever the model's window, or,
//   with that ceiling gone, ignores the cap the owner set on the model.
// Each case appends its evidence to e2e/report/compaction.md.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test, { after } from 'node:test'
import { indexProcess, tempHome } from './harness.mjs'

const sessionId = 'orchestrator-test'
const SUMMARY_HEADER = '[之前对话的摘要'
const NOTE = '刚才整理记忆没成功，更早的细节我得翻记录才想得起来。'
const report = []
const jsonLines = file => existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }) : []
const textOf = m => (typeof m.content === 'string' ? m.content : m.content.map(b => b.text ?? b.thinking ?? (b.type === 'toolCall' ? `<call ${b.id}>` : '')).join(''))
const proj = messages => messages.filter(m => !textOf(m).startsWith('<system-reminder>')).map(m => `${m.role}:${m.role === 'toolResult' ? `<result ${m.toolCallId}>` : ''}${textOf(m)}`)
const isSummaryReq = r => !r.tools.length && /滚动摘要|进度摘要/.test(r.systemPrompt)
const pad = (marker, n = 1200) => `${marker} ` + 'x'.repeat(n)

// compaction null: no agent.compaction, the session follows ALCOVE_COMPACTION
// like a workspace task or a subagent.
function agent (compaction) {
  return { systemPrompt: 'Index test', tools: ['read'], ...(compaction === null ? {} : { compaction: { style: 'assistant', ...compaction } }) }
}

// alcoveCompaction is ALCOVE_COMPACTION as Alcove sends it for a model whose
// credential caps its context below the window (precinct-alcove
// internal/app/app.go tuning): both ratios scaled by cap / window.
function alcoveCompaction (cap, window, pct = 80) {
  const scale = cap && cap < window ? cap / window : 1
  return JSON.stringify({ auto: true, thresholdRatio: pct / 100 * scale, retainRatio: 0.16 * scale })
}

function fixture (t, name, evidence = { name, checks: [] }) {
  const home = tempHome(t)
  const file = n => fileURLToPath(new URL(n, home))
  const trace = file('model.jsonl')
  const log = join(file('.'), 'sessions', sessionId, 'events.jsonl')
  if (!report.includes(evidence)) report.push(evidence)
  const check = (label, ok, detail) => {
    evidence.checks.push({ label, ok: Boolean(ok), detail })
    assert.ok(ok, `${label}${detail ? `: ${detail}` : ''}`)
  }
  let runs = 0
  const start = async (script, window = '262144', env = {}) => {
    const scriptFile = file(`script-${++runs}.json`)
    writeFileSync(scriptFile, JSON.stringify(script))
    const rpc = indexProcess(t, home, { MODEL_SCRIPT: scriptFile, MODEL_TRACE: trace, FIXTURE_CONTEXT_WINDOW: window, ...env })
    await rpc.call('initialize', { provider: 'parent', model: 'main' })
    return rpc
  }
  const turn = async (rpc, text, compaction) => {
    await rpc.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }], agent: agent(compaction) })
    await rpc.call('session/wait', { sessionId })
    return jsonLines(log).filter(e => e.type === 'turn/end').at(-1)?.data.reason.kind
  }
  return { file, trace, log, start, turn, check, evidence }
}

after(() => {
  const dir = fileURLToPath(new URL('./report/', import.meta.url))
  mkdirSync(dir, { recursive: true })
  const lines = [
    '# ADR 0010 I2 · 主会话压缩端到端验收',
    '',
    `\`node --test e2e/compaction.test.mjs\` · ${process.platform}/${process.arch} · node ${process.version} · ${new Date().toISOString().slice(0, 10)}`,
    '',
    '假模型（`e2e/model-fixture.mjs`，写摘要的请求单独排队）、小预算（`agent.compaction`，⑥ 用 Alcove 按上限折算的 `ALCOVE_COMPACTION`）；运行时、RPC、工具和会话日志都是真的。',
    ''
  ]
  for (const { name, checks } of report) {
    lines.push(`## ${name}`, '')
    for (const c of checks) lines.push(`- ${c.ok ? 'PASS' : 'FAIL'} ${c.label}${c.detail ? `（${c.detail}）` : ''}`)
    lines.push('')
  }
  writeFileSync(join(dir, 'compaction.md'), lines.join('\n'))
})

test('① 压缩后杀掉再恢复：请求以摘要开头、不含被压掉的原文', { timeout: 30000 }, async t => {
  const f = fixture(t, '① 压缩后杀掉运行时再恢复')
  const budget = { budgetTokens: 1500, retainTokens: 500 }
  const first = await f.start({ steps: Array(8).fill({}) })
  for (let i = 1; i <= 5; i++) assert.equal(await f.turn(first, pad(`TURN-${i}`), budget), 'completed')
  const events = jsonLines(f.log)
  const checkpoint = events.findLast(e => e.type === 'context/checkpoint')
  f.check('预算内放不下时写出 context/checkpoint', checkpoint, checkpoint && `throughSeq ${checkpoint.data.throughSeq}，keepFromSeq ${checkpoint.data.keepFromSeq}`)
  f.check('检查点带 version 1、摘要三节、reason budget', checkpoint.data.version === 1 && /## 在办[\s\S]*## 已定[\s\S]*## 经过/.test(checkpoint.data.summary) &&
    events.find(e => e.type === 'compaction/start' && e.data.compactionId === checkpoint.data.compactionId)?.data.reason === 'budget')
  const beforeKill = jsonLines(f.trace).filter(r => !isSummaryReq(r)).at(-1)
  first.child.kill('SIGKILL')
  await first.exited

  const second = await f.start({ steps: [{}] })
  assert.equal(await f.turn(second, 'AFTER-RESTART', budget), 'completed')
  const restored = jsonLines(f.trace).filter(r => !isSummaryReq(r)).at(-1)
  const texts = proj(restored.messages)
  f.check('恢复后发给模型的请求以摘要开头', texts[0].startsWith(`user:${SUMMARY_HEADER}`), texts[0].slice(0, 40))
  const dropped = [1, 2, 3, 4, 5].filter(i => checkpoint.data.throughSeq >= events.find(e => e.type === 'user/message' && e.data.content[0].text.startsWith(`TURN-${i} `)).seq)
  f.check('请求里不含被压掉的原文', dropped.length > 0 && dropped.every(i => !texts.some(x => x.includes(`TURN-${i} `))), `压掉 TURN-${dropped.join('/')}`)
  f.check('恢复出的上下文与杀掉前最后一次请求一致（加上它的回答和新的一句）',
    JSON.stringify(texts) === JSON.stringify([...proj(beforeKill.messages), 'assistant:done', 'user:AFTER-RESTART']))
  f.check('恢复后这一回合不再重复压缩', jsonLines(f.log).filter(e => e.type === 'context/checkpoint').length === events.filter(e => e.type === 'context/checkpoint').length)
  await second.call('shutdown')
})

test('② 回合中途压缩：工具调用与结果不拆开，回合照常结束；瘦身不调模型', { timeout: 30000 }, async t => {
  const f = fixture(t, '② 回合中途压缩')
  writeFileSync(f.file('page.txt'), Array.from({ length: 3 }, (_, i) => `PAGE-LINE-${i} ` + 'y'.repeat(1100)).join('\n'))
  const steps = Array.from({ length: 8 }, (_, i) => ({ calls: [{ name: 'read', id: `call-${i + 1}`, args: { file_path: 'page.txt' } }] }))
  const rpc = await f.start({ steps: [...steps, { text: 'all pages read' }] })
  assert.equal(await f.turn(rpc, 'INVESTIGATE the pages', { budgetTokens: 3000, retainTokens: 1200 }), 'completed')
  const events = jsonLines(f.log)
  const requests = jsonLines(f.trace)
  const main = requests.filter(r => !isSummaryReq(r))
  const summaries = requests.filter(isSummaryReq)
  f.check('一个回合里发生了压缩', summaries.length >= 1, `${summaries.length} 次写摘要`)
  f.check('回合中途的摘要要求写「本回合进展」', summaries.every(r => r.systemPrompt.includes('## 本回合进展')))
  const lastEnd = events.findLast(e => e.type === 'turn/end')
  f.check('回合照常结束，最后回答送达', lastEnd.data.reason.kind === 'completed' && events.findLast(e => e.type === 'assistant/message').data.message.content[0].text === 'all pages read')
  const paired = main.every(r => {
    const open = new Set()
    for (const m of r.messages) {
      if (m.role === 'assistant') {
        if (open.size) return false
        for (const b of m.content) if (b.type === 'toolCall') open.add(b.id)
      } else if (m.role === 'toolResult') {
        if (!open.delete(m.toolCallId)) return false
      } else if (open.size) return false
    }
    return open.size === 0
  })
  f.check('每个发给模型的请求里，工具调用都紧跟它的结果、没有孤立的结果', paired, `${main.length} 个请求`)
  const afterCompaction = main.filter(r => proj(r.messages)[0].startsWith(`user:${SUMMARY_HEADER}`))
  f.check('压缩后的请求：摘要之后紧接这一回合主人的原话（钉住）', afterCompaction.length > 0 && afterCompaction.every(r => proj(r.messages)[1] === 'user:INVESTIGATE the pages'))
  const userSeq = events.find(e => e.type === 'user/message').seq
  f.check('检查点的 pinned 记着这句原话的 seq', events.filter(e => e.type === 'context/checkpoint').every(e => e.data.pinned.includes(userSeq)))
  f.check('压缩后的请求都不超过预算的估算（字节 ÷ 3）', main.every(r => Math.ceil(Buffer.byteLength(JSON.stringify(r.messages)) / 3) < 3000 * 1.5))
  await rpc.call('shutdown')

  // Restore after a mid-turn checkpoint keeps the pin and the pairs.
  const again = await f.start({ steps: [{}] })
  assert.equal(await f.turn(again, 'NEXT', { budgetTokens: 100000, retainTokens: 20000 }), 'completed')
  const resumed = proj(jsonLines(f.trace).filter(r => !isSummaryReq(r)).at(-1).messages)
  f.check('重启恢复：摘要、钉住的原话、按回合对齐的尾部', resumed[0].startsWith(`user:${SUMMARY_HEADER}`) && resumed.includes('user:INVESTIGATE the pages') && resumed.at(-1) === 'user:NEXT')
  await again.call('shutdown')
})

test('② 瘦身：保留区外的长工具结果只留头尾，够了就不写摘要', { timeout: 30000 }, async t => {
  const f = fixture(t, '② 瘦身')
  writeFileSync(f.file('huge.txt'), Array.from({ length: 5 }, (_, i) => `HUGE-${i} ` + 'z'.repeat(1900)).join('\n'))
  const call = id => ({ calls: [{ name: 'read', id, args: { file_path: 'huge.txt' } }] })
  const rpc = await f.start({ steps: [call('call-a'), call('call-b'), { text: 'read twice' }] })
  assert.equal(await f.turn(rpc, 'READ twice', { budgetTokens: 5000, retainTokens: 1000 }), 'completed')
  const requests = jsonLines(f.trace)
  const last = requests.at(-1)
  const slim = last.messages.find(m => m.toolCallId === 'call-a')
  f.check('没有写摘要的请求', !requests.some(isSummaryReq))
  f.check('较早的结果被瘦身：头尾各 800 字加一行说明', /\[已省略 \d+ 字，见 history_read seq:\d+\]/.test(slim.content[0].text) && slim.content[0].text.length < 2000, `${slim.content[0].text.length} 字`)
  f.check('最近一步的结果原样保留', last.messages.find(m => m.toolCallId === 'call-b').content[0].text.length > 9000)
  f.check('compaction/end 记 outcome slimmed', jsonLines(f.log).some(e => e.type === 'compaction/end' && e.data.outcome === 'slimmed'))
  await rpc.call('shutdown')
})

test('③ 写摘要失败：降级为机械截断，照常回答并带一句说明', { timeout: 30000 }, async t => {
  const f = fixture(t, '③ 写摘要失败降级')
  const budget = { budgetTokens: 1500, retainTokens: 500 }
  const rpc = await f.start({ steps: Array(6).fill({}), summaries: [{ error: 'summary model 500' }, { error: 'summary model 500' }] })
  let kinds = []
  for (let i = 1; i <= 5; i++) kinds.push(await f.turn(rpc, pad(`TURN-${i}`), budget))
  f.check('每一回合都正常结束', kinds.every(k => k === 'completed'), kinds.join(','))
  const events = jsonLines(f.log)
  const requests = jsonLines(f.trace)
  // Queued summaries: two failures, then the fixture's default succeeds on the first try.
  const outcomes = events.filter(e => e.type === 'compaction/end').map(e => e.data.outcome)
  const summaryCount = requests.filter(isSummaryReq).length
  f.check('回合中途写摘要只试 2 次，失败后降级', outcomes[0] === 'truncated' && summaryCount === 2 + outcomes.slice(1).filter(o => o === 'summarized').length,
    `压缩结果 ${outcomes.join('、')}；共 ${summaryCount} 次写摘要请求`)
  const cp = events.find(e => e.type === 'context/checkpoint')
  f.check('写了带 degraded 的检查点，摘要里说明哪几天没能总结、可以 history_search', cp?.data.degraded === true && /\d\d-\d\d.*的对话没能总结，可以用 history_search 找/.test(cp.data.summary))
  const end = events.find(e => e.type === 'compaction/end' && e.data.outcome === 'truncated')
  f.check('compaction/end 带失败原因', /summary model 500/.test(end.data.error))
  const answer = events.find(e => e.type === 'assistant/message' && e.seq > cp.seq).data.message.content.map(b => b.text).join('\n')
  f.check('这一回合的回答末尾带一句说明', answer.endsWith(NOTE), answer)
  const next = requests.filter(r => !isSummaryReq(r)).find(r => proj(r.messages)[0].startsWith(`user:${SUMMARY_HEADER}`))
  f.check('截断后的请求不含丢掉的原文', next && !proj(next.messages).some(x => x.includes('TURN-1 ')))
  f.check('说明只出现一次', events.filter(e => e.type === 'assistant/message' && e.data.message.content.some(b => b.text === NOTE)).length === 1)
  await rpc.call('shutdown')
})

test('④ 写检查点前强杀：恢复后上下文与压缩前一致，下次重新压', { timeout: 30000 }, async t => {
  const f = fixture(t, '④ 写检查点前强杀')
  const budget = { budgetTokens: 1500, retainTokens: 500 }
  const gate = f.file('never')
  const first = await f.start({ steps: Array(6).fill({}), summaries: [{ gate }] })
  const ends = () => jsonLines(f.log).filter(e => e.type === 'turn/end').length
  for (let i = 1; i <= 5 && !jsonLines(f.trace).some(isSummaryReq); i++) {
    const ended = ends()
    await first.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: pad(`TURN-${i}`) }], agent: agent(budget) })
    while (ends() === ended && !jsonLines(f.trace).some(isSummaryReq)) await delay(10)
  }
  f.check('压缩开始后卡在写摘要的请求上', jsonLines(f.trace).some(isSummaryReq))
  const preRequests = jsonLines(f.trace).filter(r => !isSummaryReq(r))
  const crashedTurn = jsonLines(f.log).findLast(e => e.type === 'user/message').data.content[0].text
  first.child.kill('SIGKILL')
  await first.exited
  // A torn checkpoint line must be ignored like a missing one.
  writeFileSync(f.log, readFileSync(f.log, 'utf8') + '{"type":"context/checkpoint","seq":9999,"data":{"version":1,"summ')
  const events = jsonLines(f.log)
  f.check('日志里只有孤立的 compaction/start，没有检查点', events.some(e => e.type === 'compaction/start') && !events.some(e => e.type === 'context/checkpoint'))

  // Large budget for one turn: the restored context is visible whole.
  const second = await f.start({ steps: [{}, {}] })
  assert.equal(await f.turn(second, 'AFTER-CRASH', { budgetTokens: 100000, retainTokens: 20000 }), 'completed')
  const restored = proj(jsonLines(f.trace).filter(r => !isSummaryReq(r)).at(-1).messages)
  const expected = [...proj(preRequests.at(-1).messages), 'assistant:done', `user:${crashedTurn}`, 'user:AFTER-CRASH']
  f.check('恢复后的上下文 = 压缩前的上下文（加被杀的那句和新的一句）', JSON.stringify(restored) === JSON.stringify(expected), `${restored.length} 条`)
  f.check('恢复后没有摘要', !restored[0].startsWith(`user:${SUMMARY_HEADER}`))
  const tail = jsonLines(f.log).at(-1).seq
  f.check('半行检查点被跳过，之后的事件照常写成完整的行', tail > events.at(-1).seq && tail < 9999)

  assert.equal(await f.turn(second, 'COMPACT-AGAIN', budget), 'completed')
  const cps = jsonLines(f.log).filter(e => e.type === 'context/checkpoint')
  f.check('下次照预算重新压，写出检查点', cps.length === 1)
  const last = proj(jsonLines(f.trace).filter(r => !isSummaryReq(r)).at(-1).messages)
  f.check('重新压之后的请求以摘要开头', last[0].startsWith(`user:${SUMMARY_HEADER}`))
  await second.call('shutdown')
})

test('⑤ 模型回超窗错误：紧急压缩后重试成功', { timeout: 30000 }, async t => {
  const f = fixture(t, '⑤ 超窗紧急压缩')
  const budget = { budgetTokens: 100000, retainTokens: 20000 }
  const rpc = await f.start({ steps: [{}, {}, {}, { error: "This model's maximum context length is 2048 tokens. However, your messages resulted in 3100 tokens." }, { text: 'answered after retry' }] })
  for (let i = 1; i <= 3; i++) assert.equal(await f.turn(rpc, pad(`TURN-${i}`), budget), 'completed')
  const kind = await f.turn(rpc, 'OVERFLOW-TURN', budget)
  const events = jsonLines(f.log)
  f.check('回合照常完成', kind === 'completed')
  const start = events.find(e => e.type === 'compaction/start')
  f.check('紧急压缩的 reason 是 overflow', start?.data.reason === 'overflow')
  f.check('写出检查点', events.some(e => e.type === 'context/checkpoint' && e.data.reason === 'overflow'))
  const main = jsonLines(f.trace).filter(r => !isSummaryReq(r))
  const [failed, retried] = main.slice(-2)
  f.check('重试的请求以摘要开头，比失败的那次短', proj(retried.messages)[0].startsWith(`user:${SUMMARY_HEADER}`) && JSON.stringify(retried.messages).length < JSON.stringify(failed.messages).length)
  f.check('重试成功的回答送达，step 编号不因重试增加', events.findLast(e => e.type === 'assistant/message').data.message.content[0].text === 'answered after retry' &&
    events.findLast(e => e.type === 'assistant/message').data.step === 1)
  f.check('没有错误的 turn/end', !events.some(e => e.type === 'turn/end' && e.data.reason.kind === 'error'))
  await rpc.call('shutdown')
})

// Context of a request in tokens, estimated as Index does (UTF-8 bytes / 3).
const contextTokens = r => r.messages.reduce((n, m) => n + Math.ceil(Buffer.byteLength(textOf(m)) / 3), 0)

test('⑥ 模型设了远小于窗口的上限：自动压缩压到预算以下，和窗口本来就这么大的模型一样', { timeout: 120000 }, async t => {
  const evidence = { name: '⑥ 小上限 · 自动压缩（1M 窗口的模型设 64K 上限，工作区任务）', checks: [] }
  const turns = 24
  // Each turn adds about 4000 tokens; the budget is 0.8 × 64000 = 51200.
  const run = async (window, cap) => {
    const f = fixture(t, evidence.name, evidence)
    const rpc = await f.start({ steps: Array(turns).fill({}) }, String(window), { ALCOVE_COMPACTION: alcoveCompaction(cap, window) })
    for (let i = 1; i <= turns; i++) assert.equal(await f.turn(rpc, pad(`TURN-${i}`, 12000), null), 'completed')
    await rpc.call('shutdown')
    const main = jsonLines(f.trace).filter(r => !isSummaryReq(r))
    const events = jsonLines(f.log)
    const starts = events.filter(e => e.type === 'compaction/start')
    const firstAfter = main.find(r => proj(r.messages)[0].startsWith(`user:${SUMMARY_HEADER}`))
    return { f, events, sizes: main.map(contextTokens), starts, compactedAt: starts.map(e => e.data.turn), after: firstAfter && contextTokens(firstAfter) }
  }
  const capped = await run(1000000, 64000)
  const native = await run(64000, 0)
  const budget = 51200
  const { f } = capped
  for (const [label, r] of [['1M 窗口设 64K 上限', capped], ['64K 窗口', native]]) {
    t.diagnostic(`${label}：第 ${r.compactedAt.join(',')} 回合压缩；压缩后第一次请求 ${r.after} token；各次请求 ${r.sizes.join(',')}`)
  }
  f.check('上下文超过预算时自动压缩，写出 reason budget 的检查点',
    capped.events.some(e => e.type === 'context/checkpoint' && e.data.reason === 'budget') && capped.starts.every(e => e.data.reason === 'budget'),
    `ALCOVE_COMPACTION=${alcoveCompaction(64000, 1000000)}，第 ${capped.compactedAt.join('、')} 回合压缩`)
  f.check('压缩后的第一次请求不到预算的一半', capped.after <= budget / 2, `压缩前最大 ${Math.max(...capped.sizes)} → 压缩后 ${capped.after} token，预算 ${budget}`)
  const gaps = capped.compactedAt.slice(1).map((n, i) => n - capped.compactedAt[i])
  f.check('不会每回合都压：两次压缩之间至少隔 5 个回合', gaps.every(g => g >= 5), `${turns} 回合里压了 ${capped.starts.length} 次`)
  f.check('每个发给模型的请求都在预算内', capped.sizes.every(n => n <= budget), `最大 ${Math.max(...capped.sizes)} token`)
  f.check('和窗口本来就是 64K 的模型压缩时机、压缩后大小相同',
    JSON.stringify(capped.compactedAt) === JSON.stringify(native.compactedAt) && capped.after === native.after,
    `64K 窗口：第 ${native.compactedAt.join('、')} 回合压缩，压缩后 ${native.after} token`)
})

test('⑥ 模型设了远小于窗口的上限：/compact 真的压缩', { timeout: 30000 }, async t => {
  const f = fixture(t, '⑥ 小上限 · /compact（1M 窗口的模型设 16K 上限，工作区任务）')
  const window = 1000000
  const rpc = await f.start({ steps: Array(7).fill({}) }, String(window), { ALCOVE_COMPACTION: alcoveCompaction(16000, window) })
  for (let i = 1; i <= 6; i++) assert.equal(await f.turn(rpc, pad(`TURN-${i}`, 3000), null), 'completed')
  const before = contextTokens(jsonLines(f.trace).at(-1))
  f.check('上下文在预算（0.8 × 16000 = 12800）内，/compact 之前没有自动压缩', !jsonLines(f.log).some(e => e.type === 'compaction/start'), `${before} token`)
  assert.equal(await f.turn(rpc, '/compact', null), 'completed')
  const events = jsonLines(f.log)
  f.check('/compact 写出 reason manual 的检查点，摘要写成',
    events.some(e => e.type === 'context/checkpoint' && e.data.reason === 'manual') && events.findLast(e => e.type === 'compaction/end')?.data.outcome === 'summarized',
    `compaction/end：${events.findLast(e => e.type === 'compaction/end')?.data.outcome ?? '没有'}`)
  assert.equal(await f.turn(rpc, 'AFTER-COMPACT', null), 'completed')
  const last = jsonLines(f.trace).at(-1)
  const texts = proj(last.messages)
  f.check('之后的请求以摘要开头，不含较早回合的原文', texts[0].startsWith(`user:${SUMMARY_HEADER}`) && !texts.some(x => x.includes('TURN-1 ')))
  const after = contextTokens(last)
  f.check('之后的上下文不到 /compact 前的一半', after < before / 2, `${before} → ${after} token`)
  await rpc.call('shutdown')
})

test('/compact 手动压缩，不调对话模型；agent.compaction 校验', { timeout: 30000 }, async t => {
  const f = fixture(t, '/compact 与 agent.compaction')
  const rpc = await f.start({ steps: [{}, {}, {}] })
  const roomy = { budgetTokens: 100000, retainTokens: 20000 }
  for (let i = 1; i <= 2; i++) assert.equal(await f.turn(rpc, pad(`TURN-${i}`), roomy), 'completed')
  const before = jsonLines(f.trace).length
  assert.equal(await f.turn(rpc, '/compact 记住报价', roomy), 'completed')
  const requests = jsonLines(f.trace).slice(before)
  f.check('/compact 只发了写摘要的请求', requests.length === 1 && isSummaryReq(requests[0]))
  f.check('/compact 后面的话作为特别要求交给写摘要的模型', requests[0].systemPrompt.includes('记住报价'))
  const events = jsonLines(f.log)
  f.check('reason manual，且 /compact 不进模型上下文', events.find(e => e.type === 'compaction/start')?.data.reason === 'manual' &&
    events.some(e => e.type === 'user/message' && e.data.command === 'compact'))
  assert.equal(await f.turn(rpc, 'AFTER-COMPACT', roomy), 'completed')
  const texts = proj(jsonLines(f.trace).at(-1).messages)
  f.check('之后的请求：摘要 + 最后一个回合 + 新的一句，不含 /compact', texts[0].startsWith(`user:${SUMMARY_HEADER}`) && !texts.some(x => x.includes('/compact')) && texts.at(-1) === 'user:AFTER-COMPACT' && texts.some(x => x.includes('TURN-2 ')) && !texts.some(x => x.includes('TURN-1 ')))
  await assert.rejects(rpc.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: 'x' }], agent: { compaction: { budgetTokens: 100, retainTokens: 200 } } }), /Invalid session agent/)
  f.check('retainTokens ≥ budgetTokens 的 agent.compaction 被拒', true)
  await rpc.call('shutdown')
})

test('复审：较早瘦身的结果跨 /compact 和重启仍是瘦身的；inject 模式的 /compact 也进队列', { timeout: 30000 }, async t => {
  const f = fixture(t, '复审 · 瘦身跨检查点保留、/compact 不受模式影响')
  writeFileSync(f.file('huge.txt'), Array.from({ length: 5 }, (_, i) => `HUGE-${i} ` + 'z'.repeat(1900)).join('\n'))
  const call = id => ({ calls: [{ name: 'read', id, args: { file_path: 'huge.txt' } }] })
  const budget = { budgetTokens: 5000, retainTokens: 1000 }
  let rpc = await f.start({ steps: [{}, call('call-a'), call('call-b'), { text: 'read twice' }] })
  assert.equal(await f.turn(rpc, pad('TURN-1'), budget), 'completed')
  assert.equal(await f.turn(rpc, 'READ twice', budget), 'completed')
  const slimmedBefore = jsonLines(f.trace).at(-1).messages.find(m => m.toolCallId === 'call-a').content[0].text
  f.check('第一次压缩把 call-a 的结果瘦身', slimmedBefore.length < 2000, `${slimmedBefore.length} 字`)
  const before = jsonLines(f.trace).length
  await rpc.call('session/prompt', { sessionId, mode: 'inject', contentBlocks: [{ type: 'text', text: '/compact' }], agent: agent(budget) })
  await rpc.call('session/wait', { sessionId })
  const events = jsonLines(f.log)
  const requests = jsonLines(f.trace).slice(before)
  f.check('inject 模式的 /compact 走手动压缩，没发给对话模型', requests.every(isSummaryReq) &&
    events.some(e => e.type === 'compaction/start' && e.data.reason === 'manual') &&
    events.some(e => e.type === 'user/message' && e.data.command === 'compact'))
  const checkpoint = events.findLast(e => e.type === 'context/checkpoint')
  const resultSeq = events.find(e => e.type === 'tool/result' && JSON.stringify(e.data).includes('call-a'))?.seq
  f.check('新检查点的 slimmed 仍记着上次瘦身的结果', checkpoint?.data.reason === 'manual' && checkpoint.data.slimmed.includes(resultSeq), `slimmed ${JSON.stringify(checkpoint?.data.slimmed)}，call-a 结果 seq ${resultSeq}`)
  await rpc.call('shutdown')
  rpc = await f.start({ steps: [{ text: 'after restart' }] })
  assert.equal(await f.turn(rpc, 'AFTER-RESTART', budget), 'completed')
  const last = jsonLines(f.trace).at(-1).messages
  const restored = last.find(m => m.toolCallId === 'call-a')?.content[0].text
  f.check('重启后 call-a 的结果仍是瘦身后的，没有变回原文', restored && restored.length < 2000, `${restored?.length} 字`)
  f.check('请求里没有 /compact', !proj(last).some(x => x.includes('/compact')))
  await rpc.call('shutdown')
})

test('复审：分段写摘要时某段为空就重试，不悄悄丢掉前面的段', { timeout: 30000 }, async t => {
  const f = fixture(t, '复审 · 分段摘要逐段校验')
  const rpc = await f.start({ steps: Array.from({ length: 6 }, () => ({})), summaries: [{ text: '' }] }, '2000')
  const roomy = { budgetTokens: 100000, retainTokens: 500 }
  for (let i = 1; i <= 6; i++) assert.equal(await f.turn(rpc, pad(`TURN-${i}`), roomy), 'completed')
  const before = jsonLines(f.trace).length
  assert.equal(await f.turn(rpc, '/compact', roomy), 'completed')
  const requests = jsonLines(f.trace).slice(before)
  const body = r => r.messages.map(textOf).join('')
  f.check('摘要分了多段', requests.length > 2, `${requests.length} 次写摘要请求`)
  f.check('第一段回空后没接着写第二段，而是从第一段重来', body(requests[0]).includes('TURN-1 ') && body(requests[1]).includes('TURN-1 '))
  const end = jsonLines(f.log).findLast(e => e.type === 'compaction/end')
  f.check('重试后摘要写成', end?.data.outcome === 'summarized')
  await rpc.call('shutdown')
})

test('复审：降级检查点写完、回答没送出就被杀，重启后的回答仍带说明', { timeout: 30000 }, async t => {
  const f = fixture(t, '复审 · 未送出的降级说明跨重启保留')
  const budget = { budgetTokens: 1500, retainTokens: 500 }
  const gate = i => f.file(`go-${i}`)
  const first = await f.start({ steps: Array.from({ length: 6 }, (_, i) => ({ gate: gate(i) })), summaries: [{ error: 'summary model 500' }, { error: 'summary model 500' }] })
  const asked = () => jsonLines(f.trace).filter(r => !isSummaryReq(r)).length
  const ends = () => jsonLines(f.log).filter(e => e.type === 'turn/end').length
  let killed = false
  for (let i = 0; i < 6 && !killed; i++) {
    const ended = ends()
    await first.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: pad(`TURN-${i + 1}`) }], agent: agent(budget) })
    while (asked() <= i) await delay(10)
    if (jsonLines(f.log).some(e => e.type === 'context/checkpoint' && e.data.degraded)) {
      first.child.kill('SIGKILL')
      await first.exited
      killed = true
    } else {
      writeFileSync(gate(i), '')
      while (ends() === ended) await delay(10)
    }
  }
  const cp = jsonLines(f.log).find(e => e.type === 'context/checkpoint')
  f.check('写了降级检查点后、回答送出前被杀', killed && cp?.data.degraded && !jsonLines(f.log).some(e => e.type === 'assistant/message' && e.seq > cp.seq))
  const second = await f.start({ steps: [{}, {}] })
  assert.equal(await f.turn(second, 'AFTER-RESTART', { budgetTokens: 100000, retainTokens: 20000 }), 'completed')
  const answers = () => jsonLines(f.log).filter(e => e.type === 'assistant/message').map(e => e.data.message.content.map(b => b.text).join('\n'))
  f.check('重启后的回答末尾带说明', answers().at(-1).endsWith(NOTE), answers().at(-1))
  assert.equal(await f.turn(second, 'NEXT', { budgetTokens: 100000, retainTokens: 20000 }), 'completed')
  f.check('说明只给一次', !answers().at(-1).includes(NOTE))
  await second.call('shutdown')
})

test('复审：上一版摘要比写摘要的模型窗口还大时，分段并入而不是整段塞进请求', { timeout: 30000 }, async t => {
  const f = fixture(t, '复审 · 过大的上一版摘要分段并入')
  const big = ['## 在办', ...Array.from({ length: 40 }, (_, i) => `- 事项 ${i} ` + 'y'.repeat(150)), '## 已定', '- 定了', '## 经过', '- 经过'].join('\n')
  const rpc = await f.start({ steps: Array.from({ length: 6 }, () => ({})), summaries: [{ text: big }] }, '2000')
  const roomy = { budgetTokens: 100000, retainTokens: 500 }
  for (let i = 1; i <= 2; i++) assert.equal(await f.turn(rpc, pad(`TURN-${i}`), roomy), 'completed')
  assert.equal(await f.turn(rpc, '/compact', roomy), 'completed')
  for (let i = 3; i <= 4; i++) assert.equal(await f.turn(rpc, pad(`TURN-${i}`), roomy), 'completed')
  const before = jsonLines(f.trace).length
  assert.equal(await f.turn(rpc, '/compact', roomy), 'completed')
  const requests = jsonLines(f.trace).slice(before)
  const size = r => Math.ceil(Buffer.byteLength(r.systemPrompt + r.messages.map(textOf).join('')) / 3)
  f.check('上一版摘要约超过写摘要模型窗口的一半', Math.ceil(Buffer.byteLength(big) / 3) > 1000, `${Math.ceil(Buffer.byteLength(big) / 3)} token`)
  f.check('每个写摘要的请求都在 2000 token 窗口内', requests.every(r => size(r) < 2000), requests.map(size).join('、'))
  f.check('上一版摘要的内容分段进了请求', requests.some(r => r.messages.map(textOf).join('').includes('[之前的摘要 1/')) && requests.some(r => r.messages.map(textOf).join('').includes('事项 39')))
  f.check('压缩写成', jsonLines(f.log).findLast(e => e.type === 'compaction/end')?.data.outcome === 'summarized')
  await rpc.call('shutdown')
})

test('⑥ 主会话跟着模型窗口：1M 窗口不在 128K 处压缩，主人设的上限照样生效', { timeout: 60000 }, async t => {
  const evidence = { name: '⑥ 主会话（style assistant）的预算跟着模型窗口和主人设的上限', checks: [] }
  // Each turn adds about 40000 tokens: four turns pass the old fixed
  // ceiling (0.8 × 128000 = 102400) and stay far below 0.8 × 1M.
  const window = 1000000
  const run = async (cap) => {
    const f = fixture(t, evidence.name, evidence)
    const rpc = await f.start({ steps: Array(5).fill({}) }, String(window), { ALCOVE_COMPACTION: alcoveCompaction(cap, window) })
    for (let i = 1; i <= 5; i++) assert.equal(await f.turn(rpc, pad(`TURN-${i}`, 120000), {}), 'completed')
    await rpc.call('shutdown')
    const sizes = jsonLines(f.trace).filter(r => !isSummaryReq(r)).map(contextTokens)
    return { f, sizes, starts: jsonLines(f.log).filter(e => e.type === 'compaction/start') }
  }
  const open = await run(0)
  const capped = await run(128000)
  const { f } = open
  f.check('没设上限：上下文过了 128K 也不压缩，整段发给模型', !open.starts.length && Math.max(...open.sizes) > 128000,
    `各次请求 ${open.sizes.join(',')} token，预算 0.8 × ${window}`)
  f.check('设了 128K 上限：超过 0.8 × 128000 就压缩，每次请求都在预算内',
    capped.starts.length > 0 && capped.starts.every(e => e.data.reason === 'budget') && capped.sizes.every(n => n <= 102400),
    `ALCOVE_COMPACTION=${alcoveCompaction(128000, window)}，各次请求 ${capped.sizes.join(',')} token`)
})

// ⑦–⑨: a workspace task (no agent.compaction) under ALCOVE_COMPACTION, with a
// model whose real usage is usageScale × the estimate and which, like
// DeepSeek at its window, answers with reasoning only cut at the length limit.
const realWindow = 24000
const realBudget = 0.8 * realWindow
const readStep = (i, file = 'shot.txt') => ({ calls: [{ name: 'read', id: `call-${i}`, args: { file_path: file } }] })
const realStart = (f, script) => f.start({ usageScale: 2.5, ...script }, String(realWindow), { ALCOVE_COMPACTION: JSON.stringify({ auto: true, thresholdRatio: 0.8, retainRatio: 0.16 }) })
// Under SLIM_LIMIT: like a screenshot, slimming cannot shrink it.
const shot = (f) => writeFileSync(f.file('shot.txt'), 'SHOT ' + 'q'.repeat(3000))

test('⑦ 真实用量远高于估算的长回合：超预算后写摘要压缩，回合接着做完', { timeout: 60000 }, async t => {
  const f = fixture(t, '⑦ 真实用量是估算的 2.5 倍，一个回合 20 步')
  shot(f)
  const rpc = await realStart(f, { steps: [...Array.from({ length: 20 }, (_, i) => readStep(i + 1)), { text: 'all shots read' }] })
  const kind = await f.turn(rpc, 'READ the shot twenty times', null)
  const events = jsonLines(f.log)
  const usage = events.filter(e => e.type === 'assistant/message').map(e => e.data.usage.inputTokens)
  t.diagnostic(`各步真实用量 ${usage.join(',')}；预算 ${realBudget}，窗口 ${realWindow}`)
  const ends = events.filter(e => e.type === 'compaction/end')
  f.check('回合中真实用量超预算后写了摘要（compaction/end summarized）', ends.some(e => e.data.outcome === 'summarized' && e.data.turn === 1), ends.map(e => e.data.outcome).join('、'))
  f.check('每次 compaction/start 都有对应的 compaction/end', events.filter(e => e.type === 'compaction/start').length === ends.length)
  f.check('没有一步顶到窗口（没有只有推理、被截断的一步）', usage.every(n => n < realWindow) && !events.some(e => e.type === 'assistant/message' && e.data.usage.outputTokens === 1), `最大 ${Math.max(...usage)}`)
  const firstOver = usage.findIndex(n => n > realBudget)
  f.check('超预算最多一步就被压回预算内', firstOver < 0 || usage.slice(firstOver + 1).every(n => n <= realBudget) || usage[firstOver + 1] <= realBudget, `超预算的步 ${usage.map((n, i) => n > realBudget ? i + 1 : 0).filter(Boolean).join('、') || '无'}`)
  f.check('回合照常完成，最后回答送达', kind === 'completed' && events.findLast(e => e.type === 'assistant/message').data.message.content[0].text === 'all shots read' &&
    events.filter(e => e.type === 'assistant/message').length === 21)
  await rpc.call('shutdown')
})

test('⑧ 超预算时模型只出推理就被截断：强制写摘要后重试，回合完成', { timeout: 30000 }, async t => {
  const f = fixture(t, '⑧ 截断且没有回答空间')
  shot(f)
  const rpc = await realStart(f, { steps: [readStep(1), readStep(2), readStep(3), { starve: true, input: 23990 }, { text: 'answered after compaction' }] })
  const kind = await f.turn(rpc, 'READ three shots', null)
  const events = jsonLines(f.log)
  const start = events.find(e => e.type === 'compaction/start')
  f.check('截断的那一步之后强制压缩（reason overflow），写的是摘要', start?.data.reason === 'overflow' &&
    events.some(e => e.type === 'compaction/end' && e.data.compactionId === start.data.compactionId && e.data.outcome === 'summarized'))
  const retried = jsonLines(f.trace).filter(r => !isSummaryReq(r)).at(-1)
  f.check('重试的请求以摘要开头', proj(retried.messages)[0].startsWith(`user:${SUMMARY_HEADER}`))
  f.check('回合完成，回答送达', kind === 'completed' && events.findLast(e => e.type === 'assistant/message').data.message.content[0].text === 'answered after compaction')
  await rpc.call('shutdown')
})

test('⑨ 压缩后仍没有回答空间、或截断后始终没有回答：回合以错误结束并说明原因', { timeout: 30000 }, async t => {
  const f = fixture(t, '⑨ 截断后仍无回答')
  shot(f)
  const rpc = await realStart(f, { steps: [readStep(1), readStep(2), readStep(3), { starve: true, input: 23990 }, { starve: true, input: 23990 }, { starve: true, input: 100 }, { starve: true, input: 100 }, { starve: true, input: 100 }] })
  const kind = await f.turn(rpc, 'READ three shots', null)
  let end = jsonLines(f.log).findLast(e => e.type === 'turn/end')
  f.check('压缩一次后仍被截断：turn/end 是 error，说明上下文满了', kind === 'error' && /上下文满了/.test(end.data.reason.message), end.data.reason.message)
  const kind2 = await f.turn(rpc, 'try again', null)
  end = jsonLines(f.log).findLast(e => e.type === 'turn/end')
  f.check('预算内连续被截断、续写两次仍没有回答：turn/end 是 error，不当成空回答完成', kind2 === 'error' && /长度上限/.test(end.data.reason.message), end.data.reason.message)
  await rpc.call('shutdown')
})

// ⑩–⑪: Loom (造 bot) on 12-17 read Alcove's source for 35 minutes: 21
// compactions in one turn, each trimming what it had just read, no reply.
const page = (f) => writeFileSync(f.file('src.txt'), Array.from({ length: 3 }, (_, i) => `SRC-LINE-${i} ` + 'y'.repeat(1100)).join('\n'))
const readSrc = (i, extra = {}) => ({ calls: [{ name: 'read', id: `call-${i}`, args: { file_path: 'src.txt' } }], ...extra })
const tight = { budgetTokens: 3000, retainTokens: 1200 }

test('⑩ 只读不说、反复压缩：到上限就停下这一回合并说明，不再调模型；下一条消息照常接着做', { timeout: 60000 }, async t => {
  const f = fixture(t, '⑩ 回合原地打转')
  page(f)
  const reads = Array.from({ length: 40 }, (_, i) => readSrc(i + 1))
  const rpc = await f.start({ steps: reads })
  const kind = await f.turn(rpc, 'REDO the bot, many things are not configured', tight)
  const events = jsonLines(f.log)
  const end = events.findLast(e => e.type === 'turn/end')
  f.check('turn/end 是 error，说明在原地打转、怎么接着做', kind === 'error' && /原地打转/.test(end.data.reason.message) && /再发一条消息/.test(end.data.reason.message), end.data.reason.message)
  const inTurn = events.filter(e => e.type === 'compaction/end' && e.data.turn === 1)
  f.check('停下前这一回合压缩了 6 次（上限），没有无限转下去', inTurn.length === 6, `${inTurn.length} 次：${inTurn.map(e => e.data.outcome).join('、')}`)
  const steps = events.filter(e => e.type === 'assistant/message').length
  f.check('停下后没再调模型：40 步的脚本只用了一部分', steps < 40, `${steps} 步`)
  await rpc.call('shutdown')

  // The next message, after a restart, starts a turn of its own and answers.
  const again = await f.start({ steps: [{ text: 'next turn answered' }] })
  const kind2 = await f.turn(again, 'just answer', tight)
  const last = jsonLines(f.log).findLast(e => e.type === 'assistant/message')
  f.check('下一条消息（重启后）开新回合，照常完成并回答', kind2 === 'completed' && last.data.message.content[0].text === 'next turn answered')
  // The stopped turn's request stays with the session: verbatim in the next
  // request, or handed to the summary model when the next turn compacts it.
  const trace = jsonLines(f.trace)
  const resumed = trace.filter(r => !isSummaryReq(r)).at(-1).messages.map(textOf).join('')
  const folded = trace.filter(isSummaryReq).some(r => r.messages.map(textOf).join('').includes('主人：REDO the bot'))
  f.check('停下的那一回合主人的原话没丢：留在新请求里，或交给了写摘要的模型', resumed.includes('REDO the bot') || folded)
  await again.call('shutdown')
})

test('⑩ 一直有进展的长回合（边读边说）不被停下', { timeout: 60000 }, async t => {
  const f = fixture(t, '⑩ 有进展的长回合不停')
  page(f)
  const reads = Array.from({ length: 24 }, (_, i) => readSrc(i + 1, i % 4 === 3 ? { say: `progress ${i}` } : {}))
  const rpc = await f.start({ steps: [...reads, { text: 'all read' }] })
  const kind = await f.turn(rpc, 'READ everything and report', tight)
  const events = jsonLines(f.log)
  const inTurn = events.filter(e => e.type === 'compaction/end' && e.data.turn === 1)
  f.check('压缩次数超过上限', inTurn.length > 6, `${inTurn.length} 次`)
  f.check('回合照常完成，最后回答送达', kind === 'completed' && events.findLast(e => e.type === 'assistant/message').data.message.content[0].text === 'all read')
  await rpc.call('shutdown')
})

test('⑪ 回合中途写摘要：写摘要的模型看得到这一回合主人的原话，不会写成找不到', { timeout: 30000 }, async t => {
  const f = fixture(t, '⑪ 摘要看得到本回合原话')
  page(f)
  const reads = Array.from({ length: 8 }, (_, i) => readSrc(i + 1, i % 2 ? { say: 'reading' } : {}))
  const rpc = await f.start({ steps: [...reads, { text: 'done' }] })
  assert.equal(await f.turn(rpc, 'REDO-AGUI many things are not configured', tight), 'completed')
  const summaries = jsonLines(f.trace).filter(isSummaryReq)
  const midTurn = summaries.filter(r => r.systemPrompt.includes('## 本回合进展'))
  f.check('回合中途写了摘要', midTurn.length > 0, `${midTurn.length} 次`)
  f.check('每个回合中途的写摘要请求都带着这一回合主人的原话，并说明它会原样保留', midTurn.every(r => {
    const text = r.messages.map(textOf).join('')
    return text.includes('REDO-AGUI many things are not configured') && text.includes('这一回合主人的原话')
  }))
  await rpc.call('shutdown')
})
