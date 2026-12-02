import {
  chatSummaryRequestSchema,
  type ChatSummaryRequest,
} from '@tessera/shared'
import { type FormEvent, useState } from 'react'
import { SUMMARY_CAPPED, SUMMARY_LIMITED, type SummaryState } from '../api/ai'
import { Alert } from '../ui/Alert'
import { Button } from '../ui/Button'
import { Dialog, DialogClose } from '../ui/Dialog'
import { checkForm } from '../ui/form-errors'
import { TextField } from '../ui/TextField'
import { startOfDayIn } from './day-start'
import { MessageBody } from './message-markdown'

// "Summarise" in a chat: pick the range, and optionally what to focus on.
// `timeZone` is the project's, so "since 9 November" means the same moment
// for everyone in the project.
export function SummariseDialog({
  timeZone,
  onAsk,
  onOpenChange,
}: {
  timeZone: string
  onAsk: (request: ChatSummaryRequest) => void
  onOpenChange: (open: boolean) => void
}) {
  const [since, setSince] = useState(false)
  const [day, setDay] = useState('')
  const [focus, setFocus] = useState('')
  const [errors, setErrors] = useState<Record<string, string>>({})

  function submit(event: FormEvent) {
    event.preventDefault()
    if (since && day === '') {
      setErrors({ since: 'Pick a date' })
      return
    }
    const checked = checkForm(chatSummaryRequestSchema, {
      focus,
      ...(since && { since: startOfDayIn(day, timeZone) }),
    })
    if (!checked.ok) {
      setErrors(checked.errors)
      return
    }
    const { focus: words, since: from } = checked.data
    onAsk({ ...(from && { since: from }), ...(words && { focus: words }) })
  }

  return (
    <Dialog open onOpenChange={onOpenChange} title="Summarise this chat">
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <fieldset className="flex flex-col gap-2">
          <legend className="font-semibold">Range</legend>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="range"
              checked={!since}
              onChange={() => setSince(false)}
            />
            Whole chat
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="range"
              checked={since}
              onChange={() => setSince(true)}
            />
            Since
          </label>
          {since && (
            <TextField
              label="Since date"
              type="date"
              value={day}
              onChange={(event) => setDay(event.target.value)}
              error={errors['since']}
              hint={`From the start of that day (${timeZone}).`}
            />
          )}
        </fieldset>
        <TextField
          label="Focus on"
          value={focus}
          onChange={(event) => setFocus(event.target.value)}
          error={errors['focus']}
          hint="Optional, e.g. invoice, deadline. Covers only the parts of the chat about these words."
        />
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="secondary">Cancel</Button>
          </DialogClose>
          <Button type="submit">Summarise</Button>
        </div>
      </form>
    </Dialog>
  )
}

// The summary, shown as it is written, above the message box. Only the
// person who asked sees it, until they post it to the chat.
export function SummaryPanel({
  summary,
  projectId,
  canPost,
  onStop,
  onPost,
  onClose,
}: {
  summary: SummaryState
  projectId: string
  // False once AI is switched off for the project: nothing more from the AI
  // goes into the chat, but the person can still copy the text.
  canPost: boolean
  onStop: () => void
  onPost: () => void
  onClose: () => void
}) {
  const { status, text, error, capped, limited } = summary
  const finished = status === 'done' || status === 'stopped'
  return (
    <section
      aria-label="AI summary"
      className="mb-3 flex max-h-64 flex-col gap-2 rounded-lg border border-line bg-subtle p-3"
    >
      {error && <Alert>{error}</Alert>}
      {text !== '' && (
        <div className="min-h-0 overflow-y-auto">
          <MessageBody markdown={text} projectId={projectId} />
        </div>
      )}
      {capped && (
        <p role="status" className="text-muted">
          {SUMMARY_CAPPED}
        </p>
      )}
      {limited && (
        <p role="status" className="text-muted">
          {SUMMARY_LIMITED}
        </p>
      )}
      {status === 'writing' && text === '' && (
        <p className="text-muted">Writing the summary…</p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {status === 'writing' && (
          <Button variant="secondary" onClick={onStop}>
            Stop
          </Button>
        )}
        {finished && text !== '' && (
          <>
            {canPost && <Button onClick={onPost}>Post to chat</Button>}
            <Button variant="secondary" onClick={() => copy(text)}>
              Copy
            </Button>
          </>
        )}
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </section>
  )
}

function copy(text: string) {
  void navigator.clipboard?.writeText(text).catch(() => {})
}
