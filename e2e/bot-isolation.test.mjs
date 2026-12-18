// Bots' memory kept apart (ALCOVE_DENY_DIRS): a bot's brain reads and writes its own folder, never another bot's,
// in every permission mode. Failure modes: a file tool reaches another bot's memory directly, through a relative path
// or a symlink; glob or grep walk into it; a command reads it, also at full access; the bot's own folder is refused; an
// organisation's bot inside its Index's folder is open to the Index; with the list unset anything changes; with the
// folders read-only (ALCOVE_READONLY_DIRS) another bot's memory is read but a tool or command writes it. With Alcove's
// data folder sealed (ALCOVE_SEALED_DIRS): a brain reads the control socket's token, the owner's other conversations
// or another plugin's package, by a tool, a walk, a symlink or a command; or loses its own plugins' packages and skills
// (ALCOVE_READ_DIRS), or writes them; or, with memory shared, cannot read the other bots any more.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createBuiltinTools } from '../lib/tools.js'

function withEnv (t, vars) {
  const before = {}
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  t.after(() => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })
}

// A data folder with two bots, Index's folder and an organisation's Index
// holding a bot of its own, as Alcove lays them out.
function layout (t, parent = tmpdir()) {
  const root = mkdtempSync(path.join(parent, 'index-bots-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dirs = {
    index: path.join(root, 'bot'),
    org: path.join(root, 'bot-org'),
    orgBots: path.join(root, 'bot-org', 'bots'),
    bots: path.join(root, 'bots')
  }
  for (const d of [dirs.index, path.join(dirs.orgBots, 'helper'), path.join(dirs.bots, 'a'), path.join(dirs.bots, 'b')]) mkdirSync(d, { recursive: true })
  writeFileSync(path.join(dirs.bots, 'a', 'mine.txt'), 'mine')
  writeFileSync(path.join(dirs.bots, 'b', 'secret.txt'), 'secret of b')
  writeFileSync(path.join(dirs.orgBots, 'helper', 'secret.txt'), 'secret of helper')
  writeFileSync(path.join(dirs.org, 'org.txt'), 'the org index')
  return { root, dirs, deny: [dirs.index, dirs.org, dirs.orgBots, dirs.bots].join(path.delimiter) }
}

function toolsAt (cwd) {
  const asked = []
  const bridge = { live () {}, approve: async (req) => { asked.push(req.toolName); return 'allowed-once' } }
  const tools = createBuiltinTools({ getCwd: () => cwd, bridge })
  const run = (name, args) => tools.find(tool => tool.name === name).execute(args, { sessionId: 's', callId: 'c' })
  return { run, asked }
}

const DENIED = /别的 bot 的记忆/

test('file tools: the own folder works, another bot\'s memory is refused however it is named', async (t) => {
  const l = layout(t)
  withEnv(t, { ALCOVE_DENY_DIRS: l.deny, ALCOVE_PERMISSION: 'full' })
  const own = path.join(l.dirs.bots, 'a')
  const { run } = toolsAt(own)
  assert.match(await run('read', { file_path: 'mine.txt' }), /mine/)
  await run('write', { file_path: 'note.txt', content: 'ok' })
  assert.equal(readFileSync(path.join(own, 'note.txt'), 'utf8'), 'ok')
  const other = path.join(l.dirs.bots, 'b', 'secret.txt')
  await assert.rejects(run('read', { file_path: other }), DENIED)
  await assert.rejects(run('read', { file_path: '../b/secret.txt' }), DENIED)
  await assert.rejects(run('read', { file_path: path.join(l.dirs.index, 'x') }), DENIED)
  await assert.rejects(run('write', { file_path: path.join(l.dirs.bots, 'b', 'w.txt'), content: 'x' }), DENIED)
  await assert.rejects(run('edit', { file_path: other, old_string: 'secret', new_string: 'x' }), DENIED)
  await assert.rejects(run('grep', { pattern: 'secret', path: l.dirs.bots }), DENIED)
  await assert.rejects(run('glob', { pattern: '**', path: path.join(l.dirs.bots, 'b') }), DENIED)
  symlinkSync(path.join(l.dirs.bots, 'b'), path.join(own, 'peek'))
  await assert.rejects(run('read', { file_path: 'peek/secret.txt' }), DENIED)
  assert.equal(readFileSync(other, 'utf8'), 'secret of b')
})

test('glob and grep from above the bots\' folders skip every one of them', async (t) => {
  const l = layout(t)
  withEnv(t, { ALCOVE_DENY_DIRS: l.deny, ALCOVE_PERMISSION: undefined })
  const { run } = toolsAt(path.join(l.dirs.bots, 'a'))
  writeFileSync(path.join(l.root, 'outside.txt'), 'secret outside')
  const hits = await run('grep', { pattern: 'secret', path: l.root })
  assert.match(hits, /outside\.txt/)
  assert.doesNotMatch(hits, /secret of/)
  const files = await run('glob', { pattern: '**/*.txt', path: l.root })
  assert.deepEqual(files.split('\n'), ['outside.txt'])
})

test('an organisation\'s Index keeps its folder but not the bots inside it', async (t) => {
  const l = layout(t)
  withEnv(t, { ALCOVE_DENY_DIRS: l.deny })
  const { run } = toolsAt(l.dirs.org)
  assert.match(await run('read', { file_path: 'org.txt' }), /the org index/)
  await assert.rejects(run('read', { file_path: 'bots/helper/secret.txt' }), DENIED)
  const { run: helper } = toolsAt(path.join(l.dirs.orgBots, 'helper'))
  assert.match(await helper('read', { file_path: 'secret.txt' }), /secret of helper/)
  await assert.rejects(helper('read', { file_path: path.join(l.dirs.org, 'org.txt') }), DENIED)
})

test('without ALCOVE_DENY_DIRS (bots\' memory shared) nothing is refused', async (t) => {
  const l = layout(t)
  withEnv(t, { ALCOVE_DENY_DIRS: undefined, ALCOVE_PERMISSION: 'full' })
  const { run } = toolsAt(path.join(l.dirs.bots, 'a'))
  assert.match(await run('read', { file_path: '../b/secret.txt' }), /secret of b/)
  assert.match(await run('grep', { pattern: 'secret', path: l.dirs.bots }), /secret of b/)
})

const READ_ONLY = /只能看不能改/

test('read-only memory: another bot\'s memory is read, searched and listed, never written', async (t) => {
  const l = layout(t)
  withEnv(t, { ALCOVE_DENY_DIRS: undefined, ALCOVE_READONLY_DIRS: l.deny, ALCOVE_PERMISSION: 'full' })
  const own = path.join(l.dirs.bots, 'a')
  const { run } = toolsAt(own)
  const other = path.join(l.dirs.bots, 'b', 'secret.txt')
  assert.match(await run('read', { file_path: '../b/secret.txt' }), /secret of b/)
  const engine = path.join(l.dirs.bots, 'b', '.engine')
  mkdirSync(engine)
  writeFileSync(path.join(engine, 'mcp.json'), 'private engine descriptor')
  await assert.rejects(run('read', { file_path: '../b/.engine/mcp.json' }), DENIED)
  assert.match(await run('grep', { pattern: 'secret', path: l.dirs.bots }), /secret of b/)
  assert.match(await run('glob', { pattern: '**', path: path.join(l.dirs.bots, 'b') }), /secret\.txt/)
  await assert.rejects(run('write', { file_path: path.join(l.dirs.bots, 'b', 'w.txt'), content: 'x' }), READ_ONLY)
  await assert.rejects(run('edit', { file_path: other, old_string: 'secret', new_string: 'x' }), READ_ONLY)
  symlinkSync(path.join(l.dirs.bots, 'b'), path.join(own, 'peek'))
  await assert.rejects(run('write', { file_path: 'peek/w.txt', content: 'x' }), READ_ONLY)
  await run('write', { file_path: 'note.txt', content: 'ok' })
  assert.equal(readFileSync(path.join(own, 'note.txt'), 'utf8'), 'ok')
  assert.equal(readFileSync(other, 'utf8'), 'secret of b')
  const { run: org } = toolsAt(l.dirs.org)
  assert.match(await org('read', { file_path: 'bots/helper/secret.txt' }), /secret of helper/)
  await assert.rejects(org('write', { file_path: 'bots/helper/w.txt', content: 'x' }), READ_ONLY)
  await org('write', { file_path: 'own.txt', content: 'ok' })
})

// Alcove's data folder around the bots: the control socket's token, the
// owner's conversations with every bot, and plugins' packages and skills.
function sealed (t) {
  // Alone in a folder of its own, so a walk can start above it.
  const above = mkdtempSync(path.join(tmpdir(), 'index-home-'))
  t.after(() => rmSync(above, { recursive: true, force: true }))
  writeFileSync(path.join(above, 'notes.json'), 'the owner\'s own secret notes')
  const l = { ...layout(t, above), above }
  const files = {
    token: path.join(l.root, 'control', 'endpoint.json'),
    chats: path.join(l.root, 'contacts', 'b.json'),
    engine: path.join(l.root, 'plugins', 'daily', '1.0', 'engine', 'mcp.mjs'),
    otherPlugin: path.join(l.root, 'plugins', 'other', '1.0', 'secret.txt'),
    skill: path.join(l.root, 'run', 'skills', 'k', 'SKILL.md')
  }
  const body = { token: 'secret token', chats: 'secret chat with b', engine: 'engine code', otherPlugin: 'secret of other plugin', skill: 'skill body' }
  for (const [k, f] of Object.entries(files)) {
    mkdirSync(path.dirname(f), { recursive: true })
    writeFileSync(f, body[k])
  }
  // A plugin's server: Node resolves it by stat-ing the folders above it.
  writeFileSync(path.join(path.dirname(files.engine), 'lib.mjs'), 'export const x = 42')
  writeFileSync(path.join(path.dirname(files.engine), 'server.mjs'), `import { x } from './lib.mjs'\nimport { readFileSync } from 'node:fs'\nconsole.log('server up', x)\ntry { readFileSync(${JSON.stringify(files.token)}); console.log('LEAK') } catch (e) { console.log('token', e.code) }\n`)
  const reads = [path.join(l.root, 'plugins', 'daily', '1.0'), path.join(l.root, 'run', 'skills', 'k')]
  return { ...l, files, reads: reads.join(path.delimiter), pkg: reads[0] }
}

const SEALED = /Alcove 自己的数据/

test('sealed data folder: a bot reads its own folder and its plugins\' packages and skills, nothing else of Alcove\'s', async (t) => {
  const l = sealed(t)
  withEnv(t, { ALCOVE_DENY_DIRS: l.deny, ALCOVE_SEALED_DIRS: l.root, ALCOVE_READ_DIRS: l.reads, ALCOVE_PERMISSION: 'full' })
  const own = path.join(l.dirs.bots, 'a')
  const { run } = toolsAt(own)
  assert.match(await run('read', { file_path: 'mine.txt' }), /mine/)
  assert.match(await run('read', { file_path: l.files.engine }), /engine code/)
  assert.match(await run('read', { file_path: l.files.skill }), /skill body/)
  assert.match(await run('glob', { pattern: '**', path: l.pkg }), /engine\/mcp\.mjs/)
  assert.match(await run('grep', { pattern: 'engine', path: l.pkg }), /engine code/)
  await assert.rejects(run('read', { file_path: l.files.token }), SEALED)
  await assert.rejects(run('read', { file_path: l.files.chats }), SEALED)
  await assert.rejects(run('read', { file_path: l.files.otherPlugin }), SEALED)
  await assert.rejects(run('read', { file_path: path.join(l.dirs.bots, 'b', 'secret.txt') }), DENIED)
  await assert.rejects(run('grep', { pattern: 'secret', path: l.root }), SEALED)
  await assert.rejects(run('glob', { pattern: '**', path: path.join(l.root, 'control') }), SEALED)
  await assert.rejects(run('write', { file_path: path.join(l.pkg, 'w.txt'), content: 'x' }), /Alcove 自己的数据|只能看不能改|别的 bot/)
  symlinkSync(path.join(l.root, 'control'), path.join(own, 'ctl'))
  await assert.rejects(run('read', { file_path: 'ctl/endpoint.json' }), SEALED)
  // A walk from above the data folder leaves all of it out, and only it.
  const hits = await run('grep', { pattern: 'secret', path: l.above })
  assert.match(hits, /own secret notes/)
  assert.doesNotMatch(hits, /secret token|secret chat|secret of/)
  assert.deepEqual((await run('glob', { pattern: '**/*.json', path: l.above })).split('\n'), ['notes.json'])
})

test('sealed data folder with memory shared: the other bots stay readable, Alcove\'s own data does not', async (t) => {
  const l = sealed(t)
  withEnv(t, { ALCOVE_DENY_DIRS: undefined, ALCOVE_READONLY_DIRS: l.deny, ALCOVE_SEALED_DIRS: l.root, ALCOVE_READ_DIRS: l.reads, ALCOVE_PERMISSION: 'full' })
  const { run } = toolsAt(path.join(l.dirs.bots, 'a'))
  assert.match(await run('read', { file_path: '../b/secret.txt' }), /secret of b/)
  mkdirSync(path.join(l.dirs.bots, 'b', '.engine'))
  writeFileSync(path.join(l.dirs.bots, 'b', '.engine', 'mcp.json'), 'private engine descriptor')
  await assert.rejects(run('read', { file_path: '../b/.engine/mcp.json' }), DENIED)
  await assert.rejects(run('write', { file_path: '../b/w.txt', content: 'x' }), READ_ONLY)
  await assert.rejects(run('read', { file_path: l.files.token }), SEALED)
  await assert.rejects(run('read', { file_path: l.files.chats }), SEALED)
})

// sandbox-exec cannot start inside another sandbox (a CI runner's, say).
const nestedSandbox = process.platform !== 'darwin' ||
  spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true']).status !== 0

test('commands: in every mode the own folder is open and another bot\'s memory is not', { skip: nestedSandbox && 'no nested sandbox-exec here' }, async (t) => {
  const l = layout(t)
  const own = path.join(l.dirs.bots, 'a')
  const other = path.join(l.dirs.bots, 'b')
  for (const mode of ['workspace', 'full', 'read-only']) {
    withEnv(t, { ALCOVE_DENY_DIRS: l.deny, ALCOVE_PERMISSION: mode })
    const { run } = toolsAt(own)
    assert.match(await run('bash', { command: 'cat mine.txt' }), /mine/, mode)
    await assert.rejects(run('bash', { command: `cat ${other}/secret.txt` }), /Operation not permitted/, mode)
    await assert.rejects(run('bash', { command: `ls ${l.dirs.bots}` }), /Operation not permitted/, mode)
    await assert.rejects(run('bash', { command: `echo x > ${other}/w.txt`, sandbox_permissions: 'danger-full-access', justification: 't' }), mode === 'read-only' ? /沙盒外/ : /Operation not permitted/, mode)
  }
  withEnv(t, { ALCOVE_DENY_DIRS: l.deny, ALCOVE_PERMISSION: 'workspace' })
  await toolsAt(own).run('bash', { command: 'echo y > made.txt' })
  assert.equal(readFileSync(path.join(own, 'made.txt'), 'utf8'), 'y\n')
})

test('commands on a device without a sandbox are refused while isolation is active', { skip: process.platform === 'darwin' && 'macOS keeps commands out by its sandbox' }, async (t) => {
  const l = layout(t)
  withEnv(t, { ALCOVE_DENY_DIRS: l.deny, ALCOVE_PERMISSION: 'full' })
  const { run } = toolsAt(path.join(l.dirs.bots, 'a'))
  await assert.rejects(run('bash', { command: 'cat mine.txt' }), /无法为命令或插件工具隔离 bot 记忆/)
})

test('read-only memory, commands: another bot\'s memory is read in every mode, never written', { skip: nestedSandbox && 'no nested sandbox-exec here' }, async (t) => {
  const l = layout(t)
  const own = path.join(l.dirs.bots, 'a')
  const other = path.join(l.dirs.bots, 'b')
  mkdirSync(path.join(other, '.engine'))
  writeFileSync(path.join(other, '.engine', 'mcp.json'), 'private engine descriptor')
  for (const mode of ['workspace', 'full']) {
    withEnv(t, { ALCOVE_DENY_DIRS: undefined, ALCOVE_READONLY_DIRS: l.deny, ALCOVE_PERMISSION: mode })
    const { run } = toolsAt(own)
    assert.match(await run('bash', { command: `cat ${other}/secret.txt` }), /secret of b/, mode)
    await assert.rejects(run('bash', { command: `cat ${other}/.engine/mcp.json` }), /Operation not permitted/, mode)
    await assert.rejects(run('bash', { command: `echo x > ${other}/w.txt` }), /Operation not permitted/, mode)
    await assert.rejects(run('bash', { command: `echo x > ${other}/w.txt`, sandbox_permissions: 'danger-full-access', justification: 't' }), /Operation not permitted/, mode)
    await run('bash', { command: `echo ${mode} > made.txt` })
    assert.equal(readFileSync(path.join(own, 'made.txt'), 'utf8'), mode + '\n')
  }
  assert.equal(readFileSync(path.join(other, 'secret.txt'), 'utf8'), 'secret of b')
})

test('sealed data folder, commands and plugin servers: the package is read, the token and conversations are not', { skip: nestedSandbox && 'no nested sandbox-exec here' }, async (t) => {
  const l = sealed(t)
  const own = path.join(l.dirs.bots, 'a')
  for (const [mode, memory] of [['workspace', 'deny'], ['full', 'deny'], ['full', 'shared']]) {
    withEnv(t, memory === 'deny'
      ? { ALCOVE_DENY_DIRS: l.deny, ALCOVE_READONLY_DIRS: undefined, ALCOVE_SEALED_DIRS: l.root, ALCOVE_READ_DIRS: l.reads, ALCOVE_PERMISSION: mode }
      : { ALCOVE_DENY_DIRS: undefined, ALCOVE_READONLY_DIRS: l.deny, ALCOVE_SEALED_DIRS: l.root, ALCOVE_READ_DIRS: l.reads, ALCOVE_PERMISSION: mode })
    const { run } = toolsAt(own)
    const label = `${mode}/${memory}`
    assert.match(await run('bash', { command: 'cat mine.txt' }), /mine/, label)
    assert.match(await run('bash', { command: `cat ${l.files.engine}` }), /engine code/, label)
    // danger-full-access is the profile plugin servers run under.
    assert.match(await run('bash', { command: `cat ${l.files.engine}`, sandbox_permissions: 'danger-full-access', justification: 't' }), /engine code/, label)
    for (const f of [l.files.token, l.files.chats, l.files.otherPlugin]) {
      await assert.rejects(run('bash', { command: `cat ${f}` }), /Operation not permitted/, label)
      await assert.rejects(run('bash', { command: `cat ${f}`, sandbox_permissions: 'danger-full-access', justification: 't' }), /Operation not permitted/, label)
    }
    await assert.rejects(run('bash', { command: `echo x > ${l.pkg}/w.txt`, sandbox_permissions: 'danger-full-access', justification: 't' }), /Operation not permitted/, label)
    const server = await run('bash', { command: `'${process.execPath}' ${path.join(path.dirname(l.files.engine), 'server.mjs')}`, sandbox_permissions: 'danger-full-access', justification: 't' })
    assert.match(server, /server up 42[\s\S]*token EPERM/, label)
    if (memory === 'shared') assert.match(await run('bash', { command: `cat ${l.dirs.bots}/b/secret.txt` }), /secret of b/, label)
  }
})

test('commands on a device without a sandbox are refused while sharing is active', { skip: process.platform === 'darwin' && 'macOS keeps commands out by its sandbox' }, async (t) => {
  const l = layout(t)
  withEnv(t, { ALCOVE_DENY_DIRS: undefined, ALCOVE_READONLY_DIRS: l.deny, ALCOVE_PERMISSION: 'full' })
  const { run } = toolsAt(path.join(l.dirs.bots, 'a'))
  await assert.rejects(run('bash', { command: 'cat mine.txt' }), /无法为命令或插件工具隔离 bot 记忆/)
})

test('the launched bot memory home stays fixed when the session changes directory', async (t) => {
  const layoutDirs = layout(t)
  const own = path.join(layoutDirs.dirs.bots, 'a')
  const other = path.join(layoutDirs.dirs.bots, 'b')
  withEnv(t, { ALCOVE_DENY_DIRS: layoutDirs.deny, ALCOVE_BOT_MEMORY_HOME: own, ALCOVE_PERMISSION: 'full' })
  const { run } = toolsAt(other)
  await assert.rejects(run('read', { file_path: 'secret.txt' }), DENIED)
  assert.match(await run('read', { file_path: '../a/mine.txt' }), /mine/)
  const alias = path.join(own, 'not-yet.txt')
  symlinkSync(path.join(other, 'not-yet.txt'), alias)
  await assert.rejects(run('write', { file_path: alias, content: 'test' }), DENIED)
})
