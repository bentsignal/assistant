"""Voice ID's speaker embeddings (assistant_voice/speaker.py).

Runs only where the voice venv has onnxruntime and torchaudio and the model
is already downloaded (setup.ps1 fetches it); it never downloads in a test.
"""
import os
import unittest
from pathlib import Path

import numpy as np

SAMPLES = Path(__file__).resolve().parents[1] / "samples"


def _available() -> str | None:
    # Before huggingface_hub is imported: it reads HF_HOME once.
    os.environ.setdefault("HF_HOME", str(Path(os.environ.get("ASSISTANT_VOICE_MODELS", Path.home() / ".assistant" / "models")) / "hf"))
    try:
        import onnxruntime  # noqa: F401
        import torchaudio  # noqa: F401
        from huggingface_hub import try_to_load_from_cache

        from assistant_voice.speaker import FILE, REPO
    except Exception as e:
        return f"needs the voice venv ({e})"
    if not isinstance(try_to_load_from_cache(REPO, FILE), str):
        return "the speaker model isn't downloaded (setup.ps1)"
    return None


SKIP = _available()


@unittest.skipIf(SKIP, SKIP or "")
class SpeakerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import librosa

        from assistant_voice.speaker import Speaker

        os.environ["HF_HUB_OFFLINE"] = "1"
        cls.speaker = Speaker()
        cls.audio = {p.stem: librosa.load(p, sr=16000)[0] for p in sorted(SAMPLES.glob("*-natural-*.mp3"))}

    def emb(self, name, rate=16000):
        pcm = self.audio[name]
        if rate != 16000:
            import librosa

            pcm = librosa.resample(pcm, orig_sr=16000, target_sr=rate)
        v = np.array(self.speaker.embed(pcm, rate))
        return v / np.linalg.norm(v)

    def test_same_voice_scores_well_above_another(self):
        same = float(self.emb("eli-natural-1") @ self.emb("eli-natural-2"))
        other = float(self.emb("eli-natural-1") @ self.emb("isla-natural-1"))
        self.assertGreater(same, 0.5)
        self.assertLess(other, 0.3)
        self.assertEqual(len(self.emb("eli-natural-1")), 256)

    def test_other_rates_are_resampled(self):
        self.assertGreater(float(self.emb("isla-natural-1", 48000) @ self.emb("isla-natural-1")), 0.95)

    def test_too_short_is_refused(self):
        with self.assertRaises(ValueError):
            self.speaker.embed(np.zeros(1000, dtype=np.float32))


if __name__ == "__main__":
    unittest.main()
