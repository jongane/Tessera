import { expect, test } from '@playwright/test'
import { expectNoAccessibilityProblems } from './accessibility'

// AI PR A, acceptance criterion 32: a project admin turns AI on, a member
// summarises a chat and posts the summary. The API runs against
// e2e/fake-ai-server.mjs (see playwright.config.ts), so no real AI is called.

const PASSWORD = 'a long enough password'
const SUMMARY = 'The team agreed to ship on Friday.'

test('an admin turns AI on, a member summarises a chat and posts the summary', async ({
  browser,
  baseURL,
}) => {
  const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const code = Array.from({ length: 6 }, () =>
    String.fromCharCode(65 + Math.floor(Math.random() * 26)),
  ).join('')
  async function personNamed(name: string) {
    const context = await browser.newContext({ baseURL })
    const signUp = await context.request.post('/api/auth/sign-up', {
      data: {
        email: `${name.toLowerCase()}-${run}@example.com`,
        displayName: name,
        password: PASSWORD,
      },
    })
    expect(signUp.ok()).toBe(true)
    return { page: await context.newPage(), request: context.request }
  }
  const ana = await personNamed('Ana')
  const ben = await personNamed('Ben')

  // Ana's project with Ben as a plain member, a board and two messages.
  const project = await (
    await ana.request.post('/api/projects', {
      data: { name: `AI test ${run}`, code },
    })
  ).json()
  expect(
    (
      await ana.request.post(`/api/projects/${project.id}/members`, {
        data: { email: `ben-${run}@example.com` },
      })
    ).ok(),
  ).toBe(true)
  const board = await (
    await ana.request.post(`/api/projects/${project.id}/boards`, {
      data: { name: 'Sprint 1' },
    })
  ).json()
  const chats = (await (
    await ana.request.get(`/api/boards/${board.id}/chats`)
  ).json()) as { id: string; kind: string }[]
  const general = chats.find((c) => c.kind === 'GENERAL')!
  for (const body of ['Can we ship on Friday?', 'Yes, Friday works.']) {
    expect(
      (
        await ana.request.post(`/api/chats/${general.id}/messages`, {
          data: { body },
        })
      ).ok(),
    ).toBe(true)
  }

  // Ana turns AI on in the project's settings, after the question.
  await ana.page.goto(`/${code}/settings`)
  const ai = ana.page.getByRole('region', { name: 'AI' })
  const toggle = ai.getByRole('switch', { name: 'Use AI in this project' })
  await expect(toggle).toBeEnabled()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  const question = ana.page.getByRole('dialog', { name: 'Are you sure?' })
  await expect(question).toContainText(
    'Chats and cards in this project will be sent to',
  )
  await expectNoAccessibilityProblems(ana.page)
  await question.getByRole('button', { name: 'Turn on AI' }).click()
  await expect(question).toBeHidden()
  await expect(toggle).toBeChecked()

  // Ben opens the general chat and summarises it.
  await ben.page.goto(`/${code}/boards/${board.id}`)
  await ben.page
    .getByRole('navigation', { name: 'Chats' })
    .getByRole('link', { name: 'General' })
    .click()
  const panel = ben.page.getByRole('complementary', { name: 'Chat: General' })
  await expect(panel.getByText('Yes, Friday works.')).toBeVisible()
  await expect(panel.getByText(/AI is on for this project/)).toBeVisible()
  await panel.getByRole('button', { name: 'Summarise' }).click()
  const dialog = ben.page.getByRole('dialog', { name: 'Summarise this chat' })
  await expect(dialog.getByRole('radio', { name: 'Whole chat' })).toBeChecked()
  await expectNoAccessibilityProblems(ben.page)
  await dialog.getByRole('button', { name: 'Summarise' }).click()

  const summary = panel.getByRole('region', { name: 'AI summary' })
  await expect(summary).toContainText(SUMMARY)
  await expect(summary.getByRole('button', { name: 'Stop' })).toBeHidden()
  await expectNoAccessibilityProblems(ben.page)

  // Ben posts it: it is his message, tagged as an AI summary.
  await summary.getByRole('button', { name: 'Post to chat' }).click()
  const messages = panel.getByRole('log', { name: 'Messages' })
  const posted = messages.getByRole('listitem').filter({ hasText: SUMMARY })
  await expect(posted).toHaveCount(1)
  await expect(posted.getByText('AI summary')).toBeVisible()
  await expect(posted).toContainText('Ben')

  // It was saved, not just shown, and Ana sees it with the tag too.
  await ana.page.goto(`/${code}/boards/${board.id}`)
  await ana.page
    .getByRole('navigation', { name: 'Chats' })
    .getByRole('link', { name: 'General' })
    .click()
  const anasMessages = ana.page
    .getByRole('complementary', { name: 'Chat: General' })
    .getByRole('log', { name: 'Messages' })
  const anasCopy = anasMessages
    .getByRole('listitem')
    .filter({ hasText: SUMMARY })
  await expect(anasCopy).toHaveCount(1)
  await expect(anasCopy.getByText('AI summary')).toBeVisible()
})
