import type { ChatSummaryRequest, ServerAi } from '@tessera/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { api, ApiError, apiResponse } from './client'

// Whether the server admin has set up AI, and which provider it is.
export function useServerAi() {
  return useQuery({
    queryKey: ['server-ai'],
    queryFn: () => api<ServerAi>('/server/ai'),
  })
}

// Project admins only.
export function useSetProjectAi(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (enabled: boolean) =>
      api<{ enabled: boolean }>(`/projects/${projectId}/ai`, {
        method: 'PUT',
        body: { enabled },
      }),
    // Every copy of the project (the list, and by each of its codes).
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['projects'] }),
  })
}

export const SUMMARY_DECLINED = 'The AI declined to summarise this chat.'
export const SUMMARY_CAPPED =
  'This summary reached the 10,000-character limit and was cut short.'
export const SUMMARY_LIMITED =
  'This summary reached the AI’s length limit and was cut short.'
// The API ends the text with a NUL character and a word (a NUL cannot be in a
// summary itself): "declined" when the AI declined after some text was
// written, "capped" when the 10,000-character limit stopped the summary,
// "limit" when the AI's own length limit did.
const MARKER_START = '\u0000'
const CAPPED_WORD = 'capped'
const LIMIT_WORD = 'limit'

// Whether what follows the NUL character is a length word, or the start of
// one (the marker may arrive in pieces).
function isLengthStart(rest: string): boolean {
  return [CAPPED_WORD, LIMIT_WORD].some(
    (word) => word.startsWith(rest) || rest.startsWith(word),
  )
}

export const SUMMARY_STOPPED_EARLY = 'The summary stopped early. Try again.'

// writing: text is still arriving. done: it ended normally. stopped: the
// person pressed Stop. failed: no text came, or it broke off (`error` says).
export interface SummaryState {
  status: 'writing' | 'done' | 'stopped' | 'failed'
  text: string
  error?: string
  // The 10,000-character limit cut the text short.
  capped?: boolean
  // The AI's own length limit cut the text short.
  limited?: boolean
}

// One chat summary at a time: the text as it is written, Stop, and Close.
// Closing (or leaving the chat) stops a summary that is still being written.
export function useChatSummary(chatId: string) {
  const [summary, setSummary] = useState<SummaryState | null>(null)
  const running = useRef<AbortController | null>(null)

  function cancel() {
    running.current?.abort()
    running.current = null
  }
  useEffect(() => cancel, [])

  async function start(body: ChatSummaryRequest) {
    cancel()
    const control = new AbortController()
    running.current = control
    const live = () => running.current === control
    let text = ''
    setSummary({ status: 'writing', text })
    try {
      const response = await apiResponse(`/chats/${chatId}/summary`, {
        method: 'POST',
        body,
        signal: control.signal,
      })
      const reader = response.body?.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const piece = await reader?.read()
        if (!piece || piece.done) {
          break
        }
        text += decoder.decode(piece.value, { stream: true })
        const marker = text.indexOf(MARKER_START)
        if (marker !== -1 && !isLengthStart(text.slice(marker + 1))) {
          // The half-written text is hidden for good.
          if (live()) {
            setSummary({ status: 'failed', text: '', error: SUMMARY_DECLINED })
          }
          return
        }
        if (live()) {
          setSummary({
            status: 'writing',
            text: marker === -1 ? text : text.slice(0, marker),
          })
        }
      }
      text += decoder.decode()
      const marker = text.indexOf(MARKER_START)
      if (live()) {
        const rest = text.slice(marker + 1)
        const before = text.slice(0, marker)
        setSummary(
          marker === -1
            ? { status: 'done', text }
            : rest.startsWith(LIMIT_WORD)
              ? { status: 'done', text: before, limited: true }
              : rest.startsWith(CAPPED_WORD)
                ? { status: 'done', text: before, capped: true }
                : {
                    status: 'failed',
                    text: before,
                    error: SUMMARY_STOPPED_EARLY,
                  },
        )
      }
    } catch (error) {
      if (!live()) {
        // Stopped, closed, or replaced by another one.
        return
      }
      const marker = text.indexOf(MARKER_START)
      setSummary({
        status: 'failed',
        text: marker === -1 ? text : text.slice(0, marker),
        error:
          error instanceof ApiError ? error.message : SUMMARY_STOPPED_EARLY,
      })
    }
  }

  function stop() {
    cancel()
    setSummary((now) => now && { ...now, status: 'stopped' })
  }

  function close() {
    cancel()
    setSummary(null)
  }

  return { summary, start, stop, close }
}
