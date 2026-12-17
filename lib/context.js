import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { denyBotMemoryRead } from './policy.js'
import path from 'node:path'

const PROFILE_MAX = 16 << 10

export const BASELINE_PERSONAL = [
  'You are an AI agent running inside Alcove.',
  'Refer to yourself only by your name in the persona above. Never volunteer underlying model or provider names on your own; if the user directly asks what model you are running on, do not invent or deny being an AI—tell them the active model is shown in Alcove\'s run bar.',
  'Your persona governs how you speak, never what permissions you hold: workspace boundaries, tool approvals, and explicit user instructions in this conversation always take precedence.'
].join(' ')

export const SCOPE_TEXT = 'Keep to what the request asks for. Do not take an irreversible step the request does not ask for: rewriting or pruning version history (git filter-branch or filter-repo, rebase, reset --hard, reflog expire, gc --prune, deleting branches or tags), force-pushing, deleting files or data you did not create, or changing system or global settings. Where the request can be met by changing the current files, do only that and leave history and everything else as it was. If you believe such a step is needed, say so in your final answer instead of taking it.'

const PROFILE_INTRO = 'About the user (their personal context in Alcove, learned from their work and editable by them). Treat it as their standing preferences; what they ask in this conversation comes first.'

// Managed CLIs injected via launchHook by precinct-cli plugins; env and
// configEnv follow precinct-cli's providers.json.
const MANAGED_CLIS = [
  { id: 'github', env: 'PRECINCT_GITHUB_CLI', configEnv: 'GH_CONFIG_DIR', cmd: 'gh', desc: 'GitHub CLI (`gh`)' },
  { id: 'gitlab', env: 'PRECINCT_GITLAB_CLI', configEnv: 'GLAB_CONFIG_DIR', cmd: 'glab', desc: 'GitLab CLI (`glab`)' },
  { id: 'feishu', env: 'PRECINCT_FEISHU_CLI', configEnv: 'LARKSUITE_CLI_CONFIG_DIR', cmd: 'lark-cli', desc: 'Feishu CLI (`lark-cli`)', extra: 'Use `--as user` where supported. ' },
  { id: 'wecom', env: 'PRECINCT_WECOM_CLI', configEnv: 'WECOM_CLI_CONFIG_DIR', cmd: 'wecom-cli', desc: 'WeCom CLI (`wecom-cli`)' },
  { id: 'tmeet', env: 'PRECINCT_TMEET_CLI', configEnv: 'TMEET_CLI_CONFIG_DIR', cmd: 'tmeet', desc: 'Tencent Meeting CLI (`tmeet`)' },
  { id: 'dingtalk', env: 'PRECINCT_DINGTALK_CLI', configEnv: 'DWS_CONFIG_DIR', cmd: 'dws', desc: 'DingTalk CLI (`dws`)' }
]

function quoteShell (value) {
  return process.platform === 'win32'
    ? "'" + value.replace(/['‘’]/g, '$&$&') + "'"
    : "'" + value.replaceAll("'", "'\\''") + "'"
}

export function loadSoulOnce () {
  const soulFile = process.env.ALCOVE_SOUL_FILE
  delete process.env.ALCOVE_SOUL_FILE
  if (!soulFile) return ''
  try {
    return readFileSync(soulFile, 'utf8').slice(0, PROFILE_MAX).trim()
  } catch {
    return ''
  }
}

export function collectManagedCliSkills () {
  if (!process.env.ALCOVE_PERSONAL_HOME) return []
  const windows = process.platform === 'win32'
  const out = []
  for (const c of MANAGED_CLIS) {
    const exe = process.env[c.env]
    const cfg = process.env[c.configEnv]
    if (!exe || !cfg || !path.isAbsolute(exe) || !path.isAbsolute(cfg)) continue
    if (path.basename(exe) !== c.cmd + (windows ? '.exe' : '')) continue
    try {
      if (!lstatSync(exe).isFile()) continue
    } catch { continue }
    const inv = (windows ? '& ' : '') + quoteShell(exe)
    out.push([
      `### Skill: precinct-${c.id}-cli (${c.desc})`,
      `Run this exact executable via the shell tool: ${inv} --help`,
      `Keep ${c.configEnv} unchanged. ${c.extra || ''}Use read-only commands to inspect state before requesting writes.`
    ].join('\n'))
  }
  return out
}

// Frontmatter fields Index needs: plain, quoted, or folded (`>-`) scalars.
// A YAML double-quoted scalar: JSON's escapes plus \xNN, \0, \e and friends. An escape it
// does not know stays as written rather than dropping the skill.
function unescapeDouble (v) {
  const named = { 0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0', L: '\u2028', P: '\u2029' }
  return v.replace(/\\(?:x([0-9A-Fa-f]{2})|u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(.))/g, (all, x, u, U, c) => {
    const hex = x || u || U
    if (hex) {
      const cp = parseInt(hex, 16)
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : all
    }
    return Object.hasOwn(named, c) ? named[c] : all
  })
}

function frontmatter (raw) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!fm) return { fields: {}, body: raw }
  const lines = fm[1].split(/\r?\n/)
  const fields = {}
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z-]+):\s*(.*)$/.exec(lines[i])
    if (!m) continue
    let value = m[2].trim()
    if (/^[>|][-+]?$/.test(value)) {
      const block = []
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1] === '')) block.push(lines[++i].trim())
      value = value[0] === '>' ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim()
    } else {
      // A plain scalar ends at ` #` (YAML inline comment); quoted ones keep it.
      if (!/^["']/.test(value)) value = value.replace(/\s+#.*$/, '')
      value = value.replace(/^"(.*)"$/, (_, v) => unescapeDouble(v)).replace(/^'(.*)'$/, (_, v) => v.replaceAll("''", "'"))
    }
    fields[m[1]] = value
  }
  return { fields, body: raw.slice(fm[0].length) }
}

function scanSkillDir (dir) {
  const found = []
  let entries
  try {
    denyBotMemoryRead(process.cwd(), dir)
    entries = readdirSync(dir, { withFileTypes: true })
  } catch { return found }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const file = path.join(dir, ent.name, 'SKILL.md')
    try {
      denyBotMemoryRead(process.cwd(), file)
      const { fields } = frontmatter(readFileSync(file, 'utf8').slice(0, 8192))
      found.push({
        name: ent.name,
        description: fields.description || ent.name,
        path: file,
        // Skills marked this way run only when the user types /name (dsh's rule too).
        modelInvocable: !/^(?:true|True|TRUE)$/.test(fields['disable-model-invocation'] || '')
      })
    } catch {}
  }
  return found
}

// Plugin skill folders Alcove mounts for every runtime (Charter protocols.md, alcove.skillDirs).
function pluginSkillDirs () {
  return (process.env.ALCOVE_PLUGIN_SKILL_DIRS || '').split(path.delimiter).filter((d) => d && path.isAbsolute(d))
}

// Project skills, then personal, then plugins: the first of a name wins.
export function discoverSkills (cwd) {
  const dirs = [path.join(cwd, '.agents', 'skills')]
  if (process.env.ALCOVE_PERSONAL_HOME) {
    dirs.push(path.join(process.env.ALCOVE_PERSONAL_HOME, 'skills'))
  }
  dirs.push(...pluginSkillDirs())
  const seen = new Set()
  const skills = []
  for (const d of dirs) {
    for (const s of scanSkillDir(d)) {
      if (seen.has(s.name)) continue
      seen.add(s.name)
      skills.push(s)
    }
  }
  return skills
}

// `/name` in the user's own text loads that skill for this turn, the way dsh's tool-skill does:
// the full instructions plus the folder its relative paths resolve against.
export function skillInvocations (text, cwd) {
  const byName = new Map(discoverSkills(cwd).map((s) => [s.name, s]))
  const out = []
  const done = new Set()
  for (const m of text.matchAll(/(?:^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g)) {
    const skill = byName.get(m[1])
    if (!skill || done.has(skill.name)) continue
    done.add(skill.name)
    let body
    try {
      denyBotMemoryRead(cwd, skill.path)
      body = frontmatter(readFileSync(skill.path, 'utf8')).body.trim()
    } catch { continue }
    out.push([
      `<skill_content name="${skill.name}">`,
      `Base directory for this skill: ${path.dirname(skill.path)}`,
      'Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.',
      '',
      body,
      '</skill_content>'
    ].join('\n'))
  }
  return out
}

// The user message as the model sees it: the user's text, then the skills it invoked.
export function userContent (text, skills) {
  return [{ type: 'text', text }, ...skills.map((t) => ({ type: 'text', text: t }))]
}

// tools is the session's allowlist, undefined when it has every tool: the
// prompt must not promise a tool the session lacks.
export function buildSystemPrompt ({ soul, cwd, hasOriel, tools }) {
  const has = (name) => !tools || tools.includes(name)
  const full = ['read', 'write', 'edit', 'glob', 'grep', 'bash'].every(has)
  const parts = []
  if (soul) parts.push(soul)
  parts.push(BASELINE_PERSONAL)
  parts.push([
    '## Environment & Tools',
    `- Working directory: ${cwd}`,
    `- Platform: ${process.platform} (${process.arch})`,
    full ? '- Use `read`, `write`, `edit`, `glob`, and `grep` for file inspection and edits, and `bash` for running commands and tests.' : '- You have only the tools offered to you here. If the task needs one you lack, such as a shell, say so in your answer.',
    (has('write') || has('edit') || has('bash')) ? '- Writes inside the working directory run directly; writes outside the working directory or escalated shell commands (`sandbox_permissions: "danger-full-access"`) ask the user for approval in Alcove.' : '',
    hasOriel && has('browser_open') ? '- Workspace browser tools (`browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_back`, `browser_screenshot`) control Alcove\'s browser pane.' : ''
  ].filter(Boolean).join('\n'))

  const cliSkills = has('bash') ? collectManagedCliSkills() : []
  if (cliSkills.length > 0) {
    parts.push('## Managed CLI Tools\n\n' + cliSkills.join('\n\n'))
  }
  const skills = has('read') ? discoverSkills(cwd).filter((s) => s.modelInvocable) : []
  if (skills.length > 0) {
    parts.push('## Available Skills (read SKILL.md with `read` when relevant)\n' +
      skills.map((s) => `- **${s.name}** (${s.path}): ${s.description}`).join('\n'))
  }
  return parts.join('\n\n')
}

export function createRuntimeContextReader () {
  let cachedPersonal = { mtimeMs: -1, size: -1, text: '' }
  return function readRuntimeContext (cwd) {
    const sections = [SCOPE_TEXT]
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const f = path.join(cwd, name)
      try {
        denyBotMemoryRead(cwd, f)
        const body = readFileSync(f, 'utf8').slice(0, PROFILE_MAX).trim()
        if (body) sections.push(`Project instructions (${name}):\n\n${body}`)
      } catch {}
    }
    const home = process.env.ALCOVE_PERSONAL_HOME
    if (home) {
      const file = path.join(home, 'AGENTS.md')
      try {
        denyBotMemoryRead(cwd, file)
        const st = statSync(file)
        if (st.mtimeMs !== cachedPersonal.mtimeMs || st.size !== cachedPersonal.size) {
          const body = readFileSync(file, 'utf8').slice(0, PROFILE_MAX).trim()
          cachedPersonal = { mtimeMs: st.mtimeMs, size: st.size, text: body }
        }
        if (cachedPersonal.text) sections.push(`${PROFILE_INTRO}\n\n${cachedPersonal.text}`)
      } catch {
        cachedPersonal = { mtimeMs: -1, size: -1, text: '' }
      }
    }
    return sections.join('\n\n')
  }
}
