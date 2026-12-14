# Assistant phone approver (iOS)

Shawn's iPhone approves Vera's sensitive actions with Face ID. Core asks
(a push through APNs, then the app fetches the request straight from the
PC over the LAN or Tailscale); **Approve** signs it with a Secure Enclave
key that needs Face ID, **Deny** cancels it. Face ID opens the app, and
while it's open approving is a tap; it locks again when it leaves the
front, when the phone locks, or after 30 minutes untouched. The design and the wire
protocol are in [`docs/assistant-security.md`](../../docs/assistant-security.md)
("The phone approver", "The protocol (v1)"); Core's side is
`assistant/core/src/security/phone/`.

SwiftUI, iOS 18+, Swift 6, no packages. Bundle id
`com.bentsignal.assistant.approver`, team `39K6A9FP99`. Stock iOS
components only (a `TabView`, `NavigationStack`s with large titles,
inset-grouped `List`s and `Form`s, system colours, SF Symbols, standard
buttons, swipe actions, confirmation dialogs, haptics), so it follows light
and dark mode and looks like the rest of the phone. No custom theme.

- `Approver/RootView.swift`: welcome (unpaired), the lock screen, the tabs.
- `Approver/ApprovalsView.swift`: what's waiting (Approve, Deny, or swipe)
  and the recent decisions. Pull to refresh; while it's open and unlocked
  it also asks every 10 s, so a request shows even without a push.
- `Approver/SettingsView.swift`: the pairing (address, key, notifications),
  Lock Now, Pair Again, Unpair, and the version and build.

- `Approver/ApproverCrypto.swift`: the protocol's crypto (sealing,
  the approval message, the signers). Must match Core byte for byte.
- `Approver/CoreClient.swift`: one sealed request sent to every address in
  the QR at once (4 s timeout); the first that answers wins and is tried
  first next time.
- `Approver/AppModel.swift`: pairing, sync, answers, push.
- `Approver/AppLock.swift`: the lock: one Face ID `LAContext` per unlock,
  handed to every signature, invalidated when it locks.
- `ApproverTests/`: Core's test vectors, and the lock.
- `Approver/Assets.xcassets/AppIcon.appiconset`: Vera's mark (the tray's),
  in light, dark and tinted, and `Mark.imageset`, the mark alone for the
  app's screens. Drawn by `python scripts/assistant-icon.py`; don't edit the
  PNGs by hand.

This is not the repo's top-level `ios/` (upstream Hex's dictation app).

## Build and test

```sh
xcodebuild test -project assistant/ios/Approver.xcodeproj -scheme Approver \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro'
```

The simulator has no Secure Enclave or Face ID, so there the app uses a
software key and opens without asking (unless Face ID is enrolled in the
simulator's Features menu).

The build number (`CFBundleVersion`) is the commit count (`git rev-list
--count HEAD`), set by the target's "Build number" script phase, so
`xcrun devicectl device info apps --device <phone>` says which commit an
install is (Settings › About › Build shows it too).

### Against a fake Core

`scripts/fake-core.ts` runs Core's own phone side
(`assistant/core/src/security/phone/`) on `127.0.0.1:7317`, with a throwaway
home and no APNs key, so the simulator can pair and approve without the PC:

```sh
node --experimental-transform-types assistant/ios/scripts/fake-core.ts
```

It prints a pairing link: open it in the simulator (the T3 device tools'
`open com.bentsignal.assistant.approver '<link>'`, or `xcrun simctl openurl
booted '<link>'`). Then ask for approvals on its control port:
`curl -X POST localhost:7399/ask -d 'send an email with freemail to Sam'`
(`POST /pair` shows a new pairing link, `GET /state` shows what it holds).
An approval lasts a minute there.

## Install on the iPhone

1. On the iPhone: Settings › Privacy & Security › Developer Mode, on
   (it restarts). Face ID must be set up.
2. Connect it to the Mac, open `assistant/ios/Approver.xcodeproj` in Xcode,
   pick the iPhone as the run destination and press Run. Signing is
   automatic with the team above; Xcode registers the phone the first time.
3. First launch from Xcode installs it as **Assistant**. A development
   build expires after a while (7 days on a free account, a year on a paid
   one): run it from Xcode again.

## Pair

1. At the PC: Settings › Phone › Pair iPhone shows a QR code for five
   minutes.
2. In the app: **Pair with Vera**, and scan it (or point the iPhone Camera
   at it and open the link). Allow notifications and local network access
   when asked.
3. Core needs its APNs key for pushes (see "Push setup" in the doc). An
   Xcode install pairs as `development` (APNs sandbox); a Release build
   pairs as `production`.

**Unpair** is in the app's Settings tab (Core forgets the phone) or at the PC.
A new face enrolled in Face ID voids the key: unpair and pair again.
