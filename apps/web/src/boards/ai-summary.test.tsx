import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { expectNoAccessibilityProblems } from '../test/a11y'
import {
  chatPanel,
  general,
  messageList,
  messageWith,
  openChat,
  releasePlan,
  typeInto,
} from '../test/chat-panel'
import {
  aiServer,
  claude,
  notSetUp,
  streamedSummary,
  summaryCutAfter,
  watchSummaryRequest,
  wholeSummary,
} from '../test/fake-ai'
import { live } from '../test/fake-live'
import { message } from '../test/fake-messages'
import { website } from '../test/fixtures'
import { apiError, server } from '../test/server'

// AI PR A, the chat panel (plan "ai-summaries-plan.md", "Web app" and
// acceptance criteria 25 to 31): the Summarise button and dialog, the summary
// panel, Post to chat, and the "AI summary" tag.
//
// What these tests assume the screen is called (the plan describes the
// behaviour; the names are the tester's choice, to be confirmed):
//   - a note "AI is on for this project" and a button "Summarise" in the chat
//     panel;
//   - the dialog "Summarise this chat": radios "Whole chat" (the default) and
//     "Since", a date box "Since date", a text box "Focus on" and the button
//     "Summarise";
//   - the summary panel, a region "AI summary" in the chat panel, with the
//     buttons "Stop" (while it is being written), "Post to chat", "Copy" and
//     "Close", and errors shown as an alert in it;
//   - a posted summary has the text "AI summary" in its message.
const SUMMARY = 'The team agreed to ship on Friday.'

const aiOn = { ...website, aiEnabled: true }

// Opens the board on the general chat, with AI on for the project and set up
// on the server unless said otherwise.
async function open({
  project = aiOn,
  server: info = claude,
  ...options
}: {
  project?: typeof website
  server?: Parameters<typeof aiServer>[0]
} & Parameters<typeof openChat>[0] = {}) {
  server.use(aiServer(info))
  const app = openChat({ project, ...options })
  await messageList()
  return app
}

type User = Awaited<ReturnType<typeof open>>['user']

function summariseButton() {
  return within(chatPanel()).getByRole('button', { name: 'Summarise' })
}

// Opens the dialog; `fill` may pick a range and focus words; then asks.
async function ask(
  user: User,
  {
    since,
    focus,
  }: {
    since?: string
    focus?: string
  } = {},
) {
  await user.click(summariseButton())
  const dialog = await screen.findByRole('dialog', {
    name: 'Summarise this chat',
  })
  if (since) {
    await user.click(within(dialog).getByRole('radio', { name: 'Since' }))
    await typeInto(user, within(dialog).getByLabelText('Since date'), since)
  }
  if (focus) {
    await typeInto(
      user,
      within(dialog).getByRole('textbox', { name: 'Focus on' }),
      focus,
    )
  }
  await user.click(within(dialog).getByRole('button', { name: 'Summarise' }))
  return dialog
}

async function summaryPanel() {
  return within(chatPanel()).findByRole('region', { name: 'AI summary' })
}

describe('The AI note and the Summarise button (criterion 25)', () => {
  // 25
  it('shows "AI is on for this project" and Summarise when AI is on', async () => {
    await open()

    expect(
      within(chatPanel()).getByText(/AI is on for this project/),
    ).toBeVisible()
    expect(summariseButton()).toBeVisible()
  })

  // 25
  it('shows neither when AI is off for the project', async () => {
    await open({ project: website })

    expect(
      within(chatPanel()).queryByText(/AI is on for this project/),
    ).not.toBeInTheDocument()
    expect(
      within(chatPanel()).queryByRole('button', { name: 'Summarise' }),
    ).not.toBeInTheDocument()
    // Not just slow to appear: it comes once AI is on (criterion 31).
    server.use(
      http.get('/api/projects/by-code/WEB', () => HttpResponse.json(aiOn)),
      http.get(`/api/projects/${website.id}`, () => HttpResponse.json(aiOn)),
    )
    await live.projectChanged()
    expect(
      await within(chatPanel()).findByRole('button', { name: 'Summarise' }),
    ).toBeVisible()
  })

  // 25
  it('hides Summarise when the server has no AI set up, even if the project had it on', async () => {
    await open({ server: notSetUp })

    // Waits for the server's answer before looking.
    await waitFor(() =>
      expect(
        within(chatPanel()).queryByRole('button', { name: 'Summarise' }),
      ).not.toBeInTheDocument(),
    )
  })

  // 25
  it('shows nothing about AI until the server says it is set up', async () => {
    let answer!: () => void
    const answered = new Promise<void>((resolve) => (answer = resolve))
    server.use(
      http.get('/api/server/ai', async () => {
        await answered
        return HttpResponse.json(claude)
      }),
    )
    openChat({ project: aiOn })
    await messageList()

    expect(
      within(chatPanel()).queryByText(/AI is on for this project/),
    ).not.toBeInTheDocument()
    expect(
      within(chatPanel()).queryByRole('button', { name: 'Summarise' }),
    ).not.toBeInTheDocument()

    answer()
    expect(
      await within(chatPanel()).findByRole('button', { name: 'Summarise' }),
    ).toBeVisible()
    expect(
      within(chatPanel()).getByText(/AI is on for this project/),
    ).toBeVisible()
  })

  // 25
  it('shows them in any chat of the project, not only the general one', async () => {
    await open({ chat: releasePlan })

    expect(within(chatPanel()).getByText(/Release plan/)).toBeVisible()
    expect(
      within(chatPanel()).getByText(/AI is on for this project/),
    ).toBeVisible()
    expect(summariseButton()).toBeVisible()
  })
})

describe('The Summarise dialog (criterion 26)', () => {
  // 26
  it('asks for the whole chat by default, and sends a request with nothing in it', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()

    await user.click(summariseButton())
    const dialog = await screen.findByRole('dialog', {
      name: 'Summarise this chat',
    })
    expect(
      within(dialog).getByRole('radio', { name: 'Whole chat' }),
    ).toBeChecked()
    expect(
      within(dialog).getByRole('radio', { name: 'Since' }),
    ).not.toBeChecked()
    expect(
      within(dialog).getByRole('textbox', { name: 'Focus on' }),
    ).toHaveValue('')
    await expectNoAccessibilityProblems(dialog)
    await user.click(within(dialog).getByRole('button', { name: 'Summarise' }))

    await waitFor(() => expect(api.requests).toHaveLength(1))
    expect(api.requests[0]).toEqual({ chatId: general.id, body: {} })
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    api.end()
  })

  // 26
  it('sends the date picked and the focus words typed', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()

    await ask(user, { since: '2026-11-01', focus: 'invoice, deadline' })

    await waitFor(() => expect(api.requests).toHaveLength(1))
    const { chatId, body } = api.requests[0]! as {
      chatId: string
      body: { since: string; focus: string }
    }
    expect(chatId).toBe(general.id)
    expect(body.focus).toBe('invoice, deadline')
    // The start of that day in the project's time zone (UTC here).
    expect(Date.parse(body.since)).toBe(Date.parse('2026-11-01T00:00:00Z'))
    api.end()
  })

  // 26, decision 17
  it('sends the start of the picked day in the project’s time zone, not the browser’s', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open({
      project: { ...aiOn, timeZone: 'Asia/Tokyo' },
    })

    await ask(user, { since: '2026-11-09' })

    await waitFor(() => expect(api.requests).toHaveLength(1))
    const { since } = api.requests[0]!.body as { since: string }
    // Midnight on 9 November in Tokyo (UTC+9) is 15:00 on 8 November in UTC.
    expect(Date.parse(since)).toBe(Date.parse('2026-11-08T15:00:00Z'))
    api.end()
  })

  // 26, decision 17
  it('sends the start of the picked day in a time zone behind UTC too', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open({
      project: { ...aiOn, timeZone: 'America/New_York' },
    })

    await ask(user, { since: '2026-11-09' })

    await waitFor(() => expect(api.requests).toHaveLength(1))
    const { since } = api.requests[0]!.body as { since: string }
    // New York is UTC-5 on that date.
    expect(Date.parse(since)).toBe(Date.parse('2026-11-09T05:00:00Z'))
    api.end()
  })

  // 26, decision 20
  it('sends the focus words trimmed', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()

    await ask(user, { focus: '  budget talk  ' })

    await waitFor(() => expect(api.requests).toHaveLength(1))
    expect(api.requests[0]!.body).toEqual({ focus: 'budget talk' })
    api.end()
  })

  // 26, decision 20
  it('sends no focus at all when the Focus on box is only blanks', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()

    await ask(user, { focus: '   ' })

    await waitFor(() => expect(api.requests).toHaveLength(1))
    expect(api.requests[0]!.body).toEqual({})
    api.end()
  })

  // 26
  it('sends only the focus words when the whole chat is asked for', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()

    await ask(user, { focus: 'budget' })

    await waitFor(() => expect(api.requests).toHaveLength(1))
    expect(api.requests[0]!.body).toEqual({ focus: 'budget' })
    api.end()
  })

  // 26
  it('can be closed without asking anything', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()
    await user.click(summariseButton())
    const dialog = await screen.findByRole('dialog', {
      name: 'Summarise this chat',
    })

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(api.requests).toEqual([])
  })
})

describe('The summary panel (criterion 27)', () => {
  // 27
  it('shows the text as it is written, with Stop until it is finished', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()
    await ask(user)
    await waitFor(() => expect(api.requests).toHaveLength(1))

    api.write('The team agreed ')
    const panel = await summaryPanel()
    expect(await within(panel).findByText(/The team agreed/)).toBeVisible()
    expect(within(panel).getByRole('button', { name: 'Stop' })).toBeVisible()
    expect(within(panel).queryByText(/ship on Friday/)).not.toBeInTheDocument()

    api.write('to ship on Friday.')
    expect(await within(panel).findByText(/ship on Friday\./)).toBeVisible()
    api.end()

    await waitFor(() =>
      expect(
        within(panel).queryByRole('button', { name: 'Stop' }),
      ).not.toBeInTheDocument(),
    )
    expect(panel).toHaveTextContent(SUMMARY)
    for (const name of ['Post to chat', 'Copy', 'Close']) {
      expect(within(panel).getByRole('button', { name })).toBeEnabled()
    }
    await expectNoAccessibilityProblems(panel)
  })

  // 27
  it('keeps what was written and stops the writing when Stop is pressed', async () => {
    const watch = watchSummaryRequest()
    try {
      const api = streamedSummary()
      server.use(api.handler)
      const { user } = await open()
      await ask(user)
      await waitFor(() => expect(api.requests).toHaveLength(1))
      api.write('Half of the summary')
      const panel = await summaryPanel()
      await within(panel).findByText(/Half of the summary/)
      expect(watch.aborted).toBe(false)

      await user.click(within(panel).getByRole('button', { name: 'Stop' }))

      // The request itself is cancelled, not only hidden.
      expect(watch.aborted).toBe(true)
      await waitFor(() =>
        expect(
          within(panel).queryByRole('button', { name: 'Stop' }),
        ).not.toBeInTheDocument(),
      )
      api.write(' and then more that must not show')
      expect(panel).toHaveTextContent('Half of the summary')
      expect(panel).not.toHaveTextContent('must not show')
      // Stopping on purpose is not a failure.
      expect(within(panel).queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      watch.restore()
    }
  })

  // Review round 2. The connection breaks while a marker is half arrived: the
  // panel shows the text before it, never the NUL or a piece of the marker.
  it.each([
    ['a NUL and part of the capped word', 'Half of it\u0000cap'],
    ['a NUL and part of the limit word', 'Half of it\u0000lim'],
    ['a lone NUL', 'Half of it\u0000'],
  ])(
    'shows only the text before a half-arrived marker (%s) with the stopped-early message',
    async (_name, arrived) => {
      const cut = summaryCutAfter(arrived)
      try {
        const { user } = await open()
        await ask(user)
        const panel = await summaryPanel()

        expect(await within(panel).findByRole('alert')).toHaveTextContent(
          'The summary stopped early. Try again.',
        )
        expect(panel).toHaveTextContent('Half of it')
        expect(panel.textContent).not.toContain('\u0000')
        expect(panel).not.toHaveTextContent('cap')
        expect(panel).not.toHaveTextContent('lim')
      } finally {
        cut.restore()
      }
    },
  )

  // 27, decision 19
  it('keeps the text so far and says "The summary stopped early. Try again." when the writing breaks off', async () => {
    const cut = summaryCutAfter('Half of the summary')
    try {
      const { user } = await open()
      await ask(user)
      const panel = await summaryPanel()

      expect(await within(panel).findByRole('alert')).toHaveTextContent(
        'The summary stopped early. Try again.',
      )
      expect(panel).toHaveTextContent('Half of the summary')
      expect(
        within(panel).queryByRole('button', { name: 'Stop' }),
      ).not.toBeInTheDocument()
      expect(within(panel).getByRole('button', { name: 'Close' })).toBeVisible()
      await expectNoAccessibilityProblems(panel)
    } finally {
      cut.restore()
    }
  })

  // Decision 24. After some text the status cannot change any more, so the
  // API ends the text with this marker: a NUL character, then "declined"
  // (NUL cannot be in a summary the API sends on). The wire form is the
  // tester's pick; see the report.
  it('hides the half-written text and says "The AI declined to summarise this chat." when the AI declines after some text', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()
    await ask(user)
    await waitFor(() => expect(api.requests).toHaveLength(1))
    api.write('Partly written ')
    const panel = await summaryPanel()
    await within(panel).findByText(/Partly written/)

    api.write('\u0000declined')
    api.end()

    expect(await within(panel).findByRole('alert')).toHaveTextContent(
      'The AI declined to summarise this chat.',
    )
    expect(panel).not.toHaveTextContent('Partly written')
    expect(panel).not.toHaveTextContent('declined\u0000')
    for (const name of ['Post to chat', 'Copy', 'Stop']) {
      expect(
        within(panel).queryByRole('button', { name }),
      ).not.toBeInTheDocument()
    }
    expect(within(panel).getByRole('button', { name: 'Close' })).toBeVisible()
    await expectNoAccessibilityProblems(panel)
  })

  // Decision 29. When the 10,000-character cap stops the summary, the API ends
  // the text with the marker NUL + "capped". The text stays; a note (a status,
  // not an error alert) says it was cut short; Post to chat, Copy and Close stay.
  it('keeps the text and says it reached the 10,000-character limit when the API ends with the capped marker', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()
    await ask(user)
    await waitFor(() => expect(api.requests).toHaveLength(1))
    api.write('A long summary')
    api.write('\u0000capped')
    api.end()

    const panel = await summaryPanel()
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'This summary reached the 10,000-character limit and was cut short.',
    )
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument()
    expect(panel).toHaveTextContent('A long summary')
    expect(panel).not.toHaveTextContent('capped')
    for (const name of ['Post to chat', 'Copy', 'Close']) {
      expect(within(panel).getByRole('button', { name })).toBeVisible()
    }
    expect(
      within(panel).queryByRole('button', { name: 'Stop' }),
    ).not.toBeInTheDocument()
    await expectNoAccessibilityProblems(panel)
  })

  // Decision 39, the half-arrived rule. The stream ENDS CLEANLY (no network
  // error) on a half-arrived marker: not a capped or limit summary, so the
  // panel shows the text before the NUL and says it stopped early.
  it.each([
    ['part of the capped word', 'Half of it\u0000cap'],
    ['part of the limit word', 'Half of it\u0000lim'],
    ['a lone NUL', 'Half of it\u0000'],
  ])(
    'shows the text before the marker and "The summary stopped early. Try again." when the stream ends cleanly on %s',
    async (_name, arrived) => {
      const api = streamedSummary()
      server.use(api.handler)
      const { user } = await open()
      await ask(user)
      await waitFor(() => expect(api.requests).toHaveLength(1))
      api.write(arrived)
      api.end()

      const panel = await summaryPanel()
      expect(await within(panel).findByRole('alert')).toHaveTextContent(
        'The summary stopped early. Try again.',
      )
      expect(panel).toHaveTextContent('Half of it')
      expect(panel.textContent).not.toContain('\u0000')
      expect(panel).not.toHaveTextContent('cap')
      expect(panel).not.toHaveTextContent('lim')
      expect(within(panel).queryByRole('status')).not.toBeInTheDocument()
    },
  )

  // Decision 39. When the AI service's own length limit stops the summary,
  // the API ends the text with NUL + "limit" (not "capped"), so the note
  // names the AI's limit and not ours.
  it('keeps the text and says it reached the AI’s length limit when the API ends with the limit marker', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()
    await ask(user)
    await waitFor(() => expect(api.requests).toHaveLength(1))
    api.write('A long summary')
    api.write('\u0000limit')
    api.end()

    const panel = await summaryPanel()
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'This summary reached the AI’s length limit and was cut short.',
    )
    expect(panel).not.toHaveTextContent('10,000')
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument()
    expect(panel).toHaveTextContent('A long summary')
    expect(panel).not.toHaveTextContent('limit\u0000')
    for (const name of ['Post to chat', 'Copy', 'Close']) {
      expect(within(panel).getByRole('button', { name })).toBeVisible()
    }
    await expectNoAccessibilityProblems(panel)
  })

  // Decision 26: the API cuts the stream when AI is switched off, so the
  // person sees the existing "stopped early" message, and the text so far.
  it('keeps the text so far and "The summary stopped early. Try again." when AI is switched off while it is written', async () => {
    const cut = summaryCutAfter('Half of the summary')
    try {
      const { user } = await open()
      await ask(user)
      server.use(
        http.get('/api/projects/by-code/WEB', () => HttpResponse.json(website)),
        http.get(`/api/projects/${website.id}`, () =>
          HttpResponse.json(website),
        ),
      )
      await live.projectChanged()

      await waitFor(() =>
        expect(
          within(chatPanel()).queryByRole('button', { name: 'Summarise' }),
        ).not.toBeInTheDocument(),
      )
      const panel = await summaryPanel()
      expect(await within(panel).findByRole('alert')).toHaveTextContent(
        'The summary stopped early. Try again.',
      )
      expect(panel).toHaveTextContent('Half of the summary')
      expect(within(panel).getByRole('button', { name: 'Close' })).toBeVisible()
    } finally {
      cut.restore()
    }
  })

  // 27
  it('shows no error when the writing ends normally', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()
    await ask(user)
    await waitFor(() => expect(api.requests).toHaveLength(1))
    api.write(SUMMARY)
    const panel = await summaryPanel()
    await within(panel).findByText(SUMMARY)

    api.end()

    await waitFor(() =>
      expect(
        within(panel).queryByRole('button', { name: 'Stop' }),
      ).not.toBeInTheDocument(),
    )
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('The summary shown as Markdown (decision 22)', () => {
  const MARKDOWN = '**Decisions**\n\n- ship on Friday\n- freeze on Thursday'

  // 22
  it('shows bold and a list as formatting, not as the marks that were written', async () => {
    server.use(wholeSummary(MARKDOWN).handler)
    const { user } = await open()
    await ask(user)

    const panel = await summaryPanel()

    expect((await within(panel).findByText('Decisions')).tagName).toBe('STRONG')
    expect(
      within(panel)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['ship on Friday', 'freeze on Thursday'])
    expect(panel).not.toHaveTextContent('**')
  })

  // 22
  it('formats the text while it is still being written', async () => {
    const api = streamedSummary()
    server.use(api.handler)
    const { user } = await open()
    await ask(user)
    await waitFor(() => expect(api.requests).toHaveLength(1))

    api.write('**Decisions**\n\n- ship on Friday')
    const panel = await summaryPanel()

    expect((await within(panel).findByText('Decisions')).tagName).toBe('STRONG')
    expect(await within(panel).findAllByRole('listitem')).toHaveLength(1)
    api.end()
  })
})

describe('Post to chat, Copy and Close (criterion 28)', () => {
  // The summary has arrived and is shown.
  async function summarised(options: Parameters<typeof open>[0] = {}) {
    const api = wholeSummary(SUMMARY)
    server.use(api.handler)
    const app = await open(options)
    await ask(app.user)
    const panel = await summaryPanel()
    await within(panel).findByText(SUMMARY)
    return { ...app, panel }
  }

  // 28
  it('posts the summary once, as the person’s own message tagged as an AI summary', async () => {
    const { user, panel, api } = await summarised()

    await user.click(
      within(panel).getByRole('button', { name: 'Post to chat' }),
    )

    await waitFor(() =>
      expect(
        api.changes.filter((c) => c.request.startsWith('POST /api/chats/')),
      ).toHaveLength(1),
    )
    const sent = api.changes.find((c) =>
      c.request.startsWith('POST /api/chats/'),
    )!
    expect(sent.request).toBe(`POST /api/chats/${general.id}/messages`)
    expect(sent.body).toMatchObject({ body: SUMMARY, aiSummary: true })
    const posted = within(await messageList()).getByText(SUMMARY)
    expect(within(messageWith(SUMMARY)).getByText('AI summary')).toBeVisible()
    expect(posted).toBeVisible()
    // Still one message, one request.
    expect(
      api.changes.filter((c) => c.request.startsWith('POST /api/chats/')),
    ).toHaveLength(1)
  })

  // 28, decision 20
  it('closes the summary panel once it is posted', async () => {
    const { user, panel } = await summarised()

    await user.click(
      within(panel).getByRole('button', { name: 'Post to chat' }),
    )

    await waitFor(() => expect(panel).not.toBeInTheDocument())
    // The posted message stays in the chat, with its tag.
    expect(within(messageWith(SUMMARY)).getByText('AI summary')).toBeVisible()
  })

  // 28
  it('copies the summary text', async () => {
    const { user, panel } = await summarised()

    await user.click(within(panel).getByRole('button', { name: 'Copy' }))

    await waitFor(async () =>
      expect(await navigator.clipboard.readText()).toBe(SUMMARY),
    )
  })

  // 28
  it('closes the panel, and posts nothing, when Close is pressed', async () => {
    const { user, panel, api } = await summarised()

    await user.click(within(panel).getByRole('button', { name: 'Close' }))

    await waitFor(() => expect(panel).not.toBeInTheDocument())
    expect(api.changes).toEqual([])
    expect(within(chatPanel()).queryByText(SUMMARY)).not.toBeInTheDocument()
  })
})

describe('When the summary cannot be made (criterion 29)', () => {
  const errors: [string, number, string][] = [
    ['AI is off', 403, 'AI is not switched on for this project'],
    ['the server has no AI', 503, 'The server has no AI set up'],
    [
      'the hourly limit is reached',
      429,
      'You’ve reached the limit of 30 AI requests an hour. Try again later.',
    ],
    [
      'the chat is too long',
      413,
      'This is too long to summarise. Pick a later start date.',
    ],
    [
      'the AI service does not answer',
      502,
      'The AI service didn’t answer. Try again in a moment.',
    ],
    ['the AI declines', 422, 'The AI declined to summarise this chat.'],
    [
      'the range has no messages',
      400,
      'There are no messages to summarise in this range.',
    ],
  ]

  // 29
  it.each(errors)(
    'shows the message in the panel when %s',
    async (_name, status, text) => {
      server.use(
        http.post('/api/chats/:chatId/summary', () => apiError(status, text)),
      )
      const { user } = await open()

      await ask(user)

      const panel = await summaryPanel()
      expect(await within(panel).findByRole('alert')).toHaveTextContent(text)
      expect(
        within(panel).queryByRole('button', { name: 'Post to chat' }),
      ).not.toBeInTheDocument()
      expect(
        within(panel).queryByRole('button', { name: 'Stop' }),
      ).not.toBeInTheDocument()
      expect(within(panel).getByRole('button', { name: 'Close' })).toBeVisible()
    },
  )

  // 29
  it('lets the person ask again after an error, and the new answer replaces the error', async () => {
    server.use(
      http.post(
        '/api/chats/:chatId/summary',
        () =>
          apiError(502, 'The AI service didn’t answer. Try again in a moment.'),
        { once: true },
      ),
      wholeSummary(SUMMARY).handler,
    )
    const { user } = await open()
    await ask(user)
    const panel = await summaryPanel()
    await within(panel).findByRole('alert')

    await user.click(within(panel).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(panel).not.toBeInTheDocument())
    await ask(user)

    const again = await summaryPanel()
    expect(await within(again).findByText(SUMMARY)).toBeVisible()
    expect(within(again).queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('The AI summary tag (criterion 30)', () => {
  // 30
  it('shows "AI summary" next to the author of a posted summary, and on no other message', async () => {
    await open({
      messages: [
        message('Ordinary words'),
        message('The posted summary', { isAiSummary: true }),
      ],
    })

    const summary = messageWith('The posted summary')
    expect(within(summary).getByText('AI summary')).toBeVisible()
    expect(within(summary).getByText('Ana')).toBeVisible()
    expect(
      within(messageWith('Ordinary words')).queryByText('AI summary'),
    ).not.toBeInTheDocument()
  })

  // 30
  it('shows the tag when AI is off for the project now', async () => {
    await open({
      project: website,
      messages: [message('An older summary', { isAiSummary: true })],
    })

    expect(
      within(messageWith('An older summary')).getByText('AI summary'),
    ).toBeVisible()
  })
})

describe('AI switched off while the chat is open (criterion 31)', () => {
  // 31
  it('hides Summarise and the note when a signal says the project changed and AI is now off', async () => {
    await open()
    expect(summariseButton()).toBeVisible()
    server.use(
      http.get('/api/projects/by-code/WEB', () => HttpResponse.json(website)),
      http.get(`/api/projects/${website.id}`, () => HttpResponse.json(website)),
    )

    await live.projectChanged()

    await waitFor(() =>
      expect(
        within(chatPanel()).queryByRole('button', { name: 'Summarise' }),
      ).not.toBeInTheDocument(),
    )
    expect(
      within(chatPanel()).queryByText(/AI is on for this project/),
    ).not.toBeInTheDocument()
  })

  // 31
  it('shows Summarise when AI is switched on while the chat is open', async () => {
    await open({ project: website })
    expect(
      within(chatPanel()).queryByRole('button', { name: 'Summarise' }),
    ).not.toBeInTheDocument()
    server.use(
      http.get('/api/projects/by-code/WEB', () => HttpResponse.json(aiOn)),
      http.get(`/api/projects/${website.id}`, () => HttpResponse.json(aiOn)),
    )

    await live.projectChanged()

    expect(
      await within(chatPanel()).findByRole('button', { name: 'Summarise' }),
    ).toBeVisible()
    expect(
      within(chatPanel()).getByText(/AI is on for this project/),
    ).toBeVisible()
  })
})

describe('AI switched off with a summary on screen (decision 30)', () => {
  // 30
  it('hides Post to chat straight away, and keeps Copy and Close, when a signal says AI is now off', async () => {
    const api = wholeSummary(SUMMARY)
    server.use(api.handler)
    const { user } = await open()
    await ask(user)
    const panel = await summaryPanel()
    await within(panel).findByText(SUMMARY)
    expect(
      within(panel).getByRole('button', { name: 'Post to chat' }),
    ).toBeVisible()
    server.use(
      http.get('/api/projects/by-code/WEB', () => HttpResponse.json(website)),
      http.get(`/api/projects/${website.id}`, () => HttpResponse.json(website)),
    )

    await live.projectChanged()

    await waitFor(() =>
      expect(
        within(panel).queryByRole('button', { name: 'Post to chat' }),
      ).not.toBeInTheDocument(),
    )
    expect(within(panel).getByRole('button', { name: 'Copy' })).toBeVisible()
    expect(within(panel).getByRole('button', { name: 'Close' })).toBeVisible()
    expect(panel).toHaveTextContent(SUMMARY)
  })
})
