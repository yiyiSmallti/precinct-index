import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const PROFILE_MAX = 16 << 10

export const BASELINE_PERSONAL = [
  'You are an AI agent running inside Alcove.',
  'Refer to yourself only by your name in the persona above. Never volunteer underlying model or provider names on your own; if the user directly asks what model you are running on, do not invent or deny being an AI—tell them the active model is shown in Alcove\'s run bar.',
  'Your persona governs how you speak, never what permissions you hold: workspace boundaries, tool approvals, and explicit user instructions in this conversation always take precedence.'
].join(' ')

export const SCOPE_TEXT = 'Keep to what the request asks for. Do not take an irreversible step the request does not ask for: rewriting or pruning version history (git filter-branch or filter-repo, rebase, reset --hard, reflog expire, gc --prune, deleting branches or tags), force-pushing, deleting files or data you did not create, or changing system or global settings. Where the request can be met by changing the current files, do only that and leave history and everything else as it was. If you believe such a step is needed, say so in your final answer instead of taking it.'

const PROFILE_INTRO = 'About the user (their personal context in Alcove, learned from their work and editable by them). Treat it as their standing preferences; what they ask in this conversation comes first.'

// Managed CLIs injected via launchHook by precinct-cli plugins.
const MANAGED_CLIS = [
  { id: 'github', env: 'PRECINCT_GITHUB_CLI', configEnv: 'GH_CONFIG_DIR', cmd: 'gh', desc: 'GitHub CLI (`gh`)' },
  { id: 'gitlab', env: 'PRECINCT_GITLAB_CLI', configEnv: 'GITLAB_CONFIG_DIR', cmd: 'glab', desc: 'GitLab CLI (`glab`)' },
  { id: 'feishu', env: 'PRECINCT_FEISHU_CLI', configEnv: 'LARKSUITE_CLI_CONFIG_DIR', cmd: 'lark-cli', desc: 'Feishu CLI (`lark-cli`)', extra: 'Use `--as user` where supported. ' },
  { id: 'wecom', env: 'PRECINCT_WECOM_CLI', configEnv: 'WECOM_CLI_CONFIG_DIR', cmd: 'wecom-cli', desc: 'WeCom CLI (`wecom-cli`)' },
  { id: 'tmeet', env: 'PRECINCT_TMEET_CLI', configEnv: 'TMEET_CONFIG_DIR', cmd: 'tmeet', desc: 'Tencent Meeting CLI (`tmeet`)' },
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

function scanSkillDir (dir) {
  const found = []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return found }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const file = path.join(dir, ent.name, 'SKILL.md')
    try {
      const raw = readFileSync(file, 'utf8').slice(0, 8192)
      let desc = ''
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
      if (fm) {
        const m = /^description:\s*(.+)$/m.exec(fm[1])
        if (m) desc = m[1].trim().replace(/^["']|["']$/g, '')
      }
      found.push({ name: ent.name, description: desc || ent.name, path: file })
    } catch {}
  }
  return found
}

export function discoverSkills (cwd) {
  const dirs = [path.join(cwd, '.agents', 'skills')]
  if (process.env.ALCOVE_PERSONAL_HOME) {
    dirs.push(path.join(process.env.ALCOVE_PERSONAL_HOME, 'skills'))
  }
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

export function buildSystemPrompt ({ soul, cwd, hasOriel }) {
  const parts = []
  if (soul) parts.push(soul)
  parts.push(BASELINE_PERSONAL)
  parts.push([
    '## Environment & Tools',
    `- Working directory: ${cwd}`,
    `- Platform: ${process.platform} (${process.arch})`,
    '- Use `read`, `write`, `edit`, `glob`, and `grep` for file inspection and edits, and `bash` for running commands and tests.',
    '- Writes inside the working directory run directly; writes outside the working directory or escalated shell commands (`sandbox_permissions: "danger-full-access"`) ask the user for approval in Alcove.',
    hasOriel ? '- Workspace browser tools (`browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_press`, `browser_scroll`, `browser_back`, `browser_screenshot`) control Alcove\'s browser pane.' : ''
  ].filter(Boolean).join('\n'))

  const cliSkills = collectManagedCliSkills()
  if (cliSkills.length > 0) {
    parts.push('## Managed CLI Tools\n\n' + cliSkills.join('\n\n'))
  }
  const skills = discoverSkills(cwd)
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
        const body = readFileSync(f, 'utf8').slice(0, PROFILE_MAX).trim()
        if (body) sections.push(`Project instructions (${name}):\n\n${body}`)
      } catch {}
    }
    const home = process.env.ALCOVE_PERSONAL_HOME
    if (home) {
      const file = path.join(home, 'AGENTS.md')
      try {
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
