// node e2e/subagents.test.mjs — real Index + fake model and bridge host.
import fs from 'node:fs'
import path from 'node:path'
import { suite, modelServer, runtime, host, answer, call, userText, toolResults, textOf, event, until, delay } from './helpers.mjs'

const s = suite('subagents')
let rt, model, bridge
let failure
try {
  let releaseChild
  const gate = new Promise((resolve) => { releaseChild = resolve })
  let childEntered = false
  let sawAnswer = false
  let childRequest
  model = await modelServer(async (body, res) => {
    if (userText(body) === 'parent secret context') {
      if (!toolResults(body).length) call(res, 'subagent', { prompt: 'isolated task' }, 'delegate')
      else { sawAnswer = textOf(toolResults(body).at(-1).content) === 'child final answer'; answer(res, 'parent consumed answer') }
    } else {
      childRequest = body
      childEntered = true
      await gate
      answer(res, 'child final answer')
    }
  })
  rt = await runtime(s, model, { ALCOVE_DEFAULT_MODEL: JSON.stringify({ provider: 'custom', model: 'child-model', reasoningEffort: 'low' }) })
  await rt.prompt('parent', 'parent secret context')
  await until(() => childEntered, 'child model request')
  let idle = false
  const wait = rt.wait('parent').then(() => { idle = true })
  await delay(100)
  s.check('session/wait stays pending while subagent runs', !idle && model.requests.length === 2)
  releaseChild()
  await wait
  s.check('subagent final answer reaches the parent synchronously', sawAnswer && model.requests.length === 3)
  s.check('ALCOVE_DEFAULT_MODEL selects child route and isolated context', childRequest.model === 'child-model' && model.requests[0].model === 'parent-model' && !JSON.stringify(childRequest.messages).includes('parent secret context'))
  const toolNames = (body) => body.tools.map((t) => t.name ?? t.function.name)
  s.check('subagent receives the same tool set except subagent itself', toolNames(model.requests[0]).includes('subagent') && JSON.stringify(toolNames(childRequest)) === JSON.stringify(toolNames(model.requests[0]).filter((n) => n !== 'subagent')))
  const start = rt.frames.find((m) => m.method === 'subagent.started')
  const finish = rt.frames.find((m) => m.method === 'subagent.finished')
  const result = rt.frames.find((m) => event(m, 'tool/result', 'parent'))
  const id = start.params.childSessionId
  const marker = textOf(result.params.event.data.message.content)
  // Exact equivalent of Alcove startedAgent: prefix, then no space/newline.
  const recognized = marker.startsWith('started subagent ') && !/[ \n]/.test(marker.slice(17)) ? marker.slice(17) : ''
  s.check('Alcove startedAgent recognizes matching parent/child ids', recognized === id && finish.params.childSessionId === id && start.params.parentSessionId === 'parent' && finish.params.parentSessionId === 'parent')
  s.check('notifications carry final answer and finished status', finish.params.status === 'ok' && textOf(finish.params.lastAssistantMessage) === 'child final answer' && textOf(result.params.event.data.message.modelContent) === 'child final answer')
  s.check('lifecycle order is start, child events, finish, tool result, parent idle', rt.frames.indexOf(start) < rt.frames.findIndex((m) => event(m, 'user/message', id)) && rt.frames.findIndex((m) => event(m, 'turn/end', id)) < rt.frames.indexOf(finish) && rt.frames.indexOf(finish) < rt.frames.indexOf(result) && rt.frames.indexOf(result) < rt.frames.findIndex((m) => m.method === 'session.status' && m.params.sessionId === 'parent' && m.params.status === 'idle'))
  const home = rt.home
  await rt.close()
  await model.close()
  let restored = false
  model = await modelServer((body, res) => { restored = toolResults(body).some((m) => textOf(m.content) === 'child final answer'); answer(res, 'resumed') })
  rt = await runtime(s, model, {}, home)
  await rt.rpc('session/resume', { sessionId: 'parent' })
  await rt.prompt('parent', 'continue')
  await rt.wait('parent')
  s.check('resume restores the child answer rather than the UI marker', restored)
  await rt.close()
  await model.close()

  // A distinct protocol endpoint proves provider selection, not only model id.
  let childRoute
  model = await modelServer((body, res) => {
    if (body.model === 'deepseek-v4-flash') {
      childRoute = body
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const emit = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      emit('message_start', { message: { id: 'child', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })
      emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'other provider answer' } })
      emit('content_block_stop', { index: 0 })
      emit('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })
      emit('message_stop', {})
      res.end()
    } else if (!toolResults(body).length) call(res, 'subagent', { prompt: 'other provider task' })
    else answer(res, textOf(toolResults(body).at(-1).content))
  })
  rt = await runtime(s, model, { DEEPSEEK_BASE_URL: model.url, DEEPSEEK_API_KEY: 'fake-deepseek', ALCOVE_ROUTE_PATCH: JSON.stringify({ 'deepseek-official': { compat: { forceAdaptiveThinking: true } } }), ALCOVE_DEFAULT_MODEL: JSON.stringify({ provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'low' }) })
  await rt.prompt('route', 'route test')
  await rt.wait('route')
  s.check('default route switches provider, protocol and reasoning effort', childRoute?.model === 'deepseek-v4-flash' && childRoute?.thinking && childRoute?.output_config?.effort === 'low' && rt.frames.some((m) => m.method === 'subagent.finished' && textOf(m.params.lastAssistantMessage) === 'other provider answer'))
  await rt.close()
  await model.close()

  let inherited = false
  let approvalSession
  bridge = await host(s, (msg) => { approvalSession = msg.params.sessionId; return 'allowed-once' })
  model = await modelServer((body, res) => {
    if (userText(body) === 'approval parent') {
      if (!toolResults(body).length) call(res, 'subagent', { prompt: 'write with approval' })
      else answer(res, 'parent done')
    } else {
      inherited = body.model === 'parent-model'
      if (!toolResults(body).length) call(res, 'write', { file_path: '.git/config', content: 'approved child write' }, 'child-write')
      else answer(res, 'written')
    }
  })
  rt = await runtime(s, model, bridge.env)
  await rt.prompt('approval', 'approval parent')
  await rt.wait('approval')
  s.check('unset default route inherits session model', inherited)
  s.check('subagent tools use child session id and existing approval path', approvalSession === rt.frames.find((m) => m.method === 'subagent.started').params.childSessionId && fs.readFileSync(path.join(rt.work, '.git/config'), 'utf8') === 'approved child write')
  await rt.close()
  await model.close()
  await bridge.close()
  bridge = undefined

  // A bot limited to read and subagent asks for work that needs a shell. The
  // model passes it on whenever it can, and calls subagent even when it is
  // not offered: no grandchild may start, and the parent gets an answer.
  const shellTask = 'run find in a shell'
  let botRequest, refused
  const childRequests = []
  model = await modelServer((body, res) => {
    const results = toolResults(body)
    if (userText(body) === 'make a bot') {
      botRequest ??= body
      if (!results.length) call(res, 'subagent', { prompt: shellTask })
      else answer(res, textOf(results.at(-1).content))
    } else {
      childRequests.push(body)
      if (childRequests.length > 5) answer(res, 'runaway')
      else if (!results.length) call(res, 'subagent', { prompt: shellTask })
      else { refused = textOf(results.at(-1).content); answer(res, 'no shell here') }
    }
  })
  rt = await runtime(s, model)
  await rt.rpc('session/prompt', { sessionId: 'bot', contentBlocks: [{ type: 'text', text: 'make a bot' }], agent: { systemPrompt: 'bot maker', tools: ['read', 'subagent'] } })
  await rt.wait('bot')
  const offered = botRequest.tools.map((t) => t.function ?? t).find((t) => t.name === 'subagent').description
  const childPrompt = JSON.stringify(childRequests[0].messages) + JSON.stringify(childRequests[0].system ?? '')
  s.check('subagent cannot start another, even by calling the tool it is not offered', rt.frames.filter((m) => m.method === 'subagent.started').length === 1 && childRequests.length === 2 && toolNames(childRequests[0]).join() === 'read' && Boolean(refused))
  s.check('a limited subagent still answers its parent', rt.frames.some((m) => m.method === 'subagent.finished' && m.params.status === 'ok' && textOf(m.params.lastAssistantMessage) === 'no shell here'))
  s.check('tool description and child prompt name no tool the subagent lacks', offered.includes('only these tools: read.') && !childPrompt.includes('`bash`') && childPrompt.includes('only the tools offered'))
  await rt.close()
  await model.close()

  // Cancel a parent with a child blocked in a model stream.
  let streamClosed = false
  let hanging = false
  bridge = await host(s)
  model = await modelServer((body, res) => {
    if (userText(body) === 'cancel parent') call(res, 'subagent', { prompt: 'hanging child' })
    else {
      hanging = true
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': waiting\n\n')
      res.on('close', () => { streamClosed = true })
    }
  })
  rt = await runtime(s, model, bridge.env)
  await rt.prompt('cancel', 'cancel parent')
  await until(() => hanging, 'child stream')
  const cancelled = await bridge.cancel('cancel')
  await rt.wait('cancel')
  await until(() => streamClosed, 'aborted HTTP stream')
  const starts = rt.frames.filter((m) => m.method === 'subagent.started')
  const finishes = rt.frames.filter((m) => m.method === 'subagent.finished')
  s.check('cancel aborts the child before wait resolves', cancelled.cancelled && starts.length === 1 && finishes.length === 1 && finishes[0].params.status === 'error' && finishes[0].params.stopReason === 'aborted' && finishes[0].params.childSessionId === starts[0].params.childSessionId && model.requests.length === 2)
  s.check('cancel ends the parent turn as aborted', rt.frames.some((m) => event(m, 'turn/end', 'cancel') && m.params.event.data.reason.kind === 'aborted'))
  await rt.close()
  await model.close()
  await bridge.close()

  // Withhold approval forever: cancellation must not rely on a host response.
  bridge = await host(s)
  model = await modelServer((body, res) => {
    if (userText(body) === 'pending approval parent') call(res, 'subagent', { prompt: 'pending approval child' })
    else call(res, 'write', { file_path: '.git/config', content: 'must not write' })
  })
  rt = await runtime(s, model, bridge.env)
  await rt.prompt('pending', 'pending approval parent')
  await until(() => bridge.frames.some((m) => m.method === 'approval.ask'), 'approval request')
  await bridge.cancel('pending')
  await rt.wait('pending')
  await until(() => bridge.frames.some((m) => m.method === 'request.cancel'), 'approval withdrawal')
  s.check('cancel withdraws child approval and finishes without host reply', !fs.existsSync(path.join(rt.work, '.git/config')) && rt.frames.some((m) => m.method === 'subagent.finished' && m.params.status === 'error' && m.params.stopReason === 'aborted'))
  await rt.close()
  await model.close()
  await bridge.close()
  bridge = undefined

  bridge = await host(s, () => null, false)
  model = await modelServer((body, res) => {
    if (userText(body) === 'handshake parent') call(res, 'subagent', { prompt: 'handshake child' })
    else call(res, 'write', { file_path: '.git/config', content: 'must not write' })
  })
  rt = await runtime(s, model, bridge.env)
  await rt.prompt('handshake', 'handshake parent')
  await until(() => rt.frames.some((m) => event(m, 'tool/call') && m.params.event.data.name === 'write'), 'child waiting on bridge')
  await bridge.cancel('handshake')
  await rt.wait('handshake')
  s.check('cancel settles a child even while bridge handshake is pending', !fs.existsSync(path.join(rt.work, '.git/config')) && rt.frames.some((m) => m.method === 'subagent.finished' && m.params.stopReason === 'aborted'))
  await rt.close()
  await model.close()
  await bridge.close()
  bridge = undefined

  model = await modelServer((body, res) => {
    if (userText(body) === 'failure parent') {
      if (!toolResults(body).length) call(res, 'subagent', { prompt: 'failure child' })
      else answer(res, 'failure received')
    } else { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"deliberate child failure"}}') }
  })
  rt = await runtime(s, model)
  await rt.prompt('failure', 'failure parent')
  await rt.wait('failure')
  const failedResult = rt.frames.find((m) => event(m, 'tool/result', 'failure'))?.params.event.data.message
  s.check('child model failure is reported to the parent and UI', rt.frames.some((m) => m.method === 'subagent.finished' && m.params.status === 'error') && failedResult?.modelIsError === true && textOf(failedResult.modelContent).includes('deliberate child failure'))
  await rt.close()
  await model.close()

  let denied = false
  model = await modelServer((body, res) => {
    if (userText(body) === 'readonly parent') {
      if (!toolResults(body).length) call(res, 'subagent', { prompt: 'readonly child' })
      else answer(res, 'done')
    } else if (!toolResults(body).length) call(res, 'write', { file_path: 'blocked', content: 'must not write' })
    else { denied = textOf(toolResults(body).at(-1).content).includes('只读'); answer(res, 'write denied') }
  })
  rt = await runtime(s, model, { ALCOVE_READ_ONLY: '1' })
  await rt.prompt('readonly', 'readonly parent')
  await rt.wait('readonly')
  s.check('subagent inherits read-only tool guard', denied && !fs.existsSync(path.join(rt.work, 'blocked')))
  await rt.close()
  let invalidRoute
  try { await runtime(s, model, { ALCOVE_DEFAULT_MODEL: '{"provider":"custom"}' }) } catch (err) { invalidRoute = err.message }
  s.check('invalid default route is rejected through initialize', invalidRoute?.includes('ALCOVE_DEFAULT_MODEL must be'))
} catch (err) { failure = err } finally {
  await rt?.close()
  await model?.close()
  await bridge?.close()
  s.finish(failure)
}
