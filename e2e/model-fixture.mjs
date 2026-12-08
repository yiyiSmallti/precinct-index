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

// FIXTURE_CONTEXT_WINDOW gives compaction tests a small window.
const resolveModel = () => ({ contextWindow: Number(process.env.FIXTURE_CONTEXT_WINDOW) || 262144 })

const SUMMARY = '## 在办\n- 无\n## 已定\n- 无\n## 经过\n### 12-07\n- fixture summary\n## 去哪找原文\n- history_search'

// MODEL_SCRIPT steps: {calls?: [name | {name, args, id}], text?, error?, gate?}.
// A step with `error` fails that request; `gate` holds it until the file exists.
export async function createLlmRegistry () {
  if (process.env.MODEL_SCRIPT) {
    const script = JSON.parse(readFileSync(process.env.MODEL_SCRIPT, 'utf8'))
    // {steps, summaries}: summary requests (no tools, summary prompt) take from
    // their own queue, so a test does not have to predict when compaction runs.
    const steps = Array.isArray(script) ? script : script.steps
    const summaries = Array.isArray(script) ? [] : (script.summaries || [])
    return {
      resolveModel,
      async streamStep ({ messages, systemPrompt, tools, providerId, modelId, reasoningEffort, signal, onDelta }) {
        appendFileSync(process.env.MODEL_TRACE, JSON.stringify({ messages, systemPrompt, tools: tools.map(t => t.name), providerId, modelId, reasoningEffort }) + '\n')
        const summary = !tools.length && /滚动摘要|进度摘要/.test(systemPrompt)
        const step = summary ? (summaries.shift() ?? { text: SUMMARY }) : steps.shift()
        if (!step) throw new Error('Unexpected model request')
        while (step.gate && !existsSync(step.gate)) await delay(10, undefined, { signal })
        if (step.error) throw new Error(step.error)
        const content = step.calls?.map(c => typeof c === 'string'
          ? { type: 'toolCall', id: 'call-' + c, name: c, arguments: { value: 'fixture' } }
          : { type: 'toolCall', id: c.id || 'call-' + c.name, name: c.name, arguments: c.args ?? {} }) ||
          [{ type: 'text', text: step.text ?? 'done' }]
        if (step.text) onDelta?.({ type: 'text-delta', index: 0, text: step.text })
        return { message: { role: 'assistant', content, stopReason: step.calls ? 'toolUse' : 'stop' } }
      }
    }
  }
  return {
    resolveModel,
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
