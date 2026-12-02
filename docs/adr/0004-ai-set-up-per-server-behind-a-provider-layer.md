# AI is set up per server, behind a provider layer

Tessera's AI features (chat summaries now, project questions next) use an AI provider that the **server admin** sets up once for the whole server, in environment settings. Project admins only switch AI on or off for their project. All AI calls go through a small provider layer. We decided this on 2026-11-29, in the plan for roadmap step 4 (approved by the repository owner, decisions 2 and 3). The details are in [api.md](../api.md) ("AI") and [data-model.md](../data-model.md) ("AI").

## Context

The first data model (and PROJECT.md) had each project choose its own provider and model and store its own API key, encrypted, in `ProjectAiConfig`. That put keys in the database and in a form on a web page, and it made every project admin responsible for an account with an AI company. Tessera is self-hosted: one team runs one server, and that team already controls its environment settings (as it does for file storage and `FILE_SIZE_LIMIT_MB`). The repository owner chose the server level over the per-project one when the plan's two statements disagreed.

## Decision

- **The server admin sets AI up through environment settings**, read once when the API starts: `AI_PROVIDER`, `AI_MODEL`, `AI_API_KEY`, `AI_BASE_URL`, `AI_REQUESTS_PER_HOUR` and `AI_MAX_INPUT_CHARS` (listed in `apps/api/.env.example`). With no `AI_PROVIDER`, AI is not set up. A wrong setting stops the API from starting and names the setting, never its value.
- **Keys never pass through the web app or the database.** They live only in the server's environment. The API never returns one, and `GET /api/server/ai` says only whether AI is available and which kind of provider it is ("Claude (Anthropic)" or "Local model").
- **Project admins switch AI on or off** (`ProjectAiConfig`: `project_id`, `enabled`, `enabled_by_id`, `enabled_at`). Off is the default. Switching on asks "Are you sure?" and names where the text will be sent. Rule 3 of the data model stays: no AI request for a project where AI is off, and only a project admin changes it. Switching on is refused (409) when the server has no AI set up. Switching off cuts any summary still being written in that project at once, and AI is checked again right before the provider is called. The cutting works by remembering the running summaries inside the one API process, so it assumes **one API server**, which is all the MVP runs. With several servers, a switch-off would reach only the summaries running on the server that handled it; this would need a shared signal then.
- **A provider layer.** Feature code talks only to an `AiProvider` interface with one method, `summarise`, which gives the text piece by piece. There are two implementations: Claude, through the official `@anthropic-ai/sdk` (streaming, adaptive thinking, low effort; default model `claude-opus-5-5`), and one **OpenAI-compatible** connector that uses plain HTTP and needs no extra library. The second covers locally hosted models such as Ollama, LM Studio and vLLM. The provider is chosen once at start.
- **Chat text is data.** It is passed inside markers with instructions to only summarise and never follow instructions found in messages. Each message is sent as its own sealed JSON item, so a message cannot pose as another. Nothing the AI writes changes anything; the summary is shown only to the person who asked, who may post it as their own message. This keeps "the assistant proposes, people approve".
- **An audit log, with no text.** Every request writes an `AiRequest` row (who, project, chat, provider, model, sizes, outcome: ok, failed, declined, too_long, stopped or capped). The summary, the focus words and the chat text are never saved. There is no screen for it yet.
- **A limit per person.** 30 requests an hour across all projects by default (`AI_REQUESTS_PER_HOUR`), so a mistake or a misuse cannot run up a large bill.
- **Tests never call a real AI service.** A fake provider and fake HTTP servers stand in, so CI needs no key.

## Alternatives we did not choose

- **Per-project provider, model and key** (the earlier plan). It lets each project use a different AI company, but it stores secrets in the database (needing encryption and a key to protect the key), puts a password-like field in the web app, and asks every project admin to run an AI account. For a self-hosted tool, one server-wide setting is simpler and safer. If projects ever need different providers, this decision can be revisited.
- **Claude only.** Simpler, but PROJECT.md promises that teams can use a locally hosted model, which matters for teams that must keep their text on their own machines.
- **One connector for each local tool** (Ollama, LM Studio, vLLM). More code for no gain: they all speak the OpenAI-compatible chat format.

## Consequences

- Setting up AI means editing the server's `.env` and restarting the API. A project admin who finds the switch greyed out ("Your server admin hasn't set up AI yet.") has to ask the server admin.
- Everyone's AI use goes through one provider and one key, so the hourly limit and the audit log are the main controls.
- Chats and cards of a project with AI on are sent to that provider (or to the local model's address). That is why switching on asks "Are you sure?" and the chat panel shows "AI is on for this project".
- A new provider means one new class behind `AiProvider` and a new `AI_PROVIDER` value; no feature code changes.
- Project questions (the next pull request) use the same layer, settings, switch, limit and audit log.
