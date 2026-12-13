//! Updates by voice (DESIGN.md): Core's `update_*` tools send an `update`
//! command, and the app runs its own updater for it, exactly as Settings ›
//! Updates does (the same check, the same install, the same supervised
//! switch). Each command gets one answer with its `id`; an install answers
//! `started` as soon as the download begins. After that the app tells Core
//! only what really happened: `failed` (with the updater's reason) if the
//! install she started fails, `back` once a new version confirms it
//! started cleanly, and `rolled_back` once if one didn't.

use std::time::{Duration, Instant};

use super::{Controller, Msg};
use crate::assistant::protocol::{AppEvent, HudState, UpdateAction};
use crate::assistant::update::{self, Channel, Offer, Phase, install, stamp};
use crate::rune_ui::assistant::UiAction;

/// Her "updating" line gets this long to start and finish before the app
/// quits for the switch...
const SAY_IT_FOR: Duration = Duration::from_secs(3);
/// ...and the switch waits for her (her line, an answer Core is still on)
/// no longer than this...
const HAND_OVER_WITHIN: Duration = Duration::from_secs(30);
/// ...but never quits while he's talking, or within this of his last words
/// (a pause between sentences): quitting ends listening mid-sentence
/// (2026-12-13, an update she started cut him off as he went on).
const HIS_PAUSE: Duration = Duration::from_secs(2);
/// Only a microphone stuck open holds it past this.
const HAND_OVER_LATEST: Duration = Duration::from_secs(120);
/// The rollback notice waits for Core and the voice, as the confirm does.
const CORE_UP: Duration = Duration::from_secs(8);
const VOICE_UP: Duration = Duration::from_secs(25);

/// A command Core is waiting on.
struct Request {
    id: Option<String>,
    action: UpdateAction,
}

pub(super) struct VoiceUpdates {
    request: Option<Request>,
    /// An install she asked for is running (since then).
    installing: Option<Instant>,
    /// Ready, waiting for her line to finish and for him to stop talking
    /// (whether that was logged).
    hand_over: Option<(Offer, Instant, bool)>,
    /// A rollback this version hasn't said yet.
    rollback: Option<install::Failure>,
}

impl VoiceUpdates {
    pub(super) fn new() -> Self {
        let rollback = install::layout()
            .root()
            .and_then(|root| install::State::load(root).ok())
            .filter(|state| state.current == stamp::LABEL)
            .and_then(|state| state.failed)
            .filter(|failed| !failed.told);
        Self {
            request: None,
            installing: None,
            hand_over: None,
            rollback,
        }
    }
}

impl Controller {
    /// Core's `update` command.
    pub(super) fn voice_update(
        &mut self,
        id: Option<String>,
        action: UpdateAction,
        channel: Option<String>,
    ) {
        tracing::info!(?action, ?channel, "update by voice");
        // A newer question replaces one still waiting (Core gave up on it).
        if let Some(old) = self.voice_updates.request.take() {
            self.tell_update(old.id, "superseded", None, None);
        }
        let channel = match channel.as_deref().map(str::trim) {
            None | Some("") => None,
            Some(key) => match Channel::parse(&key.to_ascii_lowercase()) {
                Some(channel) => Some(channel),
                None => {
                    let message = format!("the channel is stable or nightly, not {key}");
                    self.tell_update(id, "failed", None, Some(message));
                    return;
                }
            },
        };
        match action {
            UpdateAction::Status => {
                let phase = self.updates.snapshot().phase;
                self.answer(id, &phase);
                return;
            }
            UpdateAction::Channel => {
                let Some(channel) = channel else {
                    let message = "which channel: stable or nightly".to_string();
                    self.tell_update(id, "failed", None, Some(message));
                    return;
                };
                self.ui_action(UiAction::SetUpdateChannel(channel));
            }
            UpdateAction::Install if !update::can_apply() => {
                let message = "this is a development build run from the repo, not an \
                               installed Assistant, so it can't update itself"
                    .to_string();
                self.tell_update(id, "unavailable", None, Some(message));
                return;
            }
            UpdateAction::Install | UpdateAction::Check => {
                if let Some(channel) = channel {
                    self.ui_action(UiAction::SetUpdateChannel(channel));
                }
            }
        }
        let phase = self.updates.snapshot().phase;
        if phase.installing() {
            // Already on its way (Settings, or an earlier ask).
            let latest = phase.offer().map(|offer| offer.label.clone());
            let state = if action == UpdateAction::Install {
                self.voice_updates
                    .installing
                    .get_or_insert_with(Instant::now);
                "started"
            } else {
                "installing"
            };
            self.tell_update(id, state, latest, None);
            return;
        }
        // Always a fresh check, so she never installs (or reports) a stale
        // offer. A check already in flight answers for this one too.
        if phase != Phase::Checking {
            self.updates.check();
        }
        self.voice_updates.request = Some(Request { id, action });
        self.voice_update_changed();
    }

    /// The updater's state changed: answers a waiting command once it can,
    /// and reports an install she started that failed.
    pub(super) fn voice_update_changed(&mut self) {
        let phase = self.updates.snapshot().phase;
        if let Some(request) = self.voice_updates.request.take() {
            match (&phase, request.action) {
                (Phase::Idle | Phase::Checking, _) => {
                    self.voice_updates.request = Some(request);
                }
                (Phase::Available(offer), UpdateAction::Install) => {
                    let messages = self.messages.clone();
                    let latest = Some(offer.label.clone());
                    if self.updates.install(move |offer| {
                        let _ = messages.send(Msg::UpdateReady(offer));
                    }) {
                        self.voice_updates.installing = Some(Instant::now());
                        self.tell_update(request.id, "started", latest, None);
                    } else {
                        let message = "the updater didn't start the install".to_string();
                        self.tell_update(request.id, "failed", latest, Some(message));
                    }
                }
                (phase, _) => self.answer(request.id, phase),
            }
            return;
        }
        if self.voice_updates.installing.is_some()
            && let Phase::Failed { message, offer } = &phase
        {
            self.voice_updates.installing = None;
            let latest = offer.as_ref().map(|offer| offer.label.clone());
            self.tell_update(None, "failed", latest, Some(message.clone()));
        }
    }

    /// An install she asked for is ready: true if the switch waits for her
    /// "updating" line (`release_held_hand_over` starts it).
    pub(super) fn hold_hand_over(&mut self, offer: &Offer) -> bool {
        let Some(since) = self.voice_updates.installing.take() else {
            return false;
        };
        self.voice_updates.hand_over = Some((offer.clone(), since, false));
        true
    }

    pub(super) fn release_held_hand_over(&mut self) {
        let Some((_, since, logged)) = &mut self.voice_updates.hand_over else {
            return;
        };
        let floor = Floor {
            since: since.elapsed(),
            talking: self.utterance_open || self.voice_hold.is_some(),
            heard: self.heard_at.elapsed(),
            busy: self.speaking.is_some()
                || !self.held.is_empty()
                || !self.ledger.is_empty()
                || self.core_hud == HudState::Thinking,
        };
        if !may_hand_over(floor) {
            if !*logged && floor.since >= SAY_IT_FOR && floor.his_turn() {
                *logged = true;
                tracing::info!("updating: the switch waits until he's finished talking");
            }
            return;
        }
        if floor.since >= HAND_OVER_LATEST && floor.his_turn() {
            tracing::warn!("updating: the microphone has been open for minutes; switching anyway");
        }
        let (offer, ..) = self.voice_updates.hand_over.take().expect("checked");
        let _ = self.messages.send(Msg::HandOver(offer));
    }

    /// Once, in the version a failed update rolled back to: Core says so,
    /// with the reason `install.json` records.
    pub(super) fn tell_rollback(&mut self) {
        if self.voice_updates.rollback.is_none() {
            return;
        }
        let core = self.core.running_for().is_some_and(|up| up >= CORE_UP);
        let voice = self.voice.ready
            || self
                .voice_service
                .running_for()
                .is_some_and(|up| up >= VOICE_UP);
        if !(core && voice) {
            return;
        }
        let failed = self.voice_updates.rollback.take().expect("checked");
        if let Some(root) = install::layout().root() {
            let _ = install::State::edit(root, |state| {
                if let Some(f) = state.failed.as_mut().filter(|f| f.label == failed.label) {
                    f.told = true;
                }
            });
        }
        self.tell_update(None, "rolled_back", Some(failed.label), Some(failed.reason));
    }

    /// Answers with the updater's phase as it stands.
    fn answer(&mut self, id: Option<String>, phase: &Phase) {
        let latest = phase.offer().map(|offer| offer.label.clone());
        let message = match phase {
            Phase::Failed { message, .. } => Some(message.clone()),
            _ => None,
        };
        self.tell_update(id, phase.key(), latest, message);
    }

    pub(super) fn tell_update(
        &mut self,
        id: Option<String>,
        state: &'static str,
        latest: Option<String>,
        message: Option<String>,
    ) {
        let snapshot = self.updates.snapshot();
        tracing::info!(state, ?latest, ?message, "update: told Core");
        self.tell_core(AppEvent::Update {
            id,
            state,
            running: stamp::LABEL.to_string(),
            channel: snapshot.channel.key(),
            latest,
            message,
            installed: update::can_apply(),
        });
    }
}

/// What the switch to a new version waits on, once it's ready.
#[derive(Clone, Copy, Debug)]
struct Floor {
    /// Since the install she started.
    since: Duration,
    /// He's mid-utterance, or his last final is still on its way to Core.
    talking: bool,
    /// Since his last words.
    heard: Duration,
    /// She's speaking or about to, or Core is still on a turn (his words
    /// that turn answers would be lost with it).
    busy: bool,
}

impl Floor {
    fn his_turn(&self) -> bool {
        self.talking || self.heard < HIS_PAUSE
    }
}

/// Quitting ends listening, so the switch never comes while he's talking;
/// it waits for her (`busy`) only so long.
fn may_hand_over(floor: Floor) -> bool {
    if floor.since >= HAND_OVER_LATEST {
        return true;
    }
    if floor.his_turn() {
        return false;
    }
    floor.since >= HAND_OVER_WITHIN || (!floor.busy && floor.since >= SAY_IT_FOR)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(ms: u64) -> Duration {
        Duration::from_millis(ms)
    }

    /// GamerBox, 2026-12-13 18:57: "Do you want to go ahead and update?",
    /// and he went on. The install started at :37.93, was ready at :39.53;
    /// he started again at :40.16 and the app quit at :40.95 (3.02 s in,
    /// nothing of hers playing), cancelling his utterance ("quitting").
    #[test]
    fn never_quits_while_he_is_talking() {
        let mid_sentence = Floor {
            since: at(3_020),
            talking: true,
            heard: at(100),
            busy: false,
        };
        assert!(!may_hand_over(mid_sentence));
        // Not even once her wait is up.
        assert!(!may_hand_over(Floor {
            since: at(60_000),
            busy: true,
            ..mid_sentence
        }));
        // His final is in, but he's only paused between sentences.
        assert!(!may_hand_over(Floor {
            talking: false,
            heard: at(800),
            ..mid_sentence
        }));
        // Core is answering what he said: wait for it, a while.
        let answering = Floor {
            since: at(9_000),
            talking: false,
            heard: at(5_000),
            busy: true,
        };
        assert!(!may_hand_over(answering));
        assert!(may_hand_over(Floor {
            busy: false,
            ..answering
        }));
        assert!(may_hand_over(Floor {
            since: HAND_OVER_WITHIN,
            ..answering
        }));
    }

    #[test]
    fn switches_once_her_line_is_out_and_he_is_quiet() {
        let quiet = Floor {
            since: at(3_000),
            talking: false,
            heard: at(30_000),
            busy: false,
        };
        assert!(may_hand_over(quiet));
        assert!(!may_hand_over(Floor {
            since: at(1_000),
            ..quiet
        }));
        assert!(!may_hand_over(Floor {
            busy: true,
            ..quiet
        }));
        // A microphone stuck open doesn't hold an update forever.
        assert!(may_hand_over(Floor {
            since: HAND_OVER_LATEST,
            talking: true,
            heard: at(0),
            busy: true
        }));
    }
}
