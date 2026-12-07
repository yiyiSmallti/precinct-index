// node e2e/web.test.mjs — real Index tools against local fake providers.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'
import { suite, modelServer, runtime, host, answer, call, toolResults, textOf, event, until } from './helpers.mjs'

const s = suite('web')
const key = 'fake-search-secret-jxigwopy'
const PAGE = '<h1>Fake page</h1><script>SCRIPT_TEXT</script><div hidden>HIDDEN_TEXT</div><p style="display: none">NONE_TEXT</p><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'
// Fake pages are on 127.0.0.1; this lets loopback (only) through for the fetches that need it.
const loopback = { INDEX_E2E_FETCH_LOOPBACK: '1' }
const envCommand = 'if [ "${ALCOVE_WEB_SEARCH_KEY+x}" = x ]; then printf KEY_PRESENT; else printf KEY_ABSENT; fi'
let rt, model, bridge, provider
let failure
try {
  const requests = []
  let mode = 'ok'
  let modelMode = 'ok'
  let siblingHeld = false
  let siblingClosed = false
  let waiting = false
  let cancelled = false
  provider = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ path: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null })
    if (req.url === '/page') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE); return }
    if (req.url === '/deep') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<div>'.repeat(600) + 'deep text'); return }
    if (req.url === '/stray-close') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<div></span>'.repeat(600) + 'deep text'); return }
    if (req.url === '/stray-flood') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<div></span>'.repeat(80000)); return }
    if (req.url === '/list') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<ul>' + '<li>item'.repeat(600) + '</ul>'); return }
    if (req.url === '/quoted-close') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<div data-x="</div>">'.repeat(600) + 'deep text'); return }
    if (req.url === '/self-closing') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<div/>'.repeat(600) + 'deep text'); return }
    if (req.url === '/redirect') { res.writeHead(302, { location: '/page' }); res.end(); return }
    if (req.url === '/to-metadata') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }); res.end(); return }
    // Gzip headers and half a body, then the connection drops.
    if (req.url === '/gzip-cut') { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }); res.write(zlib.gzipSync(PAGE.repeat(50)).subarray(0, 40), () => res.destroy()); return }
    if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); res.end(); return }
    // Models that search (Alcove's 用模型搜索): Anthropic Messages and OpenAI Responses.
    if (req.url === '/v1/messages' || req.url === '/v1/responses') {
      const body = JSON.parse(raw)
      const query = req.url === '/v1/messages' ? body.messages[0].content.replace('Perform a web search for the query: ', '') : /Search the web for: (.*)/.exec(body.input)?.[1]
      if (modelMode === 'fail-one') {
        // beta is held open; alpha fails once beta is in, so beta is the sibling left running.
        if (query === 'beta') { siblingHeld = true; res.on('close', () => { siblingClosed = true }); return }
        try { await until(() => siblingHeld, 'sibling model request') } catch {}
        res.writeHead(429); res.end(`busy ${key}`); return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      if (modelMode === 'no-search') {
        res.end(JSON.stringify(req.url === '/v1/messages'
          ? { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'From memory only.' }] }
          : { object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'From memory only.', annotations: [] }] }] }))
        return
      }
      // flood: eight searched pages per query, more than the source limit holds.
      const found = modelMode === 'flood'
        ? Array.from({ length: 8 }, (_, i) => ({ url: `https://example.test/found-${query}-${i}`, title: `Found ${query} ${i}` }))
        : [{ url: 'https://example.test/shared', title: 'Shared' }, { url: `https://example.test/found-${query}`, title: `Found ${query}` }]
      // Like OpenAI's: a web_search_call lists its sources only when include asks for them.
      const listSources = Array.isArray(body.include) && body.include.includes('web_search_call.action.sources')
      res.end(JSON.stringify(req.url === '/v1/messages'
        ? {
            type: 'message',
            role: 'assistant',
            content: [
              { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query } },
              { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: found.map((f) => ({ type: 'web_search_result', url: f.url, title: f.title, encrypted_content: 'x'.repeat(2000), page_age: '2026-11-01' })) },
              { type: 'text', text: `Messages answer for ${query}.`, citations: [{ type: 'web_search_result_location', url: `https://example.test/cited-${query}`, title: `Cited ${query}`, cited_text: 'cited text', encrypted_index: 'x' }] }
            ]
          }
        : {
            object: 'response',
            status: 'completed',
            output: [
              { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query, ...(listSources ? { sources: found.map((f) => ({ type: 'url', url: f.url })) } : {}) } },
              { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Responses answer for ${query}.`, annotations: [{ type: 'url_citation', url: `https://example.test/cited-${query}`, title: `Cited ${query}`, start_index: 0, end_index: 9 }] }] }
            ]
          }))
      return
    }
    if (mode === 'wait') {
      waiting = true
      res.on('close', () => { cancelled = true })
      return
    }
    if (mode === 'error') { res.writeHead(401); res.end(`refused ${key}`); return }
    if (mode === 'invalid') { res.end(`not JSON ${key}`); return }
    const query = JSON.parse(raw).query
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      answer: 'Tavily summary',
      results: [
        { url: 'https://example.test/shared', title: 'Shared', highlights: ['first', 'second'], content: 'Tavily snippet', publishedDate: '2026-01-01', published_date: '2026-02-01' },
        { url: `https://example.test/${query}`, title: query, text: 'x'.repeat(600), content: 'y'.repeat(600) },
        { url: 'https://example.test/shared', title: 'duplicate' }
      ]
    }))
  })
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${provider.address().port}`
  bridge = await host(s, () => 'allowed-once')

  for (const configured of [false, true]) {
    let names = []
    let absent = false
    model = await modelServer((body, res) => {
      names = body.tools.map((t) => t.function.name)
      if (!toolResults(body).length) call(res, 'bash', { command: envCommand, sandbox_permissions: 'danger-full-access', justification: 'Check fake search key removal in a child process' })
      else { absent = textOf(toolResults(body).at(-1).content) === 'KEY_ABSENT'; answer(res, 'done') }
    })
    rt = await runtime(s, model, { ...bridge.env, ...(configured ? { ALCOVE_WEB_SEARCH: JSON.stringify({ provider: 'alcove-exa', baseURL: base }) } : { ALCOVE_WEB_SEARCH_KEY: key }) })
    await rt.prompt('absent', 'inspect tools')
    await rt.wait('absent')
    s.check(configured ? 'missing key exposes neither web_search nor web_fetch' : 'unset search env exposes neither web_search nor web_fetch', !names.includes('web_search') && !names.includes('web_fetch'))
    s.check(configured ? 'missing key stays absent in shell child' : 'orphan search key is deleted before shell child starts', absent)
    await rt.close()
    await model.close()
  }

  for (const name of ['alcove-exa', 'alcove-tavily']) {
    requests.length = 0
    let advertised = false
    let result, page, childEnv
    model = await modelServer((body, res) => {
      advertised = ['web_search', 'web_fetch'].every((name) => body.tools.some((t) => t.function.name === name))
      const results = toolResults(body)
      if (results.length === 0) call(res, 'web_search', { queries: ['alpha', 'beta'] }, 'search')
      else if (results.length === 1) { result = JSON.parse(textOf(results[0].content)); call(res, 'web_fetch', { url: base + '/page' }, 'fetch') }
      else if (results.length === 2) { page = JSON.parse(textOf(results[1].content)); call(res, 'bash', { command: envCommand, sandbox_permissions: 'danger-full-access', justification: 'Check fake search key removal in a child process' }, 'env-check') }
      else { childEnv = textOf(results[2].content); answer(res, 'web checks complete') }
    })
    rt = await runtime(s, model, { ...bridge.env, ...loopback, ALCOVE_WEB_SEARCH: JSON.stringify({ provider: name, baseURL: base + '/' }), ALCOVE_WEB_SEARCH_KEY: key })
    await rt.prompt(name, 'exercise web tools')
    await rt.wait(name)
    s.check(`${name}: configured tools are present`, advertised)
    const searches = requests.filter((r) => r.path === '/search')
    const exa = name === 'alcove-exa'
    s.check(`${name}: bridge request path, auth and JSON shape`, searches.length === 2 && searches.every((r, i) => r.body.query === ['alpha', 'beta'][i] && (exa ? r.headers['x-api-key'] === key && r.body.numResults === 8 && r.body.contents.highlights.numSentences === 3 && !r.headers.authorization : r.headers.authorization === `Bearer ${key}` && r.body.max_results === 8 && !r.headers['x-api-key'])))
    s.check(`${name}: results are mapped, bounded and deduplicated`, result?.sources.length === 3 && result.sources[0].snippet === (exa ? 'first … second' : 'Tavily snippet') && result.sources[0].publishedAt === (exa ? '2026-01-01' : '2026-02-01') && result.sources[1].snippet.length === 500 && result.truncated === false && (exa || result.content.includes('Tavily summary')))
    const fetch = requests.find((r) => r.path === '/page')
    s.check(`${name}: web_fetch reads page without search credentials`, page?.statusCode === 200 && page.body.content.includes('Fake page') && !fetch?.headers.authorization && !fetch?.headers['x-api-key'])
    s.check(`${name}: HTML comes back as Markdown without hidden or script text`, page?.body.kind === 'markdown' && page.body.content.includes('# Fake page') && /\| a +\| b +\|/.test(page.body.content) && !/SCRIPT_TEXT|HIDDEN_TEXT|NONE_TEXT/.test(page.body.content))
    s.check(`${name}: search key is absent from child env and events`, childEnv === 'KEY_ABSENT' && !JSON.stringify(rt.frames).includes(key) && !rt.stderr.includes(key))
    await rt.close()
    await model.close()
  }

  for (const [name, route] of [['deepseek-official', '/v1/messages'], ['alcove-model-responses', '/v1/responses']]) {
    requests.length = 0
    let advertised = false
    let result, childEnv
    model = await modelServer((body, res) => {
      advertised = ['web_search', 'web_fetch'].every((name) => body.tools.some((t) => t.function.name === name))
      const results = toolResults(body)
      if (results.length === 0) call(res, 'web_search', { queries: ['alpha', 'beta'] }, 'search')
      else if (results.length === 1) { result = JSON.parse(textOf(results[0].content)); call(res, 'bash', { command: envCommand, sandbox_permissions: 'danger-full-access', justification: 'Check fake search key removal in a child process' }, 'env-check') }
      else { childEnv = textOf(results[1].content); answer(res, 'model search complete') }
    })
    rt = await runtime(s, model, { ...bridge.env, ALCOVE_WEB_SEARCH: JSON.stringify({ provider: name, baseURL: base + '/v1', model: 'search-model' }), ALCOVE_WEB_SEARCH_KEY: key })
    await rt.prompt(name, 'search with a model')
    await rt.wait(name)
    s.check(`${name}: model search offers web_search and web_fetch`, advertised)
    const asked = requests.filter((r) => r.path === route)
    const messages = route === '/v1/messages'
    s.check(`${name}: one model call per query, with the key, the model and its web_search tool`, asked.length === 2 && asked.every((r) => r.body.model === 'search-model' && (messages
      ? r.headers['x-api-key'] === key && r.headers['anthropic-version'] && r.body.tools[0].type === 'web_search_20250305'
      : r.headers.authorization === `Bearer ${key}` && !r.headers['x-api-key'] && r.body.tools[0].type === 'web_search' && r.body.include?.includes('web_search_call.action.sources'))))
    const label = messages ? 'Messages' : 'Responses'
    s.check(`${name}: the model's answers come back as content, one section per query`, result?.content?.includes(`## alpha\n\n${label} answer for alpha.`) && result.content.includes(`## beta\n\n${label} answer for beta.`))
    const urls = result?.sources?.map((x) => x.url) ?? []
    s.check(`${name}: cited pages come first, then searched ones, deduplicated and bounded`, urls[0] === 'https://example.test/cited-alpha' && urls[1] === 'https://example.test/cited-beta' && urls.includes('https://example.test/found-beta') && urls.filter((u) => u === 'https://example.test/shared').length === 1 && urls.length === 5 && result.truncated === false)
    s.check(`${name}: search key is absent from child env and events`, childEnv === 'KEY_ABSENT' && !JSON.stringify(rt.frames).includes(key) && !rt.stderr.includes(key))
    await rt.close()
    await model.close()

    modelMode = 'no-search'
    let toolError
    model = await modelServer((body, res) => {
      if (!toolResults(body).length) call(res, 'web_search', { queries: ['alpha'] })
      else { toolError = textOf(toolResults(body).at(-1).content); answer(res, 'error received') }
    })
    rt = await runtime(s, model, { ALCOVE_WEB_SEARCH: JSON.stringify({ provider: name, baseURL: base + '/v1', model: 'search-model' }), ALCOVE_WEB_SEARCH_KEY: key })
    await rt.prompt(`${name}-no-search`, 'search with a model that cannot')
    await rt.wait(`${name}-no-search`)
    s.check(`${name}: a reply without a search is a tool error, not results`, toolError?.includes('answered without searching') && rt.frames.some((m) => event(m, 'tool/result') && m.params.event.data.message.isError))
    await rt.close()
    await model.close()

    // One web_search of alpha and beta through a fresh runtime; what the tool returned.
    const searchBoth = async (label) => {
      let out
      model = await modelServer((body, res) => {
        if (!toolResults(body).length) call(res, 'web_search', { queries: ['alpha', 'beta'] })
        else { out = textOf(toolResults(body).at(-1).content); answer(res, 'searched') }
      })
      rt = await runtime(s, model, { ALCOVE_WEB_SEARCH: JSON.stringify({ provider: name, baseURL: base + '/v1', model: 'search-model' }), ALCOVE_WEB_SEARCH_KEY: key })
      await rt.prompt(label, 'search alpha and beta with a model')
      await rt.wait(label)
      return out
    }

    modelMode = 'flood'
    let flooded
    try { flooded = JSON.parse(await searchBoth(`${name}-flood`)) } catch {}
    const floodUrls = flooded?.sources?.map((x) => x.url) ?? []
    s.check(`${name}: every query's cited page outranks searched pages under the source limit`, floodUrls[0] === 'https://example.test/cited-alpha' && floodUrls[1] === 'https://example.test/cited-beta' && floodUrls.length === 8 && flooded.truncated === true)
    await rt.close()
    await model.close()

    modelMode = 'fail-one'
    siblingHeld = false
    siblingClosed = false
    const failed = await searchBoth(`${name}-fail-one`)
    let closed = true
    try { await until(() => siblingClosed, 'sibling model request closes') } catch { closed = false }
    s.check(`${name}: one query failing ends the other model call too`, failed?.includes('HTTP 429') && !failed.includes(key) && closed)
    modelMode = 'ok'
    await rt.close()
    await model.close()
  }
  let noModel
  try { await runtime(s, model, { ALCOVE_WEB_SEARCH: JSON.stringify({ provider: 'alcove-model-responses', baseURL: base + '/v1' }), ALCOVE_WEB_SEARCH_KEY: key }) } catch (err) { noModel = err.message }
  s.check('model search without a model is rejected through initialize', noModel?.includes('needs a model') && !noModel.includes(key))

  for (const nextMode of ['error', 'invalid']) {
    mode = nextMode
    let toolError
    model = await modelServer((body, res) => {
      if (!toolResults(body).length) call(res, 'web_search', { queries: ['failure'] })
      else { toolError = textOf(toolResults(body).at(-1).content); answer(res, 'error received') }
    })
    rt = await runtime(s, model, { ALCOVE_WEB_SEARCH: JSON.stringify({ provider: 'alcove-tavily', baseURL: base }), ALCOVE_WEB_SEARCH_KEY: key })
    await rt.prompt(nextMode, 'search failure')
    await rt.wait(nextMode)
    s.check(`${nextMode}: provider failure is a tool error without echoed key`, toolError?.includes(nextMode === 'error' ? 'HTTP 401' : 'invalid JSON') && rt.frames.some((m) => event(m, 'tool/result') && m.params.event.data.message.isError) && !JSON.stringify(rt.frames).includes(key) && !rt.stderr.includes(key))
    await rt.close()
    await model.close()
  }

  mode = 'ok'
  // One session per case: each tool call's result tells which URL it came from.
  async function fetchCase (label, url, env) {
    let result
    model = await modelServer((body, res) => {
      if (!toolResults(body).length) call(res, 'web_fetch', { url })
      else { result = textOf(toolResults(body).at(-1).content); answer(res, 'done') }
    })
    rt = await runtime(s, model, { ...env, ALCOVE_WEB_SEARCH: JSON.stringify({ provider: 'alcove-exa', baseURL: base }), ALCOVE_WEB_SEARCH_KEY: key })
    await rt.prompt(label, 'fetch')
    await rt.wait(label)
    const isError = rt.frames.some((m) => event(m, 'tool/result') && m.params.event.data.message.isError)
    await rt.close()
    await model.close()
    return { result, isError }
  }
  const pageCount = () => requests.filter((r) => r.path === '/page').length
  const port = provider.address().port
  for (const [label, url] of [['loopback-ip', base + '/page'], ['localhost', `http://localhost:${port}/page`], ['mapped-v6', `http://[::ffff:127.0.0.1]:${port}/page`], ['private', 'http://10.0.0.1/'], ['metadata', 'http://169.254.169.254/latest/meta-data']]) {
    const before = pageCount()
    const got = await fetchCase(label, url, {})
    s.check(`web_fetch refuses non-public address (${label})`, got.isError && got.result?.includes('public internet') && pageCount() === before)
  }
  let got = await fetchCase('redirect', base + '/redirect', loopback)
  s.check('web_fetch follows a redirect after checking the new address', !got.isError && JSON.parse(got.result).body.content.includes('# Fake page'))
  got = await fetchCase('to-metadata', base + '/to-metadata', loopback)
  s.check('web_fetch refuses a redirect into a non-public address', got.isError && got.result?.includes('public internet'))
  got = await fetchCase('loop', base + '/loop', loopback)
  s.check('web_fetch stops a redirect loop', got.isError && got.result?.includes('redirects'))
  got = await fetchCase('deep', base + '/deep', loopback)
  s.check('deeply nested HTML comes back unconverted', !got.isError && JSON.parse(got.result).body.kind === 'html')
  got = await fetchCase('self-closing', base + '/self-closing', loopback)
  s.check('self-closing non-void tags count toward the depth guard', !got.isError && JSON.parse(got.result).body.kind === 'html')
  got = await fetchCase('quoted-close', base + '/quoted-close', loopback)
  s.check('a closing tag inside a quoted attribute does not hide nesting', !got.isError && JSON.parse(got.result).body.kind === 'html')
  got = await fetchCase('stray-close', base + '/stray-close', loopback)
  s.check('closing tags with no open element do not hide nesting', !got.isError && JSON.parse(got.result).body.kind === 'html')
  let started = Date.now()
  got = await fetchCase('stray-flood', base + '/stray-flood', loopback)
  s.check('80000 unmatched end tags are rejected by the depth guard in under 2 s', !got.isError && JSON.parse(got.result).body.kind === 'html' && Date.now() - started < 2000)
  got = await fetchCase('list', base + '/list', loopback)
  s.check('600 unclosed <li> still convert to Markdown', !got.isError && JSON.parse(got.result).body.kind === 'markdown')
  got = await fetchCase('gzip-cut', base + '/gzip-cut', loopback)
  s.check('a gzip response cut short fails the fetch instead of hanging', got.isError)

  // A fake HTTP proxy: the hostname goes to it unresolved, as with a TUN proxy's mixed port.
  const proxied = []
  const proxyServer = http.createServer((req, res) => {
    proxied.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(PAGE)
  })
  proxyServer.on('connect', (req, socket) => { proxied.push(`CONNECT ${req.url}`); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') })
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
  const proxyEnv = { HTTP_PROXY: `http://127.0.0.1:${proxyServer.address().port}`, HTTPS_PROXY: `http://127.0.0.1:${proxyServer.address().port}` }
  try {
    got = await fetchCase('proxy-http', 'http://pages.invalid/doc', proxyEnv)
    s.check('web_fetch sends a hostname to HTTP_PROXY without resolving it', !got.isError && JSON.parse(got.result).body.content.includes('# Fake page') && proxied.includes('GET http://pages.invalid/doc'))
    got = await fetchCase('proxy-https', 'https://pages.invalid/doc', proxyEnv)
    s.check('web_fetch tunnels HTTPS by hostname through HTTPS_PROXY', got.isError && got.result?.includes('HTTP 502') && proxied.includes('CONNECT pages.invalid:443'))
    const before = proxied.length
    got = await fetchCase('proxy-literal', 'http://10.0.0.1/', proxyEnv)
    s.check('a private literal address is refused before reaching the proxy', got.isError && got.result?.includes('public internet') && proxied.length === before)
    got = await fetchCase('no-proxy', 'http://pages.invalid/doc', { ...proxyEnv, NO_PROXY: '.invalid' })
    s.check('NO_PROXY hosts go direct and are checked locally', got.isError && proxied.length === before)
  } finally {
    proxyServer.closeAllConnections()
    await new Promise((resolve) => proxyServer.close(resolve))
  }

  // The same proxy on an IPv6 literal: request options need the address without brackets.
  const v6Proxy = http.createServer((req, res) => { proxied.push(`v6 ${req.method} ${req.url}`); res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE) })
  await new Promise((resolve) => v6Proxy.listen(0, '::1', resolve))
  try {
    got = await fetchCase('proxy-v6', 'http://pages.invalid/v6', { HTTP_PROXY: `http://[::1]:${v6Proxy.address().port}` })
    s.check('an IPv6 literal HTTP_PROXY is reached', !got.isError && proxied.includes('v6 GET http://pages.invalid/v6'))
  } finally {
    v6Proxy.closeAllConnections()
    await new Promise((resolve) => v6Proxy.close(resolve))
  }

  // HTTPS to an IP literal through a CONNECT proxy: the certificate names only IP:127.0.0.1,
  // so verification must check that IP (not localhost) while sending no IP as SNI.
  const tlsDir = path.join(s.temp, 'tls')
  fs.mkdirSync(tlsDir)
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=e2e-ip-only', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', path.join(tlsDir, 'key.pem'), '-out', path.join(tlsDir, 'cert.pem')], { stdio: 'ignore' })
  const ipSite = https.createServer({ key: fs.readFileSync(path.join(tlsDir, 'key.pem')), cert: fs.readFileSync(path.join(tlsDir, 'cert.pem')) }, (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE) })
  await new Promise((resolve) => ipSite.listen(0, '127.0.0.1', resolve))
  const pipeProxy = http.createServer()
  const tunnels = []
  const piped = []
  pipeProxy.on('connect', (req, socket) => {
    tunnels.push(req.url)
    piped.push(socket)
    const [h, p] = req.url.split(':')
    const upstream = net.connect(Number(p), h)
    piped.push(upstream)
    upstream.on('connect', () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.pipe(socket); socket.pipe(upstream) })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  await new Promise((resolve) => pipeProxy.listen(0, '127.0.0.1', resolve))
  try {
    got = await fetchCase('https-ip', `https://127.0.0.1:${ipSite.address().port}/`, { ...loopback, HTTPS_PROXY: `http://127.0.0.1:${pipeProxy.address().port}`, NODE_EXTRA_CA_CERTS: path.join(tlsDir, 'cert.pem') })
    s.check('HTTPS to an IP literal via a proxy verifies the certificate against that IP', !got.isError && JSON.parse(got.result).body.content.includes('# Fake page') && tunnels.includes(`127.0.0.1:${ipSite.address().port}`))
  } finally {
    // CONNECT sockets are not ones closeAllConnections knows about.
    for (const socket of piped) socket.destroy()
    pipeProxy.closeAllConnections(); ipSite.closeAllConnections()
    await Promise.all([new Promise((resolve) => pipeProxy.close(resolve)), new Promise((resolve) => ipSite.close(resolve))])
  }

  // A proxy that accepts CONNECT and then never says anything: cancelling must still end the TLS handshake.
  let stalled = null
  let stallSocket
  const stallProxy = http.createServer()
  // Read the socket so the client's FIN arrives as 'end' (the server keeps CONNECT sockets half-open).
  stallProxy.on('connect', (req, socket) => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); stalled = stallSocket = socket; socket.resume(); socket.on('end', () => { stalled = 'closed' }) })
  await new Promise((resolve) => stallProxy.listen(0, '127.0.0.1', resolve))
  try {
    model = await modelServer((body, res) => toolResults(body).length ? answer(res, 'done') : call(res, 'web_fetch', { url: 'https://pages.invalid/doc' }))
    rt = await runtime(s, model, { ...bridge.env, HTTPS_PROXY: `http://127.0.0.1:${stallProxy.address().port}`, ALCOVE_WEB_SEARCH: JSON.stringify({ provider: 'alcove-exa', baseURL: base }), ALCOVE_WEB_SEARCH_KEY: key })
    await rt.prompt('cancel-tls', 'fetch through a stalled tunnel')
    await until(() => stalled, 'CONNECT to the stalled proxy')
    await bridge.cancel('cancel-tls')
    await rt.wait('cancel-tls')
    await until(() => stalled === 'closed', 'tunnel socket closes')
    s.check('session cancel ends a stalled proxy TLS handshake', rt.frames.some((m) => event(m, 'turn/end', 'cancel-tls') && m.params.event.data.reason.kind === 'aborted'))
    await rt.close()
    await model.close()
  } finally {
    // A CONNECT socket is not one closeAllConnections knows about, and it stays half-open.
    stallSocket?.destroy()
    stallProxy.closeAllConnections()
    await new Promise((resolve) => stallProxy.close(resolve))
  }

  model = await modelServer((body, res) => answer(res, 'ok'))
  let socksErr
  try { rt = await runtime(s, model, { ALL_PROXY: 'socks5://127.0.0.1:1080' }) } catch (err) { socksErr = err }
  s.check('an unusable proxy does not stop Index when web tools are off', !socksErr)
  await rt?.close()
  await model.close()

  mode = 'wait'
  model = await modelServer((body, res) => call(res, 'web_search', { queries: ['hang'] }))
  rt = await runtime(s, model, { ...bridge.env, ALCOVE_WEB_SEARCH: JSON.stringify({ provider: 'alcove-exa', baseURL: base }), ALCOVE_WEB_SEARCH_KEY: key })
  await rt.prompt('cancel-search', 'search until cancelled')
  await until(() => waiting, 'provider request')
  await bridge.cancel('cancel-search')
  await rt.wait('cancel-search')
  await until(() => cancelled, 'provider connection closes')
  s.check('session cancel aborts provider HTTP and settles wait', rt.frames.some((m) => event(m, 'turn/end', 'cancel-search') && m.params.event.data.reason.kind === 'aborted') && model.requests.length === 1)
  await rt.close()
  let unsupported
  try { await runtime(s, model, { ALCOVE_WEB_SEARCH: '{"provider":"unknown"}', ALCOVE_WEB_SEARCH_KEY: key }) } catch (err) { unsupported = err.message }
  s.check('unsupported search provider is rejected through initialize', unsupported?.includes('Unsupported ALCOVE_WEB_SEARCH provider') && !unsupported.includes(key))
} catch (err) { failure = err } finally {
  await rt?.close()
  await model?.close()
  await bridge?.close()
  if (provider) { provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve)) }
  s.finish(failure)
}
