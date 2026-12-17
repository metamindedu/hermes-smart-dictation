"""Cloud raw ASR through the dashboard manifest; synthetic owner, cache and decoder."""
import copy
import importlib.util
import json
from pathlib import Path
import re
import sys
import time
from types import SimpleNamespace

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
import pytest

DASHBOARD = Path(__file__).resolve().parents[1] / 'dashboard'
entry = json.loads((DASHBOARD / 'manifest.json').read_text(encoding='utf8'))['api']
spec = importlib.util.spec_from_file_location('cloud_test_entry', DASHBOARD / entry)
assert spec is not None and spec.loader is not None
wrapper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wrapper)
api = wrapper._impl
OWNER = '?owner_profile=default'
FILE = {'file': ('test.wav', b'synthetic', 'audio/wav')}


@pytest.fixture
def cloud(tmp_path, monkeypatch):
    native = {'correction_enabled': True, 'consent_version': 'native-v1'}
    plugin = {'settings': {'native': native}}
    stt = {'enabled': True, 'provider': 'smart_dictation',
           'local': {'model': 'base', 'language': 'en', 'device': 'cpu'},
           'smart_dictation': {'model': 'small', 'language': 'ko'}}
    root = {'stt': stt, 'plugins': {'entries': {'smart-dictation': plugin}, 'enabled': ['smart-dictation']}}
    cache = tmp_path / 'model-fixture'
    cache.mkdir()
    for name in ('model.bin', 'config.json', 'tokenizer.json', 'vocabulary.txt'):
        (cache / name).write_bytes(b'synthetic')
    state = SimpleNamespace(root=root, stt=stt, native=native, plugin=plugin, cache=cache,
                            home=tmp_path, profile='default', resolved=[], decoded=[], corrections=[])

    def resolve(alias, **kwargs):
        state.resolved.append((alias, kwargs))
        return str(cache)

    def decode(home, cfg, path):
        state.decoded.append((home, cfg, Path(path), Path(path).read_bytes()))
        return '합성 원문'

    monkeypatch.setitem(sys.modules, 'hermes_cli.config', SimpleNamespace(load_config_readonly=lambda: state.root))
    monkeypatch.setitem(sys.modules, 'faster_whisper', SimpleNamespace(
        available_models=lambda: ['base', 'small', 'small.en', 'distil-large-v3']))
    monkeypatch.setitem(sys.modules, 'faster_whisper.utils', SimpleNamespace(download_model=resolve))
    monkeypatch.setattr(api, '_home', lambda: state.home)
    monkeypatch.setattr(api, '_profile', lambda: state.profile)
    monkeypatch.setattr(api, '_has_faster_whisper', lambda: True)
    monkeypatch.setattr(api, '_decode_local', decode)
    monkeypatch.setattr(api._correction, 'correct', lambda *a, **kw: state.corrections.append(a))
    app = FastAPI()
    app.include_router(wrapper.router)
    with TestClient(app) as client:
        state.client = client
        yield state
    assert not state.corrections
    assert not api._BUSY and not api._JOBS and not api._TIMERS
    assert not api._local.SLOT.locked()


def poll(client, path):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        data = client.get(path).json()
        if data['state'] != 'running':
            return data
        time.sleep(.01)
    pytest.fail('job timed out')


def test_cloud_status_raw_job_and_owner_bound_cleanup(cloud):
    original = copy.deepcopy(cloud.root)
    client = cloud.client
    query = OWNER + '&profile=default'
    status = client.get('/cloud-status' + query)
    assert status.headers['cache-control'] == 'no-store'
    assert status.json() == {
        'ok': True, 'version': api.VERSION, 'profile': 'default', 'configured_stt_provider': 'smart_dictation',
        'capabilities': ['cloud-contextual-v1', 'async-transcription-v1'], 'transcription_busy': False,
        'max_audio_bytes': api.MAX_AUDIO_BYTES,
        'stt': {'provider': 'local', 'model': 'small', 'language': 'ko', 'cache_verified': True, 'available': True}}
    assert not cloud.decoded and not (cloud.home / 'cache').exists()
    response = client.post('/cloud-transcribe' + query, files=FILE)
    assert response.status_code == 202
    job = response.json()['job_id']
    assert re.fullmatch('[0-9a-f]{32}', job)
    envelope = {'ok': True, 'profile': 'default', 'job_id': job}
    assert response.json() == {**envelope, 'state': 'running'}
    path = '/transcribe/jobs/' + job
    assert poll(client, path + OWNER) == {**envelope, 'state': 'done', 'raw_transcript': '합성 원문'}
    home, cfg, scratch, data = cloud.decoded[0]
    assert home == cloud.home and data == b'synthetic'
    assert (cfg['model'], cfg['language'], cfg['device']) == ('small', 'ko', 'cpu')
    assert scratch.parent == home / 'cache/scratch/smart-dictation' and not scratch.exists()
    assert cloud.resolved and all(call == ('small', {'local_files_only': True, 'use_auth_token': False})
                                  for call in cloud.resolved)
    cloud.profile = 'other'
    for method in (client.get, client.delete):
        assert method(path + OWNER).status_code == 403
        assert method(path + '?owner_profile=other').status_code == 404
    cloud.profile = 'default'
    assert client.delete(path + OWNER).json() == {**envelope, 'state': 'cancelled'}
    assert client.get(path + OWNER).status_code == 404 and cloud.root == original


@pytest.mark.parametrize('query', ['', '?profile=default', '?owner_profile=', '?owner_profile=other',
    '?owner_profile=default%20', OWNER + '&profile=other', OWNER + '&owner_profile=default',
    OWNER + '&owner_profile=other', OWNER + '&profile=default&profile=default',
    OWNER + '&profile=other&profile=default', OWNER + '&unexpected=1'])
def test_cloud_requires_exact_owner_before_reading_config_or_upload(cloud, query, monkeypatch):
    monkeypatch.setattr(api, '_cloud_settings', lambda: pytest.fail('must not read config'))
    for response in (cloud.client.get('/cloud-status' + query), cloud.client.post('/cloud-transcribe' + query, files=FILE)):
        assert response.status_code == 403 and response.json() == {'ok': False, 'error': 'invalid_owner'}


def assert_unavailable(cloud):
    client = cloud.client
    for response in (client.get('/cloud-status' + OWNER), client.post('/cloud-transcribe' + OWNER, files=FILE)):
        assert response.status_code == 503 and response.json() == {'ok': False, 'error': 'stt_unavailable'}
    assert not cloud.decoded and not (cloud.home / 'cache').exists()


@pytest.mark.parametrize('section,key,value', [
    ('stt', 'enabled', False), ('stt', 'enabled', 1), ('stt', 'provider', 'local'), ('stt', 'provider', 'openai'),
    ('stt', 'providers', {'smart_dictation': {'command': 'synthetic'}}), ('stt', 'smart_dictation', []),
    ('plugins', 'disabled', ['smart-dictation']), ('plugins', 'enabled', []), ('entry', 'settings', None),
    ('settings', 'native', {}), ('native', 'correction_enabled', False), ('native', 'correction_enabled', 1),
    ('native', 'consent_version', None), ('native', 'consent_version', 'native-v0'),
    ('override', 'command', 'synthetic'), ('override', 'model', 'unknown'), ('override', 'model', 'small.en'),
    ('override', 'model', 'distil-large-v3'), ('override', 'model', None), ('override', 'language', None),
    ('override', 'language', ''), ('override', 'language', 'zz'), ('override', 'language', 'ko-KR'),
    ('override', 'language', 'yue'), ('local', 'vad', 1), ('local', 'device', 'not-a-device'),
    ('root', 'auxiliary', {'smart_dictation_correction': {'extra_body': {'tools': []}}}),
    ('root', 'auxiliary', {'smart_dictation_correction': {'provider': []}}),
    ('root', 'auxiliary', {'smart_dictation_correction': {'fallback_chain': {}}}),
    ('root', 'providers', {'example': {'extra_body': {'web_search_options': {}}}}),
])
def test_cloud_fail_closed_on_unsafe_or_incompatible_config(cloud, section, key, value, monkeypatch):
    sections = {'root': cloud.root, 'plugins': cloud.root['plugins'], 'entry': cloud.plugin,
                'settings': cloud.plugin['settings'], 'native': cloud.native, 'stt': cloud.stt,
                'override': cloud.stt['smart_dictation'], 'local': cloud.stt['local']}
    sections[section][key] = value
    monkeypatch.setattr(Request, 'stream', lambda self: pytest.fail('must refuse before reading audio'))
    assert_unavailable(cloud)


def test_cloud_empty_fallback_chain_is_off_without_mutating_config(cloud):
    cloud.root.update(fallback_model=[], fallback_providers=[{'provider': 'synthetic'}])
    before = copy.deepcopy(cloud.root)
    assert cloud.client.get('/cloud-status' + OWNER).status_code == 200
    assert cloud.root == before
    cloud.root['fallback_model'] = [None]
    assert_unavailable(cloud)


def test_cloud_failed_read_even_with_previous_consent(cloud):
    class FailedConfigRead(dict):
        pass
    cloud.root = FailedConfigRead(cloud.root)
    assert_unavailable(cloud)


def test_cloud_does_not_trust_prior_status_if_owner_or_consent_changes(cloud):
    assert cloud.client.get('/cloud-status' + OWNER).status_code == 200
    cloud.profile = 'other'
    assert cloud.client.post('/cloud-transcribe' + OWNER, files=FILE).status_code == 403
    cloud.profile = 'default'
    cloud.native.clear()
    assert_unavailable(cloud)


def test_cloud_rejects_owner_drift_during_status(cloud, monkeypatch):
    def changed(cfg):
        cloud.profile = 'other'
        return True
    monkeypatch.setattr(api._local, 'cache_available', changed)
    assert cloud.client.get('/cloud-status' + OWNER).status_code == 403


def test_cloud_refuses_paths_partial_cache_and_missing_library(cloud, monkeypatch):
    cloud.stt['smart_dictation']['model'] = str(cloud.cache)
    assert_unavailable(cloud)
    cloud.stt['smart_dictation']['model'] = 'small'
    (cloud.cache / 'tokenizer.json').unlink()
    assert_unavailable(cloud)
    (cloud.cache / 'tokenizer.json').write_bytes(b'synthetic')
    monkeypatch.setattr(api, '_has_faster_whisper', lambda: False)
    assert_unavailable(cloud)


def test_cloud_legacy_and_local_defaults_do_not_override_explicit_opt_out(cloud):
    cloud.plugin['config'] = cloud.plugin.pop('settings')
    del cloud.stt['smart_dictation']
    cloud.root['auxiliary'] = {'smart_dictation_correction': {'extra_body': {'reasoning': {'effort': 'low'}}}}
    data = cloud.client.get('/cloud-status' + OWNER).json()['stt']
    assert (data['model'], data['language']) == ('base', 'en')
    cloud.stt['local']['language'] = ''
    cloud.stt['language'] = 'ja'
    assert cloud.client.get('/cloud-status' + OWNER).json()['stt']['language'] == 'ja'
    cloud.stt['local']['language'] = None
    assert_unavailable(cloud)
    cloud.stt['local']['language'] = 'en'
    cloud.plugin['settings'] = {'native': {'correction_enabled': False}}
    assert_unavailable(cloud)


@pytest.mark.parametrize('change', ['profile', 'home', 'consent', 'language'])
def test_cloud_rechecks_after_stream_before_dispatch(cloud, monkeypatch, change):
    stream = Request.stream

    async def changing_stream(self):
        async for chunk in stream(self):
            yield chunk
        if change == 'profile':
            cloud.profile = 'other'
        elif change == 'home':
            cloud.home = cloud.home / 'moved'
        elif change == 'consent':
            cloud.native.clear()
        else:
            cloud.stt['smart_dictation']['language'] = 'en'

    monkeypatch.setattr(Request, 'stream', changing_stream)
    assert cloud.client.get('/cloud-status' + OWNER).status_code == 200
    r = cloud.client.post('/cloud-transcribe' + OWNER, files=FILE)
    assert r.status_code == (403 if change in ('profile', 'home') else 503)
    assert not cloud.decoded


def test_cloud_shared_busy_and_upload_bounds(cloud, monkeypatch):
    client = cloud.client
    url = '/cloud-transcribe' + OWNER
    with api._local.SLOT:
        assert client.get('/cloud-status' + OWNER).json()['transcription_busy'] is True
        assert client.post(url, files=FILE).status_code == 429
    assert client.post(url, files=FILE, data={'owner_profile': 'other'}).status_code == 400
    assert client.post(url, files={'file': ('x', b'x', 'text/plain')}).status_code == 415
    monkeypatch.setattr(api, 'MAX_AUDIO_BYTES', 1)
    assert client.post(url, files=FILE).status_code == 413
    assert not cloud.decoded


def test_local_does_not_use_cloud_policy_or_overrides(cloud):
    cloud.native.clear()
    assert_unavailable(cloud)
    client = cloud.client
    data = client.get('/status').json()
    assert data['capabilities'] == ['async-transcription-v1']
    assert data['stt'] == {'provider': 'local', 'model': 'base', 'language': 'en',
                           'available': True, 'cache_verified': False}
    response = client.post('/transcribe', files=FILE)
    path = '/transcribe/jobs/' + response.json()['job_id']
    assert poll(client, path)['raw_transcript'] == '합성 원문'
    assert client.delete(path).status_code == 200
    assert cloud.decoded[0][1]['model'] == 'base' and not cloud.resolved
