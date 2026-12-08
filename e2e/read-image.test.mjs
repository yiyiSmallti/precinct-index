// node e2e/read-image.test.mjs — real Index + fake model: `read` shows the model an image (ADR 0010 I3,
// attachments in the main Session's conversation), and refuses one too large to send.
//
// Ways this could pass while broken: the tool returns only a placeholder text (the PNG's bytes must reach
// the model's request), or it reads any size (a file over the cap must come back as an error, not an image).
import fs from 'node:fs'
import path from 'node:path'
import { suite, modelServer, runtime, answer, call, toolResults, textOf } from './helpers.mjs'

const s = suite('read-image')
let rt, model
let failure
try {
  // A 1×1 PNG.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const big = Buffer.alloc((5 << 20) + 1)
  let step = 0
  model = await modelServer((body, res) => {
    step++
    if (step === 1) call(res, 'read', { path: 'shot.png' }, 'read-png')
    else if (step === 2) call(res, 'read', { path: 'big.png' }, 'read-big')
    else answer(res, 'seen')
  })
  rt = await runtime(s, model)
  fs.writeFileSync(path.join(rt.work, 'shot.png'), png)
  fs.writeFileSync(path.join(rt.work, 'big.png'), big)
  await rt.prompt('image', 'look at the screenshot')
  await rt.wait('image')
  const second = JSON.stringify(model.requests[1] ?? {})
  s.check('the PNG read with read reaches the model as image data', second.includes(png.toString('base64')))
  s.check('the tool result names the image and its size', toolResults(model.requests[1] ?? { messages: [] }).some((m) => textOf(m.content).includes('[image shot.png, ' + png.length + ' bytes]')))
  const third = model.requests[2] ?? { messages: [] }
  const refused = toolResults(third).map((m) => textOf(m.content)).join('\n')
  s.check('an image over 5 MiB is refused, not sent', /at most \d+ can be read/.test(refused) && !JSON.stringify(third).includes(big.subarray(0, 64).toString('base64')))
} catch (err) {
  failure = err
} finally {
  await rt?.close()
  await model?.close()
  s.finish(failure)
}
