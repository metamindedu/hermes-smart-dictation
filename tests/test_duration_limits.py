"""Real PyAV/NumPy duration admission; ASR is explicitly a stub, not inference."""
import importlib.util
import io
from pathlib import Path
from types import SimpleNamespace
import wave

import numpy as np
import pytest

spec = importlib.util.spec_from_file_location(
    'duration_api', Path(__file__).resolve().parents[1] / 'dashboard/plugin_api.py')
assert spec is not None and spec.loader is not None
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)


@pytest.mark.parametrize('milliseconds,accepted', [
    (180000, True),       # nominal auto-stop
    (180001, True),       # actual reviewed delayed-stop counterexample
    (185000, True),       # inclusive bounded grace ceiling
    (185001, False),      # never silently trim speech beyond the hard limit
])
def test_contextual_real_pcm_boundary_and_temp_cleanup(monkeypatch, tmp_path, milliseconds, accepted):
    frames = milliseconds * 16  # 16 kHz, exact whole samples
    # A sample count alone cannot catch replaced, reordered or muted PCM.
    source = np.arange(frames, dtype=np.int32).astype('<i2')
    out = io.BytesIO()
    with wave.open(out, 'wb') as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(source.tobytes())
    audio = out.getvalue()
    assert len(audio) < api.MAX_AUDIO_BYTES
    calls = []
    loads = []

    class StubASR:
        def transcribe(self, samples, **kwargs):
            calls.append(samples.copy())
            return iter([SimpleNamespace(
                text='explicit ASR stub', no_speech_prob=0.0, avg_logprob=0.0)]), None

    def fake_load(*args):
        loads.append(True)
        return StubASR()

    monkeypatch.setattr(api._local, 'load_model', fake_load)
    cfg = api._local.settings({'stt': {'provider': 'local', 'local': {}}})
    result = api._run_audio(tmp_path, audio, '.wav', cfg)
    if accepted:
        assert result == {'ok': True, 'raw_transcript': 'explicit ASR stub', 'provider': 'local'}
        assert loads == [True] and len(calls) == 1
        np.testing.assert_array_equal(calls[0], source.astype(np.float32) / 32768.0)
    else:
        assert result.status_code == 502 and b'transcription_failed' in result.body
        assert loads == calls == [], 'over-ceiling input must fail before model loading'
    assert list((tmp_path / 'cache/scratch/smart-dictation').iterdir()) == []
