"""The voice service: HTTP on 127.0.0.1 (see "Voice service contract" in DESIGN.md).

GET  /v1/health  -> {"ready": bool, "voice": "...", "sample_rate": 24000, ...,
                     "speaker": {"ready", "model", "state", "error"}}: Voice ID's model;
                     state is starting, downloading, loading, ready or failed, and
                     error says why it isn't ready
GET  /v1/voices  -> {"default": "...", "voices": [...], "presets": [...]}
POST /v1/voices/reload -> the same, after reading the voice list again (user voices)
POST /v1/speech  {"text": "...", "voice"?: "...", "preset"?: "..."}
                 -> chunked raw little-endian f32 mono PCM, X-Sample-Rate header.
                 Closing the connection stops synthesis at the next chunk.
                 A short line already rendered (see phrases.py) plays at once.
POST /v1/speech/warm {"items": [{"text": "...", "voice"?: "..."}]}
                 -> {"queued": n}: renders those short lines in the background
                 so they play at once (Core's acknowledgements).
POST /v1/speaker/embed  raw little-endian f32 mono PCM (X-Sample-Rate, default 16000)
                 -> {"embedding": [...], "model": "...", "ms": n}: a speaker
                 embedding for Voice ID (speaker.py); 503 while the model isn't ready,
                 422 for audio too short to judge.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

from .synth import Synth
from .engines import SAMPLE_RATE
from .phrases import PhraseCache
from .speaker import MODEL_ID, Speaker

log = logging.getLogger("assistant.voice")

MAX_TEXT = 5000


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "assistant-voice/2"
    synth: Synth  # set on the class by serve()
    phrases = PhraseCache()
    speaker = Speaker()

    def log_message(self, fmt, *args):
        log.debug("%s %s", self.address_string(), fmt % args)

    def _json(self, code: int, body: dict):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        s = self.synth
        if self.path == "/v1/health":
            self._json(200, {"ready": s.ready, "voice": s.default_voice, "preset": s.default_preset,
                             "sample_rate": SAMPLE_RATE, "engines": s.engines.loaded(),
                             "error": s.error,
                             "speaker": self.speaker.health()})
        elif self.path == "/v1/voices":
            self._json(200, s.describe())
        else:
            self._json(404, {"error": "not found"})

    def _embed(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 30 * 48000 * 4:
            self.rfile.read(n)
            return self._json(413, {"error": "too long"})
        body = self.rfile.read(n)
        try:
            rate = int(self.headers.get("X-Sample-Rate") or 16000)
            pcm = np.frombuffer(body[: len(body) // 4 * 4], dtype="<f4")
            t0 = time.perf_counter()
            emb = self.speaker.embed(pcm, rate)
            ms = 1000 * (time.perf_counter() - t0)
            log.debug("speaker embedding for %.1fs in %.0f ms", len(pcm) / rate, ms)
            return self._json(200, {"embedding": emb, "model": MODEL_ID, "ms": round(ms)})
        except ValueError as e:
            return self._json(422, {"error": str(e)})
        except RuntimeError as e:  # the model isn't ready: health and Settings say why
            return self._json(503, {"error": str(e)})
        except Exception as e:
            log.exception("speaker embedding failed")
            return self._json(503, {"error": f"{type(e).__name__}: {e}"})

    def do_POST(self):
        if self.path == "/v1/speaker/embed":
            return self._embed()
        if self.path == "/v1/voices/reload":
            n = int(self.headers.get("Content-Length") or 0)
            self.rfile.read(n)
            try:
                self.phrases.clear()
                return self._json(200, self.synth.reload_voices())
            except Exception as e:
                log.exception("reloading voices failed")
                return self._json(500, {"error": f"{type(e).__name__}: {e}"})
        if self.path == "/v1/speech/warm":
            try:
                n = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(n) or b"{}")
                items = [i for i in (req.get("items") or []) if isinstance(i, dict)]
            except ValueError as e:
                return self._json(400, {"error": str(e)})
            return self._json(200, {"queued": self.phrases.warm(self.synth, items), "cached": len(self.phrases)})
        if self.path != "/v1/speech":
            return self._json(404, {"error": "not found"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            req = json.loads(self.rfile.read(n) or b"{}")
            text = str(req.get("text") or "")[:MAX_TEXT]
            v = self.synth.voice(req.get("voice"))
            p = self.synth.preset(req.get("preset"), v)
        except (ValueError, KeyError) as e:
            return self._json(400, {"error": str(e).strip("'\"")})
        if not self.synth.ready:
            return self._json(503, {"error": "voice is still loading", "detail": self.synth.error})

        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("X-Sample-Rate", str(SAMPLE_RATE))
        self.send_header("X-Channels", "1")
        self.send_header("X-Sample-Format", "f32le")
        self.send_header("X-Voice", v.id)
        self.send_header("X-Preset", p.name)
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

        stop = threading.Event()
        timing: dict = {}
        sent = 0
        t0 = time.perf_counter()
        cached = self.phrases.get(v.id, p.name, text) if self.phrases.keeps(text) else None
        kept: list | None = [] if cached is None and self.phrases.keeps(text) else None
        source = [cached] if cached is not None else self.synth.stream(text, v.id, p.name, stop=stop, timing=timing)
        if cached is not None:
            timing["first_audio_ms"] = 0
        try:
            for pcm in source:
                if kept is not None:
                    kept.append(pcm)
                b = pcm.astype("<f4").tobytes()
                self.wfile.write(b"%x\r\n%s\r\n" % (len(b), b))
                self.wfile.flush()
                sent += len(pcm)
            if kept and not stop.is_set():
                self.phrases.put(v.id, p.name, text, np.concatenate(kept))
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            stop.set()
            log.info("speech cancelled by client after %.2fs of audio", sent / SAMPLE_RATE)
            self.close_connection = True
            return
        log.info("spoke %d chars, %.2fs audio, first audio %.0f ms, total %.0f ms (%s/%s)%s",
                 len(text), sent / SAMPLE_RATE, timing.get("first_audio_ms", -1),
                 1000 * (time.perf_counter() - t0), v.id, p.name + (" cached" if cached is not None else ""),
                 f", {timing['regenerated']} sentence(s) regenerated" if timing.get("regenerated") else "")


def serve(synth: Synth, host: str = "127.0.0.1", port: int = 7314):
    Handler.synth = synth
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    threading.Thread(target=synth.warm, name="warm", daemon=True).start()
    threading.Thread(target=Handler.speaker.run, name="speaker", daemon=True).start()
    log.info("listening on http://%s:%d", host, port)
    try:
        httpd.serve_forever(poll_interval=0.25)
    finally:
        httpd.server_close()
