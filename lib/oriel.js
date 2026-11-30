import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

export const ORIEL_PROTOCOL = 'oriel/2'

class OrielPeer {
  constructor (socket) {
    this.socket = socket
    this.nextId = 0
    this.pending = new Map()
    this.closed = false
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id !== undefined && msg.method === undefined) {
          const p = this.pending.get(msg.id)
          if (!p) continue
          this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message || 'oriel error'))
          else p.resolve(msg.result)
        }
      }
    })
    const fail = () => {
      this.closed = true
      for (const p of this.pending.values()) p.reject(new Error('oriel disconnected'))
      this.pending.clear()
    }
    socket.on('close', fail)
    socket.on('error', fail)
  }

  request (method, params = {}) {
    if (this.closed) return Promise.reject(new Error('oriel disconnected'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  close () {
    this.closed = true
    try { this.socket.destroy() } catch {}
  }
}

export function createOriel () {
  const endpoint = process.env.ORIEL_HOST
  const token = process.env.ORIEL_HOST_TOKEN
  delete process.env.ORIEL_HOST
  delete process.env.ORIEL_HOST_TOKEN
  if (!endpoint || !token) return undefined

  let peerPromise
  const connectOnce = () => {
    if (peerPromise) return peerPromise
    peerPromise = new Promise((resolve, reject) => {
      const socket = net.connect(endpoint)
      socket.once('error', reject)
      socket.once('connect', async () => {
        const peer = new OrielPeer(socket)
        try {
          await peer.request('host.hello', { protocol: ORIEL_PROTOCOL, token, pid: process.pid })
          socket.unref()
          resolve(peer)
        } catch (err) {
          peer.close()
          reject(err)
        }
      })
    })
    return peerPromise
  }

  async function call (method, params = {}) {
    const peer = await connectOnce()
    return await peer.request(method, params)
  }

  const tools = [
    {
      name: 'browser_open',
      description: 'Open a URL in Alcove\'s workspace browser pane and wait for it to load.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'HTTP(S) URL to open' } },
        required: ['url']
      },
      execute: async (args) => JSON.stringify(await call('open', { url: String(args.url ?? '') }), null, 2)
    },
    {
      name: 'browser_snapshot',
      description: 'Read an accessible text and element snapshot ([eN] refs) of the current browser page.',
      parameters: {
        type: 'object',
        properties: { from: { type: 'number', description: 'Optional pagination cursor from previous next field' } }
      },
      execute: async (args) => {
        const res = await call('snapshot', args?.from !== undefined ? { from: Number(args.from) } : {})
        const header = `URL: ${res.url || ''}\nTitle: ${res.title || ''}${res.next !== undefined ? `\nNext: ${res.next}` : ''}`
        return `${header}\n\n${res.text || ''}`
      }
    },
    {
      name: 'browser_click',
      description: 'Click an element reference (e.g. "e3") from the latest browser_snapshot.',
      parameters: {
        type: 'object',
        properties: { ref: { type: 'string', description: 'Element ref from browser_snapshot, e.g. e3' } },
        required: ['ref']
      },
      execute: async (args) => JSON.stringify(await call('click', { ref: String(args.ref ?? '') }), null, 2)
    },
    {
      name: 'browser_type',
      description: 'Type or select a value in an element reference from browser_snapshot.',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string' },
          text: { type: 'string' },
          submit: { type: 'boolean' },
          append: { type: 'boolean' }
        },
        required: ['ref', 'text']
      },
      execute: async (args) => JSON.stringify(await call('type', {
        ref: String(args.ref ?? ''),
        text: String(args.text ?? ''),
        submit: Boolean(args.submit),
        append: Boolean(args.append)
      }), null, 2)
    },
    {
      name: 'browser_press',
      description: 'Press a keyboard key (e.g. Enter, Escape, ArrowDown) in the workspace browser.',
      parameters: {
        type: 'object',
        properties: { key: { type: 'string' } },
        required: ['key']
      },
      execute: async (args) => JSON.stringify(await call('press', { key: String(args.key ?? '') }), null, 2)
    },
    {
      name: 'browser_scroll',
      description: 'Scroll the workspace browser page (down, up, top, bottom).',
      parameters: {
        type: 'object',
        properties: {
          direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'] },
          ref: { type: 'string' }
        },
        required: ['direction']
      },
      execute: async (args) => JSON.stringify(await call('scroll', {
        direction: String(args.direction ?? 'down'),
        ...(args.ref ? { ref: String(args.ref) } : {})
      }), null, 2)
    },
    {
      name: 'browser_back',
      description: 'Navigate back in the workspace browser history.',
      parameters: { type: 'object', properties: {} },
      execute: async () => JSON.stringify(await call('back', {}), null, 2)
    },
    {
      name: 'browser_screenshot',
      description: 'Capture a PNG screenshot of the workspace browser page and save it to a temporary file.',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        const res = await call('screenshot', {})
        const dir = path.join(os.tmpdir(), 'oriel')
        mkdirSync(dir, { recursive: true })
        const out = path.join(dir, `shot-${randomUUID()}.png`)
        writeFileSync(out, Buffer.from(res.png || '', 'base64'))
        return `Saved browser screenshot to ${out}`
      }
    }
  ]

  return {
    tools,
    async close () {
      if (!peerPromise) return
      try { (await peerPromise).close() } catch {}
    }
  }
}
