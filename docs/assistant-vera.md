# Texting through Vera

Shawn can text her, and she texts him, through **Vera, his messaging app**
([bentsignal/vera](https://github.com/bentsignal/vera)). Not to be confused
with her default persona, also called Vera: here "Vera" is always the app.

She has a **bot account** on his Vera server and talks to its bot API (the
vera repo's `docs/bot-api.md`): a long poll for new messages, a send, and a
typing indicator, all with a bearer token. It's alongside calls, not instead
of them: calls from his iPhone work as before
([`assistant-call.md`](assistant-call.md)).

Core: `assistant/core/src/vera.ts` (the client and the channel), wired into
the turn loop in `src/assistant.ts`.

## Setting it up

Runtime configuration, never a rebuild:

| Where | What |
| --- | --- |
| `vera.url` in `config.json` | the bot API's base URL: the server's HTTP address plus `/bots/v1`, e.g. `https://<deployment>.convex.site/bots/v1`. Unset: texting is off. |
| `~/.assistant/vera-token` | the bot token (`vbot_…`), the file's whole content. Never in `config.json`, the repo or the log. |
| `vera.accept` | accounts whose messages she answers. Empty (the default): the bot's `owner` from `GET /me`. Texts to him go to the first of them. |
| `vera.notify` | when finished work is texted: `always` (default), `away` (only when he hasn't talked to her for `vera.awayMinutes`, default 10, by voice or text), or `off`. |

All four `vera.*` keys are hers to read and set by voice (`config_get`,
`config_set`); changing `vera.url` or `vera.accept` is sensitive (it changes
who can text her). Core picks up a change at once, and looks at the URL and
the token file by itself every 30 s, so dropping a new token in place needs
no restart. `vera_status` tells her whether it's connected, as whom, whose
messages she accepts, and when she texts.

## Inbound: his text is a turn

- Only messages **from an accepted account** count. Anything else is
  ignored and logged (who it was from, never what it said), and never
  reaches the brain.
- His Vera account is the identity here: a text bypasses Voice ID and runs
  with his trust, and sensitive tools still need the phone approval exactly
  as they do by voice ([`assistant-security.md`](assistant-security.md)).
- The brain is told it's a text (`[A text message from Shawn on Vera …]`,
  then `Shawn (text): …`). **Every `speak` in a text turn goes back as a
  text** in that conversation (and thread, when he wrote in one), never
  aloud: nothing at home changes, the HUD stays as it was, no line from an
  earlier turn is dropped, and no follow-up window opens. Core's own
  acknowledgements never fire for a text; she shows **typing** instead
  (`POST /typing` every 4 s while she works, stopped when she replies).
- A text never interrupts her. One that arrives while she's answering him
  aloud waits its turn, and his voice while she answers a text waits for
  that text turn to end; texts queued from one conversation go together as
  one turn. "Stop" by voice still stops everything.
- The same words twice in one answer are texted once (the brain is told it
  was sent). Each reply's `messageId` is a UUIDv5 of the message it answers
  and the reply's index (`replyId` in `src/vera.ts`), so a resend is the
  same message on the server, never a second one.
- A text turn that fails (the brain errors or times out) sends a short
  "Sorry, I couldn't answer that: …" there, since he can't hear the chime.
- Attachments reach the brain as `[attached image: <url>]` lines.
- **The cursor** is kept in `~/.assistant/vera-state.json` (`{url,
  address, cursor}`), saved after each message, so a restart neither repeats
  nor skips one. The first run against a server (or another bot) starts from
  `/me`'s `cursor`: old messages aren't answered.
- Network errors and 5xx back off from 1 s, doubling to 1 min, and poll
  again with the same `after`; a 429 waits `retryAfterMs`. A 401 (token
  revoked or replaced), 403 or 404 is logged and tried again every 30 s.

## Outbound: what chimes is texted

Whatever chimes into her inbox (a finished or failed job, a background
command's result, a watched T3 thread that finishes, fails or needs him) is
also texted to him, one short message each (`<title>: <summary>`, the
summary cut to 400 characters), from the same place that chimes, so it's
deduplicated exactly as the chimes are. `vera.notify` decides when. Sends go
out one at a time, in order; each has its own `messageId`, so a retry after
a network error, 5xx or 429 never sends twice. A burst never becomes a
burst: past five texts still going out, more are counted into the next one
("+2 more in her inbox").

`message_shawn` texts him when he asks ("text me the recipe"). She never
texts finished work again by hand.

## Tests

- `assistant/core/test/vera.test.ts`, against a fake bot API
  (`assistant/core/scripts/fake-vera.ts`: the long poll, sends with
  idempotent ids, typing, `/me`, the error shapes and injected failures):
  the cursor (first run, restart without repeats or gaps), who's accepted,
  retries, a bad token, the notify modes, and Core end to end with the
  scripted brain (a text answered by text and nothing aloud, typing, a
  stranger ignored, a finished job texted once, `message_shawn`, a text and
  his voice waiting for each other, a failed text turn told by text).
- The real-brain smoke: `node --import tsx scripts/smoke-core.ts --vera`
  hosts the fake bot API, then `smoke-brain.mjs --home <home> --vera`
  (with `--skip-voice --skip-t3 --skip-skills --skip-mcp --skip-codex` for
  just these) texts her a question and checks the answer comes back as a
  text with nothing said aloud, then has her start a background job aloud
  and checks its finish is texted.
