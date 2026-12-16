import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { checkFileWritePolicy, checkShellPolicy, darwinSandboxProfile, deniedDirs, deniedInCommand, deniedMessage, deniedTarget, isReadOnlyCommand } from './policy.js'
import { READ_ONLY_MODES, processMode } from './modes.js'

const EMPTY_WRITE = 'Nothing was written: this write call arrived with empty content. Send the write again with the complete file content in the content argument. To create an empty file on purpose, use a shell command such as `: > path`.'
const OUTPUT_CAP = 64 << 10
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

function walkFiles (rootDir, maxFiles = 5000, skip = () => false) {
  const results = []
  const walk = (dir) => {
    if (results.length >= maxFiles || skip(dir)) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (results.length >= maxFiles) return
      if (ent.name === '.git' || ent.name === 'node_modules') continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile()) results.push(full)
    }
  }
  walk(rootDir)
  return results
}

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

export function createBuiltinTools ({ getCwd, bridge, oriel }) {
  // keepOut refuses a path in another bot's memory (ALCOVE_DENY_DIRS).
  function keepOut (cwd, rawPath) {
    const hit = deniedTarget(cwd, rawPath)
    if (hit) throw new Error(deniedMessage(hit))
  }
  const skipDenied = (cwd) => (dir) => Boolean(deniedTarget(cwd, dir))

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
    // Other bots' memory stays out of reach in every mode: a sandbox where
    // there is one, else a command naming it outright is refused.
    const denied = deniedDirs().length > 0
    if (denied && process.platform !== 'darwin') {
      const hit = deniedInCommand(getCwd(), command)
      if (hit) throw new Error(deniedMessage(hit))
    }
    if (mode === 'full') return denied && process.platform === 'darwin' ? 'full' : null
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
      return check.fullAccess ? (denied && process.platform === 'darwin' ? 'full' : null) : 'workspace'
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
        keepOut(cwd, pickPath(args))
        const target = path.resolve(cwd, pickPath(args))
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
        keepOut(cwd, rawPath)
        await gateEdit(ctx, 'write', checkFileWritePolicy(cwd, rawPath))
        const abs = path.resolve(cwd, rawPath)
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
        keepOut(cwd, rawPath)
        await gateEdit(ctx, 'edit', checkFileWritePolicy(cwd, rawPath))
        const abs = path.resolve(cwd, rawPath)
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
            env: process.env,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe']
          })
          let out = ''
          let timedOut = false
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
          child.on('error', (err) => {
            clearTimeout(timer)
            ctx.signal?.removeEventListener('abort', onAbort)
            reject(err)
          })
          child.on('close', (code, sig) => {
            clearTimeout(timer)
            ctx.signal?.removeEventListener('abort', onAbort)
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
          })
        })
      }
    },
    {
      name: 'glob',
      description: 'Find files matching a glob pattern (e.g. "**/*.go") under path (defaults to cwd).',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern' },
          path: { type: 'string', description: 'Base directory' }
        },
        required: ['pattern']
      },
      execute: async (args) => {
        const cwd = getCwd()
        const root = args?.path ? path.resolve(cwd, String(args.path)) : cwd
        keepOut(cwd, root)
        const re = globToRegExp(String(args.pattern).replace(/\\/g, '/'))
        const matches = walkFiles(root, 5000, skipDenied(cwd))
          .map((f) => path.relative(root, f).replace(/\\/g, '/'))
          .filter((rel) => re.test(rel))
          .slice(0, 500)
        return matches.length ? matches.join('\n') : '(no matches)'
      }
    },
    {
      name: 'grep',
      description: 'Search files for a regular expression pattern.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for' },
          path: { type: 'string', description: 'Directory or file to search (defaults to cwd)' },
          include: { type: 'string', description: 'Optional filename glob filter, e.g. "*.go"' }
        },
        required: ['pattern']
      },
      execute: async (args) => {
        const cwd = getCwd()
        const target = args?.path ? path.resolve(cwd, String(args.path)) : cwd
        keepOut(cwd, target)
        const regex = new RegExp(String(args.pattern))
        const includeRe = args?.include ? globToRegExp(String(args.include)) : null
        let files = []
        try {
          const st = statSync(target)
          files = st.isFile() ? [target] : walkFiles(target, 5000, skipDenied(cwd))
        } catch {
          throw new Error(`Path not found: ${target}`)
        }
        const hits = []
        for (const file of files) {
          if (includeRe && !includeRe.test(path.basename(file))) continue
          let raw
          try { raw = readFileSync(file, 'utf8') } catch { continue }
          if (raw.includes('\0')) continue
          const lines = raw.split('\n')
          for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) {
              const rel = path.relative(cwd, file) || path.basename(file)
              hits.push(`${rel}:${i + 1}:${lines[i].slice(0, 300)}`)
              if (hits.length >= 200) return hits.join('\n') + '\n[truncated at 200 matches]'
            }
          }
        }
        return hits.length ? hits.join('\n') : '(no matches)'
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

  if (oriel?.tools) tools.push(...oriel.tools)
  return tools
}
