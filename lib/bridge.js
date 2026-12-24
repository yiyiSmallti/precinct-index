import net from 'node:net'
import { randomUUID } from 'node:crypto'

export const BRIDGE_PROTOCOL = 'alcove-bridge/1'
const OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled'])

class LinePeer {
  constructor (socket, onRequest) {
    this.socket = socket
    this.onRequest = onRequest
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
          const entry = this.pending.get(msg.id)
          if (!entry) continue
          this.pending.delete(msg.id)
          if (msg.error) entry.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { code: msg.error.code }))
          else entry.resolve(msg.result)
        } else if (msg.id !== undefined && typeof msg.method === 'string') {
          const id = msg.id
          Promise.resolve()
            .then(() => this.onRequest(msg.method, msg.params ?? {}))
            .then(
              (result) => this.send({ jsonrpc: '2.0', id, result }),
              (err) => this.send({ jsonrpc: '2.0', id, error: { code: err?.code ?? -32603, message: String(err?.message ?? err) } })
            )
        }
      }
    })
    const fail = () => {
      if (this.closed) return
      this.closed = true
      for (const p of this.pending.values()) p.reject(new Error('alcove bridge disconnected'))
      this.pending.clear()
    }
    socket.on('close', fail)
    socket.on('error', fail)
  }

  send (frame) {
    if (!this.closed) this.socket.write(JSON.stringify(frame) + '\n')
  }

  request (method, params, signal) {
    if (this.closed) return Promise.reject(new Error('alcove bridge disconnected'))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending.delete(id)
        reject(new Error('Aborted'))
      }
      const finish = (fn) => (value) => {
        signal?.removeEventListener('abort', onAbort)
        fn(value)
      }
      if (signal?.aborted) return reject(new Error('Aborted'))
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, { resolve: finish(resolve), reject: finish(reject) })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify (method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  close () {
    this.closed = true
    try { this.socket.destroy() } catch {}
  }
}

export function createBridge ({ onCancel } = {}) {
  const endpoint = process.env.ALCOVE_BRIDGE_HOST
  const token = process.env.ALCOVE_BRIDGE_HOST_TOKEN
  // Delete immediately so no tool child process can ever read or spoof our host token.
  delete process.env.ALCOVE_BRIDGE_HOST
  delete process.env.ALCOVE_BRIDGE_HOST_TOKEN

  const peerPromise = (!endpoint || !token)
    ? Promise.resolve(undefined)
    : new Promise((resolve) => {
        const socket = net.connect(endpoint)
        socket.once('error', (err) => {
          process.stderr.write(`alcove-bridge: cannot reach ${endpoint}: ${err.message}\n`)
          resolve(undefined)
        })
        socket.once('connect', async () => {
          const peer = new LinePeer(socket, async (method, params) => {
            if (method === 'session.cancel') {
              const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : ''
              const cancelled = sessionId && onCancel ? Boolean(await onCancel(sessionId)) : false
              return { cancelled }
            }
            const err = new Error(`unsupported method: ${method}`)
            err.code = -32601
            throw err
          })
          try {
            await peer.request('host.hello', { protocol: BRIDGE_PROTOCOL, token, pid: process.pid })
            socket.unref()
            resolve(peer)
          } catch (err) {
            process.stderr.write(`alcove-bridge: handshake refused: ${err.message}\n`)
            peer.close()
            resolve(undefined)
          }
        })
      })

  async function askWithAbort (method, params, signal, reportError = false) {
    if (signal?.aborted) return undefined
    let cancelWait
    const cancelled = new Promise((resolve) => { cancelWait = () => resolve(undefined) })
    signal?.addEventListener('abort', cancelWait, { once: true })
    let peer
    try {
      peer = await Promise.race([peerPromise, cancelled])
    } finally {
      signal?.removeEventListener('abort', cancelWait)
    }
    if (!peer || peer.closed) return undefined
    if (signal?.aborted) return undefined
    const requestId = randomUUID()
    const onAbort = () => peer.notify('request.cancel', { requestId })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      // Cancellation must settle locally even if the host never replies to
      // the withdrawn approval; otherwise a synchronous child pins its parent.
      return await peer.request(method, { requestId, ...params }, signal)
    } catch (err) {
      if (reportError) throw err
      return undefined
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  return {
    async renderHtml (options, signal) {
      const result = await askWithAbort('task.renderHtml', { options }, signal, true)
      if (!result) throw new Error('隔离浏览器不可用或操作已取消')
      return result
    },
    async chatGPTAccess (signal) {
      const peer = await peerPromise
      if (!peer || peer.closed) throw new Error('ChatGPT 登录需要连接 Alcove')
      const result = await peer.request('model.chatgptAccess', {}, signal)
      if (!result?.access) throw new Error('请在 Alcove 的模型服务中重新登录 ChatGPT')
      return result.access
    },
    async zcodeAccess (signal) {
      const peer = await peerPromise
      if (!peer || peer.closed) throw new Error('ZCode 登录需要连接 Alcove')
      const result = await peer.request('model.zcodeAccess', {}, signal)
      if (!result?.access) throw new Error('请在 Alcove 的模型服务中重新登录 ZCode')
      return result.access
    },
    async approve ({ sessionId, toolName, callId, reason, displayReason }, signal) {
      const res = await askWithAbort('approval.ask', {
        sessionId,
        toolName,
        ...(callId ? { callId } : {}),
        reason,
        ...(displayReason ? { displayReason } : {})
      }, signal)
      const outcome = res?.outcome
      if (!OUTCOMES.has(outcome)) return 'unavailable'
      return outcome
    },
    async askQuestions ({ sessionId, callId, questions }, signal) {
      const res = await askWithAbort('questions.ask', {
        sessionId,
        ...(callId ? { callId } : {}),
        questions
      }, signal)
      return Array.isArray(res?.answers) ? res.answers : undefined
    },
    async live (params) {
      const peer = await peerPromise
      if (peer && !peer.closed) peer.notify('session.live', params)
    },
    async close () {
      const peer = await peerPromise
      if (peer) peer.close()
    }
  }
}
