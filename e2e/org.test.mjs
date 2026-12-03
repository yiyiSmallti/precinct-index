// e2e for M6 block 4 part C: the index runtime in org workspaces.
//   node e2e/org.test.mjs
// Checks: org env no longer refuses startup; PRECINCT_ORG_BLOCKED does;
// ALCOVE_READ_ONLY guards sit on the write/edit/bash tools.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

const root = path.dirname(path.dirname(new URL(import.meta.url).pathname))
let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`)
  if (!ok) failures++
}

function rpc (env, params) {
  return new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'idx-e2e-'))
    const child = spawn(process.execPath, [path.join(root, 'bin.js'), '--home', home], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let buf = ''
    const timer = setTimeout(() => { child.kill(); resolve({ timeout: true }) }, 15000)
    child.stdout.on('data', (d) => {
      buf += d
      const lines = buf.split('\n')
      buf = lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id === 1) {
            clearTimeout(timer)
            child.kill()
            resolve(msg)
            return
          }
        } catch {}
      }
    })
    child.on('exit', () => { clearTimeout(timer); resolve({ exited: true }) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params }) + '\n')
  })
}

// Org variables alone no longer refuse (they need a model to fully init —
// initialize may fail later on missing credentials, but must not fail with
// the old "restricted" message).
const orgEnv = {
  PRECINCT_GATEWAY_URL: 'https://gw.example.com',
  PRECINCT_READ_ONLY: '1',
  PRECINCT_CREDENTIALS_FILE: '/tmp/none',
  DSH_PERMISSION_MODE: 'read-only',
  PRECINCT_WORKSPACE_OWNER: '@precinct/cloister',
  ALCOVE_CUSTOM_BASE_URL: 'http://127.0.0.1:9/v1',
  ALCOVE_CUSTOM_MODEL: 'auto',
  ALCOVE_CUSTOM_API_KEY: 'x'
}
const r1 = await rpc(orgEnv, { cwd: os.tmpdir(), provider: 'custom', model: 'auto' })
check('组织变量不再拒绝启动', !r1.timeout && !r1.exited && !(r1.error && String(r1.error.message).includes('restricted')),
  r1.error ? String(r1.error.message).slice(0, 80) : (r1.result ? 'initialize ok' : 'no restricted error'))

const r2 = await rpc({ ...orgEnv, PRECINCT_ORG_BLOCKED: '租约被收回' }, { cwd: os.tmpdir(), provider: 'custom', model: 'auto' })
check('PRECINCT_ORG_BLOCKED 拒绝启动', Boolean(r2.error && String(r2.error.message).includes('租约被收回')),
  r2.error ? String(r2.error.message).slice(0, 80) : 'no error')

const tools = readFileSync(path.join(root, 'lib', 'tools.js'), 'utf8')
const guardCount = (tools.match(/ALCOVE_READ_ONLY/g) || []).length
check('write/edit/bash 只读守卫', guardCount >= 3, `${guardCount} guards`)

process.exit(failures ? 1 : 0)
