import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BOT_MEMORY_SANDBOX_REQUIRED, checkFileWritePolicy, checkShellPolicy, darwinSandboxProfile, denyBotMemoryRead, deniedTarget, hasBotMemoryPolicy, isReadOnlyCommand, readOnlyMessage, resolveRealTarget, unwritableTarget } from './policy.js'
import { READ_ONLY_MODES, processMode } from './modes.js'

const EMPTY_WRITE = 'Nothing was written: this write call arrived with empty content. Send the write again with the complete file content in the content argument. To create an empty file on purpose, use a shell command such as `: > path`.'
const OUTPUT_CAP = 64 << 10
// How long an exited command's output may still take to end, and what its
// result says when a process it started keeps the output open past that.
const OUTPUT_GRACE = 1000
const LEFT_RUNNING = '\n[a process this command started is still running; what it prints from here on is not shown]'
// Images `read` hands the model whole; larger ones would not fit a request.
const IMAGE_CAP = 5 << 20
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

function pickPath (args) {
  const p = args?.file_path ?? args?.path
  if (typeof p !== 'string' || p.trim() === '') throw new Error('file_path is required')
  return p
}

function globToRegExp (pattern) {
  let re = '^'
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i++
        }
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else if ('\\^$+?.()|[]{}'.includes(c)) {
      re += '\\' + c
    } else {
      re += c
    }
  }
  return new RegExp(re + '$')
}

// How much one glob or grep looks at before it stops and says so.
const WALK_ENTRIES = 100_000
const WALK_MS = 20_000
// grep passes over larger files it comes across; one named as path is read.
const GREP_FILE_CAP = 5 << 20

// resolvePath is path.resolve, with a leading ~ as the person's home.
function resolvePath (cwd, p) {
  return path.resolve(cwd, /^~(?=$|[/\\])/.test(p) ? os.homedir() + p.slice(1) : p)
}

// walk yields what is under root, nearest first, down to depth levels:
// { full, rel, dir }, rel with forward slashes. A link counts as what it
// points to, but a linked folder is not entered, so loops end and a search
// stays in the tree it was given. seen.stopped says it gave up early.
// skip(full) leaves out a folder or link, and what is under it.
async function * walk (root, { depth = Infinity, signal, seen, skip }) {
  const deadline = Date.now() + WALK_MS
  const queue = [{ dir: root, rel: '', level: 1 }]
  let count = 0
  for (let at = 0; at < queue.length; at++) {
    const { dir, rel, level } = queue[at]
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch (err) {
      if (at === 0) throw err
      continue
    }
    for (const ent of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
      signal?.throwIfAborted()
      if (ent.name === '.git' || ent.name === 'node_modules') continue
      if (++count > WALK_ENTRIES || Date.now() > deadline) { seen.stopped = true; return }
      const full = path.join(dir, ent.name)
      if (skip && (ent.isDirectory() || ent.isSymbolicLink()) && skip(full)) continue
      let kind = ent
      if (ent.isSymbolicLink()) {
        try { kind = await stat(full) } catch { continue }
      }
      const isDir = kind.isDirectory()
      if (!isDir && !kind.isFile()) continue
      const name = rel + ent.name
      yield { full, rel: name, dir: isDir }
      if (isDir && kind === ent && level < depth) queue.push({ dir: full, rel: name + '/', level: level + 1 })
    }
  }
}

const STOPPED = '[stopped early: too much under this path. There may be more; search a narrower path]'

function killChildTree (child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    return
  }
  try { process.kill(-child.pid, 'SIGKILL') } catch {
    try { child.kill('SIGKILL') } catch {}
  }
}

// What write, edit and bash say when the session's mode keeps them from
// changing anything.
const PLAN_NO_EDIT = '计划模式下不能改文件：先只读调研，用 exit_plan_mode 交计划，用户批准后再改'
const READ_ONLY_NO_EDIT = '这个会话是只读的，不能改文件'
const READ_ONLY_NO_FULL = '计划模式和只读模式下不能在沙盒外运行命令'

export function createBuiltinTools ({ getCwd, bridge, oriel, isolatedTask = false }) {
  // keepUnchanged refuses to write a path in another bot's memory, which
  // ALCOVE_READONLY_DIRS lets it read.
  function keepUnchanged (cwd, target) {
    denyBotMemoryRead(cwd, target)
    const hit = unwritableTarget(cwd, target)
    if (hit) throw new Error(readOnlyMessage(hit))
  }
  const skipDenied = (cwd) => (full) => Boolean(deniedTarget(cwd, full))

  async function approveOrThrow (ctx, toolName, reason, displayReason) {
    const outcome = await bridge.approve({ sessionId: ctx.sessionId, toolName, callId: ctx.callId, reason, displayReason }, ctx.signal)
    if (outcome !== 'allowed-once') throw new Error(`Permission denied (${outcome}): ${reason}`)
  }

  // gateEdit lets a file change through as the session's mode (ctx.mode)
  // says: refused in plan and read-only, asked about in ask, never asked
  // about in full; otherwise asked about only beyond the workspace. One
  // card at most.
  async function gateEdit (ctx, toolName, check) {
    const mode = ctx.mode || processMode()
    if (mode === 'plan') throw new Error(PLAN_NO_EDIT)
    if (mode === 'read-only') throw new Error(READ_ONLY_NO_EDIT)
    if (mode === 'full') return
    if (check.needsApproval) return approveOrThrow(ctx, toolName, check.reason, check.displayReason)
    if (mode === 'ask') {
      return approveOrThrow(ctx, toolName, `Modify file: ${check.target}`, { zh: `改文件：${check.target}`, en: `Modify file: ${check.target}` })
    }
  }

  // gateShell lets a command through as the mode says, and returns the
  // sandbox it runs in on macOS: 'workspace' (writes the workspace and temp),
  // 'read' (temp only) or null (none). ask and accept-edits ask about every
  // command; full asks about none and sandboxes none; plan and read-only run
  // it read-only, or ask where no sandbox can keep it so.
  async function gateShell (ctx, command, check) {
    const mode = ctx.mode || processMode()
    const guarded = hasBotMemoryPolicy()
    // The host starts an isolated Index itself inside Seatbelt/bwrap. Its
    // children inherit that boundary. macOS rejects a second sandbox, so
    // refuse shell in modes requiring a tighter, read-only boundary.
    if (isolatedTask && READ_ONLY_MODES.has(mode)) throw new Error('隔离任务在只读模式下不能运行命令')
    if (!isolatedTask && guarded && process.platform !== 'darwin') throw new Error(BOT_MEMORY_SANDBOX_REQUIRED)
    if (mode === 'full') return guarded ? 'full' : null
    if (READ_ONLY_MODES.has(mode)) {
      if (check.fullAccess) throw new Error(READ_ONLY_NO_FULL)
      if (process.platform === 'darwin') return 'read'
      // No read-only sandbox here: commands that only read run, the rest ask.
      if (isReadOnlyCommand(command)) return null
      await approveOrThrow(ctx, 'bash', `Run command (cannot be kept read-only on this device): ${command}`, {
        zh: `运行命令（这台设备上没法保证它只读）：${command}`,
        en: `Run command (cannot be kept read-only on this device): ${command}`
      })
      return null
    }
    if (check.needsApproval) {
      await approveOrThrow(ctx, 'bash', check.reason, check.displayReason)
      return check.fullAccess ? (guarded ? 'full' : null) : 'workspace'
    }
    if (mode === 'ask' || mode === 'accept-edits') {
      await approveOrThrow(ctx, 'bash', `Run command: ${command}`, { zh: `运行命令：${command}`, en: `Run command: ${command}` })
    }
    return 'workspace'
  }

  const tools = [
    {
      name: 'read',
      description: 'Read a text file from disk, or look at a PNG, JPEG, GIF or WebP image. Text supports optional 1-based line offset and line limit.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file (absolute or relative to cwd)' },
          offset: { type: 'number', description: '1-based starting line number' },
          limit: { type: 'number', description: 'Maximum number of lines to read' }
        },
        required: ['file_path']
      },
      execute: async (args) => {
        const cwd = getCwd()
        const requested = resolvePath(cwd, pickPath(args))
        const target = hasBotMemoryPolicy() ? resolveRealTarget(cwd, requested) : requested
        denyBotMemoryRead(cwd, target)
        // An image (a screenshot the person attached, say) goes to the model
        // as an image block; decoding it as UTF-8 would only show noise.
        const mimeType = IMAGE_TYPES[path.extname(target).toLowerCase()]
        if (mimeType) {
          const size = statSync(target).size
          if (size > IMAGE_CAP) throw new Error(`The image is ${size} bytes; at most ${IMAGE_CAP} can be read`)
          return { text: `[image ${path.basename(target)}, ${size} bytes]`, images: [{ type: 'image', data: readFileSync(target).toString('base64'), mimeType }] }
        }
        const raw = readFileSync(target, 'utf8')
        const lines = raw.split('\n')
        const start = Math.max(1, Number(args.offset) || 1)
        const limit = Math.max(1, Math.min(2000, Number(args.limit) || 800))
        const slice = lines.slice(start - 1, start - 1 + limit)
        const numbered = slice.map((l, idx) => `${start + idx}: ${l.length > 2000 ? l.slice(0, 2000) + '…' : l}`).join('\n')
        const more = start - 1 + slice.length < lines.length
          ? `\n\n[Showing lines ${start}-${start - 1 + slice.length} of ${lines.length}]`
          : ''
        return numbered + more
      }
    },
    {
      name: 'write',
      description: 'Create or overwrite a file with UTF-8 content.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file to write' },
          content: { type: 'string', description: 'Full file content' }
        },
        required: ['file_path', 'content']
      },
      execute: async (args, ctx) => {
        if (process.env.ALCOVE_READ_ONLY === '1') {
          throw new Error('\u5de5\u4f5c\u533a\u5904\u4e8e\u53ea\u8bfb\u671f\u95f4\uff0c\u8fd9\u4e2a\u5de5\u5177\u88ab\u7981\u7528')
        }
        if (typeof args?.content !== 'string' || args.content === '') {
          throw new Error(EMPTY_WRITE)
        }
        const cwd = getCwd()
        const rawPath = pickPath(args)
        keepUnchanged(cwd, rawPath)
        await gateEdit(ctx, 'write', checkFileWritePolicy(cwd, rawPath))
        const abs = hasBotMemoryPolicy() ? resolveRealTarget(cwd, rawPath) : path.resolve(cwd, rawPath)
        keepUnchanged(cwd, abs)
        mkdirSync(path.dirname(abs), { recursive: true })
        writeFileSync(abs, args.content, 'utf8')
        return `Wrote ${Buffer.byteLength(args.content, 'utf8')} bytes to ${abs}`
      }
    },
    {
      name: 'edit',
      description: 'Replace an exact string in an existing file.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file to edit' },
          old_string: { type: 'string', description: 'Exact text to find' },
          new_string: { type: 'string', description: 'Replacement text' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence when true' }
        },
        required: ['file_path', 'old_string', 'new_string']
      },
      execute: async (args, ctx) => {
        if (process.env.ALCOVE_READ_ONLY === '1') {
          throw new Error('\u5de5\u4f5c\u533a\u5904\u4e8e\u53ea\u8bfb\u671f\u95f4\uff0c\u8fd9\u4e2a\u5de5\u5177\u88ab\u7981\u7528')
        }
        const cwd = getCwd()
        const rawPath = pickPath(args)
        const oldStr = String(args?.old_string ?? '')
        const newStr = String(args?.new_string ?? '')
        if (oldStr === '') throw new Error('old_string must not be empty')
        keepUnchanged(cwd, rawPath)
        await gateEdit(ctx, 'edit', checkFileWritePolicy(cwd, rawPath))
        const abs = hasBotMemoryPolicy() ? resolveRealTarget(cwd, rawPath) : path.resolve(cwd, rawPath)
        keepUnchanged(cwd, abs)
        const content = readFileSync(abs, 'utf8')
        const first = content.indexOf(oldStr)
        if (first < 0) throw new Error(`old_string not found in ${abs}`)
        if (!args?.replace_all && content.indexOf(oldStr, first + oldStr.length) >= 0) {
          throw new Error(`old_string appears multiple times in ${abs}; provide more context or set replace_all=true`)
        }
        const updated = args?.replace_all ? content.split(oldStr).join(newStr) : content.replace(oldStr, newStr)
        writeFileSync(abs, updated, 'utf8')
        return `Edited ${abs}`
      }
    },
    {
      name: 'bash',
      description: 'Execute a shell command in the working directory. Runs in workspace-write mode by default; pass sandbox_permissions="danger-full-access" with justification when writes outside the workspace are required.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
          description: { type: 'string', description: 'Short summary of what the command does' },
          timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 120000)' },
          sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
          justification: { type: 'string', description: 'Why danger-full-access is needed' }
        },
        required: ['command']
      },
      execute: async (args, ctx) => {
        if (process.env.ALCOVE_READ_ONLY === '1') {
          throw new Error('\u5de5\u4f5c\u533a\u5904\u4e8e\u53ea\u8bfb\u671f\u95f4\uff0c\u8fd9\u4e2a\u5de5\u5177\u88ab\u7981\u7528')
        }
        const cwd = getCwd()
        const command = String(args?.command ?? '')
        if (!command.trim()) throw new Error('command must not be empty')
        const sandbox = await gateShell(ctx, command, checkShellPolicy(cwd, command, args?.sandbox_permissions, args?.justification))

        const timeoutMs = Math.max(1000, Math.min(600_000, Number(args?.timeout_ms) || 120_000))
        let bin, spawnArgs
        if (process.platform === 'win32') {
          bin = 'powershell.exe'
          spawnArgs = ['-NoLogo', '-NoProfile', '-Command', command]
        } else if (isolatedTask) {
          bin = '/bin/bash'
          spawnArgs = ['--noprofile', '--norc', '-c', command]
        } else if (process.platform === 'darwin' && sandbox) {
          bin = '/usr/bin/sandbox-exec'
          spawnArgs = ['-p', darwinSandboxProfile(cwd, { readOnly: sandbox === 'read', full: sandbox === 'full' }), '/bin/bash', '-lc', command]
        } else {
          bin = '/bin/bash'
          spawnArgs = ['-lc', command]
        }

        return await new Promise((resolve, reject) => {
          const child = spawn(bin, spawnArgs, {
            cwd,
            env: isolatedTask
              ? { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG }
              : process.env,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe']
          })
          let out = ''
          let timedOut = false
          let settled = false
          let grace
          const timer = setTimeout(() => {
            timedOut = true
            killChildTree(child)
          }, timeoutMs)
          const onAbort = () => killChildTree(child)
          ctx.signal?.addEventListener('abort', onAbort, { once: true })

          const onChunk = (buf) => {
            const text = buf.toString('utf8')
            out += text
            if (out.length > OUTPUT_CAP) out = out.slice(out.length - OUTPUT_CAP)
            bridge.live({ sessionId: ctx.sessionId, kind: 'tool-output', callId: ctx.callId, text: text.slice(-16384) })
          }
          child.stdout.on('data', onChunk)
          child.stderr.on('data', onChunk)
          const finish = () => {
            settled = true
            clearTimeout(timer)
            clearTimeout(grace)
            ctx.signal?.removeEventListener('abort', onAbort)
          }
          const settle = (code, sig) => {
            if (settled) return
            finish()
            if (ctx.signal?.aborted) {
              reject(new Error('Command aborted'))
              return
            }
            if (timedOut) {
              reject(new Error(`Command timed out after ${timeoutMs} ms\n${out}`.trim()))
              return
            }
            if (code !== 0) {
              reject(new Error(`Exit code ${code ?? sig}\n${out}`.trim()))
              return
            }
            resolve(out || '(no output)')
          }
          child.on('error', (err) => {
            finish()
            reject(err)
          })
          // 'close' waits for the output to end, which a process the command
          // left running holds open for as long as it lives; killing the group
          // misses one in a session of its own. So the exit itself settles it.
          child.on('exit', (code, sig) => {
            clearTimeout(timer)
            grace = setTimeout(() => {
              // Read on without keeping it: a closed pipe would kill that process.
              for (const pipe of [child.stdout, child.stderr]) pipe.off('data', onChunk).resume().unref()
              out += LEFT_RUNNING
              settle(code, sig)
            }, OUTPUT_GRACE)
          })
          child.on('close', settle)
        })
      }
    },
    {
      name: 'glob',
      description: 'Find files and folders matching a glob pattern under path (defaults to cwd), e.g. "**/*.go"; "*" lists the folder itself. Folders end with "/". Results are relative to path. A linked folder is listed but not searched: pass it as path to look inside.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern' },
          path: { type: 'string', description: 'Base directory' }
        },
        required: ['pattern']
      },
      execute: async (args, ctx) => {
        const cwd = getCwd()
        let pattern = String(args.pattern).replace(/\\/g, '/').replace(/^\.\//, '').replace(/(.)\/$/, '$1')
        let root = args?.path ? resolvePath(cwd, String(args.path)) : cwd
        // An absolute pattern names its own folder: what comes before the
        // first wildcard, or the last segment.
        if (/^(~?\/|[A-Za-z]:\/)/.test(pattern)) {
          const segments = pattern.split('/')
          const wild = segments.findIndex((seg) => /[*?]/.test(seg))
          const cut = wild < 0 ? segments.length - 1 : wild
          root = resolvePath(cwd, segments.slice(0, cut).join('/') + '/')
          pattern = segments.slice(cut).join('/')
        }
        denyBotMemoryRead(cwd, root)
        const re = globToRegExp(pattern)
        const depth = pattern.includes('**') ? Infinity : pattern.split('/').length
        const seen = {}
        const matches = []
        for await (const ent of walk(root, { depth, signal: ctx.signal, seen, skip: skipDenied(cwd) })) {
          if (!re.test(ent.rel)) continue
          if (matches.length === 500) { matches.push('[truncated at 500 matches]'); break }
          matches.push(ent.dir ? ent.rel + '/' : ent.rel)
        }
        if (!matches.length) matches.push('(no matches)')
        if (seen.stopped) matches.push(STOPPED)
        return matches.join('\n')
      }
    },
    {
      name: 'grep',
      description: 'Search files for a regular expression pattern. Linked folders are not searched: pass one as path to search it.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for' },
          path: { type: 'string', description: 'Directory or file to search (defaults to cwd)' },
          include: { type: 'string', description: 'Optional filename glob filter, e.g. "*.go"' }
        },
        required: ['pattern']
      },
      execute: async (args, ctx) => {
        const cwd = getCwd()
        const target = args?.path ? resolvePath(cwd, String(args.path)) : cwd
        denyBotMemoryRead(cwd, target)
        const regex = new RegExp(String(args.pattern))
        const includeRe = args?.include ? globToRegExp(String(args.include)) : null
        let st
        try { st = await stat(target) } catch { throw new Error(`Path not found: ${target}`) }
        const seen = {}
        const hits = []
        let big = 0
        const search = async (file) => {
          if (includeRe && !includeRe.test(path.basename(file))) return
          let raw
          try {
            if (!st.isFile() && (await stat(file)).size > GREP_FILE_CAP) { big++; return }
            raw = await readFile(file, { encoding: 'utf8', signal: ctx.signal })
          } catch { ctx.signal?.throwIfAborted(); return }
          if (raw.includes('\0')) return
          const lines = raw.split('\n')
          const inside = path.relative(cwd, file)
          const name = inside.startsWith('..') || path.isAbsolute(inside) ? file : inside
          for (let i = 0; i < lines.length && hits.length < 200; i++) {
            if (regex.test(lines[i])) hits.push(`${name}:${i + 1}:${lines[i].slice(0, 300)}`)
          }
        }
        if (st.isFile()) await search(target)
        else {
          for await (const ent of walk(target, { signal: ctx.signal, seen, skip: skipDenied(cwd) })) {
            if (!ent.dir) await search(ent.full)
            if (hits.length >= 200) break
          }
        }
        if (hits.length >= 200) hits.push('[truncated at 200 matches]')
        if (!hits.length) hits.push('(no matches)')
        if (big) hits.push(`[skipped ${big} file(s) over ${GREP_FILE_CAP >> 20} MiB]`)
        if (seen.stopped) hits.push(STOPPED)
        return hits.join('\n')
      }
    },
    {
      name: 'ask_user_question',
      description: 'Ask the user one or more structured questions in Alcove and wait for their answers.',
      parameters: {
        type: 'object',
        properties: {
          questions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                question: { type: 'string' },
                header: { type: 'string' },
                detail: { type: 'string' },
                multiSelect: { type: 'boolean' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      label: { type: 'string' },
                      description: { type: 'string' }
                    },
                    required: ['label']
                  }
                }
              },
              required: ['question']
            }
          }
        },
        required: ['questions']
      },
      execute: async (args, ctx) => {
        const rawList = Array.isArray(args?.questions) ? args.questions : []
        const questions = rawList.map((q, idx) => ({
          id: String(q.id || `q${idx + 1}`),
          question: String(q.question || ''),
          ...(q.header ? { header: String(q.header) } : {}),
          ...(q.detail ? { detail: String(q.detail) } : {}),
          ...(q.multiSelect ? { multiSelect: true } : {}),
          ...(Array.isArray(q.options) ? { options: q.options } : {})
        }))
        const answers = await bridge.askQuestions({ sessionId: ctx.sessionId, callId: ctx.callId, questions }, ctx.signal)
        if (!answers) throw new Error('User question channel is unavailable or was cancelled')
        return JSON.stringify({ answers }, null, 2)
      }
    }
  ]

  if (isolatedTask) tools.push({
    name: 'render_html',
    description: 'Open a local HTML file in a fresh offline Chromium browser. Click menus, navigate, open dialogs and save a viewport PNG. Use workspace-relative paths. Replay steps on each call. Use read to inspect the saved image.',
    parameters: {
      type: 'object',
      properties: {
        page: { type: 'string', description: 'Local .html or .htm file, e.g. demo/index.html' },
        output: { type: 'string', description: 'PNG to create or replace, e.g. shots/menu.png' },
        width: { type: 'integer', minimum: 1, maximum: 4096, description: 'Viewport pixels, default 1440' },
        height: { type: 'integer', minimum: 1, maximum: 4096, description: 'Viewport pixels, default 900' },
        steps: {
          type: 'array', maxItems: 32, description: 'Ordered actions before capture. For DOM dialogs use click then wait_for. For a new browser window set popup on the click.',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['click', 'click_text', 'wait_for', 'wait_ms'] },
              value: { type: 'string', description: 'CSS selector for click/wait_for, exact visible text for click_text, or milliseconds (1-5000) for wait_ms' },
              popup: { type: 'boolean', description: 'Follow the new tab/window opened by this click' }
            },
            required: ['action', 'value']
          }
        }
      },
      required: ['page', 'output']
    },
    execute: async (args, ctx) => {
      if (process.env.ALCOVE_READ_ONLY === '1' || READ_ONLY_MODES.has(ctx.mode || processMode())) throw new Error('只读模式下不能保存截图')
      for (const name of [args?.page, args?.output]) {
        if (typeof name !== 'string' || !name || path.isAbsolute(name) || name.split('/').includes('..')) throw new Error('请使用当前工作区内的相对路径')
      }
      const cwd = getCwd()
      keepUnchanged(cwd, args.output)
      await gateEdit(ctx, 'render_html', checkFileWritePolicy(cwd, args.output))
      return JSON.stringify(await bridge.renderHtml(args, ctx.signal))
    }
  })

  if (oriel?.tools) tools.push(...oriel.tools)
  return tools
}
