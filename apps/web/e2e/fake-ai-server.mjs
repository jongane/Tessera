// A fake AI service for the browser tests (AI PR A, criterion 32): the API is
// started with AI_PROVIDER=openai-compatible and AI_BASE_URL pointing here, so
// the real provider code runs against this server and no real AI is ever
// called. It answers POST /v1/chat/completions with a streamed summary, a few
// words at a time, and GET / (so Playwright can tell it is up).
import { createServer } from 'node:http'

const port = Number(process.env.FAKE_AI_PORT ?? 3199)
const pieces = ['The team agreed ', 'to ship ', 'on Friday.']

const server = createServer((request, response) => {
  if (request.method === 'GET') {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('fake ai')
    return
  }
  request.resume()
  request.on('end', async () => {
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const content of pieces) {
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`,
      )
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    response.write('data: [DONE]\n\n')
    response.end()
  })
})

server.listen(port, '127.0.0.1')
