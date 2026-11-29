import { http, HttpResponse } from 'msw'

// The fake API for AI (AI PR A), for the tests of the settings page and the
// chat panel. The shapes follow the plan "ai-summaries-plan.md" (API):
//   GET  /api/server/ai              { available, provider }
//   POST /api/chats/:chatId/summary  the summary as plain text, streamed

export interface AiInfo {
  available: boolean
  provider: 'Claude (Anthropic)' | 'Local model' | null
}

export const claude: AiInfo = {
  available: true,
  provider: 'Claude (Anthropic)',
}
export const notSetUp: AiInfo = { available: false, provider: null }

// What the server says about AI (see also the default in server.ts: not set up).
export function aiServer(info: AiInfo) {
  return http.get('/api/server/ai', () => HttpResponse.json(info))
}

// A summary that is written piece by piece: the test decides when each piece
// comes and when the text ends. `requests` lists every request for a summary,
// with the body that was sent.
export function streamedSummary() {
  const requests: { chatId: string; body: unknown }[] = []
  const encoder = new TextEncoder()
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null
  const handler = http.post(
    '/api/chats/:chatId/summary',
    async ({ request, params }) => {
      requests.push({
        chatId: String(params.chatId),
        body: await request.json(),
      })
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
      })
      return new HttpResponse(body, {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    },
  )
  return {
    handler,
    requests,
    // Sends a piece of text, as the AI writes it.
    write(text: string) {
      try {
        controller?.enqueue(encoder.encode(text))
      } catch {
        // The app stopped reading (Stop), so the piece goes nowhere.
      }
    },
    // The connection breaks while the text is being written (the API cuts
    // it when the AI service drops out): the reader gets an error, not a
    // normal end.
    breakOff() {
      try {
        controller?.error(new TypeError('network error'))
      } catch {
        // Already stopped.
      }
    },
    // The AI has finished.
    end() {
      try {
        controller?.close()
      } catch {
        // Already stopped.
      }
    },
  }
}

// A summary that arrives all at once.
export function wholeSummary(text: string) {
  const requests: { chatId: string; body: unknown }[] = []
  const handler = http.post(
    '/api/chats/:chatId/summary',
    async ({ request, params }) => {
      requests.push({
        chatId: String(params.chatId),
        body: await request.json(),
      })
      return new HttpResponse(text, {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    },
  )
  return { handler, requests }
}
