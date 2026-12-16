// node e2e/search-tools.test.mjs — real Index + fake model: glob and grep find files where a person keeps them.
//
// Ways these tools could fail while looking fine:
// - a linked file or folder is left out, so a folder kept as links reads as empty; or links are entered and loop;
// - "*" lists no folders, or walks the whole tree under a big folder to list one level;
// - one large folder uses up the walk and what lies beside it is reported as "(no matches)";
// - a search that gave up early, or a folder that does not exist, reads as "(no matches)";
// - "~" is taken as a folder name; an absolute pattern never matches;
// - a search cannot be cancelled, or holds up the runtime meanwhile;
// - a session limited to the read tools cannot use them, or gets a tool that writes.
import fs from 'node:fs'
import path from 'node:path'
import { suite, modelServer, runtime, host, answer, call, userText, toolResults, textOf, event, until } from './helpers.mjs'

const s = suite('search-tools')
let rt, model, bridge
let failure
try {
  const plans = {}
  let offered
  model = await modelServer((body, res) => {
    const steps = plans[userText(body)]
    const done = toolResults(body).length
    offered = body.tools.map((t) => t.function.name)
    if (done < steps.length) call(res, ...steps[done], `call-${done}`)
    else answer(res, 'done')
  })
  bridge = await host(s)
  rt = await runtime(s, model, bridge.env)
  const put = (rel, text = '') => { const f = path.join(rt.home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f }
  // A configuration folder whose files live elsewhere, as after moving it to another disk.
  put('disk/AGENTS.md', 'workflow: needle-linked\n')
  put('disk/skills/deploy/SKILL.md', 'name: needle-skill\n')
  put('conf/notes.md', 'plain\n')
  put('conf/sub/deep.md', 'needle-deep\n')
  put('conf/big.log', 'needle-big\n' + 'x'.repeat((5 << 20) + 1))
  fs.symlinkSync(path.join(rt.home, 'disk/AGENTS.md'), path.join(rt.home, 'conf/AGENTS.md'))
  fs.symlinkSync(path.join(rt.home, 'disk/skills'), path.join(rt.home, 'conf/skills'))
  fs.symlinkSync(path.join(rt.home, 'conf'), path.join(rt.home, 'conf/loop'))
  fs.symlinkSync(path.join(rt.home, 'gone'), path.join(rt.home, 'conf/broken'))
  // More files than the old limit in the folder that sorts first.
  for (let i = 0; i < 5200; i++) put(`many/a/${i}.txt`)
  put('many/z/last.md', 'needle-last\n')

  const run = async (id, steps) => {
    plans[id] = steps
    await rt.rpc('session/prompt', { sessionId: id, contentBlocks: [{ type: 'text', text: id }], agent: { systemPrompt: 'bot', tools: ['read', 'glob', 'grep'] } })
    await rt.wait(id)
    return rt.frames.filter((m) => event(m, 'tool/result', id)).map((m) => textOf(m.params.event.data.message.content))
  }

  const [top, linked, absolute, read] = await run('list', [
    ['glob', { pattern: '*', path: '~/conf' }],
    ['glob', { pattern: '**/SKILL.md', path: '~/conf/skills' }],
    ['glob', { pattern: path.join(rt.home, 'conf') + '/**/*.md' }],
    ['read', { file_path: '~/conf/AGENTS.md' }]
  ])
  s.check('the session gets only the read tools it was given', [...offered].sort().join() === 'glob,grep,read')
  s.check('"*" lists files, folders and links of one level, leaving out a broken link', top.split('\n').sort().join() === ['AGENTS.md', 'big.log', 'loop/', 'notes.md', 'skills/', 'sub/'].sort().join())
  s.check('a linked folder is searched when given as path', linked === 'deploy/SKILL.md')
  s.check('an absolute pattern matches, and a looping link ends', absolute.split('\n').sort().join() === 'AGENTS.md,notes.md,sub/deep.md')
  s.check('read takes ~ as the home folder', read.includes('needle-linked'))

  const [found, past, missing, missingGlob, named] = await run('search', [
    ['grep', { pattern: 'needle', path: '~/conf' }],
    ['glob', { pattern: '**/last.md', path: '~/many' }],
    ['grep', { pattern: 'x', path: '~/nowhere' }],
    ['glob', { pattern: '*', path: '~/nowhere' }],
    ['grep', { pattern: 'needle-big', path: '~/conf/big.log' }]
  ])
  s.check('grep reads linked files and names files outside the workspace in full', found.includes(path.join(rt.home, 'conf/AGENTS.md') + ':1:') && found.includes('needle-deep'))
  s.check('grep says it passed over a file that is too large', found.includes('[skipped 1 file(s)') && !found.includes('needle-big'))
  s.check('grep reads a large file named as path', named.includes('needle-big'))
  s.check('a large folder does not hide the one after it', past === 'z/last.md')
  s.check('a folder that does not exist is an error, not "(no matches)"', /not found|ENOENT/.test(missing) && /ENOENT/.test(missingGlob))

  // Enough to search for a while: the runtime answers meanwhile and a cancel ends it.
  const filler = 'y'.repeat(1 << 20)
  for (let i = 0; i < 400; i++) put(`slow/${i}.txt`, filler)
  plans.slow = [['grep', { pattern: 'never(?=there)', path: '~/slow' }]]
  await rt.prompt('slow', 'slow')
  await until(() => rt.frames.some((m) => event(m, 'tool/call', 'slow')), 'grep to start')
  const cancelled = await bridge.cancel('slow')
  await rt.wait('slow')
  s.check('a running search can be cancelled', cancelled.cancelled && rt.frames.some((m) => event(m, 'turn/end', 'slow') && m.params.event.data.reason.kind === 'aborted') && !rt.frames.some((m) => event(m, 'tool/result', 'slow') && textOf(m.params.event.data.message.content).includes('no matches')))
} catch (err) { failure = err } finally {
  await rt?.close()
  await model?.close()
  await bridge?.close()
  s.finish(failure)
}
