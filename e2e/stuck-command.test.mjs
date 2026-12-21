// node e2e/stuck-command.test.mjs — real Index and real shell + fake model and
// bridge host: a command whose child outlives it and keeps its output open
// (FAILURE-MODES 21). Report: e2e/report/stuck-command.json.
import fs from 'node:fs'
import path from 'node:path'
import { suite, modelServer, runtime, host, answer, call, userText, toolResults, textOf, event, until } from './helpers.mjs'

const s = suite('stuck-command')
let rt, model, bridge, failure
// Every process the tests leave behind ends by itself after this long, far
// past the few seconds a settled command may take.
const LEFT = 25
const SOON = 8000
const commands = new Map()
const bodies = new Map()
const ended = (id, kind) => rt.frames.some((m) => event(m, 'turn/end', id) && m.params.event.data.reason.kind === kind)
const result = (id) => rt.frames.find((m) => event(m, 'tool/result', id))?.params.event.data.message
const send = (sessionId, text, mode) => rt.rpc('session/prompt', { sessionId, mode, permissionMode: 'full', contentBlocks: [{ type: 'text', text }] })

// escaped runs script in a session of its own on the command's output, the way
// a terminal opened by a test does: killing the command's group misses it.
const escaped = (script) => `"${process.execPath}" -e 'require("node:child_process").spawn("/bin/sh", ["-c", process.argv[1]], { detached: true, stdio: "inherit" }).unref()' "${script}"`

async function serve (body, res) {
  const task = userText(body)
  bodies.set(task, [...(bodies.get(task) || []), body])
  if (toolResults(body).length) answer(res, 'done')
  else call(res, 'bash', commands.get(task))
}

// timed runs a command to the end of its turn; between acts while it runs.
async function timed (id, args, between) {
  commands.set(id, args)
  const start = Date.now()
  await send(id, id)
  await between?.()
  await until(() => rt.frames.some((m) => event(m, 'turn/end', id)), `${id} to end`)
  return Date.now() - start
}

try {
  bridge = await host(s, () => 'allowed-once')
  model = await modelServer(serve)
  rt = await runtime(s, model, bridge.env)

  let took = await timed('timeout', { command: `${escaped(`sleep ${LEFT}`)}; echo started; sleep ${LEFT}`, timeout_ms: 2000 }, async () => {
    await until(() => rt.frames.some((m) => event(m, 'tool/call', 'timeout')), 'the command to start')
    await send('timeout', '咋样了', 'steer')
  })
  s.check(`a command past its timeout ends although a child of its keeps the output open (${took} ms)`, took < SOON && ended('timeout', 'completed'))
  s.check('its result says it timed out, what it printed, and that a process is left', /timed out after 2000 ms[\s\S]*started[\s\S]*still running/.test(textOf(result('timeout').content)) && result('timeout').isError)
  s.check('the message put in while it ran reaches the model in the next step', bodies.get('timeout').length === 2 && JSON.stringify(bodies.get('timeout')[1].messages).includes('咋样了'))

  took = await timed('stop', { command: `${escaped(`sleep ${LEFT}`)}; sleep ${LEFT}`, timeout_ms: 600_000 }, async () => {
    await until(() => rt.frames.some((m) => event(m, 'tool/call', 'stop')), 'the command to start')
    await new Promise((resolve) => setTimeout(resolve, 1000))
    await bridge.cancel('stop')
  })
  s.check(`stopping the turn ends it although a child keeps the output open (${took} ms)`, took < SOON && ended('stop', 'aborted'))

  // The last line of a long output shows that what was in the pipe is read;
  // the file shows that the process left behind outlives its own late output.
  const alive = path.join(rt.work, 'alive')
  took = await timed('left', { command: `${escaped(`sleep 4; echo late; echo ok > '${alive}'; sleep ${LEFT}`)}; seq 1 200000`, timeout_ms: 20_000 })
  const left = textOf(result('left').content)
  s.check(`a finished command that leaves a process running ends as a success (${took} ms)`, took < SOON && !result('left').isError && ended('left', 'completed'))
  s.check('its output is complete to the last line and says a process is left', /\n200000\n/.test(left) && left.includes('still running') && !left.includes('late'))
  await until(() => fs.existsSync(alive), 'the process left behind to go on')
  s.check('the process left behind goes on after writing to the output nobody waits for', fs.readFileSync(alive, 'utf8') === 'ok\n')

  took = await timed('plain', { command: 'seq 1 200000; exit 3' })
  s.check('a command that leaves nothing behind is as before: exit code, whole tail, no note', /^Exit code 3\n/.test(textOf(result('plain').content)) && textOf(result('plain').content).endsWith('\n200000') && !textOf(result('plain').content).includes('still running'))
} catch (err) {
  failure = err
} finally {
  await rt?.close()
  await model?.close()
  await bridge?.close()
  s.finish(failure)
}
