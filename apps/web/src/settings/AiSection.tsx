import type { Project } from '@tessera/shared'
import { useRef, useState } from 'react'
import { useServerAi, useSetProjectAi } from '../api/ai'
import { Alert } from '../ui/Alert'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { SettingsSection } from './ProjectSettingsPage'

const NOT_SET_UP = 'Your server admin hasn’t set up AI yet.'

// Whether AI is on for the project. Only admins switch it, and switching it
// on first asks "Are you sure?", naming where the text goes. The server
// admin sets up the provider (docs/adr/0004); nothing here holds a key.
export function AiSection({
  project,
  isAdmin,
}: {
  project: Project
  isAdmin: boolean
}) {
  return (
    <SettingsSection id="ai-heading" title="AI">
      {isAdmin ? (
        <AiSwitch project={project} />
      ) : (
        <p>AI is {project.aiEnabled ? 'on' : 'off'} for this project.</p>
      )}
    </SettingsSection>
  )
}

function AiSwitch({ project }: { project: Project }) {
  const server = useServerAi()
  const setAi = useSetProjectAi(project.id)
  const [asking, setAsking] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  // Until the server has answered, the switch is not greyed out.
  const notSetUp = server.data?.available === false
  const on = project.aiEnabled

  function press() {
    setAi.reset()
    if (on) {
      setAi.mutate(false)
    } else {
      setAsking(true)
    }
  }

  return (
    <>
      {!asking && setAi.error && <Alert>{setAi.error.message}</Alert>}
      <div className="flex items-start gap-3 rounded-lg border border-line bg-surface p-4">
        <button
          ref={toggle}
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="ai-label"
          aria-describedby="ai-hint"
          disabled={notSetUp || setAi.isPending}
          onClick={press}
          className="group relative mt-0.5 inline-flex h-7 w-12 shrink-0 items-center rounded-full bg-line-strong p-0.5 aria-checked:bg-accent disabled:opacity-60"
        >
          <span className="size-6 rounded-full bg-surface shadow transition-transform group-aria-checked:translate-x-5" />
        </button>
        <div className="flex flex-col gap-1">
          <span id="ai-label" className="font-semibold">
            Use AI in this project
          </span>
          <p id="ai-hint" className="text-muted">
            {notSetUp
              ? NOT_SET_UP
              : on
                ? 'AI is on for this project. Chats and cards can be sent to the AI to be summarised.'
                : 'AI is off for this project. Nothing is sent to an AI.'}
          </p>
        </div>
      </div>
      {asking && server.data?.provider && (
        <ConfirmDialog
          title="Are you sure?"
          confirmLabel="Turn on AI"
          pending={setAi.isPending}
          error={setAi.error}
          returnFocusTo={() => toggle.current}
          onCancel={() => {
            setAi.reset()
            setAsking(false)
          }}
          onConfirm={() =>
            setAi.mutate(true, { onSuccess: () => setAsking(false) })
          }
        >
          <p>
            Chats and cards in this project will be sent to{' '}
            {server.data.provider}.
          </p>
        </ConfirmDialog>
      )}
    </>
  )
}
