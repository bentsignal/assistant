//! A call from his iPhone as the engine's microphone and speakers
//! (`docs/assistant-call.md`). While a call is up the engine swaps its
//! devices for these, so his voice from the phone goes through exactly the
//! PC microphone's pipeline (echo cancellation, barge-in, Ears, Voice ID's
//! clip) and hers goes to the phone instead of the speakers:
//!
//! - **Microphone**: what the phone sent (mono, `UP_RATE`), read at
//!   real-time pace through a small jitter buffer: it starts once
//!   `PRIME_MS` is buffered, plays silence on an underrun (and primes
//!   again), and drops the oldest audio when more than `MAX_MS` piles up.
//!   So Ears always sees a steady stream, silence included, and an
//!   utterance ends when he stops talking even if the network stalls.
//! - **Speakers**: a thread rendering the mixer at `DOWN_RATE` in 20 ms
//!   frames, in real time and `LEAD` frames ahead, each sent to Core for
//!   the phone. A frame after the mixer cut something (barge-in, stop)
//!   carries `flush`, so the phone drops what it had buffered of her.
//!   Playback is stamped `PHONE_LATENCY` late: roughly when he hears it.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Duration;

use color_eyre::eyre::{Result, WrapErr};

use super::mixer::Mixer;
use super::now_ns;

pub(crate) const UP_RATE: u32 = 16_000;
pub(crate) const DOWN_RATE: u32 = 24_000;
/// The microphone's blocks: 10 ms.
const BLOCK: usize = (UP_RATE / 100) as usize;
const BLOCK_NS: u64 = 10_000_000;
/// The jitter buffer: start (and restart after an underrun) at this much.
const PRIME_MS: usize = 60;
/// More than this buffered drops the oldest down to `PRIME_MS`.
const MAX_MS: usize = 300;
/// Her frames: 20 ms.
const FRAME: usize = (DOWN_RATE / 50) as usize;
const FRAME_NS: u64 = 20_000_000;
/// Frames rendered ahead of the clock (40 ms).
const LEAD: u64 = 2;
/// From a frame leaving to his ear: the network and the phone's buffer.
const PHONE_LATENCY_NS: u64 = 120_000_000;

/// One frame of her voice for the phone.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CallFrame {
    /// Mono s16 at `DOWN_RATE`.
    pub(crate) pcm: Vec<i16>,
    /// Drop what the phone has buffered first (she was cut).
    pub(crate) flush: bool,
}

/// The call's two streams, as the runtime and the engine share them.
#[derive(Clone)]
pub(crate) struct CallLink {
    /// His voice from the phone, as it arrives (mono f32, `UP_RATE`).
    pub(crate) up: Arc<Mutex<VecDeque<f32>>>,
    /// Her voice for the phone.
    pub(crate) down: Sender<CallFrame>,
}

impl CallLink {
    pub(crate) fn new(down: Sender<CallFrame>) -> Self {
        Self {
            up: Arc::new(Mutex::new(VecDeque::new())),
            down,
        }
    }

    /// His audio: s16 little-endian bytes from the phone.
    pub(crate) fn push_up(&self, bytes: &[u8]) {
        let mut up = lock(&self.up);
        up.extend(
            bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| f32::from(i16::from_le_bytes(*pair)) / 32768.0),
        );
        // Far behind (the engine stalled): keep the newest.
        let cap = UP_RATE as usize * 2;
        if up.len() > cap {
            let excess = up.len() - cap;
            up.drain(..excess);
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The phone's audio as the engine's microphone.
pub(crate) struct CallInput {
    up: Arc<Mutex<VecDeque<f32>>>,
    epoch_ns: u64,
    next: u64,
    primed: bool,
}

impl CallInput {
    pub(crate) fn open(link: &CallLink) -> Self {
        lock(&link.up).clear();
        let epoch_ns = now_ns();
        Self {
            up: link.up.clone(),
            epoch_ns,
            next: 0,
            primed: false,
        }
    }

    fn blocks_done(&self) -> u64 {
        now_ns().saturating_sub(self.epoch_ns) / BLOCK_NS
    }

    /// The audio due since the last call (waiting up to `poll` for some),
    /// with when its last sample was "captured".
    pub(crate) fn recv(&mut self, poll: Duration) -> Option<(Vec<f32>, u64)> {
        let mut done = self.blocks_done();
        if done <= self.next {
            std::thread::sleep(poll.min(Duration::from_millis(10)));
            done = self.blocks_done();
            if done <= self.next {
                return None;
            }
        }
        if done - self.next > 50 {
            self.next = done - 5;
        }
        let blocks = (done - self.next) as usize;
        let mut out = Vec::with_capacity(blocks * BLOCK);
        let prime = PRIME_MS * UP_RATE as usize / 1000;
        let max = MAX_MS * UP_RATE as usize / 1000;
        let mut up = lock(&self.up);
        if up.len() > max {
            let excess = up.len() - prime;
            up.drain(..excess);
        }
        for _ in 0..blocks {
            if !self.primed && up.len() >= prime {
                self.primed = true;
            }
            if self.primed && up.len() >= BLOCK {
                out.extend(up.drain(..BLOCK));
            } else {
                // An underrun: silence, and prime again.
                self.primed = false;
                out.extend(std::iter::repeat_n(0.0, BLOCK));
            }
        }
        drop(up);
        self.next = done;
        Some((out, self.epoch_ns + done * BLOCK_NS))
    }
}

/// The phone as the engine's speakers: a thread rendering the mixer.
pub(crate) struct CallOutput {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl CallOutput {
    pub(crate) fn open(mixer: Arc<Mutex<Mixer>>, down: Sender<CallFrame>) -> Result<Self> {
        lock(&mixer).set_rate(DOWN_RATE);
        let stop = Arc::new(AtomicBool::new(false));
        let thread = std::thread::Builder::new()
            .name("assistant-call-output".into())
            .spawn({
                let stop = stop.clone();
                move || render_loop(&mixer, &down, &stop)
            })
            .wrap_err("could not start the call's output")?;
        tracing::info!("assistant audio: output open device=\"phone call\" rate={DOWN_RATE}");
        Ok(Self {
            stop,
            thread: Some(thread),
        })
    }
}

impl Drop for CallOutput {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn render_loop(mixer: &Mutex<Mixer>, down: &Sender<CallFrame>, stop: &AtomicBool) {
    let epoch = now_ns();
    let frames_done = || now_ns().saturating_sub(epoch) / FRAME_NS;
    let mut next = frames_done();
    let mut block = vec![0f32; FRAME];
    let mut cuts = lock(mixer).cuts();
    while !stop.load(Ordering::Relaxed) {
        let target = frames_done() + LEAD;
        if next + 50 < target {
            next = target;
        }
        while next <= target {
            block.fill(0.0);
            let flush = {
                let mut mixer = lock(mixer);
                mixer.render(&mut block, epoch + next * FRAME_NS + PHONE_LATENCY_NS);
                let now = mixer.cuts();
                let cut = now != cuts;
                cuts = now;
                cut
            };
            let pcm = block
                .iter()
                .map(|sample| (sample.clamp(-1.0, 1.0) * 32767.0).round() as i16)
                .collect();
            if down.send(CallFrame { pcm, flush }).is_err() {
                return;
            }
            next += 1;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_jitter_buffer_primes_plays_and_fills_underruns_with_silence() {
        let (down, _frames) = std::sync::mpsc::channel();
        let link = CallLink::new(down);
        let mut input = CallInput::open(&link);
        // 40 ms: not primed yet, so silence.
        let tone: Vec<u8> = (0..640).flat_map(|_| 8000i16.to_le_bytes()).collect();
        link.push_up(&tone);
        std::thread::sleep(Duration::from_millis(30));
        let (first, _) = input.recv(Duration::from_millis(20)).expect("audio is due");
        assert!(first.iter().all(|s| *s == 0.0), "not primed: silence");
        // Another 40 ms: primed, the tone plays.
        link.push_up(&tone);
        std::thread::sleep(Duration::from_millis(30));
        let (second, _) = input.recv(Duration::from_millis(20)).expect("audio is due");
        assert!(second.iter().any(|s| (*s - 8000.0 / 32768.0).abs() < 1e-6));
    }

    #[test]
    fn far_behind_keeps_only_the_newest_audio() {
        let (down, _frames) = std::sync::mpsc::channel();
        let link = CallLink::new(down);
        let lots: Vec<u8> = vec![0; UP_RATE as usize * 2 * 5];
        link.push_up(&lots);
        assert_eq!(link.up.lock().unwrap().len(), UP_RATE as usize * 2);
    }
}
