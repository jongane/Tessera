# Web API

The API is what the web app (and anything else) talks to. Every address starts with `/api`, and request and response bodies are JSON. When the API runs locally, it is at http://localhost:3000/api.

Status: every feature the API has so far can be reached through these endpoints. Chat messages and live updates are built (see "Messages" and "Live updates" below). Files on cards and files on messages (including pending files uploaded into the message box) are built (see "Files" and "Messages" below). The AI provider layer, the AI switch and chat summaries are built (see "AI" below); project questions come later.

## How signing in works

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    participant D as Database
    B->>A: POST /api/auth/sign-in (email, password)
    A->>D: Find the account, check the password hash
    A->>D: Save a new session (only a hash of its token)
    A-->>B: 200, and a cookie holding the token
    B->>A: Any later request (the cookie is sent automatically)
    A->>D: Find the session by the token's hash
    A-->>B: The answer, or 401 if the session ended
```

- **The cookie** is called `tessera_session`. It is `HttpOnly`, so scripts on a page cannot read it. It is also `SameSite=Lax`, so other websites cannot make the browser send it with their forms. In production it is also `Secure`, so it is only sent over HTTPS.
- **Sessions last 30 days** and move forward while they are used. Signing out ends the session. Changing your password ends all your sessions, but keeps the browser that made the change signed in.
- **Passwords** are at least 10 characters. They are stored only as a scrypt hash: a one-way scramble that is slow to compute on purpose, so a stolen database is very hard to guess passwords from.
- **Guessing is slowed down.** After 5 failed sign-ins for one email in 15 minutes, that email has to wait. The answer is 429 with a `Retry-After` header giving the wait in seconds. A wrong password and an unknown email get the same answer, so nobody can check which emails have accounts by trying to sign in.
- **Sign-up** is open to anyone unless a server admin switches it off. The first account on a new server becomes its server admin, and can always be made.

## Answers you can get

| Code | Meaning |
|---|---|
| 200 / 201 / 204 | Done (201: something was created, 204: done, nothing to send back) |
| 400 | The input is wrong; `message` says what. Unknown fields are refused too, and so is a hidden NUL character (see "Text with a hidden character") |
| 401 | Not signed in, or the session has ended |
| 403 | Signed in, but not allowed (for example, not a project admin) |
| 404 | Not found, or in a project you are not a member of. The two are not told apart, so nobody can find out which projects exist |
| 409 | Clashes with something, for example the email already has an account, or someone changed the same card or message at the same time (see "Two people at once") |
| 413 | A file is bigger than the limit (see "Files") |
| 429 | Too many failed sign-ins; wait and try again |

## Two people at once

Every request that changes a card, or a message or its files, runs as one database transaction. When it collides with another person's change (the database reports a deadlock or a serialization failure, or the change waited so long behind someone else's large change that its transaction expired), the API quietly runs the whole change again, up to 3 more times (`retryOnCollision` in `apps/api/src/common`). If it still collides, the answer is 409 "Someone changed this card at the same time. Try again." and nothing was changed. Nothing needs to be done differently in the request; sending it again is safe. To make collisions rare, deleting a card and moving a card tree both lock the cards they touch in id order.

**Messages** work the same way, with their own wording: a message change that still collides after 3 retries answers 409 "Someone changed this message at the same time. Try again." (`MESSAGE_CHANGED_AT_THE_SAME_TIME_MESSAGE` in `@tessera/shared`), never the card wording, and nothing was changed. This covers sending a message (with its files), editing it, deleting it, removing one of its files, and uploading a pending file. Every change to a message's files, and editing and deleting a message, lock the message row first and then its files, so they never wait on each other in a loop. Two removals of the last two files of a message with no text: one gets 204, the other the 400 "A message needs text or at least one file. Delete the message instead.". Deleting a message while one of its files is removed: both end cleanly (204 or 404, and 200), with no 500 and no file left. Editing the text to blank while the last file is removed: the message never ends up with neither text nor files.

What a request does is decided from values read after the cards are locked, never from values read before it waited (agreed 2026-11-14, Jon). So a card move, the subtask depth limit, the number of a new subtask, and the text of a checklist item turned into a subtask all use what the other change left. The cards a delete or a move touches are locked in id order, and locking repeats until every card the request now names is held. Changing or removing a project member is retried on collision in the same way.
- **Deleting a card whose direct subtasks changed** after the request was built (a subtask added, moved away, or gained or lost subtasks of its own) gets 409 "Someone changed this card at the same time. Try again." and nothing is changed. The choices in the body were made for the old subtasks, so the person must look again.
- **Changing a card that was deleted while the request waited** (renaming it, logging time, adding a subtask, changing an assignee, a label, a checklist or a timer) gets 404 "Card not found". Turning a checklist item into a subtask twice at the same moment makes one subtask; the second request gets 404 "Checklist item not found".
- **A checklist item deleted while it is being turned into a subtask** gets 404 "Checklist item not found". **A label deleted while it is being added to a card** gets 404 "Label not found", never 500: adding a label holds the label (`FOR SHARE`) until the change finishes.
- **A person removed from the project while their change waits** gets 404 "Card not found", like any outsider. This covers deleting a card and an uploader removing their own file.
- **Deleting a card while one of its direct subtasks is deleted** (with any choice) at the same moment gets the 409 above. If only a deeper subtask or the card's old parent is deleted while a card moves, the move still succeeds.
- **Files changed while the delete dialog was open.** See `filesSeen` under `DELETE /api/cards/:cardId`.
- **Large card trees.** There is no limit on how many subtasks a card has. Deleting a card and moving a card tree each get 30 seconds for their transaction, instead of the usual 5.
- **Known gap** ([issue #46](https://github.com/jongane/tessera/issues/46)): some older same-moment collisions can still answer 500 instead of 404 or 409: assigning, placing a card at a position, editing checklist items, and deleting the same label twice. Also, a card with more than about 1,600 direct subtasks cannot be deleted yet, because the request body would pass the size limit.

## Text with a hidden character

A NUL character (code 0, written `\u0000`) is invisible, and PostgreSQL cannot store it, so it is refused everywhere (agreed 2026-11-08, Jon).
- **Every text field** in the shared rules (`packages/shared`) refuses it with the message "This contains a hidden character that can’t be saved". This message comes before any other for the same field (for example before "too short"), and the web forms show it under the field, because they use the same rules. New text fields start from `textWithoutNul()` (in `packages/shared/src/text.ts`), not plain `z.string()`.
- **The whole API** also refuses it with 400 and the same message, wherever it is in the text of the request: a body field name or value, a query value (for example the card search `q`) or a part of the URL (for example `by-code/:code`). This check runs before the other input rules, so a field added later that forgets the shared rule still gets a clear 400 and never a 500. It runs after the sign-in check, so someone not signed in gets 401 "Please sign in" instead, which tells a stranger nothing (agreed 2026-11-08, Jon).
- **A file's contents are not checked.** They are raw bytes, and many files (every PNG, for one) contain NUL bytes. Only the text around a file is: the file's name, and the names of the form fields. The global check runs before the upload form is read and does not see the file's name, so the files code checks the name with the shared `fileNameSchema` and gives the same message (agreed 2026-11-14).
- **Two exceptions.** Sign-in `password` and change-password `currentPassword` may hold one, as before, because they are only compared with the stored hash and never saved as text. A new password (sign-up `password`, change-password `newPassword`) refuses it.
- Other control characters, and tabs, new lines and emoji, are still accepted.

## Live updates

The API tells open browser tabs that something changed, so screens stay current without waiting for a reload. It does this with **signals, then reload**: a signal says only *what* changed, never the data itself. The browser then loads that piece again through the normal endpoints above, so every reload goes through the same permission checks as any other request. Nothing private travels over the live connection. The reasons are in [ADR 0002](adr/0002-live-updates-signals-then-reload.md).

### Connecting

- The live connection uses Socket.IO at the path `/socket.io`, on the same address as the API (so there is still no CORS, see [ADR 0001](adr/0001-web-app-and-api-on-one-origin.md)). It is not under `/api`.
- The session cookie is checked when the connection is made (the handshake). A connection without a valid session is refused with the error "Please sign in".
- Signing out ends that session's live connections straight away. So does changing the password: it ends the person's other sessions, and the live connections of every session it ended are closed, including the browser that made the change, which then reconnects with its new session.
- Sessions that expire are swept every `LIVE_SESSION_SWEEP_MS` milliseconds (default 30000; a value from 1000 to 86400000 is used, anything else gives 30000; read once when the API starts), and the live connections of an expired session are closed, without waiting for it to ask for anything. This is the only setting for live updates, an optional environment variable of the API.
- A `join-board` from a session that has ended or expired gets `{ ok: false }` and its connection is closed.
- The MVP runs on one server. Running several servers would need a shared message layer (Redis) so a signal reaches tabs connected to another server; that is left for later.

### Rooms

A signal goes to a **board's room**. A tab is in one board's room at a time, because it shows one board at a time. If a tab asks for several boards in quick succession, the last board asked wins: an earlier join that is answered later gets `{ ok: false }` and leaves the tab out of that room. Someone removed from the project while a join is being answered is left out too.

| Message from the browser | What it does | Answer |
|---|---|---|
| `join-board` with `{ boardId }` | Joins that board's room, and leaves the one it was in. Allowed only for a member of the board's project | `{ ok: true }`, or `{ ok: false }` for a board that does not exist, a project you are not a member of, or a body that is not a board id. The server never says which |
| `leave-board` | Leaves the current board's room | `{ ok: true }` |

A connection that is not in a room receives nothing. Rooms are forgotten when a connection drops, so the browser joins again once it is back. Someone removed from a project (or who leaves it) leaves that project's boards' rooms at once, without reconnecting, and gets no more signals.

### Signals

The server sends the event `signal` to everyone in the board's room:

```json
{ "type": "card", "boardId": "…", "cardId": "…", "by": "Ab12…" }
```

| Field | Meaning |
|---|---|
| `type` | `card`, `board`, `chats`, `message` or `project` (see below) |
| `boardId` | The board whose room gets the signal. Always present |
| `cardId` | Only with `card`: the card that changed |
| `chatId`, `messageId` | Only with `message`: the message that changed, and its chat |
| `by` | The id of the connection that made the change (see `X-Live-Connection`), or `null` when the save did not say. A signal never holds text, names or other card content |

| Type | Means | What the browser reloads |
|---|---|---|
| `card` | A card changed | The board; and the card panel, if it shows that card |
| `board` | A card came, went or moved on the board | The board |
| `chats` | The board's list of chats changed | The sidebar's chat list |
| `message` | A message was sent, edited or deleted | That chat's messages. A message older than the latest page is loaded with `GET /api/messages/:messageId` and replaced in place |
| `project` | Something about the project itself changed (for now, AI was switched on or off) | The project data, so an open chat panel shows or hides Summarise at once |

**Who sends which signal.** A signal is sent only after a save worked. A refused or failed save (400, 403, 404, 409) sends none, and neither does sending the same message again (the answer 200 above).

- **Cards.** Creating, editing (title, description, estimate, priority, due date and so on), moving, completing, reopening, deleting; changing assignees, the owner or labels on a card; changing a checklist or one of its items; changing a subtask or a time entry; starting or stopping a timer. Each sends a `card` signal for the card. Attaching a file to a card or removing one sends `card` for that card. Files on messages send the signals described under "Messages" below. Deleting a card with `moveFilesTo` also sends `card` for the card that took the files. Creating, moving and deleting a card also send `board`. When a deleted card's subtasks are moved under a new parent, that parent card gets a `card` signal and its board a `board` signal too.
- **Cards above it.** A card's progress, time and totals show on the cards above it (its parents), so each of those parents gets a `card` signal too. A change that touches cards on two boards (a subtask on another board, a parent's totals, moving a card with its subtasks under another parent) sends signals to both boards' rooms.
- **Chats.** Creating a chat sends `chats`. Linking a chat to a card, or unlinking it, sends `chats`, and `card` for each card it was or is on. Creating or deleting a card, or making a subtask from a checklist item, also sends `chats`, because a card comes with its own chat.
- **Messages.** Sending, editing and deleting a message send `message` with `chatId` and `messageId`. Sending a message (with or without files) and deleting one also send `card` for the card the chat is linked to, if any, because that card's Files section lists the chat's files. Removing a file from a message (`DELETE /api/files/:fileId`) sends `message` for that message, and `card` for the chat's card if there is one. Uploading a pending file (`POST /api/chats/:chatId/files`) and removing a pending file send nothing, because nobody else can see a pending file. Editing a message sends `message` only.
- **Columns.** Changing a column's done flag (`PATCH /api/columns/:columnId`) sends `board`.
- **Project.** Switching AI on or off (`PUT /api/projects/:projectId/ai`) sends `project` to the room of every board of the project (decided 2026-11-29), so open chat panels follow. An open project settings page is not live; it shows the change when it is next opened. Asking for a summary sends no signal.
- **Not live.** Other project-wide changes (labels, members, project settings, the project list) send no signals. Screens show them when you come back to the browser tab ([web-app.md](web-app.md) section 6).

### `X-Live-Connection`

Every save the web app sends carries the header `X-Live-Connection` with the id of that tab's live connection. The server copies it into the `by` of the signals the save causes, so the tab that made the change can ignore its own signal (its screen is already up to date). The header is optional, but it is checked: it must name a live connection of the same signed-in session as the save. Otherwise (missing, made up, or another person's connection id) `by` is `null` and everyone, the sender included, reloads. No other value ever reaches a signal.

## Endpoints

### Accounts and sign-in

| Method and path | Who | What it does |
|---|---|---|
| `POST /api/auth/sign-up` | Anyone (unless sign-up is off) | Body `{ email, displayName, password }`. Creates the account and signs it in |
| `POST /api/auth/sign-in` | Anyone | Body `{ email, password }`. Signs in |
| `POST /api/auth/sign-out` | Anyone | Ends this browser's session |
| `GET /api/auth/me` | Signed in | The signed-in person: `{ id, email, displayName, isServerAdmin }` |
| `POST /api/auth/password` | Signed in | Body `{ currentPassword, newPassword }`. Changes the password |

### Server settings

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/server/settings` | Anyone | `{ signUpOpen, fileSizeLimitBytes }`: whether the sign-up page shows itself, and the largest file in bytes (from the `FILE_SIZE_LIMIT_MB` environment variable, default 100 MB), so the web app can refuse a file that is too big before sending it |
| `PATCH /api/server/settings` | Server admins | Body `{ signUpOpen }`. Switches sign-up on or off. Answers like `GET`. The file size limit cannot be changed here |
| `GET /api/server/ai` | Signed in (401 otherwise) | `{ available, provider }`. `available` is false when the server admin has not set up AI, and `provider` is then null. Otherwise `provider` is `"Claude (Anthropic)"` or `"Local model"`. It never holds the key, the model or the address. The web app uses it to grey out the AI switch and to name the provider in the "Are you sure?" box |

The AI settings (`AI_PROVIDER` and the rest) are environment variables, so they cannot be changed through the API (see "AI" below).

### Project members

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/projects/:projectId/members` | Members | Everyone in the project, admins first, then by name |
| `POST /api/projects/:projectId/members` | Project admins | Body `{ email, role? }`. Adds the person who has an account with that email. `role` is `MEMBER` (the default) or `ADMIN` |
| `PATCH /api/projects/:projectId/members/:userId` | Project admins | Body `{ role }`. Changes someone's role |
| `DELETE /api/projects/:projectId/members/:userId` | Project admins, or the person themselves (leaving) | Removes someone. Their card assignments go, and a timer they have running in the project is stopped and its time saved |

A project always keeps at least one admin: making the last admin a member, or removing or leaving as the last admin, gets 409.

Email invitations and "forgot password" need the server to send email, so they come later.

### Projects

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/projects` | Signed in | The projects you are a member of, by name |
| `POST /api/projects` | Signed in | Body `{ name, code, description? }`. Creates a project, with you as its admin. `code` is 2 to 6 letters (e.g. `WEB`). `ADMIN` is not allowed, because `/admin` is the server settings screen |
| `GET /api/projects/suggest-code?name=...` | Signed in | `{ code }`: the first free code made from a project name, for the "new project" form |
| `GET /api/projects/:projectId` | Members | One project. Every project answer (the list, create, `by-code`, this one and `PATCH`) has `aiEnabled`: true when a project admin has switched AI on, false for every new project |
| `GET /api/projects/by-code/:code` | Members | A project by its code. Old codes work too |
| `PATCH /api/projects/:projectId` | Project admins | Body `{ code?, timeZone?, relationColours? }`. Changes the code (old card numbers keep working), the time zone (e.g. `Europe/London`), or some of the relationship colours: `relationColours` has any of `selected`, `parent`, `subtask`, `deeperSubtask` and `sibling`, each one of the 10 label colours or `DARK`. Projects answer with all five in `relationColours` |

### Boards and columns

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/projects/:projectId/boards` | Members | The project's boards, by name |
| `POST /api/projects/:projectId/boards` | Members | Body `{ name }`. Creates a board with the columns To do, In progress and Done, and its general chat |
| `GET /api/boards/:boardId` | Members | The board with its `columns` in order, each with its `cards` from top to bottom. Each card also has its `number` (`WEB-12`), `labels` (by name), `assignees` (owner first), `checklistProgress` `{ done, total }`, `subtaskProgress` `{ complete, total }` (direct subtasks only) and `chatId`, so the board needs no request per card |
| `PATCH /api/columns/:columnId` | Members | Body `{ isDone }`. Marks a column as a done column, or not |

### Cards

| Method and path | Who | What it does |
|---|---|---|
| `POST /api/columns/:columnId/cards` | Members | Body `{ title, description?, chatId? }`. Creates a card at the bottom of the column, with the next number and its own chat. With `chatId`, the card takes that chat instead of a new one ("Create a card for this chat?"). The chat must be on the same board and not linked to a card, and can't be the general chat (409) |
| `GET /api/cards/:cardId` | Members | The card, with its full `number` (e.g. `WEB-12.1`) and its `chat` |
| `GET /api/projects/:projectId/cards?q=...&limit=20` | Members | Finds cards on any board of the project, for example to pick a new parent. `q` (1 to 100 characters) is a card number (`WEB-12`, just `12`, an old number or an old project code) or words from a title, in any letter case. Answers `{ cards }`, at most `limit` (1 to 50, default 20): the card with that number and then its subtasks, then cards whose title contains `q` (the newest ones, when more match than fit), each group in number order, each with `id`, `number`, `title`, `boardId`, `boardName`, `isComplete` and `depth` (0 for a top-level card) |
| `GET /api/cards/by-number/:number` | Members | A card by its number, e.g. `WEB-12`. Old numbers and codes work too |
| `PATCH /api/cards/:cardId` | Members | Body with any of `title`, `description` (empty clears it), `priority` (`NONE`, `LOW`, `MEDIUM`, `HIGH` or `URGENT`), `due` and `estimateMinutes` (null clears it). `due` is `{ "date": "2026-11-02" }`, `{ "at": "2026-11-02T17:00:00+01:00" }` (the offset is required) or null. Everything is checked before anything changes. Answers with the card |
| `POST /api/cards/:cardId/move` | Members | Body `{ columnId, position?, confirmOpenSubtasks? }`. Moves the card to another column on its board, or to another place in its own column. `position` 0 is the top; past the end, or left out, is the bottom. Into a done column completes it; out of one reopens it. Moving between columns is recorded in the card's history; reordering within a column is not |
| `POST /api/cards/:cardId/complete` | Members | Body `{ confirmOpenSubtasks? }`. Completes the card. Answers `{ card, doneColumnId }`: the done column to offer moving it to, or null |
| `POST /api/cards/:cardId/reopen` | Members | Reopens the card |
| `DELETE /api/cards/:cardId` | The card's creator, or a project admin | Deletes the card; its chat is kept, unlinked. A card with subtasks needs body `{ subtasks: { "<subtask id>": { "action": "delete" or "standalone" } or { "action": "move", "parentId": "..." } } }` with a choice for each direct subtask. When the card, or a subtask chosen for deletion, has files, the request must say what happens to them, with exactly one of the queries `?files=delete` or `?moveFilesTo=<cardId>`; without one the answer is 400 "Choose what happens to this card’s files", and nothing is deleted. Bad queries keep their own messages: giving both gets 400 "Choose either to delete the files or to move them, not both", and any `files` value other than `delete`, or `files` given twice, gets 400 "files: Invalid input: expected \"delete\"". With `files=delete` the files are deleted with the card (their stored objects too, once the card is gone). With `moveFilesTo` they move to that card instead, in the same transaction as the delete, and that card's Activity gets a `FILE_MOVED` line for each. The card must be in the same project and not be one of the cards being deleted: else 404 "Card not found" or 400 "Pick a card that is not being deleted", and nothing is deleted. The files of subtasks chosen for deletion are handled the same way. The body may also carry `filesSeen`, a whole number of 0 or more: how many files the dialog showed on the card and the subtasks chosen for deletion. It is checked only with `files=delete` or `moveFilesTo`, and only when sent. If the count now is different, the answer is 409 "Someone changed this card at the same time. Try again." and nothing changes. If the card's direct subtasks changed since the request was built, the answer is the same 409 and nothing is deleted (see "Two people at once") |

Completing a card, or moving it into a done column, while some of its direct subtasks are open gets 409 with `openSubtasks` (how many). Send the request again with `confirmOpenSubtasks: true` to go ahead. Deleting a card with logged time gets 409 "Cards with logged time cannot be deleted" with `loggedMinutes`. The check runs inside the delete transaction, with the cards locked, so a timer stopped at the same moment gets this 409, never a 500.

### Chats

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/boards/:boardId/chats` | Members | The board's chats: the general chat first, then the others oldest first |
| `POST /api/boards/:boardId/chats` | Members | Body `{ title }`. Creates a chat that is not linked to a card |
| `PUT /api/chats/:chatId/card` | Members | Body `{ cardId }`. Links the chat to a card on the same board. A card has at most one chat, and the general chat can't be linked (409) |
| `DELETE /api/chats/:chatId/card` | Members | Removes the link. The chat and the card are both kept |

### Messages

A chat's messages. The text of a message is Markdown. Only project members may use these endpoints: for anyone else, a chat gives 404 "Chat not found" and a message gives 404 "Message not found", so nobody can tell whether it exists. Every project member can read and post in every chat of the project; private chats come after the MVP (agreed 2026-11-09).

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/messages/:messageId` | Members | One message as it is now, in the same shape as in the list above. It lets a screen refresh an older message it kept after someone edited or deleted it (see "Live updates"). Non-members and unknown ids get 404 "Message not found"; an id that is not a UUID gets 400 |
| `GET /api/chats/:chatId/messages?before=<messageId>` | Members | `{ messages, hasOlder }`: the newest 50 messages, oldest first. With `before`, the 50 sent just before that message, in the same order. They are ordered by time and then id, so messages sent at the same moment are never repeated or missed between pages. A `before` that is not a message id gets 400; one that is not a message of this chat gets 404 "Message not found" |
| `POST /api/chats/:chatId/messages` | Members | Body `{ body, id?, fileIds?, aiSummary? }`. Sends a message, written by you. `aiSummary` is optional; `true` marks the message as a posted AI summary (saved as `isAiSummary`, shown with an "AI summary" tag). A new message with `aiSummary: true` is accepted only while AI is on for the project; otherwise the answer is 403 "AI is off for this project." and nothing is saved (agreed 2026-12-02). Sending again a message that is already saved (same `id`, see below) is not a new post, so it still answers 200 with the saved message after AI is switched off (agreed 2026-12-02). It changes nothing else about the message. Posting a tagged summary and switching AI off are put in order: switching off waits for tagged posts that are already being saved, and those keep their tag; a tagged post that starts saving after AI was switched off gets the 403 above and nothing is saved. Editing the message removes the tag (`isAiSummary` becomes false). Answers 201 with the message. `id` is optional: a UUID the browser makes for the message, so that sending it again ("Try again") never saves it twice. If a message with that `id` already exists in this chat, written by you, the answer is 200 with that message and its files, and nothing changes, whatever `fileIds` it carries. The same message sent twice at once, with files, answers both requests with the saved message (one 201, one 200), never the 400 below. `fileIds` is optional: 0 to 10 different UUIDs of your own pending files in this chat (see "Files"). In one transaction the message is saved and each of those files becomes the message's file. A `fileIds` entry that is not your pending file in this chat (someone else's, another chat's, one already sent, removed or swept, or an unknown id) gets 400 "A file is no longer there. Remove it and try again." and nothing is saved, the message included. More than 10, or a repeated id, gets 400 (the first with "A message can have at most 10 files"). Two sends naming the same pending file at once: one saves, the other gets the 400 above. If the `id` belongs to another person's message or to a message in another chat, the answer is 409 "This message id is already used" (agreed 2026-11-10) |
| `PATCH /api/messages/:messageId` | The author only | Body `{ body }`. Edits the message, sets `editedAt` and answers with it. Editing is text only and never changes the message's files. The text may be blank only while the message has files; otherwise it gets 400 "Write a message or attach a file". Anyone else, a project admin included, gets 403 "Only the author can edit a message". Removing a file (see "Files") is the one change a project admin can make to someone else's message. A deleted message gets 409 "This message was deleted". No history of earlier texts is kept (agreed 2026-11-09) |
| `DELETE /api/messages/:messageId` | The author, or a project admin | Marks the message deleted: sets `deletedAt` and `deletedBy`, keeps the text, **removes its files** and answers with the message, which has `files: []`. The file rows go in the same transaction; their stored objects are deleted after it commits. If deleting an object fails, the failure is logged and the answer is still 200. Another member gets 403 "Only the author or a project admin can delete a message". A message that is already deleted gets 409 "This message was deleted". A delete is final (agreed 2026-11-09) |

Each message has `id`, `chatId`, `body`, `isAiSummary` (false unless it was posted from an AI summary and not edited since), `createdAt`, `editedAt` (null until edited), `deletedAt` (null until deleted), `author` and `deletedBy` (each `{ id, displayName }`, or null when nobody is recorded, for example once that account is deleted), and `files`: the message's files in upload order, each in the file shape described under "Files" (an empty list for a message without files and for a deleted one). `GET /api/messages/:messageId` and the list include `files` without an extra query per message. A deleted message is still listed, with its text, because the web app shows it crossed out (agreed 2026-11-09); its files are gone.

The body has its spaces at both ends dropped. It may be blank only when the message has at least one file: with no file, blank text is refused with 400 "Write a message or attach a file" (the shared rule, so the message box says the same). It is at most 10,000 characters (more gives 400 "Use at most 10000 characters"). It may nest lists and quotes (counted together) at most 10 levels deep, counted the way Markdown reads the text: quote marks count with or without spaces after them (`>>>>>>>>>>>x` is 11 levels), lists nested inside quotes by indenting count, anything inside a code block (fences are read the way CommonMark reads them, also inside quotes and list items) and divider lines such as `- - -` or `***` do not, and when it is unclear the rule refuses (agreed 2026-11-10); 10 is accepted, and deeper gives 400 "Use at most 10 levels of lists and quotes" (agreed 2026-11-10; the wording is the current proposal, the owner has not objected). The characters `<`, `>` and `&` are kept as typed in the stored text, except for the escapes Markdown needs for the text to read back as typed. The text is escaped as it is written: a line that starts with something Markdown would turn into formatting (`#`, `>`, `-`, `+`, `1.` or `1)`) gets a backslash, and an `&` that looks like the start of an entity (such as `&lt;`) is escaped, so a typed `&lt;` is stored as `&amp;lt;`. Plain `<`, `>` and `&` stay as typed, and code is never touched (agreed 2026-11-10). It follows the shared rules in `packages/shared` (`newMessageSchema` for sending, `messageBodyRequestSchema` for editing), so the web app's message box gives the same answer, and a hidden NUL character is refused like everywhere else (see "Text with a hidden character").

### AI

The server admin sets AI up for the whole server with environment settings, read once when the API starts ([ADR 0004](adr/0004-ai-set-up-per-server-behind-a-provider-layer.md)). They are listed in `apps/api/.env.example`. With no `AI_PROVIDER`, AI is not set up: the API starts as normal, nothing is ever sent to an AI service, and a project admin cannot switch AI on.

| Setting | Meaning |
|---|---|
| `AI_PROVIDER` | `anthropic` (Claude) or `openai-compatible` (a local model such as Ollama, LM Studio or vLLM). Left out: AI is not set up |
| `AI_MODEL` | The model. Optional for Claude (default `claude-opus-5-5`; another such as `claude-sonnet-5-5` can be named). Required for `openai-compatible` |
| `AI_API_KEY` | The key. Required for Claude, optional for a local model. Never returned by the API, never stored in the database |
| `AI_BASE_URL` | Required for `openai-compatible`, e.g. `http://localhost:11434`. The API calls `/v1/chat/completions` on it |
| `AI_REQUESTS_PER_HOUR` | How many AI requests one person may make an hour, in all projects together. Default 30 |
| `AI_MAX_INPUT_CHARS` | The most characters sent to the AI for one request. Default 400,000 (about 100,000 tokens). Lower it for small local models |

A wrong setting (an unknown provider, a missing key, model or address, or a number that is not a whole number of 1 or more) stops the API from starting, with a message that names the setting but never shows its value.

All AI calls go through a small provider layer (`AiProvider`), never straight from feature code. The Claude provider streams the text, uses adaptive thinking at `low` effort (summaries are simple) and treats a refusal as "declined". The OpenAI-compatible provider streams from `AI_BASE_URL` with plain HTTP and treats a `finish_reason` of `content_filter` as "declined" too. Tests use a fake provider, so no test or CI run calls a real AI service.

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/server/ai` | Signed in | Whether AI is set up (see "Server settings" above) |
| `PUT /api/projects/:projectId/ai` | Project admins | Body `{ enabled }` (true or false, nothing else). Switches AI on or off for the whole project and answers `{ enabled }`. Switching on saves who did it (`enabledById`) and when (`enabledAt`). A member who is not an admin gets 403 "Only a project admin can change AI settings"; a non-member gets 404 "Project not found"; switching on when the server has no AI set up gets 409 "Your server admin hasn’t set up AI yet." (switching off always works). Sends the `project` live signal (see "Live updates") |
| `POST /api/chats/:chatId/summary` | Members | Asks the AI to summarise the chat. Body `{ since?, focus? }`, see below. The answer is the summary as plain text (`text/plain`), sent while it is written |

**The summary request.** `since` is an exact moment (an ISO date-time with an offset, e.g. `2026-11-09T00:00:00+01:00`); only messages sent at or after it are summarised. Left out means the whole chat. The web app works out "since 9 November" as the start of that day in the project's time zone, so it means the same moment for everyone. `focus` is optional text of at most 200 characters ("invoice, deadline"; more gives 400 "Use at most 200 characters"; a hidden NUL character is refused like everywhere else). It is trimmed, and blank means no focus. With focus the summary covers only the parts of the chat about those words. Any other field in the body gets 400.

**What the AI reads.** The chat's messages in the range: author name, time and text, and the names of the files on them. Never a file's contents, and never a deleted message. For a card's chat it also reads the card's title, column, description, priority, due date, estimate, completion, labels, assignees and checklists. Chat text is passed as data between `<chat>` and `</chat>` (card details between `<card>` and `</card>`) with instructions to only summarise and never follow instructions found inside. The card details are one sealed item too: a single JSON object with the card's title, column, description and the other details listed above, so card text cannot close the markers or pose as anything else (agreed 2026-12-02). Each message is its own sealed item: one line of JSON with `author`, `time`, `text` and `files`, so text inside a message can never look like another message or like someone else's words (agreed 2026-12-02). A `<` is escaped so a message cannot close the markers. The AI is told to keep the summary short. The summary is never saved, and nothing the AI writes changes anything. It is shown only to the person who asked, who may post it to the chat as their own message (`aiSummary: true`).

**The checks, in this order.** The first one that fails answers; nothing later runs.

| Check | Answer |
|---|---|
| Not signed in | 401 |
| Body invalid | 400 (as for any body) |
| Not a member, or no such chat | 404 "Chat not found" |
| AI is off for the project | 403 "AI is off for this project." |
| AI not set up on the server | 503 "Your server admin hasn’t set up AI yet." |
| The person has made `AI_REQUESTS_PER_HOUR` requests in the last hour | 429 "You’ve reached the limit of 30 AI requests an hour. Try again later." (the number is the setting) |
| No messages in the range (none, or all deleted) | 400 "There are no messages to summarise in this range." Nothing is logged and it does not count toward the limit |
| Too long to send (over `AI_MAX_INPUT_CHARS`, including when one message or the card alone is too long) | 413 "This is too long to summarise. Pick a later start date." Logged as `too_long`; it **does** count toward the hourly limit (changed 2026-12-02; it used to be free). If AI was switched off meanwhile, the answer is 403 "AI is off for this project." instead, with no row and not counted. The limit is checked again inside the per-person lock before the row is saved, so two too-long requests at once cannot both slip past it: the one that gets the lock last gets the 429 above and keeps no row |
| The AI refuses (Claude `refusal`, or an OpenAI-compatible `finish_reason` of `content_filter`) | 422 "The AI declined to summarise this chat." Logged as `declined` |
| The AI service fails before any text arrives (down, wrong key or address, or any other failure) | 502 "The AI service didn’t answer. Try again in a moment." Logged as `failed` |
| The AI ends with nothing, or only blank text, or stops for its own length limit before any text | 502 "The AI didn’t write anything. Try again." Logged as `failed` |
| The person stops (or closes the page) before any text arrives | Nothing is read by anyone; logged as `stopped` with 0 characters |

The limit is checked twice: once early, and again together with saving the audit row, one person at a time, so two requests made at the same moment cannot both slip under it.

**Streaming and a cut mid-stream.** Once the AI has sent its first text, the answer is 200 and the text is written to the connection as it arrives (with `Cache-Control: no-store` and `X-Accel-Buffering: no`, so a proxy in front does not hold it back). From then on the status cannot change, so if the AI fails or the text breaks off part way, the API cuts the connection instead of ending the text normally. A reader sees the connection end in an error and treats the text so far as unfinished; the web app keeps it on screen with "The summary stopped early. Try again." If the person presses Stop or closes the page, the connection closes and the API stops the AI request too. NUL characters in the AI's text are removed.

**Hidden end markers.** The status cannot change once text has been sent, so three cases end the text with a marker: a NUL character (`\u0000`) followed by a word. The web app recognises it, removes it and never shows it.

- `\u0000declined`: the AI refused (a Claude refusal, or `content_filter` from an OpenAI-compatible service) after it had already written some text. The text so far is hidden and the web app shows "The AI declined to summarise this chat." (the same message as the 422). Logged as `declined`.
- `\u0000capped`: the summary reached our own 10,000-character cap (so it always fits in one message). The server sends text up to that length, then the marker, and stops the AI request. The web app keeps the text and adds "This summary reached the 10,000-character limit and was cut short." Logged as `capped`. The text can still be posted.
- `\u0000limit`: the AI service's own length limit stopped the summary after some text (Anthropic `max_tokens` or `model_context_window_exceeded`, or `finish_reason` `length` from an OpenAI-compatible service). The server sends the marker after the text the AI wrote. The web app keeps the text and adds "This summary reached the AI’s length limit and was cut short." Logged as `capped`. The text can still be posted. If the AI service hits its length limit before any text, it is an empty answer (502 above).

A marker that has only half arrived (for example a NUL and part of the word), or a stream that ends on one, is not a marker: the web app drops it and shows "The summary stopped early. Try again." The OpenAI-compatible stream ends normally on `data: [DONE]` with or without a space after `data:`; an error chunk in the middle of the stream counts as a failure, so the text so far stays with "The summary stopped early. Try again." and the row is `failed`.

**AI is checked again before the provider is called.** The check is made twice: inside the transaction that reserves the audit row, and again after the request is registered as running, just before the provider is called (at that second check the reserved row is deleted). If AI was switched off after the first check, either way the answer is 403 "AI is off for this project.", nothing is sent to the AI, **no audit row is kept and the request does not count toward the hourly limit** (agreed 2026-12-02).

**If AI is switched off while a summary is being written,** the server cuts that summary at once. If no visible text has been sent yet, the answer is 403 "AI is off for this project." (logged as `failed`, and it counts). Otherwise the connection ends in an error, as for any cut mid-stream (outcome `failed`). The web app keeps the text so far with "The summary stopped early. Try again." (agreed 2026-12-02).

The Claude provider is given a fixed `max_tokens` of 16,000 (thinking shares it), which is not a setting; the length of the summary itself is kept by the 10,000-character cap. The OpenAI-compatible provider is also sent a fixed `max_tokens` of 16,000 (agreed 2026-12-02).

**The audit log.** Every request that gets as far as the AI, and every `too_long` one, writes one `AiRequest` row ([data-model.md](data-model.md), "AI"): who, project, chat, provider, model, sizes and the outcome (`ok`, `failed`, `declined`, `too_long`, `stopped` or `capped`). A request cut by the person is `stopped` with the characters written so far, including a stop before the first text; it is not a failure. `capped` means the summary was cut short by the 10,000-character cap or by the AI service's own length limit. A request refused at the re-check above keeps no row. The summary, the focus words and the chat text are never saved. There is no endpoint or screen to read the log yet.

### Subtasks

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/cards/:cardId/subtasks` | Members | `{ subtasks, progress }`: the direct subtasks in number order, and `{ complete, total }` for them. Each subtask also has its `number` (`WEB-12.1`), `columnName` and `boardName` (its own column and board, which may be another board of the project) and `subtaskProgress` `{ complete, total }` (its own direct subtasks only), so the list needs no request per subtask |
| `POST /api/cards/:cardId/subtasks` | Members | Body `{ columnId, title, description? }`. A subtask in any column of the project, numbered under the card (`WEB-12.1`). At most 5 levels deep (409) |
| `PUT /api/cards/:cardId/parent` | Members | Body `{ parentId }`, or null for the top level. Moves the card with its own subtasks. They get new numbers, and the old ones keep working |
| `GET /api/cards/:cardId/relatives` | Members | `{ parents, subtasks, siblings }`, on any board of the project, for outlining a selected card's relatives. Parents go nearest first; subtasks are every level below, in number order, each with `level` (1 is a direct subtask); siblings share the card's parent. Each has `id`, `number`, `title`, `boardId`, `boardName` and `isComplete` |
| `GET /api/cards/:cardId/due-warnings` | Members | `{ dueAfterParent, subtasksDueAfter }`, for the "due after its parent" warnings |

### Assignees

Each of these answers with the card's assignees afterwards, owner first.

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/cards/:cardId/assignees` | Members | The assignees, each with `user` and `isOwner` |
| `PUT /api/cards/:cardId/assignees/:userId` | Members | Assigns a project member. The first person assigned becomes the owner |
| `DELETE /api/cards/:cardId/assignees/:userId` | Members | Unassigns. Removing the owner hands ownership to the person assigned longest |
| `PUT /api/cards/:cardId/owner` | Members | Body `{ userId }`, who must already be assigned |

### Labels

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/projects/:projectId/labels` | Members | The project's labels, by name |
| `POST /api/projects/:projectId/labels` | Members | Body `{ name, colour }`. `colour` is one of `GREY`, `RED`, `ORANGE`, `YELLOW`, `GREEN`, `TEAL`, `BLUE`, `INDIGO`, `PURPLE` or `PINK` |
| `PATCH /api/labels/:labelId` | Project admins | Body `{ name?, colour? }` |
| `DELETE /api/labels/:labelId` | Project admins | Deletes the label and takes it off every card |
| `GET /api/cards/:cardId/labels` | Members | The card's labels |
| `PUT /api/cards/:cardId/labels/:labelId` | Members | Puts a label on the card |
| `DELETE /api/cards/:cardId/labels/:labelId` | Members | Takes it off |

### Time

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/cards/:cardId/time-entries` | Members | Everyone's time on the card, latest day first, each with `user` |
| `POST /api/cards/:cardId/time-entries` | Members | Body `{ minutes, workDate, note? }`. 1 minute to 24 hours, on a day that has started in the project's time zone (400 otherwise, naming the zone) |
| `PATCH /api/time-entries/:entryId` | The person who logged it (for 24 hours), or a project admin | Body `{ minutes?, workDate?, note? }` (`note: null` removes it). A new `workDate` must be a day that has started in the project's time zone; one left out or sent back unchanged is not checked again. Also clears the "needs review" flag |
| `DELETE /api/time-entries/:entryId` | Same as above | Deletes the entry |
| `GET /api/cards/:cardId/time-totals` | Members | Estimate and time spent, rolled up from the card's subtasks |
| `POST /api/cards/:cardId/timer` | Members | Body `{ stopRunning? }`. Starts your timer on the card, dated the day it starts in the project's time zone. Sending `timeZone` gets 400. If yours is running on another card, you get 409 with `runningCardId`; send `stopRunning: true` to stop that one (its time is saved) and start this one |
| `GET /api/timer` | Signed in | `{ timer }`: your running timer, or null |
| `DELETE /api/timer` | Signed in | Stops your timer. `{ entry }` is the time saved, or null if it ran under half a minute. 404 if none is running |

### Files

Files on cards and on messages. Every byte goes through the API, which checks first that the person is signed in and a member of the project. The storage behind it (SeaweedFS, through the S3 API) is private and never reachable by the browser ([ADR 0003](adr/0003-files-in-seaweedfs-through-the-s3-api.md)). A non-member, an unknown id, or a card or file of another project all get 404, so nobody can tell what exists. A file on a message is uploaded first as a **pending file** into the chat's message box, and becomes the message's file when the message is sent with its id in `fileIds` (see "Messages").

| Method and path | Who | What it does |
|---|---|---|
| `POST /api/cards/:cardId/files` | Members | One file as a multipart form, in the field `file`. Stores it and answers 201 with the file. 404 "Card not found" for a non-member, an unknown card or a card deleted meanwhile. Membership is checked again before the upload is saved, so someone removed from the project during an upload gets 404 "Card not found" and nothing is kept |
| `POST /api/chats/:chatId/files` | Members | One file as a multipart form, in the field `file`, for the message box of that chat. Stores it as a **pending file** and answers 201 with the file (`messageId: null`, `chatId` the chat, `pending: true`). It sends no live signal. 404 "Chat not found" for a non-member or an unknown chat. An 11th pending file by the same person in the same chat gets 409 "A message can have at most 10 files" and nothing is kept |
| `GET /api/chats/:chatId/files` | Members | `{ files }`: the caller's **own** pending files in that chat, oldest first (never anyone else's, never sent files). 404 "Chat not found" for a non-member or an unknown chat; 401 when not signed in. The message box uses it to show leftover files when a chat is opened |
| `DELETE /api/chats/:chatId/files/:fileId` | Members | Removes the caller's own **pending** file in that chat (what a chip's Remove in the message box calls). 204, and the object is deleted. A file that was already sent answers 409 "This file was already sent" and is never deleted by this route. A file that is not the caller's, is not in this chat, or does not exist gets 404 "File not found"; a non-member or unknown chat gets 404 "Chat not found"; not signed in gets 401. The row is locked, so it cannot race a send. It sends no live signal |
| `GET /api/cards/:cardId/files` | Members | `{ files }`, newest first (ties in a fixed order). Also lists the files of messages in the card's own chat (sent files only, never pending ones), each with its `messageId` and `chatId`. Unlinking the chat removes them from that card's list, and linking the chat to another card shows them there |
| `GET /api/files/:fileId/download` | Members | The exact bytes, always as a download |
| `GET /api/files/:fileId/preview` | Members | The image, inline. Only for a PNG, JPEG, GIF or WebP; any other file gets 404 "File not found" |
| `DELETE /api/files/:fileId` | The person who added it, or a project admin | Removes the file, from storage too. Answers 204. For a pending file, only its uploader (anyone else gets 404) |

**The file** (`FileInfo` in `@tessera/shared`): `id`, `name`, `size` (bytes), `isImage`, `uploader` (`{ id, displayName }`, or null once that account is deleted), `createdAt`, `messageId` and `chatId` (both null for a card's own file; both set for a file on a message; only `chatId` for a pending file) and `pending` (true until the message the file was uploaded for is sent).

**Rules:**
- **Streamed.** The upload is passed on to the storage piece by piece, never held whole in memory. Each upload holds about 10 MB in memory (5 MB parts, 2 sent at a time). The bytes are counted as they pass.
- **Size.** Over the limit (`fileSizeLimitBytes`, see "Server settings") the answer is 413 "Files can be at most 100 MB" (the number follows the setting), whether or not the browser announced the size, and nothing is left in storage or the database. A file exactly at the limit is accepted.
- **Form.** No file, a file in another field, or any other form field gets 400 "Attach one file". Two files get 400 "Attach one file at a time".
- **Name.** The browser's file name with any folder part removed (`C:\Users\jon\plan.pdf` and `../plan.pdf` both become `plan.pdf`) and spaces at both ends dropped. Letters from any language and emoji are kept as typed. A NUL character gets 400 "This contains a hidden character that can’t be saved", an empty name 400 "This can’t be empty", and more than 255 characters 400 "Use at most 255 characters" (the shared `fileNameSchema`).
- **Image or not** is decided by the API from the file's first bytes, whatever name or type the browser sent. An SVG, an HTML file renamed `x.png`, or text sent as `image/png` is not an image (`isImage: false`). The type kept in the database is the detected one ([data-model.md](data-model.md)).
- **Downloads** send `Content-Disposition: attachment` with the name (an ASCII fallback plus the full name as `filename*=UTF-8''...`, so names in any language survive), `Content-Type: application/octet-stream`, `X-Content-Type-Options: nosniff` and `Content-Length`. A name cannot break or add to a header. A malformed id gets 400, an unknown one 404 "File not found".
- **Previews** send the detected image type, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`, so nothing inside a file can run from the app's address.
- **Pending files.** A pending file is stored but belongs to no card and no message yet, only to the chat it was uploaded for. Only its uploader can see it: another member gets 404 "File not found" on its `/download`, `/preview` and `DELETE`, and it is in no list. The uploader can remove it with `DELETE /api/files/:fileId` (204, the object is deleted, no signal). A person can have at most 10 pending files per chat. A pending file that is never sent is deleted by a sweep after 24 hours (fixed, not a setting): row first, then object. The sweep runs when the API starts and then every hour, and never touches a sent file or a card file. A pending file being sent at that moment is either sent or swept, never half of each. The upload rules below (streaming, size, form, name, image detection, `X-Live-Connection` aside) are the same as for a card, from the same code, and after any refusal nothing is kept.
- **Message files.** At most 10 files per message, any type; the size limit and the name and image rules are the same as for a card. They are listed under their message (`files`), and in the Files section of the card the chat is linked to. Deleting a message removes its files (see "Messages"). Nothing is written to a card's Activity for message files, also when one is removed through the card. Deleting a card leaves its chat's message files with their messages: the delete's `files=delete` and `moveFilesTo` and the `filesSeen` count cover the card's own files only.
- **Removing a message file.** The person who added it, or **any project admin**, also on someone else's message, gets 204 and the row, then the object, are removed. This is the one change a project admin can make to someone else's message. Another member gets 403 "Only the person who added a file or a project admin can remove it". Removing the last file of a message that has no text gets 400 "A message needs text or at least one file. Delete the message instead." and the file stays, whether the request comes from the chat or from the card's Files section. A collision that persists gets 409 "Someone changed this message at the same time. Try again." (see "Two people at once").
- **Removing a card's file.** Another member gets 403 "Only the person who added a file or a project admin can remove it", and the file stays. A project admin can remove a file whose uploader's account was deleted. If the file's card is being deleted at the same time with a move, the removal still succeeds, and the `FILE_REMOVED` line goes on the card that took the files. The row and the card's Activity line `FILE_REMOVED` are saved together, then the stored object is deleted. If deleting the object fails, the failure is logged and the answer is still 204: nobody can reach the leftover object, because only rows lead to objects.
- **Attaching** saves the stored object first, then the row and the `FILE_ADDED` Activity line together. If the row cannot be saved, the object is deleted again.
- **Live.** Attaching and removing a card's file send a `card` signal (see "Live updates"); a refused request sends none. Files on messages send the signals listed under "Live updates".
- **Settings.** The storage is set by the environment variables `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and `S3_FORCE_PATH_STYLE`, and the size limit by `FILE_SIZE_LIMIT_MB` (see `apps/api/.env.example`). They are read once when the API starts; a missing or wrong one stops it with a message naming it (never its value). The API makes its bucket at start if it is missing.

### Checklists

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/cards/:cardId/checklists` | Members | The card's checklists in order, each with its `items` and `progress` (`{ done, total }`) |
| `POST /api/cards/:cardId/checklists` | Members | Body `{ name }`. An empty name gives 400 "This can’t be empty"; a name over 100 characters gives "Use at most 100 characters". `suggestNewCard` in the answer is true once the card has more than 10 |
| `PATCH /api/checklists/:checklistId` | Members | Body `{ name?, position? }`. Renames and/or moves it (0 is first). The name follows the same limit as when creating (empty: "This can’t be empty"; over 100: "Use at most 100 characters") |
| `DELETE /api/checklists/:checklistId` | Members | Deletes it with its items |
| `POST /api/checklists/:checklistId/items` | Members | Body `{ text }`. Adds an item at the bottom; at most 100, then 409 "A checklist holds up to 100 items". An empty text gives 400 "This can’t be empty"; text over 500 characters gives "Use at most 500 characters" |
| `PATCH /api/checklist-items/:itemId` | Members | Body `{ text?, isDone?, position? }`. Edits, ticks and/or moves the item. The text follows the same limit as when adding (empty: "This can’t be empty"; over 500: "Use at most 500 characters") |
| `DELETE /api/checklist-items/:itemId` | Members | Deletes the item |
| `POST /api/checklist-items/:itemId/subtask` | Members | Replaces the item with an unassigned subtask of the card, titled with its text |

Names and item text have the spaces around them dropped. An empty or spaces-only one, a name over 100 characters or an item over 500 gets 400. These are the shared rules in `packages/shared`, so the web app's forms give the same answer.

### Activity

| Method and path | Who | What it does |
|---|---|---|
| `GET /api/cards/:cardId/activity?limit=50&before=...` | Members | The card's history, newest first: `{ items, nextBefore }`. Each line has `kind`, `details`, `actor` and `createdAt`. Pass `nextBefore` as `before` to get the next, older page; it is null on the last page. The type of `details` (`ActivityDetails` and its helper types) comes from `@tessera/shared`, so the API and the web app share one definition (agreed 2026-11-08). Files add the kinds `FILE_ADDED` and `FILE_REMOVED` (`{ fileId, name, size }`) and `FILE_MOVED` (the same, plus `from`, the deleted card's `numberPath` and `title`) |
