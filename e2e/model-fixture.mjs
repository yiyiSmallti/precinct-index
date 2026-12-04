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
