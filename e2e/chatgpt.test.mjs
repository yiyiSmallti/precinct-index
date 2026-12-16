import assert from 'node:assert/strict'
import test from 'node:test'
import { createLlmRegistry } from '../lib/llm.js'

test('ChatGPT requests use the host account even with an OpenAI API key configured', async (t) => {
  const originalKey = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'unrelated-test-key'
  t.after(() => {
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = originalKey
  })
  const access = t.mock.fn(async () => { throw new Error('ChatGPT connection removed') })
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network request') })
  const llm = await createLlmRegistry(access)
  for (const modelId of ['gpt-6.2-sol', 'new-chat-model']) {
    assert.equal(llm.resolveModel('openai-codex', modelId).api, 'openai-codex-responses')
    await assert.rejects(llm.streamStep({
      providerId: 'openai-codex', modelId, messages: [], tools: [], maxRetries: 0
    }), /ChatGPT connection removed/)
  }
  assert.equal(access.mock.callCount(), 2)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(llm.resolveModel('openai', 'gpt-6.2-sol').provider, 'openai')
})
