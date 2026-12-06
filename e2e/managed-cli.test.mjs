// node e2e/managed-cli.test.mjs — real Index + fake model: the CLIs that
// precinct-cli plugins inject through Alcove's launch hook reach the model
// as skills. Each plugin sets its executable and config folder under the names
// in precinct-cli's providers.json; Index must read those names.
import fs from 'node:fs'
import path from 'node:path'
import { suite, modelServer, runtime, answer, textOf } from './helpers.mjs'

const CLIS = [
  ['github', 'gh', 'GH_CONFIG_DIR'],
  ['gitlab', 'glab', 'GLAB_CONFIG_DIR'],
  ['feishu', 'lark-cli', 'LARKSUITE_CLI_CONFIG_DIR'],
  ['wecom', 'wecom-cli', 'WECOM_CLI_CONFIG_DIR'],
  ['tmeet', 'tmeet', 'TMEET_CLI_CONFIG_DIR'],
  ['dingtalk', 'dws', 'DWS_CONFIG_DIR']
]

const s = suite('managed-cli')
let rt, model
let failure
try {
  model = await modelServer(async (body, res) => answer(res, 'ok'))
  const env = { ALCOVE_PERSONAL_HOME: path.join(s.temp, 'personal') }
  fs.mkdirSync(env.ALCOVE_PERSONAL_HOME)
  for (const [id, cmd, configEnv] of CLIS) {
    const dir = path.join(s.temp, 'managed-cli', id)
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
    const exe = path.join(dir, cmd + (process.platform === 'win32' ? '.exe' : ''))
    fs.writeFileSync(exe, '')
    env[`PRECINCT_${id.toUpperCase()}_CLI`] = exe
    env[configEnv] = path.join(dir, 'config')
  }
  rt = await runtime(s, model, env)
  await rt.prompt('cli', 'which CLIs can you use?')
  await rt.wait('cli')
  const system = textOf(model.requests[0]?.messages.find((m) => m.role === 'system' || m.role === 'developer')?.content)
  const missing = CLIS.filter(([id, , configEnv]) => !system.includes(`### Skill: precinct-${id}-cli`) || !system.includes(`Keep ${configEnv} unchanged`)).map(([id]) => id)
  s.traces.push({ offered: CLIS.map(([id]) => id).filter((id) => !missing.includes(id)), missing })
  s.check('all six managed CLIs are offered under the config names precinct-cli sets', missing.length === 0)
} catch (err) { failure = err } finally {
  await rt?.close()
  await model?.close()
  s.finish(failure)
}
