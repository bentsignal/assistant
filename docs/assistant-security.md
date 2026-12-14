# Voice ID and sensitive actions

She can read Shawn's mail and act on his machines, so she checks who's
talking. Two layers, both enforced in Core (`assistant/core/src/security/`),
never in her prompt: the brain reads mail and web pages and can be
prompt-injected, so it can't decide, mint, extend or see any of this.

1. **Voice ID on every turn.** Is it Shawn's voice?
2. **A second factor for sensitive actions.** His mail, his accounts, his
   other machines, computer use: his voice *and* a recent approval (on his
   iPhone, once it's paired; until then his voice is enough).

## Voice ID

- **The model.** WeSpeaker ResNet34 (VoxCeleb, large-margin fine-tuned,
  Apache-2.0), as ONNX on the CPU in the voice service
  (`assistant/voice/assistant_voice/speaker.py`): about 40 ms for a few
  seconds of speech. It's pinned like Hex's speech models (one Hugging Face
  revision, its size and SHA-256) and lives in `~/.assistant/models/speaker/`.
  The voice service fetches it in the background whenever it starts without
  a verified copy (a fresh install, an update onto a machine that never had
  it), as a plain HTTPS download, so the Hugging Face offline mode the Qwen
  loader turns on doesn't block it; a copy an older `setup.ps1` left in the
  Hugging Face cache is adopted instead. A failed fetch retries (30 s, 2 min,
  10 min, then every 30 min). `setup.ps1` (`python -m assistant_voice
  fetch-models`) fetches it up front. Only the model is downloaded; nothing
  leaves the machine.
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

**Texts** ([`assistant-vera.md`](assistant-vera.md)) aren't speech either:
a message on Vera, his messaging app, is his only when it comes from an
accepted account (`vera.accept`, by default the bot's owner), so his Vera
account is the identity there. Anyone else's is ignored and logged, and
never reaches the brain. A text turn runs with his trust, so sensitive tools
still need the phone approval exactly as by voice ("Approve it on your
phone." comes back as a text). Changing `vera.url` or `vera.accept` is
itself sensitive.

### When Voice ID isn't ready

The model can be missing (still downloading, no network on the first start,
a damaged file) or the voice service down. That's never silent:

- **Settings' status** says "Voice ID is downloading its speaker model" while
  it fetches, and "Voice ID isn't ready" with the reason (and when it retries)
  once a fetch fails. The voice service's `/v1/health` reports it as
  `speaker` (`state`: starting, downloading, loading, ready, failed; `error`).
- **"Learn my voice"** doesn't start listening: she says Voice ID isn't ready
  and why. If it breaks mid-enrollment she stops and says so.
- **`voice_id status`** leads with it.

What the gate does meanwhile:

- **No voiceprint yet:** nothing changes. Nobody is checked before he
  enrolls, so there's nothing a missing model could open up.
- **His voiceprint on file:** it **fails closed**. A turn whose voice
  couldn't be checked (the App's `voice_error` is anything but "too short")
  is nobody's: only open tools run, sensitive ones never, even with a phone
  approval, and a recent verified turn doesn't vouch for it. In `refuse` mode
  she says "I can't check voices right now: voice ID isn't working, so I
  can't do anything until it is. Settings says why." (at most once a minute)
  instead of claiming not to know him; in `guest` mode the brain is told
  voices can't be checked. It ends by itself once the model is back (the
  service keeps retrying); at the PC, the "Locked out?" steps below also work.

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
  `security.*` key or of `vera.url` / `vera.accept` (who can text her), and
  `voice_id learn` / `forget`.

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

`security.approval`: `approver` (`none`, `phone` or `test`), `minutes` (30: one
approval covers every sensitive action until it runs out), `timeoutSeconds`
(120).

- A sensitive call waits (its tool call blocks, like any running tool: his
  talking doesn't cancel it) while Core says "Approve it on your phone." It
  runs once approved; a denial or no answer cancels it and the brain is
  told why. Calls that come while one is pending share that request.
- The approval lives only in Core's memory: a restart, a new voiceprint or
  forgetting his voice ends it.
- `approver: "none"` (the default until he pairs his phone): sensitive
  actions need his voice only.
- The **test approver** answers as `security.approval.test.decision` says:
  `approve`, `deny`, or `wait` for `POST /api/approval
  {"decision":"approved"|"denied","id"?}` on the loopback port. It's for
  tests and for trying the flow.
- An approver implements `Approver.request(req, signal)` in
  `src/security/approvals.ts`; the phone approver (below) is one.

## The phone approver

`approver: "phone"`: his iPhone approves, with Face ID. All native and
direct: the iOS app (`assistant/ios`), Apple's push service to wake it, and
the app talking straight to Core on the machine she runs on, over his LAN at
home or Tailscale away. No web page, no server of ours, no paid API.

1. A sensitive action waits; Core makes a request (a random id and a
   one-time nonce, what would run, and when it expires: `timeoutSeconds`).
2. Core sends a push through APNs with his developer account's key. The
   push says only "Vera needs your OK." and the request id: what she wants
   to do never goes through Apple.
3. He opens it. Face ID unlocks the app (below), then it fetches the
   request from Core (sealed, below) and shows what would run, with
   **Approve** and **Deny**.
4. **Approve** signs the request with the app's Secure Enclave key, which
   needs Face ID to use (`biometryCurrentSet`: a new face enrolled on the
   phone voids the key, and he pairs again). Core checks the signature
   against the key it stored at pairing, and the action runs; the approval
   lasts `minutes` as always. **Deny** cancels it.
5. Nobody answers (phone off, out of reach, push not configured): the
   action waits out `timeoutSeconds`, then she says it didn't run. Nothing
   else can approve; there is no fallback.

**The app lock.** Face ID opens the app; while it's open, approving is a
tap. Unlocking evaluates one `LAContext` with Face ID (biometry only, no
passcode fallback), and every signature passes that context to the key
(`authenticationContext`, i.e. `kSecUseAuthenticationContext`), so the key,
whose access control is unchanged, signs without asking again. The app
locks, invalidating the context, when it resigns active or goes to the
background (Face ID's own sheet excepted), when the phone locks, and after
30 minutes in front with no touch. Locked, it shows only the lock screen
(the app switcher's snapshot too) and drops the requests and history it
held; unlocking fetches them again. Coming back to the front asks for Face
ID by itself, so a notification opens to Face ID, then the request. The
trade: in the minutes it's unlocked and in front, a tap approves, so
whoever holds his phone open in the app could approve. The signatures,
and so Core, are the same as before.

**Why it holds.** Reaching Core's phone port isn't enough: every body is
sealed with the pairing secret, and an approval also needs his face on his
phone (to unlock the app). The signature covers the action's text (hashed), the request id, its
nonce, the phone, Core, and the expiry, so it can't be replayed, moved to
another request, or used for anything but what the app showed him. The
brain sees none of it. Plain HTTP is fine because of the sealing: no
certificates to manage.

**Pairing.** Settings › Phone › Pair iPhone (at the PC) shows a QR code for
five minutes. The app scans it (or the iPhone camera opens it, as an
`assistant-approver://` link), makes its key, and sends Core its public key
and push token. Pairing sets `approver` to `phone`; one phone at a time (a
new pairing replaces the old one). **Unpairing**: Settings › Phone ›
Unpair (sets `approver` back to `none`: he's at the PC; the port closes, so
the app says it can't reach her until he unpairs it there too), or Unpair
in the app (Core forgets the phone, and sensitive actions are refused until
he pairs again or sets `approver` at the PC). Core keeps the pairing in
`~/.assistant/phone.json` (owner-only, never in the repo); the app keeps its
side in the iPhone's keychain.

**The port.** Core opens the phone port (`security.approval.phone.port`,
7317) only while a phone is paired or a QR is showing, on every interface,
and answers nothing there but the phone protocol. **The firewall**: the
first Pair iPhone asks Windows (one UAC prompt) for an inbound rule for that
port, "Assistant phone approver (TCP 7317, local)"
(`src/security/phone/firewall.ts`). A rule for the port, not for Core's
node.exe, because node.exe moves with every release and Windows would ask
again after each update. The rule holds on every network profile, Public
included (a home network Windows calls Public, or Tailscale's
"unidentified" one, would otherwise block the phone with nothing but
"couldn't reach her" on it), but only from the local subnet and Tailscale's
100.64.0.0/10, never from the internet. An older private-only rule ("...
(TCP 7317)") is replaced in the same prompt, so a PC paired before this
asks once more at its next Pair iPhone. Declined, Windows asks
about node.exe itself instead. The QR lists
every address the phone might reach Core on: each LAN address, the
Tailscale address (100.x) when Tailscale runs, and `<hostname>.local`. The
app tries them all at once and uses the first that answers.

**Push setup** (once, by Shawn): an APNs key from his Apple developer
account (Certificates, IDs & Profiles › Keys, with Apple Push Notifications)
saved as `~/.assistant/apns/AuthKey_<KEYID>.p8`, and in `config.json`:

```json
"security": { "approval": { "phone": { "apns": { "keyId": "ABC123DEFG", "teamId": "39K6A9FP99" } } } }
```

The key file is found by its id (or `apns.keyFile`). The topic is the app's
bundle id (`com.bentsignal.assistant.approver`); the APNs environment
(sandbox for an Xcode install, production for TestFlight) comes from the
app at pairing. Without a key, requests still wait for the app (he can open
it by hand), and the log says the push couldn't be sent.

**Calls.** The same pairing and port also carry calls: he calls her from
the app, a native iOS call. See [`assistant-call.md`](assistant-call.md).

### The protocol (v1)

Core: `src/security/phone/`. App: `assistant/ios`. Test vectors in
`assistant/core/test/phone.test.ts` pin both to the same bytes.

**QR code**: `assistant-approver://pair?p=<base64url(JSON)>` with

```json
{"v":1, "core":"<Core id, 16 hex>", "name":"Vera", "urls":["http://192.168.1.20:7317","http://100.88.232.32:7317","http://winserve.local:7317"],
 "code":"<pairing code, 16 hex>", "secret":"<32 random bytes, base64url>", "exp":<ms since epoch>}
```

**Sealing.** `key = HKDF-SHA256(ikm: secret, salt: "assistant-approver",
info: "v1 box", 32 bytes)`. A box is AES-256-GCM, base64url of
`nonce(12) || ciphertext || tag(16)` (CryptoKit's `SealedBox.combined`), AAD
`assistant-approver/v1/<op>` for a request and
`assistant-approver/v1/<op>/reply` for its reply. The plaintext is JSON.

**Requests**: `POST <url>/v1/<op>`, body `{"id": "<pairing code for pair,
else the device id>", "box": "<sealed>"}`. Every request's plaintext
carries `ts` (ms since epoch; Core refuses more than 120 s off) and `n` (16
random bytes, base64url; Core refuses one it has seen). A reply is
`200 {"box": "<sealed reply>"}`; a reply's plaintext carries `ts` and `ok`
(`false` with `error` when Core refused it). Outside the box: `410
{"error":"unpaired"}` (unknown device: the app forgets the pairing), `400`
for a body or box that doesn't open, `409` for a stale `ts` or a replayed `n`.

| op | request (plus `ts`, `n`) | reply (plus `ts`, `ok`) |
| --- | --- | --- |
| `pair` | `device: {name, publicKey, apnsToken, apnsEnv}` | `deviceId`, `core`, `name` |
| `sync` | `apnsToken?` (a new token) | `name`, `pending: [{rid, nonce, action, tool, at, expiresAt}]`, `history: [{rid, action, decision, at}]` (newest first, up to 20) |
| `answer` | `rid`, `decision` (`approved` or `denied`), `signature` (for `approved`) | `decision`, `until` (when the approval ends, for `approved`) |
| `unpair` | | |

`publicKey` is the Secure Enclave key's X9.63 bytes (`0x04 || X || Y`, 65
bytes), base64url. `apnsToken` is the device token in hex (`""` when he
didn't allow notifications); `apnsEnv` is `development` or `production`.
`decision` in history is `approved`, `denied`, `timeout` or `unavailable`.
An `answer` that comes too late, for an unknown request, or with a bad
signature replies `ok: false` with `error` (`expired`, `unknown request`,
`bad signature`).

**What an approval signs** (ECDSA P-256 with SHA-256, DER, base64url):
the UTF-8 bytes of these lines joined by `\n`:

```
assistant-approval/v1
<core>
<deviceId>
<rid>
<nonce>
<expiresAt, decimal ms>
<sha256 hex of the action text>
```

**The push**: `{"aps": {"alert": {"title": "<her name>", "body": "Needs
your OK."}, "sound": "default", "category": "APPROVAL"}, "core": "<core>",
"rid": "<rid>"}`, `apns-push-type: alert`, priority 10, collapse id the
request id, expiring with the request.

## Settings

All in `config.json` under `security` (`config_get`/`config_set` by voice;
changing one is itself sensitive):

| Key | Default | |
| --- | --- | --- |
| `security.voice.enabled` | `true` | check his voice once a voiceprint exists |
| `security.voice.threshold` | `0.3` | cosine score a turn needs (higher is stricter) |
| `security.voice.unverified` | `refuse` | `refuse`, `ignore`, `guest` |
| `security.voice.learn` | `true` | keep learning from his verified turns |
| `security.approval.approver` | `none` | `none`, `phone` (pairing sets it), `test` |
| `security.approval.minutes` | `30` | how long an approval lasts |
| `security.approval.timeoutSeconds` | `120` | how long a sensitive action waits |
| `security.approval.phone.port` | `7317` | the port his iPhone reaches Core on |
| `security.approval.phone.apns.keyId`, `.teamId` | | his APNs key (the file is `~/.assistant/apns/AuthKey_<keyId>.p8`) |
| `security.sensitive` | see above | the patterns |

`security.voice.shortMs` (1200) and `carrySeconds` (90) are file-only, as
are `security.approval.phone.host` (the interface the phone port listens on;
tests use `127.0.0.1`) and `phone.apns.keyFile`, `.topic` and `.origin`
(another APNs host, for tests).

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
