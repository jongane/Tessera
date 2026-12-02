import { http, HttpResponse } from 'msw'
import { vi } from 'vitest'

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

// A summary whose connection is cut after `text` has arrived, as when the API
// drops the connection because the AI service gave out while it was writing:
// reading the body fails with a network error (msw turns a broken stream into
// a normal end, so this stands in for fetch itself, for the summary request
// only). Call `restore()` when the test is done.
export function summaryCutAfter(text: string) {
  const realFetch = globalThis.fetch
  const encoder = new TextEncoder()
  const spy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (!url.includes('/summary')) {
        return realFetch(input, init)
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(text))
        },
        pull() {
          return new Promise((_, reject) =>
            setTimeout(() => reject(new TypeError('network error')), 20),
          )
        },
      })
      return new Response(body, {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    })
  return { restore: () => spy.mockRestore() }
}

// Remembers the abort signal the app gave the summary request, so a test can
// see that Stop really cancelled the request (and not only hid the text).
// Call `restore()` when the test is done.
export function watchSummaryRequest() {
  const realFetch = globalThis.fetch
  let signal: AbortSignal | undefined
  const spy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.includes('/summary')) {
        signal =
          init?.signal ?? (input instanceof Request ? input.signal : undefined)
      }
      return realFetch(input, init)
    })
  return {
    get aborted() {
      return signal?.aborted ?? false
    },
    restore: () => spy.mockRestore(),
  }
}
