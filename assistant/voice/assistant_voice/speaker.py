"""Speaker embeddings for Voice ID (docs/assistant-security.md).

The App posts each utterance it heard (16 kHz mono f32) to
POST /v1/speaker/embed and passes the embedding to Core, which scores it
against Shawn's voiceprint. Everything runs here, on the CPU: WeSpeaker's
ResNet34 (VoxCeleb, large-margin fine-tuned; Apache-2.0) as ONNX, about 40 ms
for a few seconds of speech. Nothing leaves the machine.

The model (26 MB) is pinned like Hex's speech models: one Hugging Face
revision, its size and SHA-256. It lives in `<models>/speaker/`; the service
fetches it in the background when it starts without it (a fresh install, an
update onto a machine that never had it) and checks it every start. The fetch
is a plain HTTPS download, so the Hugging Face offline mode the Qwen loader
sets for itself doesn't block it, and a failure retries with backoff and is
reported in plain words (/v1/health's `speaker`, Settings, `voice_id`).
`python -m assistant_voice fetch-models` (setup.ps1) fetches it up front.
onnxruntime and torchaudio already come with the voice venv (Qwen3-TTS's
dependencies), so this adds nothing to the lock.
"""
from __future__ import annotations

import hashlib
import logging
import os
import shutil
import threading
import time
import urllib.request
from pathlib import Path

import numpy as np

log = logging.getLogger("assistant.voice.speaker")

REPO = "Wespeaker/wespeaker-voxceleb-resnet34-LM"
FILE = "voxceleb_resnet34_LM.onnx"
REVISION = "f0c48c298fd835726c27956a5d617bad7115627e"
SIZE = 26_530_309
SHA256 = "7bb2f06e9df17cdf1ef14ee8a15ab08ed28e8d0ef5054ee135741560df2ec068"
URL = f"https://huggingface.co/{REPO}/resolve/{REVISION}/{FILE}"
# What Core's voiceprint records: a print made by another model can't be compared.
MODEL_ID = "wespeaker-resnet34-lm"
RATE = 16000
MIN_SECONDS = 0.3
MAX_SECONDS = 30.0
# Seconds between fetch attempts after a failure (the last repeats).
RETRY = (30, 120, 600, 1800)


def models_dir() -> Path:
    home = Path(os.environ.get("ASSISTANT_HOME", Path.home() / ".assistant"))
    return Path(os.environ.get("ASSISTANT_VOICE_MODELS", home / "models"))


def model_path(models: Path | None = None) -> Path:
    return (models or models_dir()) / "speaker" / FILE


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def verified(path: Path, size: int = SIZE, sha256: str = SHA256) -> bool:
    try:
        return path.is_file() and path.stat().st_size == size and _sha256(path) == sha256
    except OSError:
        return False


def _cached_copies(models: Path) -> list[Path]:
    """Copies an older setup.ps1 left in the Hugging Face cache (any revision; the checksum decides)."""
    snaps = models / "hf" / "hub" / f"models--{REPO.replace('/', '--')}" / "snapshots"
    try:
        return sorted(snaps.glob(f"*/{FILE}"))
    except OSError:
        return []


def fetch(models: Path | None = None, *, url: str = URL, size: int = SIZE, sha256: str = SHA256,
          progress=None, timeout: float = 30.0) -> Path:
    """The verified model file, fetching it when it's missing or damaged. Raises with a plain reason."""
    dest = model_path(models)
    if verified(dest, size, sha256):
        return dest
    models = models or models_dir()
    dest.parent.mkdir(parents=True, exist_ok=True)
    partial = dest.with_name(dest.name + ".partial")
    for copy in _cached_copies(models):
        if verified(copy, size, sha256):
            shutil.copyfile(copy, partial)
            os.replace(partial, dest)
            log.info("speaker model taken from the Hugging Face cache (%s)", copy)
            return dest
    log.info("downloading the speaker model (%.1f MB) from %s", size / 1e6, url)
    t0 = time.perf_counter()
    h = hashlib.sha256()
    got = 0
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "assistant-voice"})
        with urllib.request.urlopen(req, timeout=timeout) as r, open(partial, "wb") as f:
            while block := r.read(1 << 16):
                f.write(block)
                h.update(block)
                got += len(block)
                if progress:
                    progress(got, size)
                if got > size:
                    break
    except Exception as e:
        partial.unlink(missing_ok=True)
        raise RuntimeError(f"couldn't download it from {url.split('/')[2]}: {e}") from e
    if got != size or h.hexdigest() != sha256:
        partial.unlink(missing_ok=True)
        raise RuntimeError(f"the download didn't match its checksum ({got} bytes, sha256 {h.hexdigest()[:12]}…)")
    os.replace(partial, dest)
    log.info("speaker model downloaded in %.1fs to %s", time.perf_counter() - t0, dest)
    return dest


def fbank(pcm: np.ndarray) -> np.ndarray:
    """80-bin Kaldi filterbanks (25 ms / 10 ms, no dither), mean-normalized: WeSpeaker's front end."""
    import torch
    import torchaudio

    x = torch.from_numpy(np.ascontiguousarray(pcm, dtype=np.float32)).unsqueeze(0) * 32768.0
    f = torchaudio.compliance.kaldi.fbank(
        x, num_mel_bins=80, frame_length=25, frame_shift=10, dither=0.0,
        sample_frequency=RATE, window_type="hamming", use_energy=False,
    )
    f = f - f.mean(dim=0, keepdim=True)
    return f.numpy().astype(np.float32)


def resample(pcm: np.ndarray, rate: int) -> np.ndarray:
    if rate == RATE:
        return pcm
    from math import gcd

    from scipy.signal import resample_poly

    g = gcd(rate, RATE)
    return resample_poly(pcm, RATE // g, rate // g).astype(np.float32)


class Speaker:
    """Fetches and loads the model once, in the background (`run`), then embeds on any thread.

    `state` is "starting", "downloading", "loading", "ready" or "failed"; `error`
    says why it isn't ready in words Settings and Vera can repeat.
    """

    def __init__(self, models: Path | None = None, fetch_kw: dict | None = None):
        self._lock = threading.Lock()
        self._session = None
        self._models = models
        self._fetch_kw = fetch_kw or {}
        self.state = "starting"
        self.error: str | None = None

    @property
    def ready(self) -> bool:
        return self._session is not None

    def health(self) -> dict:
        return {"ready": self.ready, "model": MODEL_ID, "state": self.state, "error": self.error}

    def load(self) -> bool:
        """One attempt: fetch if needed, then open the model."""
        with self._lock:
            if self._session is not None:
                return True
            try:
                path = model_path(self._models)
                if not verified(path, self._fetch_kw.get("size", SIZE), self._fetch_kw.get("sha256", SHA256)):
                    self.state = "downloading"
                path = fetch(self._models, **self._fetch_kw)
            except Exception as e:
                self.state, self.error = "failed", f"the speaker model (26 MB) isn't downloaded: {e}"
                log.warning("speaker model unavailable: %s", self.error)
                return False
            try:
                import onnxruntime as ort

                self.state = "loading"
                t0 = time.perf_counter()
                so = ort.SessionOptions()
                so.intra_op_num_threads = 2
                so.inter_op_num_threads = 1
                self._session = ort.InferenceSession(str(path), so, providers=["CPUExecutionProvider"])
                self.state, self.error = "ready", None
                log.info("speaker model %s ready in %.1fs", MODEL_ID, time.perf_counter() - t0)
                return True
            except Exception as e:
                self.state, self.error = "failed", f"the speaker model wouldn't load: {type(e).__name__}: {e}"
                log.exception("speaker model failed to load")
                return False

    def run(self, stop: threading.Event | None = None, retry=RETRY) -> None:
        """Keeps trying until the model is ready (a download that failed is retried with backoff)."""
        stop = stop or threading.Event()
        attempt = 0
        while not stop.is_set() and not self.load():
            wait = retry[min(attempt, len(retry) - 1)]
            attempt += 1
            self.error = f"{self.error.rstrip('.')}; trying again in {_ago(wait)}"
            if stop.wait(wait):
                return

    def embed(self, pcm: np.ndarray, rate: int = RATE) -> list[float]:
        """The utterance's embedding. ValueError for audio too short to judge,
        RuntimeError("speaker model unavailable: …") until the model is ready."""
        session = self._session
        if session is None:
            why = self.error or f"it's still {self.state}"
            raise RuntimeError(f"speaker model unavailable: {why}")
        pcm = resample(np.asarray(pcm, dtype=np.float32).reshape(-1), rate)
        if len(pcm) < MIN_SECONDS * RATE:
            raise ValueError(f"too short ({len(pcm) / RATE:.2f}s)")
        pcm = pcm[: int(MAX_SECONDS * RATE)]
        feats = fbank(pcm)
        name = session.get_inputs()[0].name
        out = session.run(None, {name: feats[None]})[0][0]
        return [float(round(v, 6)) for v in out]


def _ago(seconds: int) -> str:
    return f"{seconds} s" if seconds < 60 else f"{seconds // 60} min"
