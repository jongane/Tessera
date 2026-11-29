import type { Me, Project, ProjectMember } from '@tessera/shared'
import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import { expectNoAccessibilityProblems } from '../test/a11y'
import { aiServer, claude, notSetUp } from '../test/fake-ai'
import { website } from '../test/fixtures'
import { renderApp } from '../test/render'
import { ana, apiError, server, signedInAs } from '../test/server'

// AI PR A, project settings (plan "ai-summaries-plan.md", "Web app" and
// acceptance criteria 22 to 24): the AI section.
//
// What these tests assume the screen is called (the plan describes the
// behaviour; the names are the tester's choice, to be confirmed):
//   - a section (region) named "AI";
//   - a switch named "Use AI in this project";
//   - the "Are you sure?" box is a dialog named "Are you sure?", with the
//     buttons "Cancel" and "Turn on AI".
const ben: Me = {
  id: '55555555-5555-4555-8555-555555555555',
  email: 'ben@example.com',
  displayName: 'Ben',
  isServerAdmin: false,
}

function member(person: Me, role: ProjectMember['role']): ProjectMember {
  return {
    userId: person.id,
    displayName: person.displayName,
    email: person.email,
    role,
    joinedAt: '2026-10-30T09:00:00.000Z',
  }
}

// The settings page of project WEB, with AI on or off. The project remembers
// what the PUT saved, as the real API does. `saved` lists every PUT body.
function settingsApi({
  me = ana,
  aiEnabled = false,
}: { me?: Me; aiEnabled?: boolean } = {}) {
  let enabled = aiEnabled
  const saved: unknown[] = []
  const project = (): Project => ({ ...website, aiEnabled: enabled })
  server.use(
    signedInAs(me),
    http.get('/api/projects/by-code/WEB', () => HttpResponse.json(project())),
    http.get(`/api/projects/${website.id}`, () => HttpResponse.json(project())),
    http.get(`/api/projects/${website.id}/members`, () =>
      HttpResponse.json([member(ana, 'ADMIN'), member(ben, 'MEMBER')]),
    ),
    http.get(`/api/projects/${website.id}/labels`, () => HttpResponse.json([])),
    http.put(`/api/projects/${website.id}/ai`, async ({ request }) => {
      const body = (await request.json()) as { enabled: boolean }
      saved.push(body)
      enabled = body.enabled
      return HttpResponse.json({ enabled })
    }),
  )
  return { saved }
}

async function aiSection() {
  return screen.findByRole('region', { name: 'AI' })
}

const SWITCH = { name: 'Use AI in this project' }
const SENT_TO_CLAUDE =
  'Chats and cards in this project will be sent to Claude (Anthropic).'
const NOT_SET_UP = /Your server admin hasn.t set up AI yet\./

beforeEach(() => localStorage.clear())

describe('Project settings: AI', () => {
  // 22
  it('shows an AI section with the switch off for a new project', async () => {
    settingsApi()
    server.use(aiServer(claude))
    const { container } = renderApp('/WEB/settings')

    const section = await aiSection()
    const toggle = within(section).getByRole('switch', SWITCH)
    expect(toggle).not.toBeChecked()
    expect(toggle).toBeEnabled()
    await expectNoAccessibilityProblems(container)
  })

  // 22
  it('asks "Are you sure?" naming the provider before AI is switched on', async () => {
    const { saved } = settingsApi()
    server.use(aiServer(claude))
    const { user } = renderApp('/WEB/settings')

    await user.click(within(await aiSection()).getByRole('switch', SWITCH))

    const dialog = await screen.findByRole('dialog', { name: 'Are you sure?' })
    expect(dialog).toHaveTextContent(SENT_TO_CLAUDE)
    // Nothing is saved until the person confirms.
    expect(saved).toEqual([])
    await expectNoAccessibilityProblems(dialog)
  })

  // 22
  it('switches AI on once the person confirms, and shows it on', async () => {
    const { saved } = settingsApi()
    server.use(aiServer(claude))
    const { user } = renderApp('/WEB/settings')
    await user.click(within(await aiSection()).getByRole('switch', SWITCH))

    const dialog = await screen.findByRole('dialog', { name: 'Are you sure?' })
    await user.click(within(dialog).getByRole('button', { name: 'Turn on AI' }))

    await waitFor(() => expect(saved).toEqual([{ enabled: true }]))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'AI' })).getByRole(
          'switch',
          SWITCH,
        ),
      ).toBeChecked(),
    )
  })

  // 22
  it('changes nothing when the person cancels', async () => {
    const { saved } = settingsApi()
    server.use(aiServer(claude))
    const { user } = renderApp('/WEB/settings')
    await user.click(within(await aiSection()).getByRole('switch', SWITCH))

    const dialog = await screen.findByRole('dialog', { name: 'Are you sure?' })
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(saved).toEqual([])
    expect(
      within(screen.getByRole('region', { name: 'AI' })).getByRole(
        'switch',
        SWITCH,
      ),
    ).not.toBeChecked()
  })

  // 22
  it('switches AI off straight away, with no question', async () => {
    const { saved } = settingsApi({ aiEnabled: true })
    server.use(aiServer(claude))
    const { user } = renderApp('/WEB/settings')
    const toggle = within(await aiSection()).getByRole('switch', SWITCH)
    await waitFor(() => expect(toggle).toBeChecked())

    await user.click(toggle)

    await waitFor(() => expect(saved).toEqual([{ enabled: false }]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'AI' })).getByRole(
          'switch',
          SWITCH,
        ),
      ).not.toBeChecked(),
    )
  })

  // 22
  it('shows why when the API refuses the change', async () => {
    settingsApi()
    server.use(
      aiServer(claude),
      http.put(`/api/projects/${website.id}/ai`, () =>
        apiError(403, 'Only a project admin can change AI settings'),
      ),
    )
    const { user } = renderApp('/WEB/settings')
    await user.click(within(await aiSection()).getByRole('switch', SWITCH))
    const dialog = await screen.findByRole('dialog', { name: 'Are you sure?' })

    await user.click(within(dialog).getByRole('button', { name: 'Turn on AI' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Only a project admin can change AI settings',
    )
  })

  // 23
  it('greys the switch out with a note when the server has no AI set up', async () => {
    const { saved } = settingsApi()
    server.use(aiServer(notSetUp))
    const { user } = renderApp('/WEB/settings')

    const section = await aiSection()
    const toggle = within(section).getByRole('switch', SWITCH)
    await waitFor(() => expect(toggle).toBeDisabled())
    expect(section).toHaveTextContent(NOT_SET_UP)
    await user.click(toggle)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(saved).toEqual([])
  })

  // 23
  it('does not say the server has no AI while it is set up', async () => {
    settingsApi()
    server.use(aiServer(claude))
    renderApp('/WEB/settings')

    const section = await aiSection()
    await waitFor(() =>
      expect(within(section).getByRole('switch', SWITCH)).toBeEnabled(),
    )
    expect(section).not.toHaveTextContent(NOT_SET_UP)
  })

  // 24
  it('shows a plain member "AI is off for this project." with no switch', async () => {
    settingsApi({ me: ben })
    server.use(aiServer(claude))
    renderApp('/WEB/settings')

    const section = await aiSection()
    expect(
      await within(section).findByText('AI is off for this project.'),
    ).toBeInTheDocument()
    expect(within(section).queryByRole('switch')).not.toBeInTheDocument()
    expect(within(section).queryByRole('button')).not.toBeInTheDocument()
  })

  // 24
  it('shows a plain member "AI is on for this project." with no switch', async () => {
    settingsApi({ me: ben, aiEnabled: true })
    server.use(aiServer(claude))
    renderApp('/WEB/settings')

    const section = await aiSection()
    expect(
      await within(section).findByText('AI is on for this project.'),
    ).toBeInTheDocument()
    expect(within(section).queryByRole('switch')).not.toBeInTheDocument()
  })
})
