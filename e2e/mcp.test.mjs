// Real Index stdio + real MCP children + local fake model; no external network.
// Failure modes:
// - eager/duplicate spawn, wrong cwd/env, leaked credentials or config path, config re-read;
// - bad command/crash/hung initialize blocks healthy servers or leaves descendants alive;
// - missing initialize/initialized, schemas or pagination; collisions overwrite tools;
// - stale list after list_changed, invalidation during pagination, concurrent refresh failure;
// - read-only exposes false/missing hints, or a subagent acquires plugin tools;
// - tool text/image/error is lost on delivery to the model or on session resume;
// - sampling loses session route/text/system/maxTokens, enables thinking/tools, leaks to UI;
// - unsolicited sampling is accepted, concurrent sessions cross-route sampling;
// - cancel fails to notify MCP, abort sampling, or settle a queued call;
// - a cancelled call that keeps running samples through the next session's route,
//   or a server that ignores cancellation blocks the queue forever;
// - RPC shutdown, stdin EOF or signals leave MCP processes/descendants running.
import fs from 'node:fs'
import path from 'node:path'
import { suite, modelServer, runtime, host, answer, call, userText, toolResults, textOf, event, until, root } from './helpers.mjs'

const s = suite('mcp')
const tracePath = path.join(s.temp, 'mcp.jsonl')
const configPath = path.join(s.temp, 'config.json')
const cwd = path.join(s.temp, 'configured-work')
fs.mkdirSync(cwd)
const fixture = path.join(root, 'e2e/fixtures/mcp-server.mjs')
const traces = () => fs.existsSync(tracePath) ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
const frames = (method) => traces().filter((t) => t.kind === 'frame' && t.frame.method === method)
const descriptor = (label, args = []) => ({ command: process.execPath, args: [fixture, ...args], cwd, env: {
  MCP_TRACE: tracePath, MCP_LABEL: label, MCP_CONFIGURED: 'from-config', MCP_INHERITED: 'config-overrides-parent',
  ALCOVE_WORKSPACE_ID: 'workspace-fixture', ALCOVE_WORKSPACE_DIR: cwd, ALCOVE_NODE: process.execPath,
  ALCOVE_PLUGIN_HOST: '/fixture/host', ALCOVE_PLUGIN_HOST_TOKEN: 'fixture-host-token'
} })
const config = { mcpServers: {
  alpha: descriptor('alpha'), beta: descriptor('beta'),
  broken: { command: path.join(s.temp, 'missing-executable') }, crash: descriptor('crash', ['--crash'])
} }
const writeConfig = (value = config) => fs.writeFileSync(configPath, JSON.stringify(value))
const names = (body) => body.tools?.map((t) => t.function.name) || []
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
let rt, model, bridge, failure
const seen = new Map()
let samplingClosed = false
let releaseSampling
let samplingEntered = false
let concurrentEntered = false
const results = (id) => rt.frames.filter((m) => event(m, 'tool/result', id)).map((m) => m.params.event.data.message)
async function prompt (id, text = id) { await rt.prompt(id, text); await rt.wait(id) }
try {
  writeConfig()
  bridge = await host(s, () => 'allowed-once')
  model = await modelServer(async (body, res) => {
    const task = userText(body)
    seen.set(task, [...(seen.get(task) || []), body])
    if (task.startsWith('sampling input ')) {
      if (task.endsWith('slow')) {
        samplingEntered = true
        res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': waiting\n\n')
        res.on('close', () => { samplingClosed = true })
      } else {
        if (task.endsWith('concurrent-a')) {
          concurrentEntered = true
          await new Promise((resolve) => { releaseSampling = resolve })
        }
        answer(res, 'sampled:' + task.slice('sampling input '.length))
      }
      return
    }
    if (task === 'child-task') { answer(res, 'child done'); return }
    if (toolResults(body).length) { answer(res, 'done'); return }
    const jobs = {
      roundtrip: ['inspect', { value: 'hello' }], sampling: ['sample', { value: 'sampling' }],
      picture: ['image', { value: '' }], change: ['change', { value: '' }],
      error: ['fail', { value: '' }], clash: ['alpha__read', { value: 'prefixed' }],
      'second-clash': ['beta__inspect', { value: 'second' }], delegate: ['subagent', { prompt: 'child-task' }],
      slow: ['slow', { value: '' }], 'sampling-cancel': ['sampleSlow', { value: '' }],
      'concurrent-a': ['sample', { value: 'concurrent-a' }], 'concurrent-b': ['sample', { value: 'concurrent-b' }],
      'queued-cancel': ['sample', { value: 'must-not-run' }],
      'late-a': ['lateSample', { value: '' }], 'late-b': ['sample', { value: 'late-b' }], 'after-slow': ['inspect', { value: 'after-slow' }],
      'shell-env': ['bash', { sandbox_permissions: 'danger-full-access', justification: 'Check MCP config path removal in child environment', command: 'node -e "console.log(JSON.stringify({configPresent: Boolean(process.env.ALCOVE_MCP_CONFIG)}))"' }],
      'readonly-force': ['mutate', { value: 'forbidden' }],
      'crash-call': ['inspect', { value: 'crash-call' }]
    }
    if (jobs[task]) call(res, ...jobs[task])
    else answer(res, 'no tool requested')
  })
  const env = { ...bridge.env, ALCOVE_MCP_CONFIG: configPath, MCP_INHERITED: 'parent-value',
    OPENAI_API_KEY: 'fixture-secret', SOME_API_KEY: 'fixture-secret', ALCOVE_CUSTOM_EXTRA: 'fixture-private' }
  rt = await runtime(s, model, env)
  s.check('servers start lazily (initialize alone does not spawn)', traces().length === 0)
  // Prove the file is consumed at startup, not first tool use or each turn.
  writeConfig({ mcpServers: {} })
  await prompt('roundtrip')
  const ended = () => frames('notifications/alcove/turnEnded')
  await until(() => ended().length > 0, 'MCP turn cleanup')
  s.check('only opted-in active servers receive the completed session id', ended().length === 1 &&
    ended()[0].server === 'alpha' && ended()[0].frame.params.sessionId === 'roundtrip' &&
    ended()[0].frame.params.reason === 'completed')
  const first = seen.get('roundtrip')[0]
  const tool = first.tools.find((t) => t.function.name === 'inspect').function
  s.check('original names and complete JSON schemas reach model, including paginated tools', tool.parameters.properties.value.type === 'string' && tool.parameters.required.includes('value') && names(first).includes('sampleSlow') && frames('tools/list').some((t) => t.frame.params.cursor === 'page-2'))
  s.check('text blocks round-trip as joined text', textOf(results('roundtrip')[0].content) === 'inspect\nhello' && textOf(toolResults(seen.get('roundtrip')[1])[0].content) === 'inspect\nhello')
  s.check('initialize version and sampling capability precede initialized and tools/list', ['alpha', 'beta'].every((server) => {
    const f = traces().filter((t) => t.server === server && t.kind === 'frame').map((t) => t.frame)
    return f[0].method === 'initialize' && f[0].params.protocolVersion === '2025-06-18' && JSON.stringify(f[0].params.capabilities) === '{"sampling":{}}' && f[1].method === 'notifications/initialized' && f[2].method === 'tools/list'
  }))
  await until(() => traces().filter((t) => t.kind === 'unsolicited').length === 2, 'unsolicited sampling replies')
  s.check('sampling without an in-flight call is rejected with -32600', traces().filter((t) => t.kind === 'unsolicited').every((t) => t.response.error?.code === -32600) && !seen.has('sampling input unsolicited'))
  const starts = traces().filter((t) => t.kind === 'start')
  s.check('configured cwd/env overlay is used; inherited credential variables and config path are removed', starts.every((t) => t.cwd === fs.realpathSync(cwd) && t.env.inherited === 'config-overrides-parent' && t.env.configured === 'from-config' && t.env.host === '/fixture/host' && t.env.tokenPresent && t.env.workspace === 'workspace-fixture' && t.env.credentialKeys.length === 0 && !t.env.configPresent))
  s.check('bad command and crash on initialize are logged without breaking healthy session', rt.stderr.includes('[mcp:broken]') && rt.stderr.includes('[mcp:crash]') && results('roundtrip').length === 1)
  s.check('name clashes receive server prefix, truncated aliases remain unique', names(first).includes('alpha__read') && names(first).includes('beta__read') && names(first).includes('beta__inspect') && names(first).includes(('beta__' + 'x'.repeat(64)).slice(0, 64)) && names(first).includes(('beta__' + 'x'.repeat(64)).slice(0, 62) + '_2') && new Set(names(first)).size === names(first).length)
  await prompt('clash'); await prompt('second-clash')
  s.check('prefixed calls dispatch to original name and owning server', frames('tools/call').some((t) => t.server === 'alpha' && t.frame.params.name === 'read') && frames('tools/call').some((t) => t.server === 'beta' && t.frame.params.name === 'inspect'))
  await prompt('sampling')
  const sampled = seen.get('sampling input sampling')[0]
  const sampleResult = JSON.parse(textOf(results('sampling')[0].content)).result
  s.check('sampling uses session model and route, no tools/thinking, exact token limit and text/system messages', sampled.model === 'parent-model' && !sampled.tools?.length && !sampled.reasoning_effort && !sampled.thinking && (sampled.max_tokens ?? sampled.max_completion_tokens) === 73 && sampled.messages[0].content === 'sampling system prompt' && sampled.messages.some((m) => m.role === 'assistant' && textOf(m.content) === 'sampling prior assistant') && sampled.messages.some((m) => m.role === 'user' && textOf(m.content) === 'sampling final user'))
  s.check('sampling reply returns assistant content/model/stopReason to tool, without a separate UI message', sampleResult.role === 'assistant' && sampleResult.content.text === 'sampled:sampling' && sampleResult.model === 'parent-model' && sampleResult.stopReason === 'endTurn' && !rt.frames.some((m) => event(m, 'assistant/message') && JSON.stringify(m).includes('sampled:sampling')))
  await prompt('picture')
  s.check('image reaches durable result and the next real model request', results('picture')[0].content.some((b) => b.type === 'image' && b.mimeType === 'image/png') && JSON.stringify(seen.get('picture')[1].messages).includes('data:image/png;base64,'))
  await prompt('error')
  s.check('isError is recorded as tool failure with text retained', results('error')[0].isError === true && textOf(results('error')[0].content) === 'fixture tool failure')
  await prompt('delegate')
  s.check('subagent model receives no plugin tools', names(seen.get('child-task')[0]).includes('read') && !names(seen.get('child-task')[0]).some((n) => n === 'inspect' || n === 'alpha__read' || n === 'sample'))
  await prompt('change')
  s.check('list_changed adds/removes tools before next model step, including invalidation during pagination', names(seen.get('change')[1]).includes('added') && !names(seen.get('change')[1]).includes('beta__removed') && frames('tools/list').filter((t) => t.server === 'alpha' && !t.frame.params.cursor).length === 3)
  await prompt('shell-env')
  s.check('ordinary tool children do not inherit ALCOVE_MCP_CONFIG', textOf(results('shell-env')[0].content).includes('"configPresent":false'))
  s.check('servers are shared across sessions, config is read only once', traces().filter((t) => t.kind === 'start' && t.server === 'alpha').length === 1 && traces().filter((t) => t.kind === 'start' && t.server === 'beta').length === 1)
  await rt.prompt('concurrent-a', 'concurrent-a')
  await until(() => concurrentEntered, 'first concurrent sampling')
  await rt.prompt('queued-cancel', 'queued-cancel')
  await until(() => rt.frames.some((m) => event(m, 'tool/call', 'queued-cancel')), 'queued call')
  await bridge.cancel('queued-cancel'); await rt.wait('queued-cancel')
  await rt.rpc('initialize', { provider: 'custom', model: 'second-session-model', reasoningEffort: 'high' })
  await rt.prompt('concurrent-b', 'concurrent-b')
  await until(() => rt.frames.some((m) => event(m, 'tool/call', 'concurrent-b')), 'second concurrent call')
  s.check('queued cancellation settles without invoking server or overtaking active sampling', !seen.has('sampling input must-not-run') && !seen.has('sampling input concurrent-b'))
  releaseSampling()
  await rt.wait('concurrent-a'); await rt.wait('concurrent-b')
  s.check('concurrent sessions receive their own sampling results', textOf(results('concurrent-a')[0].content).includes('sampled:concurrent-a') && textOf(results('concurrent-b')[0].content).includes('sampled:concurrent-b') && seen.get('sampling input concurrent-a')[0].model === 'parent-model' && seen.get('sampling input concurrent-b')[0].model === 'second-session-model' && !seen.get('sampling input concurrent-b')[0].reasoning_effort)
  await rt.prompt('slow', 'slow')
  await until(() => frames('tools/call').some((t) => t.frame.params.name === 'slow'), 'slow server call')
  await bridge.cancel('slow'); await rt.wait('slow')
  await until(() => frames('notifications/cancelled').length > 0, 'MCP cancellation')
  const slowId = frames('tools/call').find((t) => t.frame.params.name === 'slow').frame.id
  await until(() => ended().some(t => t.frame.params.sessionId === 'slow' && t.frame.params.reason === 'aborted'), 'MCP aborted turn cleanup')
  s.check('MCP cleanup does not notify other servers', ended().every(t => t.server === 'alpha'))
  s.check('cancel sends notifications/cancelled for in-flight request and ends turn', frames('notifications/cancelled').some((t) => t.frame.params.requestId === slowId) && rt.frames.some((m) => event(m, 'turn/end', 'slow') && m.params.event.data.reason.kind === 'aborted'))
  await prompt('after-slow')
  s.check('server ignoring cancellation is restarted and serves the next call', traces().filter((t) => t.kind === 'start' && t.server === 'alpha').length === 2 && textOf(results('after-slow')[0].content) === 'inspect\nafter-slow')
  await rt.prompt('late-a', 'late-a')
  await until(() => frames('tools/call').some((t) => t.frame.params.name === 'lateSample'), 'late sampling call')
  await bridge.cancel('late-a'); await rt.wait('late-a')
  await prompt('late-b')
  await until(() => traces().some((t) => t.kind === 'late-sampling'), 'late sampling reply')
  s.check('sampling from a cancelled call is refused and never reaches the next session', traces().find((t) => t.kind === 'late-sampling').response.error?.code === -32600 && !seen.has('sampling input late') && textOf(results('late-b')[0].content).includes('sampled:late-b'))
  await rt.prompt('sampling-cancel', 'sampling-cancel')
  await until(() => samplingEntered, 'sampling HTTP request')
  await bridge.cancel('sampling-cancel'); await rt.wait('sampling-cancel')
  await until(() => samplingClosed, 'sampling HTTP closes')
  s.check('cancel aborts sampling HTTP as well as parent MCP call', frames('notifications/cancelled').length === 3 && samplingClosed)
  const savedHome = rt.home
  await rt.rpc('shutdown')
  await rt.close()
  await until(() => traces().filter((t) => t.kind === 'start').every((t) => !alive(t.pid) && !alive(t.descendant)), 'MCP process tree cleanup')
  s.check('shutdown kills healthy and crashed server descendants', traces().filter((t) => t.kind === 'start').every((t) => !alive(t.pid) && !alive(t.descendant)))
  rt = await runtime(s, model, {}, savedHome)
  await rt.rpc('session/resume', { sessionId: 'picture' }); await prompt('picture', 'resume picture')
  s.check('session resume preserves image model content', JSON.stringify(seen.get('picture').at(-1).messages).includes('data:image/png;base64,'))
  await rt.close()
  writeConfig({ mcpServers: { alpha: descriptor('readonly') } })
  rt = await runtime(s, model, { ...env, ALCOVE_READ_ONLY: '1' })
  await prompt('readonly'); await prompt('readonly-force')
  const ro = names(seen.get('readonly')[0])
  s.check('read-only exposes only explicit readOnlyHint true (false and missing hints hidden)', ro.includes('inspect') && !ro.includes('mutate') && !ro.includes('unannotated') && results('readonly-force')[0].isError && textOf(results('readonly-force')[0].content).includes('Unknown tool'))
  await rt.close()
  const roStart = traces().find((t) => t.kind === 'start' && t.server === 'readonly')
  await until(() => !alive(roStart.pid) && !alive(roStart.descendant), 'SIGTERM cleanup')
  s.check('SIGTERM closes server process tree', !alive(roStart.pid) && !alive(roStart.descendant))
  writeConfig({ mcpServers: { alpha: descriptor('eof') } })
  rt = await runtime(s, model, env)
  await prompt('eof')
  const eofStart = traces().find((t) => t.kind === 'start' && t.server === 'eof')
  await rt.endInput()
  await until(() => !alive(eofStart.pid) && !alive(eofStart.descendant), 'EOF cleanup')
  s.check('stdin EOF closes server process tree', !alive(eofStart.pid) && !alive(eofStart.descendant))

  writeConfig({ mcpServers: { hanging: descriptor('hanging', ['--hang']), alpha: descriptor('after-hang') } })
  rt = await runtime(s, model, env)
  await rt.prompt('hang-cancel', 'hang-cancel')
  await until(() => frames('initialize').some((t) => t.server === 'hanging'), 'hanging initialize')
  await bridge.cancel('hang-cancel'); await rt.wait('hang-cancel')
  s.check('session cancellation settles even during shared server initialization', rt.frames.some((m) => event(m, 'turn/end', 'hang-cancel') && m.params.event.data.reason.kind === 'aborted'))
  await prompt('after-hang')
  const hungStart = traces().find((t) => t.kind === 'start' && t.server === 'hanging')
  await until(() => !alive(hungStart.pid) && !alive(hungStart.descendant), 'timed out initialize cleanup')
  s.check('hung initialize times out, logs and kills its tree while healthy tools remain available', rt.stderr.includes('initialize timed out') && names(seen.get('after-hang')[0]).includes('inspect') && !alive(hungStart.descendant))
  await prompt('crash-call')
  s.check('server exit during tools/call becomes tool error without breaking the model loop', results('crash-call')[0].isError && seen.get('crash-call').length === 2 && !names(seen.get('crash-call')[1]).includes('inspect'))
  await rt.close()

  writeConfig({ mcpServers: { alpha: descriptor('list-error', ['--list-error']) } })
  rt = await runtime(s, model, env)
  await rt.prompt('refresh-change', 'change')
  await until(() => frames('tools/list').filter((t) => t.server === 'list-error').length === 3, 'failing refresh')
  await rt.prompt('refresh-other', 'refresh-other')
  await rt.wait('refresh-change'); await rt.wait('refresh-other')
  s.check('concurrent refresh failure skips server for every waiting session', rt.stderr.includes('fixture list failure') && ['refresh-change', 'refresh-other'].every((id) => rt.frames.some((m) => event(m, 'turn/end', id) && m.params.event.data.reason.kind === 'completed')) && !names(seen.get('refresh-other')[0]).includes('inspect'))
  await rt.close()

  fs.writeFileSync(configPath, '{invalid-json')
  rt = await runtime(s, model, env)
  await prompt('bad-config')
  s.check('invalid config is logged and leaves built-in session usable', rt.stderr.includes('Cannot read configuration') && names(seen.get('bad-config')[0]).includes('read') && !names(seen.get('bad-config')[0]).includes('inspect'))
  await rt.close()
  s.check('fake model had no handler errors', model.errors.length === 0)
} catch (err) { failure = err } finally {
  releaseSampling?.()
  await rt?.close()
  await model?.close()
  await bridge?.close()
  s.traces.push({ mcp: traces(), modelRequests: model?.requests })
  s.finish(failure)
}
