import os from 'node:os'
import path from 'node:path'
import { lstatSync, readlinkSync, realpathSync } from 'node:fs'

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin'

function normCase (p) {
  return CASE_INSENSITIVE ? p.toLowerCase() : p
}

// Resolve real path of target (or its nearest existing ancestor) so symlinks
// inside the workspace pointing outside cannot bypass workspace-write checks.
export function resolveRealTarget (cwd, rawTarget) {
  let current = path.resolve(cwd, rawTarget)
  let suffix = []
  let links = 0
  for (;;) {
    try { return path.join(realpathSync(current), ...suffix) } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
    let link
    try {
      if (lstatSync(current).isSymbolicLink()) link = readlinkSync(current)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
    const parent = path.dirname(current)
    if (link !== undefined) {
      if (++links > 40) throw new Error(`Too many symbolic links: ${rawTarget}`)
      current = path.resolve(parent, link, ...suffix)
      suffix = []
    } else {
      if (parent === current) return path.join(current, ...suffix)
      suffix.unshift(path.basename(current))
      current = parent
    }
  }
}

export function isWithinDir (targetReal, dir) {
  let baseReal = path.resolve(dir)
  try { baseReal = realpathSync(baseReal) } catch {}
  const rel = path.relative(normCase(baseReal), normCase(targetReal))
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

// ALCOVE_DENY_DIRS (os path-list separated) are the folders a bot's brain
// may neither read nor write: every bot's memory, while the owner keeps them
// apart. ALCOVE_READONLY_DIRS are the ones it may read but never write: the
// same folders, while the owner lets the bots look at each other's memory.
// ALCOVE_BOT_MEMORY_HOME fixes the bot's own folder at launch. Listed
// folders inside it still follow the policy.
function dirList (v) {
  return String(v || '').split(path.delimiter).filter((d) => d && path.isAbsolute(d))
}

// ALCOVE_SEALED_DIRS are folders no bot's brain may read whatever the owner
// chose for memory: Alcove's own data (every conversation, the control
// socket's token). ALCOVE_READ_DIRS are the folders inside them it still
// reads (never writes): its plugins' packages and skills. A listed folder
// inside one of those is closed again.
export function sealedDirs (env = process.env) {
  return dirList(env.ALCOVE_SEALED_DIRS)
}

export function deniedDirs (env = process.env) {
  return [...dirList(env.ALCOVE_DENY_DIRS), ...sealedDirs(env)]
}

export function readOnlyDirs (env = process.env) {
  return dirList(env.ALCOVE_READONLY_DIRS)
}

export function readDirs (env = process.env) {
  return dirList(env.ALCOVE_READ_DIRS)
}

function realDir (dir) {
  return resolveRealTarget(dir, '.')
}

function memoryHome (cwd, env) {
  return env.ALCOVE_BOT_MEMORY_HOME ?? cwd
}

function listedTargets (roots, cwd, rawTarget, env, matches = () => true) {
  if (!roots.length) return []
  const real = resolveRealTarget(cwd, rawTarget)
  const own = memoryHome(cwd, env)
  const protectedRoots = own && isWithinDir(real, own)
    ? roots.filter((root) => isWithinDir(realDir(root), own) && !isWithinDir(realDir(own), root))
    : roots
  return protectedRoots.filter((root) => {
    const base = realDir(root)
    return isWithinDir(real, base) && matches(path.relative(normCase(base), normCase(real)))
  })
}

function listedTarget (roots, cwd, rawTarget, env, matches) {
  return listedTargets(roots, cwd, rawTarget, env, matches)[0] || ''
}

// deepest is the innermost of the folders (all holding one path).
function deepest (dirs) {
  return dirs.reduce((best, dir) => !best || realDir(dir).length > realDir(best).length ? dir : best, '')
}

// deniedTarget is the denied folder the path falls in, or '' when it may be
// read. The innermost listed folder holding the path decides: a read or
// read-only folder inside a denied one opens it, a denied one inside that
// closes it again.
export function deniedTarget (cwd, rawTarget, env = process.env) {
  const denied = deepest(listedTargets(deniedDirs(env), cwd, rawTarget, env))
  const open = denied && deepest(listedTargets([...readDirs(env), ...readOnlyDirs(env)], cwd, rawTarget, env))
  if (denied && !(open && isWithinDir(realDir(open), denied))) return denied
  return listedTarget(readOnlyDirs(env), cwd, rawTarget, env, (rel) => rel.split(path.sep).includes('.engine'))
}

// unwritableTarget is the denied or read-only folder the path falls in, or
// '' when it may be written.
export function unwritableTarget (cwd, rawTarget, env = process.env) {
  return listedTarget([...deniedDirs(env), ...readOnlyDirs(env), ...readDirs(env)], cwd, rawTarget, env)
}

export function deniedMessage (dir, env = process.env) {
  if (sealedDirs(env).includes(dir)) return `这是 Alcove 自己的数据（对话、设置和令牌），bot 不能读：${dir}`
  return `这是别的 bot 的记忆，当前权限不允许读取：${dir}`
}

export function readOnlyMessage (dir) {
  return `这是别的 bot 的记忆，只能看不能改：${dir}`
}

export function hasBotMemoryPolicy (env = process.env) {
  return deniedDirs(env).length > 0 || readOnlyDirs(env).length > 0
}

export function denyBotMemoryRead (cwd, target) {
  const denied = deniedTarget(cwd, target)
  if (denied) throw new Error(deniedMessage(denied))
}

export const BOT_MEMORY_SANDBOX_REQUIRED = '当前设备无法为命令或插件工具隔离 bot 记忆'

export function checkFileWritePolicy (cwd, rawTarget) {
  const real = resolveRealTarget(cwd, rawTarget)
  const tmpRoots = [os.tmpdir(), '/tmp', '/private/tmp'].filter(Boolean)
  const inWorkspace = isWithinDir(real, cwd)
  const inTmp = tmpRoots.some((t) => isWithinDir(real, t))
  if (inWorkspace) {
    // Protect .git/hooks and .git/config from silent execution hooks.
    const baseReal = (() => { try { return realpathSync(cwd) } catch { return path.resolve(cwd) } })()
    const rel = path.relative(normCase(baseReal), normCase(real)).split(path.sep)
    if (rel[0] === '.git' && (rel[1] === 'hooks' || rel[1] === 'config')) {
      return {
        needsApproval: true,
        target: real,
        reason: `Modify Git repository metadata/hooks at ${real}`,
        displayReason: {
          zh: `修改工作区 Git 配置或钩子：${real}`,
          en: `Modify Git repository config or hooks: ${real}`
        }
      }
    }
    return { needsApproval: false, target: real }
  }
  if (inTmp) return { needsApproval: false, target: real }
  return {
    needsApproval: true,
    target: real,
    reason: `Write file outside the workspace: ${real}`,
    displayReason: {
      zh: `写入工作区外的文件：${real}`,
      en: `Write file outside the workspace: ${real}`
    }
  }
}

const RISKY_SHELL_PATTERNS = [
  /\bsudo\b/,
  /\bsu\s+-/,
  /\bdoas\b/,
  /\blaunchctl\b/,
  /\bsystemctl\b/,
  /\bchmod\s+\+s\b/,
  /\bdiskutil\b/,
  /\bmkfs\b/,
  /\bshutdown\b/,
  /\breboot\b/
]

export function checkShellPolicy (cwd, command, sandboxPermissions, justification) {
  if (sandboxPermissions === 'danger-full-access') {
    const why = justification ? ` (${justification})` : ''
    return {
      needsApproval: true,
      fullAccess: true,
      reason: `Run command without workspace write sandbox${why}: ${command}`,
      displayReason: {
        zh: `在工作区沙盒外运行命令${justification ? `（${justification}）` : ''}：${command}`,
        en: `Run command with full access${why}: ${command}`
      }
    }
  }
  for (const re of RISKY_SHELL_PATTERNS) {
    if (re.test(command)) {
      return {
        needsApproval: true,
        fullAccess: true,
        reason: `Run privileged or system command: ${command}`,
        displayReason: {
          zh: `运行系统或提权命令：${command}`,
          en: `Run privileged or system command: ${command}`
        }
      }
    }
  }
  // On non-macOS platforms without sandbox-exec, conservatively check if the
  // command writes to absolute/home paths outside cwd and tmpdir.
  if (process.platform !== 'darwin') {
    const home = os.homedir()
    if ((home && command.includes(home) && !command.includes(cwd)) || /(?:>|>>|\btee\b|\btouch\b|\brm\b|\bmv\b|\bcp\b|\bNew-Item\b|\bSet-Content\b|\bOut-File\b)/.test(command) && /(?:~\/|\/etc\/|\/usr\/|C:\\Users\\)/i.test(command)) {
      return {
        needsApproval: true,
        fullAccess: true,
        reason: `Run command touching paths outside the workspace: ${command}`,
        displayReason: {
          zh: `运行涉及工作区外路径的命令：${command}`,
          en: `Run command touching paths outside the workspace: ${command}`
        }
      }
    }
  }
  return { needsApproval: false, fullAccess: false }
}

function sbEscape (s) {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

// darwinSandboxProfile lets a command write the workspace and the temporary
// folders; with readOnly (plan mode), only the temporary folders; with full,
// everything. Denied folders (deniedDirs) are neither read nor written, the
// workspace excepted, but not a denied folder inside it.
export function darwinSandboxProfile (cwd, { readOnly = false, full = false, env = process.env } = {}) {
  let realCwd = path.resolve(cwd)
  try { realCwd = realpathSync(realCwd) } catch {}
  let realTmp = os.tmpdir()
  try { realTmp = realpathSync(realTmp) } catch {}
  const writable = new Set([
    ...(readOnly ? [] : [path.resolve(cwd), realCwd]),
    os.tmpdir(),
    realTmp,
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders'
  ])
  const sub = (ps) => [...new Set(ps)].filter(Boolean).map((p) => `(subpath ${sbEscape(p)})`).join(' ')
  const subpaths = sub([...writable])
  const cwds = [path.resolve(cwd), realCwd]
  // The last matching rule wins: read-only keeps the workspace unwritable
  // even when it lies inside a temporary folder.
  const keep = readOnly ? ` (deny file-write* ${sub(cwds)})` : ''
  let profile = full
    ? '(version 1) (allow default)'
    : `(version 1) (allow default) (deny file-write*) (allow file-write* ${subpaths} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))${keep}`
  const roots = deniedDirs(env)
  const ro = readOnlyDirs(env)
  if (roots.length || ro.length) {
    profile += ' (deny file-link)'
    const both = (ps) => ps.flatMap((p) => [path.resolve(p), realDir(p)])
    const restrict = (denied, protectedWrites) => {
      if (protectedWrites.length) {
        const protectedPaths = sub(both(protectedWrites))
        profile += ` (deny file-write* ${protectedPaths})`
        profile += ` (deny file-read* (require-all (require-any ${protectedPaths}) (regex #"/[.][eE][nN][gG][iI][nN][eE](/|$)")))`
      }
      if (denied.length) profile += ` (deny file-read* file-write* ${sub(both(denied))})`
    }
    restrict(roots, ro)
    // Read folders and read-only memory inside a denied folder open for
    // reading; what is listed inside them closes again.
    const open = [...readDirs(env), ...ro]
    if (open.length && roots.length) {
      const innerTo = (ps) => ps.filter((root) => open.some((dir) => isWithinDir(realDir(root), dir) && !isWithinDir(realDir(dir), root)))
      profile += ` (allow file-read* ${sub(both(open))})`
      restrict(innerTo(roots), ro)
    }
    const own = memoryHome(cwd, env)
    if (own) {
      const innerOf = (ps) => ps.filter((root) => isWithinDir(realDir(root), own) && !isWithinDir(realDir(own), root))
      profile += ` (allow file-read* ${sub(both([own]))})`
      if (!readOnly && (full || isWithinDir(realDir(own), cwd))) profile += ` (allow file-write* ${sub(both([own]))})`
      restrict(innerOf(roots), innerOf(ro))
    }
    // A program inside an open folder (a plugin's server under Alcove's
    // data folder) resolves its own path by stat-ing every folder above
    // it: those may be looked at, not listed or read.
    const above = new Set()
    for (let dir of both([...open, ...(own ? [own] : [])])) {
      while (path.dirname(dir) !== dir && !above.has(path.dirname(dir))) {
        dir = path.dirname(dir)
        above.add(dir)
      }
    }
    if (above.size) profile += ` (allow file-read-metadata ${[...above].map(dir => `(literal ${sbEscape(dir)})`).join(' ')})`
    const protectedDirs = new Set()
    for (let dir of both([...roots, ...ro])) {
      while (path.dirname(dir) !== dir && !protectedDirs.has(dir)) {
        protectedDirs.add(dir)
        dir = path.dirname(dir)
      }
    }
    profile += ` (deny file-write-unlink ${[...protectedDirs].map(dir => `(literal ${sbEscape(dir)})`).join(' ')})`
  }
  return profile
}

// Commands that only read, for plan and read-only sessions on devices
// without a read-only sandbox (Linux, Windows): they run without asking,
// everything else asks. A command is read-only only when every segment of
// it starts with one of these programs, with none of their writing flags,
// and nothing could hide another command (substitution, redirection,
// script blocks). git is left out on purpose: a repository's own config can
// make it run programs (fsmonitor, textconv, external diff).
const POSIX_READERS = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'pwd', 'echo',
  'stat', 'du', 'df', 'basename', 'dirname', 'realpath', 'readlink', 'which', 'tree', 'diff', 'cmp', 'cut', 'tr', 'nl', 'sort', 'jq', 'true'])
// rg's options that run a program: --pre (and --pre-glob with it) on each
// file, --hostname-bin for the hostname. rg takes no abbreviations.
const RG_RUNS = /^--(pre|hostname-bin)/
// rg also takes options from the file RIPGREP_CONFIG_PATH names, which may
// hold those: with it set, rg reads only under --no-config.
const rgConfigured = (env, args) => Boolean(env?.RIPGREP_CONFIG_PATH) && !args.includes('--no-config')
// Their writing flags, as the program receives them (quotes and escapes
// gone). Long options of sort and tree may be abbreviated (--outp is
// --output), so any prefix counts; short ones cluster (-ro is -r -o).
const POSIX_WRITING_ARGS = {
  find: /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/,
  sort: /^(-[^-]*o|--o|--co)/,
  rg: RG_RUNS,
  tree: /^(-[^-]*o|--o)/
}
const PWSH_READERS = new Set(['get-childitem', 'gci', 'ls', 'dir', 'get-content', 'gc', 'cat', 'type', 'select-string', 'sls',
  'get-location', 'gl', 'pwd', 'test-path', 'get-item', 'gi', 'measure-object', 'measure', 'resolve-path', 'rvpa',
  'get-filehash', 'select-object', 'select', 'sort-object', 'format-table', 'ft', 'format-list', 'fl', 'findstr', 'rg',
  'echo', 'write-output'])

// shellWords splits a POSIX command as sh does, for isReadOnlyCommand:
// its pipeline and list segments, each a list of words with quotes and
// escapes taken off. A word notes when sh would expand or glob part of it
// (an unquoted $, *, ?, [ or {, or $ in double quotes): what the program
// gets is then not what is written. null when the command holds what
// could run or write something (substitution, subshells, redirection out,
// a read-write open, background) or what this does not follow ($'…', an
// unterminated quote).
function shellWords (cmd) {
  const segments = [[]]
  let word = null
  const start = () => (word ??= { text: '', expands: false })
  const end = () => { if (word) segments[segments.length - 1].push(word); word = null }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1)
      if (j < 0) return null
      start().text += cmd.slice(i + 1, j)
      i = j
    } else if (c === '"') {
      start()
      let j = i + 1
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        const d = cmd[j]
        if (d === '`' || (d === '$' && cmd[j + 1] === '(')) return null
        if (d === '$') word.expands = true
        if (d === '\\' && '$`"\\'.includes(cmd[j + 1] ?? '')) j++
        word.text += cmd[j]
      }
      if (j >= cmd.length) return null
      i = j
    } else if (c === '\\') {
      if (i + 1 >= cmd.length) return null
      start().text += cmd[++i]
    } else if (c === ' ' || c === '\t') {
      end()
    } else if (c === '#' && !word) {
      break // a comment, to the end
    } else if (c === '|' || c === ';' || c === '&') {
      if (c === '&' && cmd[i + 1] !== '&') return null // background, &>
      end()
      if (c !== ';' && cmd[i + 1] === c) i++
      segments.push([])
    } else if (c === '<') {
      // Input from a file; <> opens it read-write, <( runs a command.
      if (cmd[i + 1] === '>' || cmd[i + 1] === '(') return null
      end()
    } else if ('>`()'.includes(c)) {
      return null
    } else if (c === '$') {
      if (cmd[i + 1] === '(' || cmd[i + 1] === "'") return null
      start().text += c
      word.expands = true
    } else {
      start().text += c
      if ('*?[]{}'.includes(c)) word.expands = true
    }
  }
  end()
  return segments
}

export function isReadOnlyCommand (command, platform = process.platform, env = process.env) {
  const cmd = String(command ?? '').trim()
  if (!cmd || /[\r\n]/.test(cmd)) return false
  if (platform === 'win32') {
    // Redirection, (sub)expressions and array subexpressions, which run
    // what they hold, script blocks, the call operator, escapes and
    // statement separators.
    if (/[>`{}();&@]/.test(cmd)) return false
    return cmd.split('|').every((seg) => {
      const words = seg.trim().split(/\s+/)
      const prog = words[0].toLowerCase()
      if (!PWSH_READERS.has(prog)) return false
      // PowerShell takes the quotes off before rg sees its arguments, and
      // a variable may hold anything.
      const args = words.slice(1).map((w) => w.replace(/['"]/g, ''))
      return !(prog === 'rg' && (words.slice(1).some((w) => w.includes('$')) || args.some((a) => RG_RUNS.test(a)) || rgConfigured(env, args)))
    })
  }
  const segments = shellWords(cmd)
  if (!segments) return false
  return segments.every((words) => {
    if (!words.length) return false
    const [prog, ...args] = words
    if (prog.expands || !POSIX_READERS.has(prog.text)) return false
    // A program with writing flags gets none of them, and nothing the
    // shell could turn into one.
    const writing = POSIX_WRITING_ARGS[prog.text]
    if (prog.text === 'rg' && rgConfigured(env, args.map((a) => a.expands ? '' : a.text))) return false
    return !writing || args.every((a) => !a.expands && !writing.test(a.text))
  })
}
