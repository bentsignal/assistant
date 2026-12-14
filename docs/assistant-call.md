# Calling her from the iPhone

Shawn calls Vera from the Assistant iPhone app: a native iOS call (CallKit:
the green pill, the lock screen, Bluetooth and car audio, Recents), with no
phone number and no telephony provider. He opens the app (Face ID), taps
**Call**, and while the call is up she hears everything he says through the
phone and answers in her voice through the phone, with everything she can
do at the PC. He hangs up, it's over.

It's built on the phone approver ([`assistant-security.md`](assistant-security.md),
"The phone approver"): the same pairing, the same port (7317) on the PC she
runs on, his LAN at home or Tailscale away, every byte sealed with a key
from the pairing secret. No server of ours, no paid API, no WebRTC.

Core: `assistant/core/src/security/phone/call.ts` (the call socket),
`assistant/core/src/call.ts` (the call in her conversation). App:
`src/assistant/audio/call.rs` (the call as her microphone and speakers).
The iPhone side is `assistant/ios`. Test vectors (below) are checked in
`assistant/core/test/call.test.ts`; the iOS tests check the same bytes.

## What a call is

- **Starting one needs Face ID.** The call's start is signed by the app's
  Secure Enclave key (the approver's key, Face ID-gated) over a fresh nonce
  Core just issued, so it can't be replayed. A start without a valid
  signature is refused. Being on a call is **not** an approval: sensitive
  actions still go through the approver as always (the phone gets the push
  while the call is up).
- **The call is the engagement.** No wake word: everything he says on the
  call is to her, as in the follow-up window. His patience rules hold (ums
  and pauses don't end his turn).
- **Voice ID on every utterance.** Call audio goes through exactly the
  PC microphone's pipeline (speech detection, Parakeet, the speaker
  embedding, Core's check). Only his voice is answered or acted on; a friend
  talking in the car is ignored as at the PC (in `refuse` mode, a stranger
  who says her name gets "Sorry, I don't recognise your voice.").
- **The experience rules hold.** She never starts talking while he talks,
  he can talk over her and she stops at once, and talking over her never
  stops running work. The phone cancels her echo (iOS voice processing),
  so to her the call is a headset: only speech stops her, never a breath.
- **Her voice goes to the phone**, not the PC's speakers, for the whole
  call: her lines, the inbox chime (finished work still only chimes and
  waits), every chime. The PC's microphone is ignored while a call is up
  (she'd hear the room twice otherwise); the PC goes back to normal when it
  ends. The PC's HUD shows her states as usual, and the tray says she's on
  a call.
- **Ending.** Either side ends it: he hangs up, or he asks her to ("I'm
  done, you can hang up": her `stop_listening` tool ends a call instead of
  turning Listening off). Turning Listening off at the PC ends it too. If the network drops, she stops talking at once; the
  phone reconnects to the same call within 20 s or the call ends. Running
  work keeps running either way.
- **One call at a time.** She answers at once; Core refuses with a reason
  the phone shows: already on a call, her voice or speech to text isn't
  ready, Listening is off at the PC (off is off: only the tray turns her
  back on), or the phone isn't paired.

## The protocol (v1)

### Where

The phone opens a WebSocket (RFC 6455) to
`ws://<host>:<port>/v1/call?id=<deviceId>`, on the URL that answered its
last `sync` (the QR's `http://` URLs with `ws://`). No subprotocol, no
extensions (no compression), no TLS: everything inside is sealed.

- Unknown `id` (not the paired phone): `410 {"error":"unpaired"}`, no upgrade.
- Messages are at most 64 KiB. Core sends a WebSocket ping every 5 s; the
  phone's stack answers it (URLSession does by itself).
- A socket is one **leg** of a call. A call has one leg at a time; a new
  leg resumes it after a network drop.

### The handshake (text messages, sealed with the pairing key)

The first two messages each way are WebSocket **text** messages
`{"box":"<sealed>"}`, sealed exactly like the approver's bodies (`key =
HKDF-SHA256(secret, "assistant-approver", "v1 box")`, AES-256-GCM, base64url
of `nonce(12) || ciphertext || tag(16)`, plaintext JSON), with the AAD
`assistant-approver/v1/<op>` for these ops:

1. **`call/hello`** (Core → phone, as soon as the socket opens):
   `{"ts", "callId", "nonce", "expiresAt"}`. `callId` is 16 lowercase hex
   (a new call's id), `nonce` 16 random bytes in base64url, `expiresAt` ms
   since epoch (`ts` + 30 s). Core closes a socket that hasn't started by
   then.
2. **`call/start`** (phone → Core). Either a new call:
   `{"ts", "n", "callId", "nonce", "signature"}` (`callId` and `nonce` as
   the hello gave them; `signature` below), or a resumed one, after a
   network drop: `{"ts", "n", "resume": "<the call's callId>", "nonce"}`
   (`nonce` is this hello's). `ts` within 120 s of Core's clock and `n` (16
   random bytes, base64url) never seen before, as for every approver
   request.
3. **`call/start/reply`** (Core → phone): `{"ts", "ok": true, "callId",
   "name", "up": {"rate": 16000, "format": "s16le"}, "down": {"rate":
   24000, "format": "s16le"}, "frameMs": 20}` (`callId` is the call's: the
   hello's, or the resumed one's), or `{"ts", "ok": false, "error",
   "reason"?}`, after which Core closes the socket. `error` is one of
   `busy` (another call is up), `not ready` (with `reason`, a sentence to
   show: her voice is loading, speech to text isn't ready, her app isn't
   running), `listening off`, `bad signature`, `expired` (past the
   hello's `expiresAt`), `unknown call` (nothing to resume: the call has
   ended), `bad request`.

A start from the paired phone while a call is in its 20 s grace (its leg
dropped) replaces that call.

**What the start signs** (ECDSA P-256 with SHA-256, DER, base64url; the
Secure Enclave key from pairing, through the app lock's `LAContext` like an
approval): the UTF-8 bytes of these lines joined by `\n` (no trailing
newline):

```
assistant-call/v1
<core>
<deviceId>
<callId>
<nonce>
<expiresAt, decimal ms>
```

`core` is the pairing's Core id (the QR's `core`), `deviceId` the one `pair`
returned. A resume isn't signed: it needs the pairing secret, the id of a
call Face ID started, and that call still in its grace.

### Frames (binary messages, sealed with the leg's key)

After a successful `call/start/reply`, every message both ways is a
WebSocket **binary** message, one frame each:

```
frame     = seq (8 bytes, big-endian unsigned) || ciphertext || tag (16)
key       = HKDF-SHA256(ikm: pairing secret (32 bytes), salt: "assistant-call",
                        info: "v1 call\n<callId>\n<nonce>", 32 bytes)
            (callId: the call's; nonce: this leg's hello nonce; so every leg has its own key)
AES-GCM   : key above, nonce (12) = dir (4 bytes, big-endian) || seq (8 bytes, big-endian),
            AAD = "assistant-call/v1"
dir       = 1 up (phone → Core), 2 down (Core → phone)
plaintext = kind (1 byte) || body
kind      = 1 audio: body is mono signed 16-bit little-endian PCM at that direction's rate
            2 control: body is UTF-8 JSON {"t": "<type>", …}
```

`seq` starts at 0 on each leg in each direction and goes up by one every
frame. A receiver closes the leg on a frame that doesn't open, or whose
`seq` isn't the next one (a gap, a repeat or a reorder: TCP never does
that, an attacker would).

**Audio.** Up: 16 kHz. Down: 24 kHz. Both sides send a frame every 20 ms
(320 samples up, 480 down; anything from 10 to 100 ms is accepted) for the
whole call, silence included: **the stream never pauses**, so a gap means
the network. While CallKit's mute is on the phone sends zeros.

- The phone's capture is iOS voice processing (`AVAudioSession` mode
  `.voiceChat`, or a voice-processing I/O unit) so her voice is cancelled
  out of the microphone before it's sent: Core treats the call as a
  headset and relies on that.
- Core paces the down stream in real time, about 40 ms ahead. The phone
  plays it through a jitter buffer: start once 60 ms are buffered, and when
  more than 300 ms pile up drop the oldest to catch up; on underrun, play
  silence and carry on.
- On `flush` (below) the phone drops everything buffered and not yet
  played: she was interrupted.

**Control** (kind 2). Unknown `t` values are ignored, both ways.

| `t` | From | Meaning |
| --- | --- | --- |
| `hangup` | phone | He ended the call. Core replies `end`, closes. |
| `mute` (`on`: bool) | phone | CallKit's mute changed (it keeps sending zeros); for the log. |
| `flush` | Core | Drop her buffered audio now (he talked over her, or "stop"). |
| `state` (`state`: `idle`, `listening`, `thinking`, `speaking`, `working`) | Core | Her state, as the PC's HUD shows it; for the call screen if wanted. |
| `end` (`reason`) | Core | The call is over; Core closes the socket. `reason`: `hangup` (he hung up), `bye` (she was asked to hang up), `lost` (the network dropped past the grace), `replaced` (a new call from the phone), `unpaired`, `off` (Listening was turned off at the PC), `app` (her app or audio went away), `quit` (Core is shutting down). |

### Liveness

- No frame from the phone for 2 s: the link is lost. She stops talking at
  once (her current answer is dropped, its work keeps running) and the call
  waits 20 s for a new leg (`call/start` with `resume`).
- The phone does the same: no frame from Core for 2 s, or the socket
  closing without an `end`, means reconnect: open a new socket, read the
  hello, send `resume`. After 20 s it gives up and ends the call on its
  side.
- A clean end is an `end` control frame (either way: the phone's is
  `hangup`), then the WebSocket close.

### For the iPhone app

- Call it from CallKit as an outgoing call (`CXStartCallAction`), with the
  handle her name (`CXHandle(type: .generic, value: name)`): that puts her
  in Recents and gives the green pill, the lock screen, Bluetooth and
  CarPlay audio. Report it connected once `call/start/reply` says `ok`.
- The audio session is `.playAndRecord`, mode `.voiceChat`, activated by
  CallKit (`provider(_:didActivate:)`). Convert to 16 kHz up and from 24 kHz
  down with `AVAudioConverter`.
- Signing: the app is unlocked when he taps Call (Face ID opened it), so the
  start signs through the lock's `LAContext` with no second prompt. A call
  from Recents or Siri while the app is locked needs Face ID first (the
  same unlock).
- Show a refusal's `error` and `reason` as the call failing
  (`CXCallEndedReason.failed`) with the text in the app.
- The approver keeps working during a call: a sensitive action she tries
  sends the usual push, and approving it is the usual tap in the app.

### Test vectors

The pairing secret is the approver's vector,
`AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8` (bytes 0x00…0x1f), with
`callId` `0011223344556677` and `nonce` `bm9uY2Vub25jZW5vbmNl`.

- Leg key: `44d2a5af0581e5ee77b3ddf480fc9269bb42047d3175a3ed7b9924a42e90afd9`
- PCM body `0000e80318fcff7f` (samples 0, 1000, −1000, 32767), kind 1, up,
  seq 0, frame:
  `0000000000000000190c31ee8a1cd62d07a6ad7ff57016c19a7e184d61bae79b05`
- Control `{"t":"flush"}`, kind 2, down, seq 5, frame:
  `00000000000000056af0d3fdb40fdd3e83023483fc171dc264b70c29c0d303de9ad03c8a78db`
- `call/hello` box of `{"ts":1765650000000,"callId":"0011223344556677","nonce":"bm9uY2Vub25jZW5vbmNl","expiresAt":1765650030000}`
  (JSON exactly so, GCM nonce `a0a1…ab`):
  `oKGio6SlpqeoqaqroivUVEHUY77JXbSqT3DFr4toDOYeZ1Al6zDZDNOO7Le1B-d5QUu-dxgzxyBNNV_fEO5IGE1cLnVOhVVWJQHwcF-jDFnquGkVQD513rzvYN9iNfbxre_Pc34is06f5EU64AOeEdORhlNX3IeMKbI8gWdA3OUKytMLWQ`
- Start message for core `c0ffee0123456789`, device `d1d2d3d4d5d6d7d8`,
  `expiresAt` 1765650030000:
  `"assistant-call/v1\nc0ffee0123456789\nd1d2d3d4d5d6d7d8\n0011223344556677\nbm9uY2Vub25jZW5vbmNl\n1765650030000"`,
  and a valid signature of it by the public key
  `BCULJl2X0j-3yNC3b0XVQRlyG8CEq8tHob_DmrMXM88XTQkT5_ohDf85FH-FOUdV4oGUM_VADE0niHjZOMyqqgg`
  (X9.63): `MEYCIQDEqzrrPs8gdIscjlNKxsxv3PxGBhHNZvW4CsEpXRs46gIhAOfx_nhsN4kut4yr2vGsls96U1YCMQfW9Ghn1fHe_jYk`.

## Testing

- `assistant/core/test/call.test.ts`: the vectors; a call through Core with
  a FakeApp and a fake iPhone (`scripts/fake-phone.ts`'s `FakeCall`): Face
  ID signature checks, no wake word, her audio back, busy, barge-in's
  flush, a stranger's voice ignored, a lost link and its resume, the grace
  running out, and "you can hang up".
- The soak test's call step (`docs/assistant-soak.md`): the real App, speech
  to text and voice, a fake iPhone streaming the fixtures.
- The real-brain smoke: `smoke-core.ts --call`, then `smoke-brain.mjs
  --call`: a real brain on a call, a stranger ignored, hanging up by voice.

## Inside the PC

Core ends the socket and the crypto; the App's audio engine does the rest,
so a call runs through the same pipeline as the PC's microphone.

- **Core** (`src/security/phone/call.ts`) answers the upgrade on the phone
  port, checks the start, opens and seals frames, watches liveness, and
  tells the conversation (`src/call.ts`): the call is engagement (no wake
  word), `stop_listening` ends it, a lost link stops her voice and drops
  the rest of her answer.
- **App ⇄ Core** (stdio, DESIGN.md): Core sends `{"cmd":"call","state":"start","call_id","up_rate":16000,"down_rate":24000}`
  and `{"cmd":"call","state":"end","call_id"}`; the App answers `{"type":"call","state":"started"|"ended"|"failed","call_id","error"?}`.
  His audio goes to the App as `{"cmd":"call_audio","pcm":"<base64 s16le>"}`
  as it arrives; hers comes back as `{"type":"call_audio","pcm":"<base64 s16le>","flush"?:true}`
  every 20 ms (`flush`: drop what the phone has buffered before this frame).
- **The App** (`src/assistant/audio/call.rs`) swaps the engine's devices
  for the call's while it's up: the microphone becomes the phone's audio (a
  jitter buffer read in real time, silence on underrun) and the speakers
  become a stream to the phone (the mixer rendered at 24 kHz in real time,
  40 ms ahead). Echo cancellation, barge-in (held in headset mode: only
  speech stops her), Ears, the floor, Voice ID's embedding and the speech
  ledger all run unchanged. When the call ends the PC's microphone and
  speakers come back.
