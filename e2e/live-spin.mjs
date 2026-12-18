// Live check of Index's spin stop with a real model (local Magpie gateway).
// usage: node e2e/live-spin.mjs <out dir> [budgetTokens]
// A turn that only reads must stop after SPIN_LIMIT compactions; a turn that
// says its progress must not. Not part of npm test: it needs a real model.
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const indexDir = fileURLToPath(new URL('..', import.meta.url))
const [out, budgetArg] = process.argv.slice(2)
const budget = Number(budgetArg || 12000)
mkdirSync(out, { recursive: true })
const home = mkdtempSync(join(tmpdir(), 'index-live-spin-'))
const notes = join(home, 'notes')
mkdirSync(notes)
const filler = '会上大家就排期、人手、预算和风险逐条过了一遍，讨论比较长，没有当场定下来的部分留到下次。'.repeat(60)
const truth = []
for (let i = 1; i <= 30; i++) {
  const date = `2026-11-${String(i).padStart(2, '0')}`
  const verdict = ['推迟发布', '加两个人', '砍掉报表模块', '先做移动端', '换供应商'][i % 5] + `（第 ${i} 号决议）`
  truth.push({ file: `note-${i}.md`, date, verdict })
  writeFileSync(join(notes, `note-${String(i).padStart(2, '0')}.md`), `# 周会记录\n\n${filler}\n\n日期：${date}\n\n${filler}\n\n结论：${verdict}\n`)
}
writeFileSync(join(home, 'key.yaml'), 'PRECINCT_GATEWAY_TOKEN: "local"\n')
const child = spawn(process.execPath, [join(indexDir, 'bin.js'), '--home', home], {
  cwd: home,
  env: {
    HOME: home,
    PATH: process.env.PATH,
    ALCOVE_CUSTOM_BASE_URL: process.env.LIVE_MODEL_URL || 'http://127.0.0.1:3425/v1',
    ALCOVE_CUSTOM_MODEL: process.env.LIVE_MODEL || 'auto/deepseek-v4.1-flash',
    ALCOVE_CUSTOM_API_KEY_FILE: join(home, 'key.yaml')
  },
  stdio: ['pipe', 'pipe', 'inherit']
})
const lines = createInterface({ input: child.stdout })
let id = 0
const waiting = new Map()
lines.on('line', l => {
  let m; try { m = JSON.parse(l) } catch { return }
  if (m.id !== undefined && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result) }
})
const call = (method, params) => new Promise((resolve, reject) => { const my = ++id; waiting.set(my, { resolve, reject }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id: my }) + '\n') })
const sessionId = 'live-spin'
const agent = { systemPrompt: '你是主人的助手。用中文回答。', tools: ['read', 'glob', 'grep'], compaction: { style: 'assistant', budgetTokens: budget } }
const log = join(home, 'sessions', sessionId, 'events.jsonl')
const events = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []
const started = Date.now()
await call('initialize', { provider: 'custom', model: process.env.LIVE_MODEL || 'auto/deepseek-v4.1-flash' })
const ask = async (text) => {
  await call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }], agent })
  await Promise.race([call('session/wait', { sessionId }), new Promise(resolve => setTimeout(resolve, 20 * 60 * 1000))])
}
await ask(`notes/ 文件夹里有 30 份周会记录（${notes}）。每一份都要用 read 读全文（不要用 grep 搜），读完后给我一张表：文件名、日期、结论。`)
const firstEnd = events().filter(e => e.type === 'turn/end').at(-1)
await ask('先只汇总 note-01 到 note-05 这五份，一份一份读，读一份说一句进度。')
const all = events()
await call('shutdown').catch(() => {})
const steps = []
let turn = 0
for (const e of all) {
  if (e.type === 'user/message') steps.push(`\n**第 ${++turn} 回合 主人**：${e.data.content[0].text.replace(home, '<临时目录>')}\n`)
  if (e.type === 'assistant/message') {
    const content = e.data.message.content
    const said = content.filter(b => b.type === 'text').map(b => b.text).join('').trim().replace(/\n/g, ' ')
    const calls = content.filter(b => b.type === 'tool-call').map(b => { let a = {}; try { a = JSON.parse(b.arguments) } catch {} return `${b.name} ${String(a.file_path ?? a.pattern ?? '').split('/').pop()}` })
    steps.push(`- 第 ${e.data.step} 步：${said ? `说「${said.slice(0, 160)}」` : '没说话'}；调用 ${calls.join('、') || '无'}`)
  }
  if (e.type === 'compaction/start') steps.push(`  - 压缩（${e.data.reason}）`)
  if (e.type === 'turn/end') steps.push(`- 回合结束：\`${JSON.stringify(e.data.reason)}\``)
}
const md = [
  '# Index 原地打转：真实模型实测', '',
  `模型 ${process.env.LIVE_MODEL || 'auto/deepseek-v4.1-flash'}（本机 Magpie 网关），主会话 style assistant，budgetTokens ${budget}（故意压小，读 30 份记录必须多次压缩）；${new Date().toISOString()}；用时 ${Math.round((Date.now() - started) / 1000)}s。`,
  '复现：`node e2e/live-spin.mjs <输出目录> [budgetTokens]`（要本机 Magpie 网关，或设 LIVE_MODEL_URL、LIVE_MODEL）。', '',
  '## 逐步经过', ...steps
]
writeFileSync(join(out, 'live-spin.md'), md.join('\n') + '\n')
writeFileSync(join(out, 'events.jsonl'), all.map(e => JSON.stringify(e)).join('\n') + '\n')
console.log(md.join('\n'))
process.exit(0)
