"""Speaker embeddings for Voice ID (docs/assistant-security.md).

The App posts each utterance it heard (16 kHz mono f32) to
POST /v1/speaker/embed and passes the embedding to Core, which scores it
against Shawn's voiceprint. Everything runs here, on the CPU: WeSpeaker's
ResNet34 (VoxCeleb, large-margin fine-tuned; Apache-2.0) as ONNX, about 40 ms
for a few seconds of speech. Nothing leaves the machine.

The model (26 MB) downloads from Hugging Face into the voice models folder
on first use, like Qwen3-TTS; setup.ps1 fetches it too. onnxruntime and
torchaudio already come with the voice venv (Qwen3-TTS's dependencies), so
this adds nothing to the lock.
"""
from __future__ import annotations

import logging
import threading
import time

import numpy as np

log = logging.getLogger("assistant.voice.speaker")

REPO = "Wespeaker/wespeaker-voxceleb-resnet34-LM"
FILE = "voxceleb_resnet34_LM.onnx"
# What Core's voiceprint records: a print made by another model can't be compared.
MODEL_ID = "wespeaker-resnet34-lm"
RATE = 16000
MIN_SECONDS = 0.3
MAX_SECONDS = 30.0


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
    """Loads the model once (in the background at start), then embeds on any thread."""

    def __init__(self):
        self._lock = threading.Lock()
        self._session = None
        self.error: str | None = None

    @property
    def ready(self) -> bool:
        return self._session is not None

    def load(self) -> bool:
        with self._lock:
            if self._session is not None:
                return True
            try:
                import onnxruntime as ort
                from huggingface_hub import hf_hub_download

                t0 = time.perf_counter()
                path = hf_hub_download(REPO, FILE)
                so = ort.SessionOptions()
                so.intra_op_num_threads = 2
                so.inter_op_num_threads = 1
                self._session = ort.InferenceSession(path, so, providers=["CPUExecutionProvider"])
                self.error = None
                log.info("speaker model %s ready in %.1fs", MODEL_ID, time.perf_counter() - t0)
                return True
            except Exception as e:  # missing download, no network on first use, ...
                self.error = f"{type(e).__name__}: {e}"
                log.exception("speaker model failed to load")
                return False

    def embed(self, pcm: np.ndarray, rate: int = RATE) -> list[float]:
        """The utterance's embedding. ValueError for audio too short to judge."""
        if self._session is None and not self.load():
            raise RuntimeError(f"speaker model unavailable: {self.error}")
        pcm = resample(np.asarray(pcm, dtype=np.float32).reshape(-1), rate)
        if len(pcm) < MIN_SECONDS * RATE:
            raise ValueError(f"too short ({len(pcm) / RATE:.2f}s)")
        pcm = pcm[: int(MAX_SECONDS * RATE)]
        feats = fbank(pcm)
        name = self._session.get_inputs()[0].name
        out = self._session.run(None, {name: feats[None]})[0][0]
        return [float(round(v, 6)) for v in out]
