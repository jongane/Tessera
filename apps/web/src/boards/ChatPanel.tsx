import type { Chat, Project } from '@tessera/shared'
import { lazy, type ReactNode, Suspense, useState } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { useChatSummary, useServerAi } from '../api/ai'
import { Button } from '../ui/Button'
import { DropOutline } from '../ui/DropOutline'
import { useFileDrop } from '../ui/use-file-drop'
import { Loading } from '../ui/Loading'
import type { MessageOutbox } from './message-outbox'
import type { Dock } from './panel-layout'
import { SummariseDialog, SummaryPanel } from './AiSummary'
import { useAttach } from './use-attach'

// The message list and box bring the rich-text editor with them, so they load
// only when a chat is opened.
const ChatMessages = lazy(() => import('./ChatMessages'))

const DOCKS: { value: Dock; label: string }[] = [
  { value: 'right', label: 'Right' },
  { value: 'left', label: 'Left' },
  { value: 'bottom', label: 'Bottom' },
]

// One chat: its title, its card (from `cardPart`) and its messages. The panel
// does not know where it sits, so it can later float or open in its own
// window (docs/web-app.md, section 3).
export function ChatPanel({
  chat,
  project,
  outbox,
  cardPart,
  dock,
  onDock,
  onClose,
  jumpTo,
  onJumped,
}: {
  chat: Chat
  project: Project
  // Unsent text and messages on their way, kept while the board is open.
  outbox: MessageOutbox
  cardPart: ReactNode
  dock: Dock
  onDock: (dock: Dock) => void
  onClose: () => void
  // A message to bring into view (from "from chat" in a card's files), and
  // what to do once that is done.
  jumpTo?: string | null
  onJumped?: () => void
}) {
  // Files dropped anywhere on the panel go into the message box.
  const attach = useAttach(outbox, chat.id)
  const drop = useFileDrop((files) => attach(files))
  const serverAi = useServerAi()
  const aiIsOn = project.aiEnabled && serverAi.data?.available === true
  const ai = useChatSummary(chat.id)
  const [asking, setAsking] = useState(false)
  return (
    <aside
      aria-label={`Chat: ${chat.title}`}
      {...drop.handlers}
      className="relative flex h-full min-h-0 flex-col bg-surface"
    >
      {drop.dragging && <DropOutline />}
      <div className="flex items-center gap-1 border-b border-line px-3 py-2">
        <h2 className="min-w-0 flex-1 truncate font-semibold">{chat.title}</h2>
        <DockMenu dock={dock} onDock={onDock} />
        <button
          type="button"
          aria-label="Close chat"
          onClick={onClose}
          className="flex size-9 items-center justify-center rounded-md text-muted hover:bg-subtle hover:text-ink"
        >
          <span aria-hidden="true">✕</span>
        </button>
      </div>
      {aiIsOn && (
        <div className="flex items-center gap-2 border-b border-line px-3 py-1.5">
          <p className="min-w-0 flex-1 text-sm text-muted">
            AI is on for this project
          </p>
          <Button variant="secondary" onClick={() => setAsking(true)}>
            Summarise
          </Button>
        </div>
      )}
      {asking && (
        <SummariseDialog
          timeZone={project.timeZone}
          onOpenChange={(open) => !open && setAsking(false)}
          onAsk={(request) => {
            setAsking(false)
            void ai.start(request)
          }}
        />
      )}
      <div className="flex max-h-48 shrink-0 flex-col gap-3 overflow-y-auto p-3 empty:hidden">
        {cardPart}
      </div>
      <Suspense fallback={<Loading />}>
        <ChatMessages
          chat={chat}
          projectId={project.id}
          outbox={outbox}
          aboveBox={(post) =>
            ai.summary && (
              <SummaryPanel
                summary={ai.summary}
                projectId={project.id}
                canPost={aiIsOn}
                onStop={ai.stop}
                onPost={() => {
                  post(ai.summary!.text)
                  ai.close()
                }}
                onClose={ai.close}
              />
            )
          }
          jumpTo={jumpTo ?? undefined}
          onJumped={onJumped}
        />
      </Suspense>
    </aside>
  )
}

function DockMenu({
  dock,
  onDock,
}: {
  dock: Dock
  onDock: (dock: Dock) => void
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger
        aria-label="Dock the panel"
        className="flex size-9 items-center justify-center rounded-md text-muted hover:bg-subtle hover:text-ink"
      >
        <span aria-hidden="true">⇄</span>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          className="min-w-40 rounded-lg border border-line bg-surface p-1 shadow-lg"
        >
          <DropdownMenu.Label className="px-3 py-1.5 text-xs font-semibold text-muted">
            Dock the panel
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={dock}
            onValueChange={(value) => onDock(value as Dock)}
          >
            {DOCKS.map(({ value, label }) => (
              <DropdownMenu.RadioItem
                key={value}
                value={value}
                className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 outline-none data-highlighted:bg-subtle"
              >
                <span aria-hidden="true" className="w-3">
                  <DropdownMenu.ItemIndicator>✓</DropdownMenu.ItemIndicator>
                </span>
                {label}
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}
