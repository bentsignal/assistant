# Voice ID and sensitive actions

She can read Shawn's mail and act on his machines, so she checks who's
talking. Two layers, both enforced in Core (`assistant/core/src/security/`),
never in her prompt: the brain reads mail and web pages and can be
prompt-injected, so it can't decide, mint, extend or see any of this.

1. **Voice ID on every turn.** Is it Shawn's voice?
2. **A second factor for sensitive actions.** His mail, his accounts, his
   other machines, computer use: his voice *and* a recent approval (on his
   phone, once a phone approver exists; until then his voice is enough).

## Voice ID

- **The model.** WeSpeaker ResNet34 (VoxCeleb, large-margin fine-tuned,
  Apache-2.0), as ONNX on the CPU in the voice service
  (`assistant/voice/assistant_voice/speaker.py`): about 40 ms for a few
  seconds of speech. It downloads (26 MB) into the voice models folder on
  first use, like Qwen3-TTS; `setup.ps1` fetches it too. Nothing leaves the
  machine.
- **The path.** The App keeps each utterance's echo-cancelled audio; when its
  `final` is ready, it posts the audio to the voice service
  (`POST /v1/speaker/embed`) and sends the final to Core with the embedding
  (`"voice": {"embedding", "model"}`, or `"voice_error"`). The final waits at
  most 1.5 s for it, and nothing else for Core overtakes it.
- **The voiceprint.** `~/.assistant/voiceprint.json` (owner-only, never in
  the repo): the embeddings from enrollment, plus up to 40 learned from his
  verified turns. Core scores each turn by cosine similarity against their
  centroid.
- **Enrollment.** "Vera, learn my voice" (`voice_id learn`): his next
  utterances, no wake word needed, are samples, not requests. About 20 s of
  speech in at least 3 utterances finishes it ("Got it. I know your voice
  now."); after 3 minutes, 8 s is enough, less is "I didn't hear enough".
  A sample that sounds unlike the others (someone else talking) is dropped.
  "Stop" cancels. Enrolling again replaces the print.
- **It keeps learning.** A turn that scores 0.15 over the threshold against
  the enrolled samples alone, at least 1.5 s long, joins the learned set
  (oldest out past 40). Judging against the enrolled samples keeps it from
  drifting.
- **Short utterances.** Under 1.2 s the score is unsteady: one that misses
  still counts as his when a verified turn of his came within the last 90 s
  and no stranger spoke since.
- **Before he enrolls, nobody is checked** (everything works as before).
  `voice_id status` says what's set up.
- **The log.** Every checked turn logs `voice: 0.62 vs 0.30 (2.1 s): his
  voice` (or `not his voice`, `short, vouched for …`, `no voice sample (…)`)
  in `~/.assistant/logs/core-*.log`: tune the threshold from these.

### Someone who isn't him

`security.voice.unverified`:

- **`refuse` (default)**: nothing they say reaches the brain. When they
  address her by name she says "Sorry, I don't recognise your voice." (at
  most once a minute); in the follow-up window she stays silent. Her
  conversation holds his mail and work, so a guest who can't talk to the
  brain can't ask it what it knows.
- `ignore`: silence.
- `guest`: she talks with them, told the speaker isn't Shawn, without his
  inbox; Core refuses every tool but speak, show, hide, set_volume,
  stop_listening and switch_persona. A guest's words in his running turn
  make the rest of it a guest's.

A barge-in still stops her voice for anyone (that's audio, before any
words); a stranger's "stop" doesn't stop her work. The loopback debug hook
(`POST /api/utterance`) isn't speech: without an embedding it's his, as any
local program could act as him anyway.

## Tiers

Every tool call is checked against the turn's trust and the call's tier
(`src/security/policy.ts`): Core's own tools in `runTool`, and her MCP
servers' through their gates (below).

- **open**: speak, show, hide, set_volume, stop_listening, switch_persona,
  `voice_id status`.
- **his**: everything else (needs his voice).
- **sensitive**: his voice and an approval. `security.sensitive` patterns
  (globs, case-insensitive), by default
  `["skill:*mail*", "mcp:*mail*", "tool:ask_codex", "t3:remote"]`:
  - `tool:<name>`: one of Core's tools (`ask_codex` is computer use);
  - `skill:<name>`: `run_command` for a skill whose name, or one of whose
    programs, or the program being run, matches (`freemail`);
  - `mcp:<server>` or `mcp:<server>/<tool>`: her MCP servers;
  - `t3:remote`: `t3_send`, `t3_start_thread` or any `t3_tool` with an
    `environmentId` (another machine).
  
  Also sensitive, whatever the patterns: a skill marked `sensitive: true` in
  its front matter (`skill_save` takes `sensitive`), saving or removing a
  sensitive skill (so its flag can't be quietly dropped), `config_set` of any
  `security.*` key, and `voice_id learn` / `forget`.

Delegated agents (`ask_claude`, T3 threads, setup jobs) run with full access
on his machine; Core decides whether they're called, not what they do. That's
why they need his voice and the computer-use and other-machine ones are
sensitive by default.

## Her MCP servers' gates

The brain never connects to her servers directly. Each one in `mcp.json`
reaches the brain as a stdio server of Core's (`src/mcp/gate.ts`) that
fetches the real one from Core (`POST /api/gate/spec`, Core's per-run token;
its secrets never reach the brain's config file), starts or connects to it
(stdio, streamable HTTP, or legacy SSE), relays everything, and asks Core
about each `tools/call` (`POST /api/gate`). A refused call never reaches the
server: the brain gets Core's reason as the tool's error. Codex gets SSE
servers this way too.

## Approvals

`security.approval`: `approver` (`none`, or `test`), `minutes` (30: one
approval covers every sensitive action until it runs out), `timeoutSeconds`
(120).

- A sensitive call waits (its tool call blocks, like any running tool: his
  talking doesn't cancel it) while Core says "Approve it on your phone." It
  runs once approved; a denial or no answer cancels it and the brain is
  told why. Calls that come while one is pending share that request.
- The approval lives only in Core's memory: a restart, a new voiceprint or
  forgetting his voice ends it.
- `approver: "none"` (the default until a phone approver exists): sensitive
  actions need his voice only.
- The **test approver** answers as `security.approval.test.decision` says:
  `approve`, `deny`, or `wait` for `POST /api/approval
  {"decision":"approved"|"denied","id"?}` on the loopback port. It's for
  tests and for trying the flow.
- An approver implements `Approver.request(req, signal)` in
  `src/security/approvals.ts`; the phone approver plugs in there.

## Settings

All in `config.json` under `security` (`config_get`/`config_set` by voice;
changing one is itself sensitive):

| Key | Default | |
| --- | --- | --- |
| `security.voice.enabled` | `true` | check his voice once a voiceprint exists |
| `security.voice.threshold` | `0.3` | cosine score a turn needs (higher is stricter) |
| `security.voice.unverified` | `refuse` | `refuse`, `ignore`, `guest` |
| `security.voice.learn` | `true` | keep learning from his verified turns |
| `security.approval.approver` | `none` | `none`, `test` |
| `security.approval.minutes` | `30` | how long an approval lasts |
| `security.approval.timeoutSeconds` | `120` | how long a sensitive action waits |
| `security.sensitive` | see above | the patterns |

`security.voice.shortMs` (1200) and `carrySeconds` (90) are file-only.

**Locked out?** (Turns keep logging `not his voice`.) At the PC: delete
`~/.assistant/voiceprint.json` (Core notices; nobody is checked until he
enrolls again), or set `security.voice.enabled` to `false`, or lower the
threshold, in `config.json` (Core rereads it when Settings changes or it
restarts).

## Tuning the threshold

Same-speaker scores against an enrolled print are typically 0.5 to 0.8 with
this model; different people score 0 to 0.25. 0.3 is lenient on purpose
(locking him out is worse than a missed wake word) and the phone covers the
sensitive actions. On GamerBox, read the `voice:` lines in his logs: set the
threshold comfortably under his own usual scores and above any stranger's.
