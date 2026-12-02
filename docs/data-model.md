# Data model v0.2 (draft)

Status: draft for review. Covers the MVP only, plus the Link table, which is planned ahead and comes after the MVP. Task tables, Gantt charts, milestones and dependencies are not modelled yet.

## Diagram

```mermaid
erDiagram
    USER ||--o{ PROJECT_MEMBER : "is"
    PROJECT ||--o{ PROJECT_MEMBER : "has"
    PROJECT ||--o{ BOARD : "contains"
    PROJECT ||--o| PROJECT_AI_CONFIG : "may have"
    BOARD ||--o{ COLUMN : "has"
    BOARD ||--o{ CARD : "holds"
    COLUMN ||--o{ CARD : "places"
    BOARD ||--o{ CHAT : "has"
    CARD |o--o| CHAT : "linked to"
    CHAT ||--o{ MESSAGE : "contains"
    USER ||--o{ MESSAGE : "writes"
    CARD ||--o{ FILE : "has attached"
    MESSAGE ||--o{ FILE : "has attached"
    CHAT ||--o{ AI_REQUEST : "logged for"

    CHAT {
        uuid id
        uuid board_id
        uuid card_id "nullable, unique"
        string kind "general or topic"
    }
    PROJECT_AI_CONFIG {
        uuid project_id
        bool enabled "default false"
        string provider
        string model
    }
    CARD {
        uuid id
        uuid board_id
        uuid column_id
        string title
        text description "user story"
    }
    LINK {
        uuid id
        string from_type
        uuid from_id
        string to_type
        uuid to_id
    }
```

`LINK` connects cards, chats and messages to each other. Each link has a type from a list the project admin keeps. Links come after the MVP (see [roadmap.md](roadmap.md)). It is drawn on its own because it points at more than one kind of thing.

## Entities

| Entity | Purpose | Key fields |
|---|---|---|
| User | A person with an account | id, display_name, email (stored in lower case), password_hash (scrypt), is_server_admin |
| Session | A signed-in browser | id, token_hash (the browser's token is never stored), user_id, last_used_at, expires_at |
| FailedSignIn | A failed sign-in, so repeated guesses can be slowed down | email, created_at |
| ServerSettings | Settings for the whole server (always one row) | sign_up_open |
| Project | Top-level container | id, name, description |
| ProjectMember | Who belongs to a project and their role | project_id, user_id, role (admin or member) |
| Board | Kanban board and chat space | id, project_id, name |
| Column | A kanban column | id, board_id, name, position |
| Card | Task or user story | id, board_id, column_id, title, description, position (more fields planned: see below) |
| Chat | A conversation on a board | id, board_id, card_id (optional), kind |
| Message | One chat message (built; the body is Markdown) | id, chat_id, author_id (empty once that account is deleted), body, is_ai_summary (true for a message posted from an AI summary, which shows an "AI summary" tag; default false), created_at, edited_at (empty until edited), deleted_at and deleted_by_id (both empty until deleted; deleted_by_id also empties if the deleter's account is deleted) |
| File | An uploaded file's details (built for files on cards and messages; the bytes are in the file store, see "Files" below) | id, project_id, card_id, message_id or pending_chat_id (exactly one; a pending file is one uploaded into a chat's message box and not sent yet), uploader_id (empty once that account is deleted), name, size (bytes), mime_type (the type the API detected, see below), storage_key (unique), created_at |
| Link | Connection between cards, chats and messages, with a type the person picks from a list the project admin keeps (agreed 2026-10-31; not built yet, comes after the MVP, see [roadmap.md](roadmap.md)) | from_type, from_id, to_type, to_id, link type |
| ProjectAiConfig | Whether AI is on for a project (built). A project with no row has AI off. Which provider, model and key to use is the server admin's setting, never kept here ([ADR 0004](adr/0004-ai-set-up-per-server-behind-a-provider-layer.md)) | project_id (the key), enabled (default false), enabled_by_id (empty once that account is deleted), enabled_at |
| AiRequest | Audit log of AI use, one row for each request (built, see "AI" below) | id, project_id, chat_id (empty once the chat is deleted), user_id (empty once the account is deleted), kind, provider, model, input_chars, output_chars, outcome, created_at |

## Rules the database must enforce

1. A card has at most one chat: `Chat.card_id` is unique and optional.
2. Each board has exactly one chat with kind `general`, and it has no card.
3. `ProjectAiConfig.enabled` defaults to false. No AI request is allowed for a project where it is false, and only a member with the admin role can change it. The database holds the default; the API (`AiService`, `ChatSummaryService`) enforces the rest.
4. A file belongs to exactly one thing: a card, a message, or (while pending, not sent yet) a chat. Built and tested (`files_one_owner`, see "Files" below).
5. Deleting a message marks it deleted (`deleted_at`, and `deleted_by_id` for who did it); it is not erased and its text is kept, because the web app shows a deleted message crossed out for everyone to read (agreed 2026-11-09). Its files are removed: their rows and stored objects are deleted (decided 2026-11-14). A delete is final: the message cannot be edited or deleted again (the API refuses both).
6. All IDs are UUIDs, so they do not reveal how many records exist.
7. A card's column, and a chat's card, are on the same board as the card or chat (composite foreign keys).
8. A column that still has cards cannot be deleted. A card that still has a chat cannot be deleted directly; deleting a card through the API unlinks its chat first, so the chat is kept.
9. Deleting a project deletes its boards; deleting a board deletes its columns, cards and chats, and a chat's messages go with the chat (agreed 2026-11-09).
10. `deleted_by_id` needs `deleted_at`: a message cannot name who deleted it without saying when. The reverse is allowed, because the deleter's account may be deleted later, which empties `deleted_by_id` and keeps `deleted_at` (agreed 2026-11-09).
11. Deleting an account keeps its messages: `author_id` (and `deleted_by_id`, where it names that account) is set to null (agreed 2026-11-09). The web app shows such an author, and such a deleter, as "Former member" (agreed 2026-11-10).
12. A message's `id` may be chosen by the sender (a UUID), so that sending the same message again never saves it twice. See "Messages" in [api.md](api.md) (agreed 2026-11-10).
13. A chat's messages are listed in the order (`created_at`, `id`), so two messages with the same time keep a fixed order. An index on (`chat_id`, `created_at`, `id`) keeps loading a page of messages fast.

Rules 1, 2 (the "at most one general chat" part) and 7 to 9 (the board part) are in place and tested in `apps/api/src/boards/board-rules.db-spec.ts`. "Exactly one" general chat is the job of `BoardsService.createBoard`, which creates it with the board.

The messages table and rules 5 and 9 to 11 are tested in `apps/api/src/chats/messages.db-spec.ts`. Keeping the order of two messages with the same time is tested through the API, in `apps/api/test/messages.e2e-spec.ts`.

Accounts and sessions are tested in `apps/api/src/auth/sign-in-rules.db-spec.ts`: email addresses are stored in lower case, a session token hash is never stored twice, an account's sessions end when it is deleted, and there is exactly one row of server settings. How sign-in works is described in [api.md](api.md).

### Files

The File table (migration `add_files`) holds a file's details. Its bytes are in the file store (SeaweedFS, through the S3 API; [ADR 0003](adr/0003-files-in-seaweedfs-through-the-s3-api.md)), under the key in `storage_key`, which is `files/<random uuid>` and never made from the name. Rules, tested in `apps/api/src/files/file-rules.db-spec.ts` (and, for message files, `message-file-rules.db-spec.ts` and `pending-file-sweep.db-spec.ts` in the same folder):

- A file belongs to exactly one thing: a row with more than one of `card_id`, `message_id` and `pending_chat_id`, or with none, is refused (rule 4; `files_one_owner`, rewritten by the migration `add_message_files`). A pending file has `pending_chat_id` set and neither of the others; a sent file has `card_id` or `message_id` and no `pending_chat_id`. Sending a message sets `message_id` and clears `pending_chat_id`, in the same transaction that saves the message.
- A card file is in its card's project: a composite foreign key on (`card_id`, `project_id`), as for checklists and time entries.
- A message file, and a pending file, are in their chat's project. Messages have no `project_id` to build a composite foreign key on, so a trigger (`files_in_chat_project`, written by hand in the migration because Prisma cannot describe triggers) refuses a row whose `project_id` differs from the project of the message's (or pending chat's) board.
- A file stays in its chat's project when what holds it moves. The migration `guard_message_file_moves` adds hand-written triggers: moving a message to a chat of another project (`messages.chat_id`) while it has files, moving a chat to a board of another project (`chats.board_id`) while it holds message files or pending files, and (migration `guard_board_moves`) moving a board to another project (`boards.project_id`) while its chats hold message files or pending files, are all refused.
- Deleting a chat deletes its pending file rows (`pending_chat_id` cascades). A partial index on (`pending_chat_id`, `uploader_id`, `created_at`) where `pending_chat_id` is not null serves both the count of a person's pending files in a chat and the sweep.
- **Pending files are swept.** A pending file older than 24 hours is deleted, row first, then its object (`PendingFileSweep`; when the API starts, then every hour). Sent files and card files are never swept.
- `name` is 1 to 255 characters (not bytes), `size` is 0 or more, and `storage_key` is unique.
- `mime_type` keeps its name but holds the type the API **detected** from the file's first bytes, never the browser's claim: one of `image/png`, `image/jpeg`, `image/gif` or `image/webp`, or `application/octet-stream` for everything else. Only the four image types are ever shown inline.
- Deleting the uploader's account keeps the file and empties `uploader_id`.
- Deleting a card or a project deletes its file rows (and a message's files go with the message row, in the same way). Only the API can delete the stored objects, so it does that itself when a card is deleted (or its files are moved to another card first). A deleted message keeps its row and text (rule 5), but the API removes its files too: rows in the same transaction as the delete, objects once it has committed. Deleting boards and projects is not built yet; when it is, it must delete their files' stored objects as well.
- The Activity kinds `FILE_ADDED`, `FILE_REMOVED` and `FILE_MOVED` are part of the `activity_kind` type. History stays append-only. A `FILE_MOVED` line is written on the card that took the file, and a `FILE_REMOVED` for a file removed while its card is deleted with a move goes on that same card.

### AI

Migrations `ai_summaries`, `ai_request_stopped` and `ai_request_capped`; tested in `apps/api/src/ai/ai-tables.db-spec.ts`.

- **ProjectAiConfig** has one row per project, made the first time an admin switches AI on or off. No row means AI is off. `enabled_by_id` and `enabled_at` record who switched it on and when; they are only changed when AI is switched on. Deleting the project deletes the row; deleting the account that switched it on keeps the row and empties `enabled_by_id`.
- **AiRequest** is the audit log: one row for each summary request that reached the AI. It holds who asked, which project and chat, which provider and model, how many characters were sent (`input_chars`) and written (`output_chars`), the outcome and when. It never holds the summary, the focus words or the chat text (agreed 2026-11-29). There is no screen for it yet; a project admin screen comes later.
  - `kind` is `chat_summary` or `project_question` (the second is for the next pull request and is not used yet).
  - `outcome` is `ok` (the summary ended normally), `failed` (the AI service did not answer, or the text broke off), `declined` (the AI refused), `too_long` (the chat was too long to send; nothing was sent, but it counts toward the hourly limit. If AI was switched off meanwhile, the answer is 403 (see the re-check below). The limit is checked again inside the per-person lock, so two too-long requests at once cannot both slip past it: the one that gets the lock last gets 429 and keeps no row; agreed 2026-12-02), `stopped` (the person pressed Stop or closed the page, also before any text; `output_chars` is what had been written by then, agreed 2026-11-30) or `capped` (the summary reached the 10,000-character cap, or the AI service's own length limit, and was cut short; agreed 2026-12-02). `failed` also covers an empty answer (including a length stop before any text), an error chunk mid-stream, and a summary cut because AI was switched off. A request refused at the re-check because AI was switched off keeps no row (agreed 2026-12-02). A request that is under way is saved as `failed` and updated when it ends, so a crash does not leave it looking successful.
  - Foreign keys: deleting a project deletes its rows; deleting a chat keeps them and empties `chat_id`; deleting an account keeps them and empties `user_id`.
  - An index on (`user_id`, `created_at`) serves the hourly limit, which counts a person's rows from the last hour in all projects, including `too_long` ones.
- **`messages.is_ai_summary`** is set when a person posts an AI summary to the chat (the request has `aiSummary: true`, see [api.md](api.md)). The message is otherwise a normal message of that person, and can be edited and deleted like any other. Editing the message removes the tag (`is_ai_summary` goes back to false). The tag can only be set while AI is on for the project. Setting it and switching AI off are put in order: switching off waits for tagged posts already saving (they keep the tag), and a tagged post saving after the switch-off is refused and nothing is saved.

## Behaviour decided so far

- A new board starts with the columns To do, In progress and Done, and its general chat.
- A new card always gets its own chat, created with it. A chat made on its own can be linked to a card later, and a link can be removed.
- New cards, and cards moved to another column, go to the bottom of that column.

## Decisions and trade-offs

- **"Chat", not "channel".** A card's chat and a board's chat are the same kind of thing. Until 2026-10-31 the database and code called it a thread; the migration `rename_threads_to_chats` renamed the table in place, keeping its rows. "Thread" now means only the replies to one message (CONTEXT.md).
- **Generic Link table.** One table is simple, but the database cannot check that the target exists. The alternative is separate tables for each kind of link, which is stricter but longer. Revisit when links are built.
- **AI settings.** AI is switched on per project by an admin, so the on/off setting lives in `ProjectAiConfig`. Once on, every chat in the project can be sent to the AI provider. A way to exclude individual chats may be added later. Which provider and model are used is a server setting, not a project one ([ADR 0004](adr/0004-ai-set-up-per-server-behind-a-provider-layer.md)).
- **API keys.** Keys live in the server's environment settings (`AI_API_KEY`), never in the database, and are never returned by the API. (This replaces the earlier plan to store them encrypted per project; decided 2026-11-29.)

## Card features (planned)

[card-features.md](card-features.md) describes what cards will do. This section lists the database changes it needs. They will be added one pull request at a time, each with its own database tests.

**Built so far:** project codes and card numbers, files on cards and messages (File table), subtasks, completion and done columns, old card numbers, estimates, time entries and timers, assignees, labels, priority, due dates, card creators, checklists and card history. The tables below are marked ✓ where built. Their rules are tested in `apps/api/src/projects/numbering-rules.db-spec.ts`, `apps/api/src/cards/subtask-rules.db-spec.ts`, `apps/api/src/time/time-rules.db-spec.ts`, `apps/api/src/cards/card-fields-rules.db-spec.ts` `apps/api/src/checklists/checklist-rules.db-spec.ts`, `apps/api/src/activity/activity-rules.db-spec.ts` and `apps/api/src/files/file-rules.db-spec.ts`.

### Changes to existing tables

| Table | New fields | Why |
|---|---|---|
| Project | ✓ code (2 to 6 capitals, unique), ✓ next_card_number, ✓ time_zone (set by admins; used for the days of due dates and time entries), ✓ relation_colours (one colour for each relationship; checked by the database) | Card numbers like `WEB-12`; relationship colours are a project setting only admins change |
| Column | ✓ is_done | Moving a card into a done column ticks it complete |
| Card | ✓ project_id, ✓ parent_id (nullable), ✓ number_path (e.g. `12.1.2`), ✓ next_subtask_number, ✓ depth, ✓ is_complete, ✓ completed_at, ✓ priority, ✓ due_at, ✓ due_has_time, ✓ estimate_minutes, ✓ created_by_id (replaces the single assignee_id) | Subtasks, card numbers, completion, priority, due dates, estimates, delete permission |

### New tables

| Entity | Purpose | Key fields |
|---|---|---|
| ✓ CardAssignee | Who is assigned to a card | card_id, project_id, user_id, is_owner, assigned_at |
| ✓ Checklist | A named checklist on a card | id, card_id, project_id, name, position |
| ✓ ChecklistItem | One tick-box item in a checklist | id, checklist_id, text, is_done, position |
| ✓ Label | A project-wide label | id, project_id, name, colour (one of a fixed set of 10) |
| ✓ CardLabel | Which labels a card has | card_id, label_id, project_id |
| ✓ TimeEntry | Time someone spent on a card | id, project_id, card_id, user_id, work_date (the day, in the project's time zone; entries logged before 2026-11-03 keep theirs), minutes, note, started_at, ended_at, needs_review |
| ✓ RunningTimer | A timer that is running now | user_id (primary key, so one per person), project_id, card_id, started_at, work_date (the day it started, in the project's time zone; kept if the zone changes while it runs) |
| ✓ CardActivity | The card's history (Activity tab) | id, card_id, project_id, actor_id, kind, details (names copied in when written), created_at, sequence (the order lines were written) |
| ✓ CardNumberAlias | Old card numbers that still lead to the card | project_id, number_path, card_id |
| ✓ ProjectCode | Every code a project has had, current and old, so old codes still work. The code is the primary key, so no two projects ever share one | code, project_id |

### Rules the database will enforce

- ✓ A parent and its subtask are in the same project (`card.project_id` with composite foreign keys), but may be on different boards.
- ✓ Subtasks go at most 5 levels deep (`depth` between 0 and 4, check constraint).
- ✓ A card number is unique within its project. Old numbers never clash with live ones, because new numbers always come from counters that only go up.
- ✓ A card with subtasks cannot be deleted directly; the API asks what to do with each subtask first.
- ✓ A completion time is recorded exactly when a card is complete.
- ✓ A card has at most one owner among its assignees (partial unique index), and assignees must be project members (foreign key to the membership, so leaving a project removes the person's assignments).
- ✓ A label name is unique within its project (the API also refuses names that differ only in letter case), is not blank, and a label only goes on cards in its own project.
- ✓ A due date without a time is stored as midnight UTC of that day.
- ✓ A checklist is in its card's project, its name is 1 to 100 characters, and an item's text is 1 to 500 characters.
- ✓ A time entry is 1 minute to 24 hours, and a timer entry has a start and a later end.
- ✓ A time entry is in its card's project, and a card with logged time cannot be deleted.
- ✓ An estimate is not negative.
- ✓ Card history is append-only: a trigger refuses any update or delete, except deleting it with its card or project and clearing the person when their account is deleted. History stays in its card's project.

### Decisions still to make while building

- ✓ **Rollups.** Estimate and time totals are worked out with a recursive query when read, not stored. Stored totals can drift out of date, so they will only be added if reading becomes slow.
- ✓ **Number paths.** `number_path` is stored, and the subtasks' paths are rewritten when a card moves to another parent. The old paths are saved as aliases at the same time.

## Not in this version

Message replies inside a thread, reactions, link previews, unread markers, @mentions, file versions, notifications, task dependencies, milestones.
