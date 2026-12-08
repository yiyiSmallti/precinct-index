// ADR 0010 I4 acceptance, the runtime's part: what the plugin hands over in
// agent.context reaches every step, and 「忘掉这一天」 (/forget YYYY-MM-DD)
// keeps the day out of every later request and out of what a restart brings
// back. Scripted model, real runtime, RPC, tools and session log.
//
// Ways this could pass while the product is wrong, and what rules each out:
//   - the context only rides on the first step: a turn with a tool call is
//     checked step by step;
//   - the context ends up in the log (and so in history and the audit record
//     of something since forgotten): session/agent events are checked for it;
//   - the forgotten day is only dropped in memory: the runtime is killed and
//     the restored request is checked again;
//   - the whole history is dropped instead of the day: a seeded earlier day
//     must still be there;
//   - a forgotten tool call leaves an orphaned result (or the reverse): every
//     request is checked for call/result pairing;
//   - the summary still tells the day: a checkpoint that covers the day is
//     rewritten (and, when the rewrite fails, stripped), and a kill between
//     the forget mark and the new checkpoint is restored without the day.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import test, { after } from 'node:test'
import { indexProcess, tempHome } from './harness.mjs'
import { localDay } from '../lib/forget.js'

const sessionId = 'orchestrator-memory'
const SUMMARY_HEADER = '[之前对话的摘要'
const FORGOTTEN = '（这段已按主人要求忘掉）'
const report = []
const jsonLines = file => existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }) : []
const textOf = m => (typeof m.content === 'string' ? m.content : m.content.map(b => b.text ?? b.thinking ?? (b.type === 'toolCall' ? `<call ${b.id}>` : '')).join(''))
const isReminder = m => textOf(m).startsWith('<system-reminder>')
const proj = messages => messages.filter(m => !isReminder(m)).map(m => `${m.role}:${m.role === 'toolResult' ? `<result ${m.toolCallId}>` : ''}${textOf(m)}`)
const isSummaryReq = r => !r.tools.length && /滚动摘要|进度摘要/.test(r.systemPrompt)
const pad = (marker, n = 1200) => `${marker} ` + 'x'.repeat(n)
const now = Date.now()
const today = localDay(new Date(now).toISOString())
const yesterdayIso = new Date(now - 86_400_000).toISOString()
const yesterday = localDay(yesterdayIso)
const md = d => d.slice(5)
const CONTEXT = '## 常记\n- 周三下午：我周三下午不开会 MEM-WED\n## 今天\n- 待办：交报销单 TODO-42'

function paired (messages) {
  const open = new Set()
  for (const m of messages) {
    if (m.role === 'assistant') {
      if (open.size) return false
      for (const b of m.content) if (b.type === 'toolCall') open.add(b.id)
    } else if (m.role === 'toolResult') {
      if (!open.delete(m.toolCallId)) return false
    } else if (open.size) return false
  }
  return open.size === 0
}

function agent (extra = {}) {
  return { systemPrompt: 'Index test', tools: ['read'], context: CONTEXT, compaction: { style: 'assistant', budgetTokens: 100000, retainTokens: 20000 }, ...extra }
}

function summaryOf (days) {
  return ['## 在办', '- 无', '## 已定', ...days.map(d => d.settled), '## 经过', ...days.flatMap(d => [`### ${md(d.day)}`, `- ${d.text}`]), '## 去哪找原文', '- history_search'].join('\n')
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
  // An earlier day the engine handed over before the first prompt.
  const seed = () => {
    mkdirSync(dirname(log), { recursive: true })
    const at = yesterdayIso
    writeFileSync(log, [
      { type: 'user/message', seq: 1, time: at, data: { id: 'y-1', role: 'user', content: [{ type: 'text', text: 'OLD-DAY 昨天说的事' }], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, time: at, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '好的 OLD-DAY' }] } } },
      { type: 'turn/end', seq: 3, time: at, data: { reason: { kind: 'completed' } } }
    ].map(e => JSON.stringify(e) + '\n').join(''))
  }
  let runs = 0
  const start = async (script) => {
    const scriptFile = file(`script-${++runs}.json`)
    writeFileSync(scriptFile, JSON.stringify(script))
    const rpc = indexProcess(t, home, { MODEL_SCRIPT: scriptFile, MODEL_TRACE: trace })
    await rpc.call('initialize', { provider: 'parent', model: 'main' })
    return rpc
  }
  const turn = async (rpc, text, a = agent()) => {
    await rpc.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }], agent: a })
    await rpc.call('session/wait', { sessionId })
    return jsonLines(log).filter(e => e.type === 'turn/end').at(-1)?.data.reason.kind
  }
  const mainRequests = () => jsonLines(trace).filter(r => !isSummaryReq(r))
  return { file, trace, log, seed, start, turn, check, mainRequests }
}

after(() => {
  const dir = fileURLToPath(new URL('./report/', import.meta.url))
  mkdirSync(dir, { recursive: true })
  const lines = [
    '# ADR 0010 I4 · 运行时上下文与「忘掉这一天」端到端验收（Index 运行时）',
    '',
    `\`node --test e2e/memory.test.mjs\` · ${process.platform}/${process.arch} · node ${process.version} · ${new Date().toISOString().slice(0, 10)}`,
    '',
    '假模型（`e2e/model-fixture.mjs`）；运行时、RPC、工具和会话日志都是真的。「昨天」的对话由测试在首次 prompt 前写进日志（引擎接手历史的同一条路），「今天」的对话真实发生。',
    ''
  ]
  for (const { name, checks } of report) {
    lines.push(`## ${name}`, '')
    for (const c of checks) lines.push(`- ${c.ok ? 'PASS' : 'FAIL'} ${c.label}${c.detail ? `（${c.detail}）` : ''}`)
    lines.push('')
  }
  writeFileSync(join(dir, 'memory.md'), lines.join('\n'))
})

test('agent.context 每一步都在运行时上下文里，不进日志', { timeout: 30000 }, async t => {
  const f = fixture(t, 'agent.context：每步注入常记与「今天」')
  writeFileSync(f.file('note.txt'), 'NOTE-LINE\n')
  const rpc = await f.start({ steps: [{ calls: [{ name: 'read', id: 'call-1', args: { file_path: 'note.txt' } }] }, { text: 'done' }] })
  assert.equal(await f.turn(rpc, '周三下午能约会吗'), 'completed')
  const requests = f.mainRequests()
  f.check('一个回合两步，两次请求', requests.length === 2)
  f.check('每一步的最后一条是运行时上下文（system-reminder），里面有常记和「今天」',
    requests.every(r => isReminder(r.messages.at(-1)) && textOf(r.messages.at(-1)).includes('MEM-WED') && textOf(r.messages.at(-1)).includes('TODO-42')))
  f.check('运行时上下文在历史之后，不进历史本身', requests.every(r => r.messages.filter(m => textOf(m).includes('MEM-WED')).length === 1))
  const agents = jsonLines(f.log).filter(e => e.type === 'session/agent')
  f.check('session/agent 事件不记 context（日志里没有这段文字）', agents.length > 0 && agents.every(e => !('context' in e.data)) && !readFileSync(f.log, 'utf8').includes('MEM-WED'))
  await assert.rejects(rpc.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: 'x' }], agent: { context: 42 } }), /Invalid session agent/)
  f.check('不是字符串的 context 被拒', true)
  await rpc.call('shutdown')
})

test('保留区里的一天：忘掉后下一次请求没有它，重启后也没有，别的天还在', { timeout: 30000 }, async t => {
  const f = fixture(t, '忘掉保留区里的一天')
  f.seed()
  writeFileSync(f.file('quote.txt'), 'QUOTE-77 报价 38 万\n')
  const rpc = await f.start({ steps: [{ calls: [{ name: 'read', id: 'call-q', args: { file_path: 'quote.txt' } }] }, { text: '报价是 38 万 QUOTE-77' }, {}, {}] })
  assert.equal(await f.turn(rpc, '那个报价 QUOTE-77 是多少'), 'completed')
  const before = proj(f.mainRequests().at(-1).messages)
  f.check('忘掉之前：请求里有昨天和今天的原文', before.some(x => x.includes('OLD-DAY')) && before.some(x => x.includes('QUOTE-77')))
  const count = f.mainRequests().length
  assert.equal(await f.turn(rpc, `/forget ${today}`), 'completed')
  f.check('/forget 不发模型请求', f.mainRequests().length === count)
  const events = jsonLines(f.log)
  const mark = events.find(e => e.type === 'context/forget')
  const todays = events.filter(e => ['user/message', 'assistant/message', 'tool/result'].includes(e.type) && !e.data?.command && localDay(e.time) === today)
  f.check('日志追加 context/forget {day, fromSeq, toSeq}，覆盖今天全部消息事件', mark && mark.data.day === today &&
    todays.every(e => e.seq >= mark.data.fromSeq && e.seq <= mark.data.toSeq) && mark.data.fromSeq > 3, mark && `${mark.data.fromSeq}–${mark.data.toSeq}`)
  f.check('原始日志不删（审计记录还在）', readFileSync(f.log, 'utf8').includes('QUOTE-77'))
  assert.equal(await f.turn(rpc, 'AFTER-FORGET'), 'completed')
  const next = f.mainRequests().at(-1)
  const texts = proj(next.messages)
  f.check('下一次请求：没有今天的任何原文，换成一行占位，昨天的还在', !texts.some(x => x.includes('QUOTE-77')) && texts.includes(`user:${FORGOTTEN}`) &&
    texts.some(x => x.includes('OLD-DAY')) && texts.at(-1) === 'user:AFTER-FORGET', texts.join(' | ').slice(0, 200))
  f.check('工具调用与结果没有被拆开', f.mainRequests().every(r => paired(r.messages.filter(m => !isReminder(m)))))
  rpc.child.kill('SIGKILL')
  await rpc.exited

  const again = await f.start({ steps: [{}] })
  assert.equal(await f.turn(again, 'AFTER-RESTART'), 'completed')
  const restored = proj(f.mainRequests().at(-1).messages)
  f.check('重启恢复的上下文同样没有那一天，昨天和忘掉之后的话还在', !restored.some(x => x.includes('QUOTE-77')) && restored.some(x => x.includes('OLD-DAY')) &&
    restored.includes('user:AFTER-FORGET') && restored.at(-1) === 'user:AFTER-RESTART', restored.join(' | ').slice(0, 200))
  await again.call('shutdown')
})

test('摘要里的一天：重写摘要去掉那一天，重启后也没有', { timeout: 30000 }, async t => {
  const f = fixture(t, '忘掉已压进摘要的一天')
  f.seed()
  const both = summaryOf([
    { day: yesterday, text: '昨天聊了 OLD-DAY', settled: '- 周报格式 OLD-DAY' },
    { day: today, text: '今天聊了报价 QUOTE-77', settled: `- QUOTE-77 报价 38 万（${md(today)}）` }
  ])
  const without = summaryOf([{ day: yesterday, text: '昨天聊了 OLD-DAY', settled: '- 周报格式 OLD-DAY' }])
  const small = agent({ compaction: { style: 'assistant', budgetTokens: 1500, retainTokens: 500 } })
  const rpc = await f.start({ steps: Array(8).fill({}), summaries: Array(6).fill({ text: both }).concat([]) })
  for (let i = 1; i <= 4; i++) assert.equal(await f.turn(rpc, pad(`QUOTE-77 TURN-${i}`), small), 'completed')
  f.check('预算压缩写出了检查点，摘要有今天一节', jsonLines(f.log).some(e => e.type === 'context/checkpoint' && e.data.summary.includes(`### ${md(today)}`)))
  await rpc.call('shutdown')

  const second = await f.start({ steps: [{}, {}], summaries: [{ text: without }] })
  const roomy = agent()
  assert.equal(await f.turn(second, `/forget ${today}`, roomy), 'completed')
  const rewrite = jsonLines(f.trace).filter(isSummaryReq).at(-1)
  f.check('写摘要的模型被要求去掉那一天', rewrite.systemPrompt.includes(`### ${md(today)}`) && textOf(rewrite.messages[0]).includes('QUOTE-77'))
  const cp = jsonLines(f.log).findLast(e => e.type === 'context/checkpoint')
  f.check('写出 reason forget 的新检查点，摘要里没有那一天', cp.data.reason === 'forget' && !cp.data.summary.includes('QUOTE-77') && cp.data.summary.includes('OLD-DAY'))
  assert.equal(await f.turn(second, 'AFTER-FORGET', roomy), 'completed')
  const next = proj(f.mainRequests().at(-1).messages)
  f.check('下一次请求：以摘要开头，摘要和原文里都没有那一天', next[0].startsWith(`user:${SUMMARY_HEADER}`) && !next.some(x => x.includes('QUOTE-77')) && next[0].includes('OLD-DAY'),
    next.join(' | ').slice(0, 200))
  second.child.kill('SIGKILL')
  await second.exited

  const third = await f.start({ steps: [{}] })
  assert.equal(await f.turn(third, 'AFTER-RESTART', roomy), 'completed')
  const restored = proj(f.mainRequests().at(-1).messages)
  f.check('重启后同样没有', !restored.some(x => x.includes('QUOTE-77')) && restored[0].includes('OLD-DAY') && restored.at(-1) === 'user:AFTER-RESTART')
  await third.call('shutdown')
})

// A checkpoint whose summary has yesterday and today, today's turns past it.
async function compactedDay (f) {
  f.seed()
  const both = summaryOf([
    { day: yesterday, text: '昨天聊了 OLD-DAY', settled: '- 周报格式 OLD-DAY' },
    { day: today, text: '今天聊了报价 QUOTE-77', settled: `- QUOTE-77 报价 38 万（${md(today)}）` }
  ])
  const small = agent({ compaction: { style: 'assistant', budgetTokens: 1500, retainTokens: 500 } })
  const rpc = await f.start({ steps: Array(8).fill({}), summaries: Array(6).fill({ text: both }) })
  for (let i = 1; i <= 4; i++) assert.equal(await f.turn(rpc, pad(`QUOTE-77 TURN-${i}`), small), 'completed')
  await rpc.call('shutdown')
}

test('写新检查点前被杀：恢复时按遗忘标记机械去掉那一天', { timeout: 30000 }, async t => {
  const f = fixture(t, '忘掉时中途强杀')
  await compactedDay(f)
  // The rewrite hangs: kill after the forget mark, before a new checkpoint.
  const gate = f.file('never')
  const second = await f.start({ steps: [], summaries: [{ gate }] })
  await second.call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: `/forget ${today}` }], agent: agent() })
  while (!jsonLines(f.trace).some(r => isSummaryReq(r) && r.systemPrompt.includes('彻底忘掉'))) await delay(10)
  second.child.kill('SIGKILL')
  await second.exited
  const events = jsonLines(f.log)
  f.check('日志里有遗忘标记，最后一个检查点仍带那一天', events.some(e => e.type === 'context/forget') && events.findLast(e => e.type === 'context/checkpoint').data.summary.includes('QUOTE-77'))
  const third = await f.start({ steps: [{}] })
  assert.equal(await f.turn(third, 'AFTER-CRASH', agent()), 'completed')
  const restored = proj(f.mainRequests().at(-1).messages)
  f.check('恢复出的上下文：摘要里那一天的整节和提到那天的条目都去掉了，原文也没有', restored[0].startsWith(`user:${SUMMARY_HEADER}`) && !restored.some(x => x.includes('QUOTE-77')) &&
    restored[0].includes('OLD-DAY'), restored[0].slice(0, 160))
  await third.call('shutdown')
})

test('重写摘要失败：新检查点机械去掉那一天，照常继续', { timeout: 30000 }, async t => {
  const f = fixture(t, '忘掉时重写摘要失败')
  await compactedDay(f)
  const rpc = await f.start({ steps: [{}], summaries: [{ error: 'summary model 500' }, { error: 'summary model 500' }] })
  assert.equal(await f.turn(rpc, `/forget ${today}`, agent()), 'completed')
  const cp = jsonLines(f.log).findLast(e => e.type === 'context/checkpoint')
  const end = jsonLines(f.log).findLast(e => e.type === 'compaction/end')
  f.check('重写只试 2 次，新检查点的摘要机械去掉了那一天，compaction/end 记 stripped 和原因', jsonLines(f.trace).filter(isSummaryReq).slice(-2).every(r => r.systemPrompt.includes('彻底忘掉')) &&
    cp.data.reason === 'forget' && !cp.data.summary.includes('QUOTE-77') && cp.data.summary.includes('OLD-DAY') && end.data.outcome === 'stripped' && /summary model 500/.test(end.data.error))
  assert.equal(await f.turn(rpc, 'NEXT', agent()), 'completed')
  const next = proj(f.mainRequests().at(-1).messages)
  f.check('之后的请求里没有那一天', !next.some(x => x.includes('QUOTE-77')) && next.at(-1) === 'user:NEXT')
  await rpc.call('shutdown')
})
