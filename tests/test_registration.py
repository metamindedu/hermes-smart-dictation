import importlib.util
import json
import sys
from types import SimpleNamespace
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_registration_is_one_aux_task(monkeypatch, tmp_path):
    spec = importlib.util.spec_from_file_location('smart_dictation', ROOT / '__init__.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    calls = []
    monkeypatch.setitem(sys.modules, 'hermes_constants', SimpleNamespace(get_hermes_home=lambda: tmp_path))
    monkeypatch.setitem(sys.modules, 'agent.transcription_provider', SimpleNamespace(TranscriptionProvider=object))
    monkeypatch.setitem(sys.modules, 'hermes_cli.config', SimpleNamespace(load_config_readonly=lambda: {}))
    class Context:
        def register_auxiliary_task(self, *args, **kwargs):
            calls.append((args, kwargs))
        def register_transcription_provider(self, provider):
            self.provider = provider
        def on_unload(self, callback):
            self.callback = callback
    ctx = Context(); module.register(ctx)
    assert len(calls) == 1
    args, options = calls[0]
    assert args == ('smart_dictation_correction',)
    assert options['defaults'] == {'provider': 'auto', 'timeout': 20}
    assert ctx.provider.name == 'smart_dictation' and ctx.provider.ctx is ctx
    ctx.callback(); assert ctx.provider.closed
    assert 'name: smart-dictation' in (ROOT / 'plugin.yaml').read_text()


def test_versioned_entry_exposes_the_canonical_routes_without_import_io():
    manifest = json.loads((ROOT / 'dashboard/manifest.json').read_text())
    assert manifest['api'] == 'api_v0_6_0.py'
    entry = ROOT / 'dashboard' / manifest['api']
    spec = importlib.util.spec_from_file_location('smart_dictation_versioned_entry_test', entry)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    from fastapi import FastAPI
    app = FastAPI()
    app.include_router(module.router)
    paths = set(app.openapi()['paths'])
    assert {'/status', '/native-status', '/soul', '/transcribe', '/transcribe/jobs/{job_id}'} <= paths
    assert '/correction-model' not in paths
    assert {'/cloud-status', '/cloud-transcribe'} <= paths
    for package in ('package.json', 'package-lock.json'):
        assert json.loads((ROOT / package).read_text(encoding='utf-8'))['version'] == manifest['version']
    assert module._impl.VERSION == manifest['version'] == '0.6.0'
    assert 'version: 0.6.0' in (ROOT / 'plugin.yaml').read_text().splitlines()


def test_audio_dependency_matches_the_supported_voice_stack():
    manifest = (ROOT / "plugin.yaml").read_text()
    assert 'requires_hermes: ">=1.0.4"' in manifest.splitlines()
    workflow = (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
    assert '3158e0779add50282a6fa69e16e4eb2a26a9a623' in workflow
    assert '--project ../hermes-runtime --no-sync' in workflow
    assert 'av==18.1.1' in workflow and 'av==18.1.0' not in workflow
    deps = [line.strip().split('"')[1] for line in manifest.splitlines()
            if line.strip().startswith('- "')]
    audio = {dep.split(';')[0]: dep.partition(';')[2] for dep in deps}
    from packaging.requirements import Requirement
    numpy = 'numpy>=2.5.4,<=2.5.5'
    assert audio['av==18.1.1'] == audio['faster-whisper==1.2.1'] == audio[numpy]
    versions = Requirement(numpy).specifier
    assert list(versions.filter(['2.5.3', '2.5.4', '2.5.5', '2.5.6', '2.6.0'])) == ['2.5.4', '2.5.5']
    assert 'ARM64' in audio['av==18.1.1'] and 'android' in audio['av==18.1.1']


def test_entry_import_does_not_touch_profile_or_config(monkeypatch):
    import sys
    import types
    def forbidden(*args, **kwargs):
        raise AssertionError('import must not read profile state')
    monkeypatch.setitem(sys.modules, 'hermes_constants', types.SimpleNamespace(get_hermes_home=forbidden, profile_name_for_home=forbidden))
    entry = ROOT / 'dashboard' / 'api_v0_4.py'
    spec = importlib.util.spec_from_file_location('no_profile_io_entry', entry)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert module.router
