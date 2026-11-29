import type { ApiErrorBody } from '@tessera/shared'
import { currentConnectionId } from '../live/live-connection'

// A refusal from the API (4xx or 5xx), or no answer at all (status 0).
// `message` can be shown to people as it is.
// `details` holds the rest of the API's answer, such as `loggedMinutes`.
export class ApiError extends Error {
  readonly status: number
  readonly details: Record<string, unknown>

  constructor(
    status: number,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.details = details
  }
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  // Stops the request, e.g. when a person presses Stop.
  signal?: AbortSignal
}

const UNREACHABLE =
  'Tessera could not be reached. Check your connection and try again.'

// Calls the API at /api + `path`. The sign-in cookie goes along by itself,
// because the web app and the API share one address (docs/adr/0001).
export async function api<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const response = await apiResponse(path, options)
  if (response.status === 204) {
    return undefined as T
  }
  return (await response.json()) as T
}

// Like api(), for an answer that is read as it arrives (a summary being
// written). A refusal (4xx or 5xx) throws an ApiError, as with api().
export async function apiResponse(
  path: string,
  { method = 'GET', body, signal }: RequestOptions = {},
): Promise<Response> {
  let response: Response
  try {
    response = await fetch(new URL(`/api${path}`, window.location.origin), {
      method,
      credentials: 'same-origin',
      headers: requestHeaders(method, body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (error) {
    if (signal?.aborted) {
      throw error
    }
    throw new ApiError(0, UNREACHABLE)
  }
  if (!response.ok) {
    const body = await errorBody(response)
    throw new ApiError(response.status, errorMessage(response, body), body)
  }
  return response
}

// Every save says which live connection (tab) made it, so that tab can
// ignore the signal about its own change (docs/api.md, "Live updates").
function requestHeaders(method: string, hasBody: boolean) {
  const headers: Record<string, string> = {}
  if (hasBody) {
    headers['Content-Type'] = 'application/json'
  }
  const connectionId = currentConnectionId()
  if (method !== 'GET' && connectionId) {
    headers['X-Live-Connection'] = connectionId
  }
  return headers
}

async function errorBody(
  response: Response,
): Promise<Partial<ApiErrorBody> & Record<string, unknown>> {
  try {
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)
      : {}
  } catch {
    // Not JSON: a general message is shown.
    return {}
  }
}

function errorMessage(response: Response, body: Partial<ApiErrorBody>): string {
  return typeof body.message === 'string'
    ? body.message
    : `Something went wrong (${response.status}). Try again.`
}

export function isApiError(error: unknown, status: number): boolean {
  return error instanceof ApiError && error.status === status
}
