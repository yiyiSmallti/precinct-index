import { appendFileSync, readFileSync, existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { registerHooks } from 'node:module'

// Replace the model boundary in the child; the CLI, RPC, tools and event log are real.
const model = new URL('../lib/llm.js', import.meta.url).href
registerHooks({
  resolve (specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context)
    return resolved.url === model ? { url: import.meta.url, shortCircuit: true } : resolved
  }
})

export async function createLlmRegistry () {
  if (process.env.MODEL_SCRIPT) {
    const steps = JSON.parse(readFileSync(process.env.MODEL_SCRIPT, 'utf8'))
    return {
      resolveModel: () => ({ contextWindow: 262144 }),
      async streamStep ({ messages, systemPrompt, tools, providerId, modelId, reasoningEffort, signal }) {
        appendFileSync(process.env.MODEL_TRACE, JSON.stringify({ messages, systemPrompt, tools: tools.map(t => t.name), providerId, modelId, reasoningEffort }) + '\n')
        const step = steps.shift()
        if (!step) throw new Error('Unexpected model request')
        while (step.gate && !existsSync(step.gate)) await delay(10, undefined, { signal })
        const content = step.calls?.map(name => ({ type: 'toolCall', id: 'call-' + name, name, arguments: { value: 'fixture' } })) || [{ type: 'text', text: 'done' }]
        return { message: { role: 'assistant', content, stopReason: step.calls ? 'toolUse' : 'stop' } }
      }
    }
  }
  return {
    async streamStep ({ messages, onDelta }) {
      const transcript = messages.slice(0, -1) // Index appends a per-step system reminder.
      const parts = transcript.length === 1
        ? ['fixture ', 'reply']
        : [transcript.map(message => message.content[0].text).join(' | ')]
      for (const text of parts) onDelta({ type: 'text-delta', index: 0, text })
      return { message: { role: 'assistant', content: [{ type: 'text', text: parts.join('') }], stopReason: 'stop' } }
    }
  }
}
