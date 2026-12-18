import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const DSML = '｜DSML｜'
const DSML_TAG = /<\/?\s*｜DSML｜/
const DSML_TAGS = /<(\/?)\s*｜DSML｜\s*([A-Za-z_]*)/g
const DSML_PARAM = /<\s*(?:｜DSML｜\s*)?parameter\s+name="([^"]+)"([^>]*)>([\s\S]*?)(?=<\/?\s*(?:｜DSML｜\s*)?(?:parameter|invoke|function_calls)\b|$)/g

export function leakedDsml (value) {
  const open = []
  for (const [, close, raw] of value.matchAll(DSML_TAGS)) {
    const name = raw.startsWith('parameter') ? 'parameter' : raw
    if (close) {
      if (open.at(-1) !== name) return true
      open.pop()
    } else {
      if (name === 'parameter' && !open.includes('invoke')) return true
      open.push(name)
    }
  }
  return false
}

export function repairDsmlArguments (args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  let out
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== 'string' || !value.includes(DSML) || !leakedDsml(value)) continue
    const cut = value.search(DSML_TAG)
    if (cut < 0) continue
    out ??= { ...args }
    out[key] = value.slice(0, cut)
    for (const m of value.slice(cut).matchAll(DSML_PARAM)) {
      const [, name, attrs, raw] = m
      if (name in out) continue
      const text = raw.replace(/\s+$/, '')
      if (/string\s*=\s*"false"/.test(attrs)) {
        try { out[name] = JSON.parse(text); continue } catch {}
      }
      out[name] = text
    }
  }
  return out
}

function locatePiAiDist () {
  const candidates = [
    process.env.ALCOVE_RUNTIME_MODULES && path.join(process.env.ALCOVE_RUNTIME_MODULES, '@earendil-works', 'pi-ai', 'dist'),
    path.join(path.dirname(process.execPath), 'node_modules', '@earendil-works', 'pi-ai', 'dist'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', '@earendil-works', 'pi-ai', 'dist'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent', 'node_modules', '@earendil-works', 'pi-ai', 'dist')
  ].filter(Boolean)
  for (const dir of candidates) {
    if (existsSync(path.join(dir, 'index.js'))) return dir
  }
  throw new Error('Cannot locate @earendil-works/pi-ai/dist (set ALCOVE_RUNTIME_MODULES)')
}

function defaultModelSpec (provider, id, api, baseUrl, contextWindow = 262144, compat = undefined) {
  return {
    id,
    name: id,
    type: 'chat',
    api,
    provider,
    baseUrl,
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 65536,
    ...(compat ? { compat } : {})
  }
}

// keyFileAuth is an ApiKeyAuth that rereads the key file on every resolve:
// the org gateway renews its token in that file (ALCOVE_CUSTOM_API_KEY_FILE,
// a yaml with `  <REF>: "<json string>"` lines under refs:), falling back to
// the static ALCOVE_CUSTOM_API_KEY.
function keyFileAuth () {
  const file = process.env.ALCOVE_CUSTOM_API_KEY_FILE
  const ref = process.env.ALCOVE_CUSTOM_API_KEY_REF || 'PRECINCT_GATEWAY_TOKEN'
  const readFileKey = () => {
    if (!file) return undefined
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Za-z0-9_]+):\s*("(?:[^"\\]|\\.)*")\s*$/)
        if (m && m[1] === ref) {
          try { return JSON.parse(m[2]) } catch { return undefined }
        }
      }
    } catch {}
    return undefined
  }
  return {
    name: 'Custom API key',
    login: async () => { throw new Error('custom route keys come from the environment') },
    resolve: async ({ ctx }) => {
      const fromFile = readFileKey()
      if (fromFile) return { auth: { apiKey: fromFile }, source: file }
      const value = await ctx.env('ALCOVE_CUSTOM_API_KEY')
      if (value) return { auth: { apiKey: value }, source: 'ALCOVE_CUSTOM_API_KEY' }
      return undefined
    }
  }
}

function customHeaders () {
  try {
    const h = JSON.parse(process.env.ALCOVE_CUSTOM_HEADERS || '{}')
    if (h && typeof h === 'object' && !Array.isArray(h)) return h
  } catch {}
  return undefined
}

export async function createLlmRegistry (chatGPTAccess, zcodeAccess) {
  const dist = locatePiAiDist()
  const imp = (rel) => import(pathToFileURL(path.join(dist, rel)).href)
  const piai = await imp('index.js')
  const all = await imp('providers/all.js')
  const { anthropicMessagesApi } = await imp('api/anthropic-messages.lazy.js')
  const { openAICompletionsApi } = await imp('api/openai-completions.lazy.js')
  const { openAIResponsesApi } = await imp('api/openai-responses.lazy.js')

  const anthropicImpl = anthropicMessagesApi()
  const openAICompletionsImpl = openAICompletionsApi()
  const openAIResponsesImpl = openAIResponsesApi()

  const apiByProtocol = {
    'anthropic-messages': anthropicImpl,
    'openai-completions': openAICompletionsImpl,
    'openai-responses': openAIResponsesImpl
  }

  const registry = all.builtinModels({
    credentials: new piai.InMemoryCredentialStore(),
    modelsStore: new piai.InMemoryModelsStore()
  })

  // Alcove owns rotation and storage. Resolve the short-lived bearer on
  // each request, including tool rounds on a long-lived Index process.
  const codex = registry.getProvider('openai-codex')
  if (chatGPTAccess && codex) {
    const { openAICodexResponsesApi } = await imp('api/openai-codex-responses.lazy.js')
    apiByProtocol['openai-codex-responses'] = openAICodexResponsesApi()
    registry.setProvider({
      ...codex,
      auth: {
        apiKey: {
          name: 'ChatGPT',
          resolve: async ({ signal }) => ({
            auth: { apiKey: await chatGPTAccess(signal) },
            source: 'Alcove'
          })
        }
      }
    })
  }

  // ZCode 4.0+ issues short-lived Project Access Tokens instead of static keys.
  // When ZAI_CODING_CN_API_KEY is not set in the environment, resolve the PAT
  // through the Alcove host bridge on each request.
  const zaiCodingCN = registry.getProvider('zai-coding-cn')
  if (zcodeAccess && zaiCodingCN) {
    const envAuth = piai.envApiKeyAuth('Z.ai Coding CN API key', ['ZAI_CODING_CN_API_KEY'])
    registry.setProvider({
      ...zaiCodingCN,
      auth: {
        apiKey: {
          name: 'ZCode',
          resolve: async (args) => {
            const fromEnv = await envAuth.resolve(args)
            if (fromEnv) return fromEnv
            return {
              auth: { apiKey: await zcodeAccess(args.signal) },
              source: 'Alcove'
            }
          }
        }
      }
    })
  }

  // Official DeepSeek route (Anthropic Messages compatible).
  const dsBaseRaw = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/anthropic').replace(/\/+$/, '')
  const dsBase = dsBaseRaw.endsWith('/v1') ? dsBaseRaw.slice(0, -3) : dsBaseRaw
  const dsModels = ['deepseek-v4-flash', 'deepseek-flash', 'deepseek-v4-pro'].map((id) => ({
    ...defaultModelSpec('deepseek-official', id, 'anthropic-messages', dsBase, 1048576),
    thinkingLevelMap: { off: null, minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' }
  }))
  registry.setProvider(piai.createProvider({
    id: 'deepseek-official',
    name: 'DeepSeek',
    baseUrl: dsBase,
    auth: { apiKey: piai.envApiKeyAuth('DeepSeek API key', ['DEEPSEEK_API_KEY']) },
    models: dsModels,
    api: anthropicImpl
  }))

  // Qwen Token Plan (China) route in Alcove credentials.
  if (!registry.getProvider('qwen-token-plan-cn')) {
    const qwenBase = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    registry.setProvider(piai.createProvider({
      id: 'qwen-token-plan-cn',
      name: 'Qwen Token Plan (China)',
      baseUrl: qwenBase,
      auth: { apiKey: piai.envApiKeyAuth('Qwen Token Plan API key', ['QWEN_TOKEN_PLAN_CN_API_KEY']) },
      models: ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus'].map((id) => defaultModelSpec('qwen-token-plan-cn', id, 'openai-completions', qwenBase, 262144)),
      api: openAICompletionsImpl
    }))
  }

  // Custom compatible endpoint route.
  if (process.env.ALCOVE_CUSTOM_BASE_URL && process.env.ALCOVE_CUSTOM_MODEL) {
    const customApi = process.env.ALCOVE_CUSTOM_API || 'openai-completions'
    const impl = apiByProtocol[customApi] || openAICompletionsImpl
    let baseUrl = process.env.ALCOVE_CUSTOM_BASE_URL.replace(/\/+$/, '')
    if (customApi === 'anthropic-messages' && baseUrl.endsWith('/v1')) baseUrl = baseUrl.slice(0, -3)
    const compat = customApi.startsWith('openai-') ? { supportsDeveloperRole: false } : undefined
    registry.setProvider(piai.createProvider({
      id: 'custom',
      name: 'Custom',
      baseUrl,
      auth: { apiKey: keyFileAuth() },
      models: [{ ...defaultModelSpec('custom', process.env.ALCOVE_CUSTOM_MODEL, customApi, baseUrl, 262144, compat), headers: customHeaders() }],
      api: impl
    }))
  }

  let routePatch = {}
  try { routePatch = JSON.parse(process.env.ALCOVE_ROUTE_PATCH || '{}') } catch {}

  function resolveModel (providerId, modelId) {
    const patch = routePatch?.[providerId]
    let model = registry.getModel(providerId, modelId)
    if (!model) {
      const prov = registry.getProvider(providerId)
      if (!prov) throw new Error(`Unknown model provider: ${providerId}`)
      const existing = prov.getModels()[0]
      const api = existing?.api || (providerId === 'anthropic' || providerId === 'deepseek-official' ? 'anthropic-messages' : 'openai-completions')
      const baseUrl = prov.baseUrl || existing?.baseUrl || ''
      model = defaultModelSpec(providerId, modelId, api, baseUrl, 262144, patch?.compat)
      const impl = apiByProtocol[api] || openAICompletionsImpl
      registry.setProvider(piai.createProvider({
        id: providerId,
        name: prov.name || providerId,
        baseUrl,
        auth: prov.auth,
        models: [...prov.getModels(), model],
        api: impl
      }))
      model = registry.getModel(providerId, modelId) || model
    }
    if (patch) {
      const over = patch.modelOverrides?.[modelId]
      const listed = Array.isArray(patch.models) ? patch.models.find((m) => m.id === modelId) : undefined
      const windowOverride = over?.contextWindow || listed?.contextWindow
      if (windowOverride || patch.compat) {
        model = {
          ...model,
          ...(windowOverride ? { contextWindow: windowOverride } : {}),
          ...(patch.compat ? { compat: { ...model.compat, ...patch.compat } } : {})
        }
      }
    }
    return model
  }

  async function streamStep ({ providerId, modelId, reasoningEffort, systemPrompt, messages, tools, sessionId, signal, onDelta, maxTokens, maxRetries = 6 }) {
    const model = resolveModel(providerId, modelId)
    let delay = 2000
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted?.()
      try {
        const stream = registry.streamSimple(model, {
          systemPrompt,
          messages,
          tools: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
        }, {
          // pi-ai turns thinking off only when reasoning is absent: any level,
          // "off" included, enables it, so "off" is left out here.
          ...(reasoningEffort && reasoningEffort !== 'off' ? { reasoning: reasoningEffort } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          sessionId,
          signal
        })
        let finalMessage
        let streamErr
        for await (const ev of stream) {
          if (ev.type === 'text_delta') {
            onDelta?.({ type: 'text-delta', index: ev.contentIndex, text: ev.delta })
          } else if (ev.type === 'thinking_delta') {
            onDelta?.({ type: 'reasoning-delta', index: ev.contentIndex, text: ev.delta })
          } else if (ev.type === 'toolcall_delta') {
            const blk = ev.partial?.content?.[ev.contentIndex]
            onDelta?.({
              type: 'tool-call-delta',
              index: ev.contentIndex,
              id: blk?.id || '',
              name: blk?.name || '',
              argumentsDelta: ev.delta
            })
          } else if (ev.type === 'done') {
            finalMessage = ev.message
          } else if (ev.type === 'error') {
            streamErr = ev.error
          }
        }
        if (streamErr) {
          const msg = streamErr.errorMessage || 'model stream failed'
          const retryable = piai.isRetryableAssistantError ? piai.isRetryableAssistantError(streamErr) : /429|5\d\d|timeout|malformed|network|reset|overloaded/i.test(msg)
          if (retryable && attempt < maxRetries && !signal?.aborted) {
            await sleep(delay, signal)
            delay = Math.min(60_000, delay * 2)
            continue
          }
          throw new Error(msg)
        }
        if (!finalMessage) throw new Error('Empty response from model')
        // Repair DSML leaks before recording or executing tool calls.
        finalMessage.content = finalMessage.content.map((b) => {
          if (b.type !== 'toolCall') return b
          const repaired = repairDsmlArguments(b.arguments)
          return repaired ? { ...b, arguments: repaired } : b
        })
        return { message: finalMessage, model }
      } catch (err) {
        if (signal?.aborted) throw err
        const msg = String(err?.message ?? err)
        const retryable = /429|5\d\d|timeout|ECONNRESET|ETIMEDOUT|malformed|fetch failed/i.test(msg)
        if (retryable && attempt < maxRetries) {
          await sleep(delay, signal)
          delay = Math.min(60_000, delay * 2)
          continue
        }
        throw err
      }
    }
  }

  async function sample ({ providerId, modelId, sessionId, signal, systemPrompt, messages, maxTokens }) {
    if (!Number.isInteger(maxTokens) || maxTokens <= 0 || !Array.isArray(messages)) throw new Error('Invalid sampling messages or maxTokens')
    const model = resolveModel(providerId, modelId)
    const transcript = messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({
      role: m.role,
      content: (Array.isArray(m.content) ? m.content : [m.content]).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => ({ type: 'text', text: b.text })),
      ...(m.role === 'assistant' ? { api: model.api, provider: providerId, model: modelId, stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } : {}),
      timestamp: Date.now()
    }))
    const { message } = await streamStep({
      providerId, modelId, sessionId, signal, systemPrompt, messages: transcript,
      maxTokens, tools: [], reasoningEffort: 'off'
    })
    return {
      role: 'assistant',
      content: { type: 'text', text: message.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') },
      model: model.id,
      stopReason: message.stopReason === 'length' ? 'maxTokens' : 'endTurn'
    }
  }

  return { piai, resolveModel, streamStep, sample }
}

function sleep (ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(t)
      reject(new Error('Aborted'))
    }, { once: true })
  })
}
