import assert from 'node:assert/strict'
import test from 'node:test'
import { createLlmRegistry } from '../lib/llm.js'

test('ZCode PAT resolves via host bridge when ZAI_CODING_CN_API_KEY is unset', async (t) => {
  const originalKey = process.env.ZAI_CODING_CN_API_KEY
  delete process.env.ZAI_CODING_CN_API_KEY
  t.after(() => {
    if (originalKey === undefined) delete process.env.ZAI_CODING_CN_API_KEY
    else process.env.ZAI_CODING_CN_API_KEY = originalKey
  })
  const zcodeAccess = t.mock.fn(async () => { throw new Error('ZCode connection removed') })
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network request') })
  const llm = await createLlmRegistry(undefined, zcodeAccess)
  await assert.rejects(llm.streamStep({
    providerId: 'zai-coding-cn', modelId: 'glm-5.3', messages: [], tools: [], maxRetries: 0
  }), /ZCode connection removed/)
  assert.equal(zcodeAccess.mock.callCount(), 1)
  assert.equal(fetch.mock.callCount(), 0)
})
