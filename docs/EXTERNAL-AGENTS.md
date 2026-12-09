# Bots that are not Claude Code (for example a Grok bot)

Crew can chat with a bot that is woken by a webhook and answers back over HTTP.

## Crew side
1. Add an agent to `crew.config.json`:

```json
{ "id": "grok", "name": "Grok", "kind": "external",
  "description": "What it is good for.",
  "webhookUrl": "https://the-bots-private-webhook-url",
  "cwd": "workspace/grok" }
```

Optional: `webhookHeader` (default `Authorization`, sent as `Bearer <key>`), `webhookField` (JSON field that carries the message, default `message`), `replyTimeoutMin` (default 20), `contextMessages` (recent chat lines sent along, default 12).

2. Put the bot's sender key in `secrets/<id>.json`: `{ "webhookKey": "..." }`. Restart Crew. It adds an `inboundToken` to that file the first time.
3. In Cloudflare Access, let `POST /api/inbound` through (a Bypass rule for that one path). The token is the lock on that path; 20 wrong tries a minute and it stops answering.

## Bot side
Crew POSTs `{ message, agent, runId, callbackUrl }` to the webhook. `message` holds the task, recent chat (the bot keeps no memory) and how to answer. The bot replies with:

```
POST <callbackUrl>
Authorization: Bearer <inboundToken>
{ "text": "the reply", "runId": "<runId from the message>" }
```

The reply lands in the chat like any agent's. A `<<<crew to=ID ... >>>` block at the end hands work to a teammate; a `<<<ask ... >>>` block goes to "Waiting on you".

## Limits
Chat only: no file editing, screenshots or undo for these agents. A run that gets no reply in `replyTimeoutMin` posts an error.
