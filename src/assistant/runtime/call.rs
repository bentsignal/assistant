//! A call from his iPhone, on the App's side (`docs/assistant-call.md`).
//! Core owns the call's socket; the App turns its audio engine's devices
//! into the call's (`audio::call`) and relays the audio: his from Core's
//! `call_audio` into the engine, hers from the engine to Core, 20 ms at a
//! time. Nothing else changes: speech to text, barge-in, Voice ID and the
//! speech ledger run as they do at the PC.

use super::super::audio::call::{CallFrame, CallLink};
use super::super::protocol::AppEvent;
use super::{Controller, Msg};

pub(super) struct ActiveCall {
    pub(super) id: String,
    /// Tells this call's frames from an earlier call's.
    seq: u64,
    link: CallLink,
}

impl Controller {
    /// Core's `call` command: start (switch the engine to the call) or end.
    pub(super) fn call_command(&mut self, state: &str, call_id: String) {
        match state {
            "start" => {
                if let Some(error) = self.call_refusal() {
                    tracing::info!(%error, "refused a call");
                    return self.send_to_core(AppEvent::Call {
                        state: "failed",
                        call_id,
                        error: Some(error.into()),
                    });
                }
                self.end_call(None);
                self.call_seq += 1;
                let seq = self.call_seq;
                let (down, frames) = std::sync::mpsc::channel::<CallFrame>();
                let link = CallLink::new(down);
                let messages = self.messages.clone();
                // Her frames leave the engine's thread on their own thread,
                // then go to Core in order from the main loop.
                let _ = std::thread::Builder::new()
                    .name("assistant-call-frames".into())
                    .spawn(move || {
                        for frame in frames {
                            if messages.send(Msg::CallFrame(seq, frame)).is_err() {
                                return;
                            }
                        }
                    });
                if let Some(audio) = &self.audio {
                    audio.set_call(Some(link.clone()));
                }
                tracing::info!(%call_id, "on a call");
                self.call = Some(ActiveCall {
                    id: call_id.clone(),
                    seq,
                    link,
                });
                self.send_to_core(AppEvent::Call {
                    state: "started",
                    call_id,
                    error: None,
                });
                self.publish(true);
            }
            "end" => {
                if self.call.as_ref().is_some_and(|call| call.id == call_id) {
                    self.end_call(None);
                }
                self.send_to_core(AppEvent::Call {
                    state: "ended",
                    call_id,
                    error: None,
                });
            }
            other => tracing::warn!(state = other, "an unknown call command"),
        }
    }

    /// Why a call can't start now: her ears, her voice, or Listening.
    fn call_refusal(&self) -> Option<&'static str> {
        if self.muted {
            Some("Listening is off at the PC.")
        } else if self.audio.is_none() || self.ready.is_none() {
            Some("Speech to text isn't ready yet.")
        } else if !self.voice.ready {
            Some("Her voice is still loading.")
        } else {
            None
        }
    }

    /// His audio from the phone (base64 of s16 little-endian).
    pub(super) fn call_audio_in(&mut self, pcm: &str) {
        if let Some(call) = &self.call {
            match decode_base64(pcm) {
                Some(bytes) => call.link.push_up(&bytes),
                None => tracing::warn!("call audio that isn't base64"),
            }
        }
    }

    /// One frame of her voice, for Core to seal and send to the phone.
    pub(super) fn call_frame(&mut self, seq: u64, frame: CallFrame) {
        if self.call.as_ref().is_none_or(|call| call.seq != seq) {
            return;
        }
        let mut bytes = Vec::with_capacity(frame.pcm.len() * 2);
        for sample in &frame.pcm {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        // Not traced or held: a stream, 50 frames a second.
        let line = AppEvent::CallAudio {
            pcm: encode_base64(&bytes),
            flush: frame.flush.then_some(true),
        }
        .line();
        let _ = self.core.send_line(&line);
    }

    /// The call is over here: the engine gets the PC's devices back. With
    /// `why`, the App ended it (the engine or Core went away) and Core is
    /// told.
    pub(super) fn end_call(&mut self, why: Option<&str>) {
        let Some(call) = self.call.take() else {
            return;
        };
        if let Some(audio) = &self.audio {
            audio.set_call(None);
        }
        tracing::info!(
            call_id = call.id,
            why = why.unwrap_or("Core ended it"),
            "the call is over"
        );
        if let Some(why) = why {
            self.send_to_core(AppEvent::Call {
                state: "ended",
                call_id: call.id,
                error: Some(why.into()),
            });
        }
        self.publish(true);
    }
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding (Node's `toString("base64")`).
pub(super) fn encode_base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Standard base64, padded or not; `None` for anything else.
pub(super) fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0;
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_node() {
        // Buffer.from([0, 0xe8, 3, 0x18, 0xfc, 0xff, 0x7f]).toString("base64")
        let bytes = [0u8, 0xe8, 3, 0x18, 0xfc, 0xff, 0x7f];
        assert_eq!(encode_base64(&bytes), "AOgDGPz/fw==");
        assert_eq!(decode_base64("AOgDGPz/fw==").unwrap(), bytes);
        for n in 0..10 {
            let data: Vec<u8> = (0..n).map(|i| (i * 37 + 11) as u8).collect();
            assert_eq!(decode_base64(&encode_base64(&data)).unwrap(), data);
        }
        assert!(decode_base64("not base64!").is_none());
    }
}
