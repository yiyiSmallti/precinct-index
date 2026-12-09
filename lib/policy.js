import os from 'node:os'
import path from 'node:path'
import { existsSync, realpathSync } from 'node:fs'

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin'

function normCase (p) {
  return CASE_INSENSITIVE ? p.toLowerCase() : p
}

// Resolve real path of target (or its nearest existing ancestor) so symlinks
// inside the workspace pointing outside cannot bypass workspace-write checks.
export function resolveRealTarget (cwd, rawTarget) {
  const abs = path.resolve(cwd, rawTarget)
  let cur = abs
  const suffix = []
  while (!existsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    suffix.unshift(path.basename(cur))
    cur = parent
  }
  let realBase = cur
  try { realBase = realpathSync(cur) } catch {}
  return path.join(realBase, ...suffix)
}

export function isWithinDir (targetReal, dir) {
  let baseReal = path.resolve(dir)
  try { baseReal = realpathSync(baseReal) } catch {}
  const rel = path.relative(normCase(baseReal), normCase(targetReal))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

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
// folders; with readOnly (plan mode), only the temporary folders.
export function darwinSandboxProfile (cwd, { readOnly = false } = {}) {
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
  const subpaths = [...writable].filter(Boolean).map((p) => `(subpath ${sbEscape(p)})`).join(' ')
  // The last matching rule wins: read-only keeps the workspace unwritable
  // even when it lies inside a temporary folder.
  const keep = readOnly ? ` (deny file-write* ${[...new Set([path.resolve(cwd), realCwd])].map((p) => `(subpath ${sbEscape(p)})`).join(' ')})` : ''
  return `(version 1) (allow default) (deny file-write*) (allow file-write* ${subpaths} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))${keep}`
}
