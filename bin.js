#!/usr/bin/env node
import os from 'node:os'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { startIndexServer } from './lib/server.js'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const args = process.argv.slice(2)

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(pkg.version + '\n')
  process.exit(0)
}

let homeDir = process.env.INDEX_HOME || path.join(os.homedir(), '.alcove-index')
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--home' && args[i + 1]) {
    homeDir = path.resolve(args[i + 1])
    i++
  } else if (args[i].startsWith('--home=')) {
    homeDir = path.resolve(args[i].slice('--home='.length))
  }
}

startIndexServer({ homeDir, version: pkg.version, isolatedTask: args.includes('--isolated-task') })
