// Deterministic OpenAI-compatible mock (Chat Completions, SSE streaming) for DSH verification.
//
// A *script* decides each reply. It is a function `(req) => Reply | Promise<Reply>` where
//   req = { index, body, messages, system, tools, lastUser, lastMessage, toolResults, purpose }
//   Reply = { text?: string, toolCalls?: [{ name, arguments: object|string, id? }], delayMs?, finish? }
// Every request body is appended to `logFile` (JSONL) so tests can assert on what the model saw.
//
// Usage (programmatic): const mock = await startMock({ script, logFile }); mock.url; await mock.close()
// Usage (CLI):          node mock-openai.mjs <script.mjs> [port]   (script default-exports the function)
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const textOf = content => typeof content === 'string'
  ? content
  : Array.isArray(content) ? content.map(p => (typeof p === 'string' ? p : p?.text ?? '')).join('') : ''

/** Build the request view handed to a script. */
function view(body, index) {
  const messages = body.messages ?? []
  const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => textOf(m.content)).join('\n')
  const users = messages.filter(m => m.role === 'user')
  const last = messages[messages.length - 1]
  // Tool results that arrived since the last assistant message.
  const toolResults = []
  for (let i = messages.length - 1; i >= 0 && messages[i].role === 'tool'; i--) {
    toolResults.unshift({ id: messages[i].tool_call_id, content: textOf(messages[i].content) })
  }
  return {
    index,
    body,
    messages,
    system,
    tools: (body.tools ?? []).map(t => t.function?.name ?? t.name),
    lastUser: users.length ? textOf(users[users.length - 1].content) : '',
    lastMessage: last,
    toolResults,
  }
}

/** Sequential script helper: replies in order, then `fallback` forever. */
export function sequence(replies, fallback = { text: 'OK' }) {
  return req => replies[req.index] ?? fallback
}

export async function startMock({ script, port = 0, logFile, host = '127.0.0.1' } = {}) {
  let index = 0
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && /\/models$/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }))
      return
    }
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url)) {
      res.writeHead(404).end()
      return
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const i = index++
    const v = view(body, i)
    let reply
    try {
      reply = (await script(v)) ?? { text: 'OK' }
    } catch (e) {
      reply = { text: `mock script error: ${e?.message ?? e}` }
    }
    if (logFile) appendFileSync(logFile, JSON.stringify({ i, at: new Date().toISOString(), reply, body }) + '\n')
    if (reply.delayMs) await new Promise(r => setTimeout(r, reply.delayMs))
    if (reply.status) { // simulate an HTTP failure
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: reply.text ?? 'mock failure', type: 'mock' } }))
      return
    }
    const id = `chatcmpl-mock-${i}`
    const model = body.model
    const created = Math.floor(Date.now() / 1000)
    const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    const out = []
    out.push(chunk({ role: 'assistant', content: '' }))
    if (reply.text) {
      // split into a few deltas to look like a real stream
      const parts = reply.text.match(/[\s\S]{1,24}/g) ?? []
      for (const p of parts) out.push(chunk({ content: p }))
    }
    const calls = reply.toolCalls ?? []
    calls.forEach((c, k) => {
      const args = typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {})
      out.push(chunk({ tool_calls: [{ index: k, id: c.id ?? `call_${i}_${k}`, type: 'function', function: { name: c.name, arguments: '' } }] }))
      out.push(chunk({ tool_calls: [{ index: k, function: { arguments: args } }] }))
    })
    out.push(chunk({}, reply.finish ?? (calls.length ? 'tool_calls' : 'stop')))
    out.push(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`)
    out.push('data: [DONE]\n\n')
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: reply.text ?? null, tool_calls: calls.length ? calls.map((c, k) => ({ id: c.id ?? `call_${i}_${k}`, type: 'function', function: { name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) } })) : undefined }, finish_reason: calls.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    for (const line of out) res.write(line)
    res.end()
  })
  await new Promise(r => server.listen(port, host, r))
  const addr = server.address()
  return {
    url: `http://${host}:${addr.port}/v1`,
    port: addr.port,
    requests: () => index,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(() => r()) }),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [scriptPath, port] = process.argv.slice(2)
  const script = scriptPath ? (await import(pathToFileURL(scriptPath).href)).default : () => ({ text: 'OK' })
  const mock = await startMock({ script, port: Number(port ?? 0), logFile: process.env.MOCK_LOG })
  console.log(`mock-openai listening ${mock.url}`)
  const stop = () => mock.close().then(() => process.exit(0))
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}
