# Assistant: read this first

This file says what Assistant is for and how we work on it. It deliberately
holds no implementation details: those live in the code and in the docs it
points to, so this file only changes when the intent or the process changes.

## What it is

Assistant is Shawn's hands-free voice front end for the coding agents he
already uses. He talks; she listens locally, a thin "brain" agent decides what
to do, hands real work to the harnesses that are good at it (T3 Code, Claude
Code, Codex, Grok), and answers in a calm local voice. It's built for when his
hands are busy (working in the kitchen, say) and he still wants to drive his
work: start and steer T3 threads on any of his machines,
ask questions, check on what finished, and control his computer.

Her name and voice are hers to change: she's Vera by default and has personas
(Jarvis, Alfred, and others), but it's one assistant with one memory. The
product is **Assistant**; code and docs use the configured name for her.

This repo is a fork of [Hex](https://github.com/anomalyco/hex), a local
dictation app. We reuse Hex's audio, speech-to-text, Rune UI and HUD; the
assistant itself is ours.

## What it must feel like

These are the bar every change is judged against. When a change would break
one, it's wrong, however clever.

- **Invisible until needed.** A tray app and a small HUD while she's engaged.
  No windows, consoles or taskbar icons, ever, including her child processes.
- **She never talks over him.** Nothing she says starts while he's talking,
  and he can talk over her at any time: she stops at once.
- **His talking never breaks running work.** Interrupting her stops her
  voice, never a tool, a command or a thread she started. Only an explicit
  "stop" ends work.
- **She's patient.** Ums, pauses and half-finished thoughts don't end his
  turn. Listening never stops in the middle of him asking something.
- **No unprompted talking.** Finished work chimes and waits in her inbox; she
  speaks when spoken to.
- **A voice that's easy on the ears.** Natural, calm, low emotion, never loud,
  never garbled. Her volume is her own; she never touches system settings
  unless asked to.
- **She figures it out.** She looks things up and acts, asks only when
  something's truly ambiguous, and confirms before anything destructive or
  outward-facing.
- **Capabilities are configuration, never a rebuild.** New CLIs, MCP servers,
  skills, settings and access are things she adds and changes by voice at
  runtime.
- **Updates just work** and are reported honestly: she says what version she's
  on and whether an update failed or rolled back.
- **It looks like Hex.** Minimal, Hex's look, nothing that isn't needed.

## Hard rules

- Never clone a real person's voice from their recordings. Voices made from
  Shawn's own recordings, his impressions included, are fine.
- No paid APIs. Everything runs locally or through subscriptions Shawn already
  has.
- Never commit secrets or anything from `~/.assistant/` (his config, voices,
  logs, prompt).
- Don't modify T3 Code or other tools he uses as products; work through their
  APIs and CLIs.
- Don't push to the upstream (Hex) remote. Hex's own dictation should keep
  working; don't break it for no reason.

## Machines

- **Winserve** (this checkout, `S:\dev\assistant`): all development, builds and
  tests. Its `C:` drive is nearly full, so builds, caches and temp files go on
  `S:`.
- **GamerBox**: Shawn's main PC. It only runs released builds. Never develop,
  test or play audio there. When something's ready for him to try, the
  orchestrator updates it there itself, through a T3 thread in the assistant
  project on GamerBox; other installs and diagnosis only when he asks.
- **airshawn**: his Mac, reached through T3 like the others, with this
  project at `/Users/shawn/dev/assistant`. All iOS work (the iPhone app) is
  built and tested there. Whenever a task touches the iPhone app, start a T3
  thread in this project on a Mac machine (airshawn today) without asking;
  Windows-side work stays on Winserve. When an iPhone build is ready for
  him, the orchestrator installs it on his iPhone from airshawn itself.

**He never installs or updates anything by hand.** When work is ready to
try, the orchestrator gets it onto his devices (iPhone, GamerBox) and tells
him it's ready to test, or the one thing only he can do (unlock the phone,
say).

## How we work

Shawn talks to an **orchestrator**: a T3 Code thread on Winserve in this
project. Vera sends her own feedback to that thread (`send_feedback`); treat
those messages as Shawn's requests, relayed.

- **Delegate.** The orchestrator plans and hands work to T3 threads with a
  tight brief (goal, constraints, what's been ruled out, a time budget) rather
  than doing long work itself. Start agents only for work Shawn asked for.
- **Batch, then verify once.** Group related changes, then run one
  verification pass matched to what changed. Don't spend hours re-testing.
- **Verify real behaviour.** Unit tests and the soak test (a scripted brain)
  aren't enough when a change touches what the brain does: also run the
  real-brain smoke test. Tests stay quiet: simulated audio and a throwaway
  home, never his real data or speakers.
- **Watch, don't sleep.** Wait on threads and CI with watchers and
  notifications, not long sleeps or polling.
- **He works only with the orchestrator.** The threads it starts are its
  own to run, unblock and finish; he never deals with them directly. Snooze
  each one as soon as it's launched so it stays out of his inbox, and
  settle it the moment it's done: read its result, relay what matters,
  settle. Never leave finished threads in his T3 inbox.
- **Keep messages short.** The result first, then only what he must do or
  decide, and anything that failed or behaves unexpectedly.
- **Work on `main`.** Commit straight to `main` when a batch is verified; no
  PRs unless he asks.
- **Docs travel with code.** When behaviour changes, update the doc that
  describes it in the same commit.

## Releases

Every push to `main` builds and publishes the rolling **Nightly**; a newer push
cancels an older build. A `vX.Y.Z` tag (matching `assistant/VERSION`) publishes
a **Stable** release; tag one only when Shawn says. Installed copies update
themselves from Settings › Updates or by voice ("update yourself"), roll back on
a failed start, and say which version they came back on. After pushing, watch
the CI run to the end (success or failure); when a fix needs to reach Shawn,
tell him once the Nightly is published.

## Where the details are

- [`DESIGN.md`](DESIGN.md): the design, the experience rules in detail, and the
  contracts between the App, Core and the voice service.
- [`docs/dev-setup.md`](docs/dev-setup.md): building and testing on Winserve.
- [`docs/install.md`](docs/install.md): releases, the installer and the updater.
- [`docs/assistant-app.md`](docs/assistant-app.md),
  [`docs/assistant-audio.md`](docs/assistant-audio.md),
  [`docs/assistant-soak.md`](docs/assistant-soak.md): the app, its audio, and
  the soak test.
- [`docs/assistant-vera.md`](docs/assistant-vera.md): texting her through
  Vera, his messaging app.
- [`ROADMAP.md`](ROADMAP.md) and the docs not named `assistant-*` are mostly
  upstream Hex's; [`docs/hex-upstream-agents.md`](docs/hex-upstream-agents.md)
  is Hex's own agent guide, for the Hex code we carry. Its process rules don't
  apply here.
