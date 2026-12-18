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

// A first-run summary (首次整理) the way a model would write it: the day being
// folded in gets its own section with the topics said that day (TOPIC-… words
// of the transcript), the days of the previous summary follow, one line each.
// `bad` days get a summary without their section (the check must catch it).
function daySummary (systemPrompt, request, bad) {
  const day = /这一段是 (\d{4}-\d{2}-\d{2})/.exec(systemPrompt)?.[1]
  if (!day) return SUMMARY
  const md = day.slice(5)
  const previous = /上一份摘要：\n\n([\s\S]*?)\n\n---\n\n/.exec(request)?.[1] || ''
  const older = []
  let current
  for (const line of previous.split('\n')) {
    const h = /^### (\d{2}-\d{2})/.exec(line)
    if (h) { current = h[1]; older.push({ md: current, line: '' }); continue }
    if (/^##\s/.test(line)) current = undefined
    else if (current && line.startsWith('- ') && !older.at(-1).line) older.at(-1).line = line
  }
  const topics = [...new Set(request.split('需要并进摘要的对话').at(-1).match(/TOPIC-[\w-]+/g) || [])]
  const lines = bad?.includes(day) ? [] : [`### ${md}`, `- 聊了 ${topics.join('、') || '（无）'}`]
  return ['## 在办', '- 无', '## 已定', `- ${md} 定下的事`, '## 经过', ...lines,
    ...older.filter(o => o.md !== md).slice(0, 29).flatMap(o => [`### ${o.md}`, o.line || '- 无']),
    '## 去哪找原文', '- history_search'].join('\n')
}

// realInput is the context as a provider counts it: `usageScale` times the
// bytes/3 estimate, the way screenshots and resent reasoning make real usage
// run 2-3x above Index's estimate.
const realInput = (systemPrompt, messages, scale) => Math.ceil(Buffer.byteLength(systemPrompt + JSON.stringify(messages.map(m =>
  typeof m.content === 'string' ? m.content : m.content.map(b => b.text ?? b.thinking ?? JSON.stringify(b.arguments ?? {}))))) / 3 * scale)

// A step the model could not answer in: reasoning only, cut at the length limit.
const starved = input => ({ message: { role: 'assistant', content: [{ type: 'thinking', thinking: '…' }], stopReason: 'length', usage: { input, output: 1 } } })

// MODEL_SCRIPT steps: {calls?: [name | {name, args, id}], say?, text?, error?, gate?, starve?}.
// A step with `error` fails that request; `gate` holds it until the file exists;
// `starve` answers with reasoning only, cut at the length limit (usage.input
// `input` if given).
// With `usageScale`, main steps report usage.input (realInput) and, once it
// reaches FIXTURE_CONTEXT_WINDOW, starve the way DeepSeek does at its window.
export async function createLlmRegistry () {
  if (process.env.MODEL_SCRIPT) {
    const script = JSON.parse(readFileSync(process.env.MODEL_SCRIPT, 'utf8'))
    // {steps, summaries}: summary requests (no tools, summary prompt) take from
    // their own queue, so a test does not have to predict when compaction runs.
    // summaries "days" writes first-run summaries (daySummary), each after
    // summaryDelayMs; badDays get one without their section; summaryGate
    // holds one day's. Other summary requests (a forget's rewrite) get SUMMARY.
    const steps = Array.isArray(script) ? script : script.steps
    const days = script.summaries === 'days'
    const summaries = Array.isArray(script) || days ? [] : (script.summaries || [])
    return {
      resolveModel,
      async streamStep ({ messages, systemPrompt, tools, providerId, modelId, reasoningEffort, signal, onDelta }) {
        appendFileSync(process.env.MODEL_TRACE, JSON.stringify({ messages, systemPrompt, tools: tools.map(t => t.name), providerId, modelId, reasoningEffort }) + '\n')
        const summary = !tools.length && /滚动摘要|进度摘要/.test(systemPrompt)
        if (summary && days) {
          await delay(script.summaryDelayMs || 0, undefined, { signal })
          // summaryGate {day, file}: that day's summary waits until the file exists.
          const gate = script.summaryGate
          if (gate && systemPrompt.includes(`这一段是 ${gate.day}`)) while (!existsSync(gate.file)) await delay(10, undefined, { signal })
          const text = daySummary(systemPrompt, messages[0].content[0].text, script.badDays)
          return { message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', usage: { input: 100, output: 50 } } }
        }
        const step = summary ? (summaries.shift() ?? { text: SUMMARY }) : steps.shift()
        if (!step) throw new Error('Unexpected model request')
        while (step.gate && !existsSync(step.gate)) await delay(10, undefined, { signal })
        if (step.error) throw new Error(step.error)
        const input = script.usageScale ? realInput(systemPrompt, messages, script.usageScale) : 0
        if (step.starve || (input && input >= resolveModel().contextWindow)) return starved(step.input ?? input)
        // `say` is text the step shows beside its calls (a progress note).
        const content = step.calls?.map(c => typeof c === 'string'
          ? { type: 'toolCall', id: 'call-' + c, name: c, arguments: { value: 'fixture' } }
          : { type: 'toolCall', id: c.id || 'call-' + c.name, name: c.name, arguments: c.args ?? {} }) ||
          [{ type: 'text', text: step.text ?? 'done' }]
        if (step.say && step.calls) content.unshift({ type: 'text', text: step.say })
        if (step.text) onDelta?.({ type: 'text-delta', index: 0, text: step.text })
        return { message: { role: 'assistant', content, stopReason: step.calls ? 'toolUse' : 'stop', ...(input ? { usage: { input, output: 10 } } : {}) } }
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
