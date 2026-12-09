// node e2e/permission-modes.test.mjs — real Index + fake model and bridge
// host: the permission modes Alcove's composer picks, like Claude Code's
// (FAILURE-MODES 20). Report: e2e/report/permission-modes.json.
import fs from 'node:fs'
import path from 'node:path'
import { suite, modelServer, runtime, host, answer, call, userText, toolResults, textOf, event, root } from './helpers.mjs'

const s = suite('permission-modes')
const darwin = process.platform === 'darwin'
let rt, model, bridge, failure
const approvals = []
const questions = []
const questionReplies = []
const scripts = new Map()
const bodies = new Map()
const names = (body) => body.tools?.map((t) => t.function.name) || []
const results = (id) => rt.frames.filter((m) => event(m, 'tool/result', id)).map((m) => m.params.event.data.message)
const resultText = (id, i) => textOf(results(id)[i]?.content)
const asked = (id, tool) => approvals.filter((a) => a.sessionId === id && (!tool || a.toolName === tool))
const exists = (f) => fs.existsSync(path.join(rt.work, f))
const said = (body, text) => JSON.stringify(body.messages).includes(text)
const PLAN_NOTE = 'Plan mode is on'
const READ_ONLY_NOTE = 'This session is read-only'

async function run (id, permissionMode, steps, text = id) {
  scripts.set(text, steps)
  await rt.rpc('session/prompt', { sessionId: id, contentBlocks: [{ type: 'text', text }], ...(permissionMode ? { permissionMode } : {}) })
  await rt.wait(id)
}

// Each step is [tool, args], or {before, call} to act between steps.
async function serve (body, res) {
  const task = userText(body)
  bodies.set(task, [...(bodies.get(task) || []), body])
  const steps = scripts.get(task)
  const step = steps?.[toolResults(body).length]
  if (!step) { answer(res, 'done'); return }
  if (step.before) await step.before()
  const [name, args] = step.call || step
  call(res, name, args, `call-${toolResults(body).length}`)
}

const matrix = (tag) => [
  ['write', { file_path: `${tag}-w.txt`, content: 'x' }],
  ['bash', { command: `echo hi > ${tag}-b.txt` }],
  ['write', { file_path: `.git/hooks/${tag}`, content: 'x' }],
  ['bash', { command: 'ls' }]
]

try {
  const tracePath = path.join(s.temp, 'mcp.jsonl')
  const configPath = path.join(s.temp, 'mcp.json')
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { fx: { command: process.execPath, args: [path.join(root, 'e2e/fixtures/mcp-server.mjs')], env: { MCP_TRACE: tracePath, MCP_LABEL: 'fx', MCP_EXTRA_TOOLS: 'exit_plan_mode' } } } }))
  bridge = await host(s, (msg) => { approvals.push(msg.params); return 'allowed-once' }, true, (msg) => { questions.push(msg.params); return questionReplies.shift() })
  model = await modelServer(serve)
  // Oriel is offered but never reached: the browser tools are listed, and
  // a click that got past the gate would fail on the missing socket.
  const oriel = { ORIEL_HOST: path.join(s.temp, 'no-oriel.sock'), ORIEL_HOST_TOKEN: 'x' }
  rt = await runtime(s, model, { ...bridge.env, ...oriel, ALCOVE_MCP_CONFIG: configPath })

  // 1. The modes against the same four actions: a write in the workspace, a
  // command writing there, a write the workspace rule always asks about
  // (.git/hooks), a read-only command.
  await run('m-default', '', matrix('default'))
  s.check('no mode: as before — only the .git/hooks write asks, everything is written', asked('m-default').length === 1 && asked('m-default', 'write').length === 1 &&
    exists('default-w.txt') && exists('default-b.txt') && exists('.git/hooks/default'))

  await run('m-ask', 'ask', matrix('ask'))
  s.check('确认每一步: every write and every command asks, the .git/hooks write once, not twice', asked('m-ask').length === 4 && asked('m-ask', 'write').length === 2 && asked('m-ask', 'bash').length === 2 &&
    exists('ask-w.txt') && exists('ask-b.txt'))

  await run('m-edits', 'accept-edits', matrix('edits'))
  s.check('自动接受编辑: workspace writes go ahead, commands and the .git/hooks write ask', asked('m-edits', 'bash').length === 2 && asked('m-edits', 'write').length === 1 &&
    asked('m-edits', 'write')[0].reason.includes('.git') && exists('edits-w.txt'))

  await run('m-full', 'full', matrix('full'))
  s.check('完全放行: nothing asks, everything is written', asked('m-full').length === 0 && exists('full-w.txt') && exists('full-b.txt') && exists('.git/hooks/full'))

  for (const mode of ['plan', 'read-only']) {
    const id = `m-${mode}`
    await run(id, mode, matrix(mode))
    const body = bodies.get(id)[0]
    s.check(`${mode}: write and edit refuse, nothing is written`, results(id)[0].isError && results(id)[2].isError && !exists(`${mode}-w.txt`) && !exists(`.git/hooks/${mode}`) &&
      resultText(id, 0).includes(mode === 'plan' ? '计划模式' : '只读'))
    if (darwin) {
      s.check(`${mode}: commands run read-only on macOS without asking — the write fails, ls works`, asked(id).length === 0 && results(id)[1].isError && !exists(`${mode}-b.txt`) && !results(id)[3].isError)
    } else {
      s.check(`${mode}: where no sandbox keeps commands read-only, the write asks and ls runs without asking`, asked(id, 'bash').length === 1 &&
        asked(id, 'bash')[0].reason.includes('read-only') && asked(id, 'bash')[0].reason.includes('>') && !results(id)[3].isError)
    }
    s.check(`${mode}: exit_plan_mode is offered in plan only, with the mode's note`, names(body).includes('exit_plan_mode') === (mode === 'plan') &&
      said(body, mode === 'plan' ? PLAN_NOTE : READ_ONLY_NOTE))
    // The fixture's MCP server has a read-only tool of that name too.
    s.check(`${mode}: a plugin tool named exit_plan_mode gets an alias, the name stays Index's`, names(body).filter((n) => n === 'exit_plan_mode').length === (mode === 'plan' ? 1 : 0) &&
      names(body).includes('fx__exit_plan_mode'))
    s.check(`${mode}: plugin tools that change things are not offered`, names(body).includes('inspect') && !names(body).includes('mutate') && !names(body).includes('unannotated'))
    s.check(`${mode}: the browser reads but does not click or type`, names(body).includes('browser_open') && names(body).includes('browser_snapshot') &&
      !['browser_click', 'browser_type', 'browser_press'].some((n) => names(body).includes(n)))
  }
  s.check('other modes offer no exit_plan_mode and no mode note, and the browser clicks', ['m-default', 'm-ask', 'm-edits', 'm-full'].every((id) => !names(bodies.get(id)[0]).includes('exit_plan_mode') &&
    !said(bodies.get(id)[0], PLAN_NOTE) && !said(bodies.get(id)[0], READ_ONLY_NOTE) && names(bodies.get(id)[0]).includes('browser_click')))

  // 2. Plan mode end to end: refused write, notes instead of approval,
  // approval into 自动接受编辑, then the same turn writes.
  questionReplies.push([{ id: 'plan', selected: [], custom: '先别动 b 文件' }])
  questionReplies.push([{ id: 'plan', selected: ['开始做，自动接受编辑'] }])
  const plan = '# 计划\n\n1. 写 flow-a.txt\n2. 跑 echo'
  await run('plan-flow', 'plan', [
    ['write', { file_path: 'flow-a.txt', content: 'x' }],
    ['exit_plan_mode', { plan }],
    ['exit_plan_mode', { plan }],
    ['write', { file_path: 'flow-a.txt', content: 'x' }],
    ['bash', { command: 'echo hi > flow-b.txt' }]
  ])
  const pb = bodies.get('plan-flow')
  const modeEvents = rt.frames.filter((m) => event(m, 'session/permission-mode', 'plan-flow'))
  s.check('the plan reaches the person as a 计划 card with the three choices', questions.length === 2 && questions[0].questions[0].header === '计划' && questions[0].questions[0].detail === plan &&
    questions[0].questions[0].options.map((o) => o.label).join('|') === '开始做，自动接受编辑|开始做，每步都问|接着规划')
  s.check('notes typed instead of a choice do not approve; the model gets them and stays in plan', results('plan-flow')[0].isError && resultText('plan-flow', 1).includes('did not approve') &&
    resultText('plan-flow', 1).includes('先别动 b 文件') && names(pb[2]).includes('exit_plan_mode') && said(pb[2], PLAN_NOTE))
  s.check('approval switches mode once, with a durable event for Alcove', modeEvents.length === 1 && modeEvents[0].params.event.data.mode === 'accept-edits' &&
    modeEvents[0].params.event.data.reason === 'plan-approved' && resultText('plan-flow', 2).includes('accept-edits'))
  s.check('after approval the same turn writes without asking, commands ask, and plan mode is gone from the request', !results('plan-flow')[3].isError && exists('flow-a.txt') &&
    asked('plan-flow', 'write').length === 0 && asked('plan-flow', 'bash').length === 1 && exists('flow-b.txt') && !names(pb[3]).includes('exit_plan_mode') && !said(pb[3], PLAN_NOTE))

  // 3. A switch in the middle of a turn applies from the next tool call.
  let switched
  await run('switch', 'workspace', [
    ['write', { file_path: 'sw-a.txt', content: 'x' }],
    { before: async () => { switched = await rt.rpc('session/permission-mode/set', { sessionId: 'switch', mode: 'ask' }) }, call: ['write', { file_path: 'sw-b.txt', content: 'x' }] }
  ])
  s.check('a mid-turn switch to 确认每一步 asks from the next tool call', switched?.mode === 'ask' && asked('switch', 'write').length === 1 && asked('switch', 'write')[0].reason.includes('sw-b.txt'))
  await run('switch-browser', 'workspace', [
    { before: async () => { await rt.rpc('session/permission-mode/set', { sessionId: 'switch-browser', mode: 'plan' }) }, call: ['browser_click', { ref: 'e1' }] }
  ])
  s.check('a click picked before a switch into plan mode is refused, not run', results('switch-browser')[0]?.isError && resultText('switch-browser', 0).includes('计划模式下不能用会改东西的工具'))
  const bad = await rt.rpc('session/permission-mode/set', { sessionId: 'switch', mode: 'yolo' }).then(() => null, (err) => err.message)
  const badPrompt = await rt.rpc('session/prompt', { sessionId: 'bad', contentBlocks: [{ type: 'text', text: 'x' }], permissionMode: 'bogus' }).then(() => null, (err) => err.message)
  s.check('unknown modes are refused', /Unknown permission mode/.test(bad || '') && /Unknown permission mode/.test(badPrompt || ''))
  // Alcove switches every Index runtime of the workspace; one that has not
  // loaded the session must not make one up in the mode.
  const stray = await rt.rpc('session/permission-mode/set', { sessionId: 'not-here', mode: 'plan' })
  await run('not-here', '', [['write', { file_path: 'not-here.txt', content: 'x' }]])
  s.check('a switch for a session not loaded here is a no-op: its first prompt runs at the default', stray.mode === null && exists('not-here.txt') && asked('not-here').length === 0)

  // 4. Subagents follow the parent's mode.
  scripts.set('child-plan-write', [['write', { file_path: 'child-plan.txt', content: 'x' }]])
  await run('sub-plan', 'plan', [['subagent', { prompt: 'child-plan-write' }]])
  const childPlan = bodies.get('child-plan-write')?.[0]
  s.check('a subagent of a plan session cannot write and gets no exit_plan_mode', !exists('child-plan.txt') && childPlan && !names(childPlan).includes('exit_plan_mode') &&
    names(bodies.get('sub-plan')[0]).includes('exit_plan_mode'))
  scripts.set('child-ask-write', [['write', { file_path: 'child-ask.txt', content: 'x' }]])
  await run('sub-ask', 'ask', [['subagent', { prompt: 'child-ask-write' }]])
  s.check('a subagent of a 确认每一步 session asks for its workspace write', exists('child-ask.txt') && approvals.some((a) => a.toolName === 'write' && a.reason.includes('child-ask.txt') && a.sessionId !== 'sub-ask'))

  // 5. Plugin tools: read-only ones never ask, the others ask in 确认每一步.
  await run('mcp-ask', 'ask', [['inspect', { value: 'x' }], ['mutate', { value: 'x' }]])
  s.check('确认每一步 asks about a plugin tool that changes things, not one marked read-only', asked('mcp-ask').length === 1 && asked('mcp-ask')[0].toolName === 'mutate' && !results('mcp-ask')[1].isError)

  // 5b. The mode the person picked is in the session's log: a restarted
  // process resumes it, and a prompt without a mode keeps it.
  await run('persist', 'ask', [])
  await rt.rpc('session/permission-mode/set', { sessionId: 'persist', mode: 'plan' })
  await rt.rpc('session/permission-mode/set', { sessionId: 'persist', mode: 'plan' })
  await run('persist', 'plan', [], 'persist-again')
  const logged = rt.frames.filter((m) => event(m, 'session/permission-mode/set', 'persist')).map((m) => m.params.event.data.mode)
  const home = path.dirname(rt.work)
  await rt.close()
  rt = await runtime(s, model, { ...bridge.env, ...oriel, ALCOVE_MCP_CONFIG: configPath }, home)
  // The model answers by the session's first message.
  scripts.set('persist', [['write', { file_path: 'persist.txt', content: 'x' }]])
  await rt.rpc('session/prompt', { sessionId: 'persist', contentBlocks: [{ type: 'text', text: 'persist-restarted' }] })
  await rt.wait('persist')
  const resumed = bodies.get('persist').find((b) => said(b, 'persist-restarted'))
  s.check('modes picked by prompt and by the setter are logged once per change', logged.join('|') === 'ask|plan')
  s.check('after a restart a prompt without a mode resumes the picked one: plan mode refuses the write', results('persist')[0]?.isError &&
    resultText('persist', 0).includes('计划模式') && !exists('persist.txt') && resumed && said(resumed, PLAN_NOTE))
  await rt.close()

  // 6. The organization's cap and a read-only period win over any mode.
  rt = await runtime(s, model, { ...bridge.env, ALCOVE_PERMISSION_MAX: 'ask' })
  await run('cap-full', 'full', [['write', { file_path: 'cap.txt', content: 'x' }]])
  const capped = await rt.rpc('session/permission-mode/set', { sessionId: 'cap-full', mode: 'full' })
  questionReplies.push([{ id: 'plan', selected: ['开始做，自动接受编辑'] }])
  await run('cap-plan', 'plan', [['exit_plan_mode', { plan: '1. 写 cap-plan.txt' }], ['write', { file_path: 'cap-plan.txt', content: 'x' }]])
  s.check('under ALCOVE_PERMISSION_MAX=ask, 完全放行 still asks', asked('cap-full', 'write').length === 1 && capped.mode === 'ask')
  s.check('a plan approved into 自动接受编辑 runs capped at 确认每一步', resultText('cap-plan', 0).includes('(ask)') && asked('cap-plan', 'write').length === 1)
  await rt.close()
  // ADR 0018's process tier is the mode of sessions given none; a
  // session's own mode wins over it.
  rt = await runtime(s, model, { ...bridge.env, ALCOVE_PERMISSION: 'ask' })
  await run('tier-none', '', [['write', { file_path: 'tier-none.txt', content: 'x' }]])
  await run('tier-own', 'workspace', [['write', { file_path: 'tier-own.txt', content: 'x' }]])
  s.check('ALCOVE_PERMISSION=ask: a session given no mode asks, one given 工作区内放行 does not', asked('tier-none', 'write').length === 1 && asked('tier-own').length === 0 &&
    exists('tier-own.txt'))
  await rt.close()
  rt = await runtime(s, model, { ...bridge.env, ALCOVE_READ_ONLY: '1' })
  await run('ro-full', 'full', [['write', { file_path: 'ro.txt', content: 'x' }], ['bash', { command: 'echo hi > ro-b.txt' }]])
  s.check('ALCOVE_READ_ONLY=1 refuses writes and commands in 完全放行', results('ro-full').every((r) => r.isError) && !exists('ro.txt') && !exists('ro-b.txt') && resultText('ro-full', 0).includes('只读'))
} catch (err) {
  failure = err
} finally {
  await rt?.close()
  await model?.close()
  await bridge?.close()
  s.finish(failure)
}
