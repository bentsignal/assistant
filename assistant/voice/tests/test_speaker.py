"""Voice ID's speaker model (assistant_voice/speaker.py).

The fetch tests serve a stand-in file from a local HTTP server (no network,
nothing written outside a temp folder). The embedding tests run only where
the voice venv has onnxruntime and torchaudio and the real model is already
on disk (setup.ps1 or the service fetched it); they never download it.
"""
import hashlib
import http.server
import os
import shutil
import tempfile
import threading
import unittest
from pathlib import Path

import numpy as np

from assistant_voice import speaker as sp

SAMPLES = Path(__file__).resolve().parents[1] / "samples"
BLOB = b"not really an onnx model " * 1000
BLOB_SHA = hashlib.sha256(BLOB).hexdigest()


class _Serve(http.server.BaseHTTPRequestHandler):
    body = BLOB
    hits = 0

    def do_GET(self):
        type(self).hits += 1
        if self.path != "/model.onnx":
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *a):
        pass


class FetchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Serve)
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.httpd.server_address[1]}/model.onnx"

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()

    def setUp(self):
        self.models = Path(tempfile.mkdtemp(prefix="speaker-test-"))
        self.addCleanup(shutil.rmtree, self.models, True)
        _Serve.body = BLOB
        _Serve.hits = 0
        self.kw = dict(url=self.url, size=len(BLOB), sha256=BLOB_SHA)

    def test_pins_one_revision_and_checksum(self):
        self.assertIn(sp.REVISION, sp.URL)
        self.assertRegex(sp.REVISION, r"^[0-9a-f]{40}$")
        self.assertRegex(sp.SHA256, r"^[0-9a-f]{64}$")
        self.assertEqual(sp.SIZE, 26_530_309)

    def test_downloads_into_the_models_folder_once_even_offline_for_hugging_face(self):
        os.environ["HF_HUB_OFFLINE"] = "1"  # what the Qwen loader leaves set: it mustn't matter
        try:
            path = sp.fetch(self.models, **self.kw)
        finally:
            os.environ.pop("HF_HUB_OFFLINE", None)
        self.assertEqual(path, self.models / "speaker" / sp.FILE)
        self.assertEqual(path.read_bytes(), BLOB)
        self.assertFalse(path.with_name(path.name + ".partial").exists())
        sp.fetch(self.models, **self.kw)
        self.assertEqual(_Serve.hits, 1, "a verified file is never fetched again")

    def test_a_damaged_file_is_fetched_again(self):
        dest = self.models / "speaker" / sp.FILE
        dest.parent.mkdir(parents=True)
        dest.write_bytes(BLOB[:-1] + b"!")
        sp.fetch(self.models, **self.kw)
        self.assertEqual(dest.read_bytes(), BLOB)

    def test_a_download_that_doesnt_match_its_checksum_is_refused(self):
        _Serve.body = BLOB[:-1] + b"!"
        with self.assertRaisesRegex(RuntimeError, "checksum"):
            sp.fetch(self.models, **self.kw)
        self.assertFalse((self.models / "speaker").exists() and any((self.models / "speaker").iterdir()))

    def test_an_unreachable_host_says_so(self):
        with self.assertRaisesRegex(RuntimeError, "couldn't download it from 127.0.0.1"):
            sp.fetch(self.models, **{**self.kw, "url": self.url.replace("model.onnx", "missing.onnx")})

    def test_a_copy_in_the_hugging_face_cache_is_adopted_without_a_download(self):
        snap = self.models / "hf" / "hub" / f"models--{sp.REPO.replace('/', '--')}" / "snapshots" / "abc"
        snap.mkdir(parents=True)
        (snap / sp.FILE).write_bytes(BLOB)
        path = sp.fetch(self.models, **{**self.kw, "url": "http://127.0.0.1:9/never"})
        self.assertEqual(path.read_bytes(), BLOB)
        self.assertEqual(_Serve.hits, 0)

    def test_the_service_reports_why_it_isnt_ready_and_retries(self):
        s = sp.Speaker(self.models, dict(url=self.url.replace("model.onnx", "missing.onnx"), size=len(BLOB), sha256=BLOB_SHA))
        self.assertEqual(s.health()["state"], "starting")
        stop = threading.Event()
        t = threading.Thread(target=s.run, args=(stop, (0.05,)), daemon=True)
        t.start()
        for _ in range(100):
            if _Serve.hits >= 2:
                break
            threading.Event().wait(0.05)
        stop.set()
        t.join(2)
        h = s.health()
        self.assertFalse(h["ready"])
        self.assertEqual(h["state"], "failed")
        self.assertIn("isn't downloaded", h["error"])
        self.assertGreaterEqual(_Serve.hits, 2, "a failed download is retried")
        with self.assertRaisesRegex(RuntimeError, "^speaker model unavailable: the speaker model"):
            s.embed(np.zeros(16000, dtype=np.float32))


def _real_model() -> tuple[Path | None, str | None]:
    try:
        import onnxruntime  # noqa: F401
        import torchaudio  # noqa: F401
    except Exception as e:
        return None, f"needs the voice venv ({e})"
    models = sp.models_dir()
    for p in [sp.model_path(models), *sp._cached_copies(models)]:
        if sp.verified(p):
            return p, None
    return None, "the speaker model isn't downloaded (setup.ps1)"


MODEL, SKIP = _real_model()


@unittest.skipIf(SKIP, SKIP or "")
class SpeakerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import librosa

        cls.models = Path(tempfile.mkdtemp(prefix="speaker-real-"))
        (cls.models / "speaker").mkdir()
        shutil.copyfile(MODEL, cls.models / "speaker" / sp.FILE)
        cls.speaker = sp.Speaker(cls.models, dict(url="http://127.0.0.1:9/never"))
        assert cls.speaker.load(), cls.speaker.error
        cls.audio = {p.stem: librosa.load(p, sr=16000)[0] for p in sorted(SAMPLES.glob("*-natural-*.mp3"))}

    @classmethod
    def tearDownClass(cls):
        cls.speaker = None
        shutil.rmtree(cls.models, True)

    def emb(self, name, rate=16000):
        pcm = self.audio[name]
        if rate != 16000:
            import librosa

            pcm = librosa.resample(pcm, orig_sr=16000, target_sr=rate)
        v = np.array(self.speaker.embed(pcm, rate))
        return v / np.linalg.norm(v)

    def test_ready(self):
        self.assertEqual(self.speaker.health(), {"ready": True, "model": sp.MODEL_ID, "state": "ready", "error": None})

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
