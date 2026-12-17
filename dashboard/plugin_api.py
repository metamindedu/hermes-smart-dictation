"""Profile-scoped, bounded file transcription. No network or config writes at import.

Local STT uses only faster-whisper's cached public API. Language comes from the
owner-scoped Hermes config projection; only local routes allow autodetection. Device and
compute settings are passed through without CUDA retry. A segment is dropped
only when both configured silence and low-logprob tests are strictly exceeded.
Local /status reports library presence. Cloud admission also checks cached
files for the effective model; neither status route loads weights.
"""
import contextvars
import importlib.util
import math
import secrets
import os
from pathlib import Path
import tempfile
import threading

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from starlette.datastructures import UploadFile

_root_spec = importlib.util.spec_from_file_location('smart_dictation_root_loader', Path(__file__).resolve().parents[1] / '__init__.py')
_root = importlib.util.module_from_spec(_root_spec)
_root_spec.loader.exec_module(_root)
_shared = _root._loader()
_local = _shared.load('local_stt')
_correction = _shared.load('correction')

router = APIRouter()
VERSION = "0.5.3"
MAX_AUDIO_BYTES = 12 * 1024 * 1024
MAX_BODY_BYTES = MAX_AUDIO_BYTES + 64 * 1024
MIMES = {"audio/webm": ".webm", "video/webm": ".webm", "audio/ogg": ".ogg", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/mp4": ".mp4", "video/mp4": ".mp4"}
_GUARD = threading.Lock()
_BUSY = set()
_JOBS = {}
_TIMERS = {}
JOB_TTL = 120
MAX_RETAINED = 2
_MODEL_LOCK = threading.Lock()
_MODELS = {}


def _error(status, code):
    return JSONResponse(status_code=status, content={"ok": False, "error": code})


def _home():
    from hermes_constants import get_hermes_home
    return get_hermes_home().resolve()


def _profile():
    from hermes_constants import profile_name_for_home
    name = profile_name_for_home(_home())
    if not name:
        raise ValueError('unrecognized profile home')
    return name


def _identity():
    return (str(_home()), _profile())


def _stt():
    from hermes_cli.config import load_config_readonly
    return _local.settings(load_config_readonly())


def _has_faster_whisper():
    return _local.library_available()


def _owner_ok(request):
    q = request.query_params
    try:
        profile = _profile()
        return not (set(q.keys()) - {"owner_profile", "profile"}) and all(q.getlist(k) in ([], [profile]) for k in ("owner_profile", "profile"))
    except Exception:
        return False


@router.get('/soul')
async def soul(request: Request):
    if not _owner_ok(request):
        return _error(403, 'invalid_owner')
    try:
        home = _home()
        if home is None:
            return _error(403, 'invalid_owner')
        path = home / 'SOUL.md'
        if path.is_symlink():
            return _error(403, 'invalid_soul_path')
        if not path.exists():
            return {"ok": True, "profile": _profile(), "soul": "", "truncated": False}
        if path.is_symlink() or path.resolve().parent != home.resolve():
            return _error(403, 'invalid_soul_path')
        with path.open('rb') as handle:
            data = handle.read(65537)
        text = data[:65536].decode('utf-8-sig', errors='replace')
        return {"ok": True, "profile": _profile(), "soul": text[:4000], "truncated": len(data) > 65536 or len(text) > 4000}
    except Exception:
        return _error(503, 'soul_unavailable')


STTUnavailable = _local.STTUnavailable
_MODELS = _local._MODELS

def _load_model(home, cfg):
    return _local.load_model(home, cfg)

# Recording stops nominally at 180 s; retain a bounded 5 s scheduling/encoding
# grace without trimming speech. Beyond this hard ceiling the file is refused.
CONTEXTUAL_MAX_SECONDS = 185

def _decode_local(home, cfg, path):
    return _local.decode_local(path, owner_home=home, settings=cfg, max_seconds=CONTEXTUAL_MAX_SECONDS)


@router.get('/status')
async def status(request: Request):
    if not _owner_ok(request):
        return _error(403, "invalid_owner")
    try:
        if _home() is None:
            return _error(403, "invalid_owner")
        cfg = _stt()
        with _GUARD:
            busy = _identity() in _BUSY
        from hermes_cli.config import load_config_readonly
        configured = load_config_readonly().get('stt', {}).get('provider')
        return {"ok": True, "transcription_busy": busy, "capabilities": ["async-transcription-v1"], "version": VERSION, "profile": _profile(), "configured_stt_provider": configured, "stt": {"provider": 'local' if cfg else None, "model": cfg['model'] if cfg else None, "language": cfg['language'] if cfg else None, "available": bool(cfg and _has_faster_whisper()), "cache_verified": False}, "max_audio_bytes": MAX_AUDIO_BYTES}
    except Exception:
        return _error(503, "status_unavailable")


# faster-whisper 1.2.1 exposes supported_languages only on a loaded model.
# Refuse unknown hints (including regional tags) before accepting remote audio.
_WHISPER_LANGUAGES = frozenset((
    'af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fi fo fr gl gu ha haw '
    'he hi hr ht hu hy id is it ja jw ka kk km kn ko la lb ln lo lt lv mg mi mk ml mn mr ms mt '
    'my ne nl nn no oc pa pl ps pt ro ru sa sd si sk sl sn so sq sr su sv sw ta te tg th tk tl '
    'tr tt uk ur uz vi yi yo zh yue'
).split())


def _cloud_settings():
    from hermes_cli.config import load_config_readonly
    root = load_config_readonly()
    # FailedConfigRead may contain a last-known-good configuration, including
    # consent that has since been revoked. Only admit a successful plain read.
    if type(root) is not dict:
        return None
    stt = root['stt']
    if stt.get('enabled', True) is not True or stt.get('provider') != 'smart_dictation':
        return None
    plugins = root['plugins']
    disabled = plugins.get('disabled', [])
    if type(disabled) is not list or 'smart-dictation' in disabled:
        return None
    if 'enabled' in plugins and (type(plugins['enabled']) is not list
                                 or 'smart-dictation' not in plugins['enabled']):
        return None
    entry = plugins['entries']['smart-dictation']
    settings = entry.get('settings', {})
    if type(settings) is not dict:
        return None
    native = settings['native'] if 'native' in settings else entry.get('config', {}).get('native')
    if _correction.policy(native) != (True, True):
        return None
    # Reuse the bounded declaration scan. No correction, provider resolution,
    # or credential access is part of the raw transcription service.
    # Hermes 1.0.x also uses [] for a disabled fallback_model chain.
    # Normalize only this empty form, without touching the live mapping or
    # inspecting any credential-bearing recovery entries.
    fallback = root.get('fallback_model')
    scan = root
    if type(fallback) is list and not fallback:
        scan = root.copy()
        del scan['fallback_model']
    task = _shared.load('readiness')._task_data(scan)
    if ('invalid' in task.values() or 'unverified' in task.values()
            or any(task[k] not in ('empty', 'reasoning_only') for k in ('task_body', 'destination_bodies'))):
        return None

    overrides = stt.get('smart_dictation', {})
    providers = stt.get('providers', {})
    # A same-name command provider would take precedence over the plugin.
    if (type(providers) is not dict or 'smart_dictation' in providers
            or type(overrides) is not dict or set(overrides) - {'model', 'language'}):
        return None
    local = stt.get('local', {})
    model = overrides.get('model', local.get('model', 'base'))
    language = overrides.get('language', local.get('language', ''))
    if 'language' not in overrides and language == '':
        language = stt.get('language')
    if not _has_faster_whisper():
        return None
    from faster_whisper import available_models
    # Only public aliases can be disclosed. Never return a filesystem path or
    # treat a same-named working-directory model as a verified cached alias.
    if model not in available_models() or Path(model).is_dir() or language not in _WHISPER_LANGUAGES:
        return None
    if language != 'en' and (model.endswith('.en') or model.startswith('distil-')):
        return None
    if language == 'yue' and model not in ('large', 'large-v3', 'large-v3-turbo', 'turbo'):
        return None
    cfg = _local.settings(root, model=model, language=language)
    return cfg if cfg and _local.cache_available(cfg) else None


def _cloud_admission(request, expected_owner=None):
    try:
        home, profile = _home(), _profile()
        identity = (str(home), profile)
        q = request.query_params
        if (home is None or not profile or set(q) - {'owner_profile', 'profile'}
                or (expected_owner is not None and identity != expected_owner)
                or q.getlist('owner_profile') != [profile] or q.getlist('profile') not in ([], [profile])):
            return _error(403, 'invalid_owner')
    except Exception:
        return _error(403, 'invalid_owner')
    try:
        cfg = _cloud_settings()
        if not cfg:
            return _error(503, 'stt_unavailable')
    except Exception:
        return _error(503, 'stt_unavailable')
    try:
        if _identity() != identity:
            return _error(403, 'invalid_owner')
    except Exception:
        return _error(403, 'invalid_owner')
    return home, identity, cfg


@router.get('/cloud-status')
async def cloud_status(request: Request):
    admitted = _cloud_admission(request)
    if isinstance(admitted, JSONResponse):
        return admitted
    _, identity, cfg = admitted
    with _GUARD:
        busy = identity in _BUSY or _local.SLOT.locked()
    return JSONResponse(headers={'Cache-Control': 'no-store'}, content={
        'ok': True, 'version': VERSION, 'profile': identity[1], 'configured_stt_provider': 'smart_dictation',
        'capabilities': ['cloud-contextual-v1', 'async-transcription-v1'], 'transcription_busy': busy,
        'stt': {'provider': 'local', 'model': cfg['model'], 'language': cfg['language'],
                'available': True, 'cache_verified': True}, 'max_audio_bytes': MAX_AUDIO_BYTES})


@router.get('/native-status')
async def native_status(request: Request):
    if not _owner_ok(request):
        return _error(403, 'invalid_owner')
    try:
        from hermes_cli.config import load_config_readonly
        root = load_config_readonly()
        source = root.get('stt', {})
        if not isinstance(source, dict):
            raise ValueError('invalid stt')
        selected = source.get('enabled', True) is True and source.get('provider') == 'smart_dictation'
        enabled = consent = False
        valid = False
        cfg = None
        try:
            entries = root.get('plugins', {}).get('entries', {})
            entry = entries.get('smart-dictation', {})
            settings = entry.get('settings', {})
            native = settings.get('native', entry.get('config', {}).get('native', {}))
            if not isinstance(native, dict):
                raise ValueError('invalid policy')
            enabled = native.get('correction_enabled', True) is True
            consent = native.get('consent_version') == 'native-v1'
            _correction.policy(native)
            if type(source.get('enabled', True)) is not bool:
                raise ValueError('invalid enabled')
            cfg = _local.settings({**root, 'stt': {**source, 'enabled': True, 'provider': 'smart_dictation'}})
            valid = cfg is not None
        except Exception:
            pass
        available = _has_faster_whisper()
        return {'ok': True, 'profile': _profile(), 'version': VERSION, 'native': {
            'selected': selected, 'correction_enabled': enabled, 'consent_valid': consent,
            'config_valid': valid, 'library_available': available,
            'cache_available': bool(valid and available and _local.cache_available(cfg)), 'model_load_tested': False}}
    except Exception:
        return _error(503, 'status_unavailable')


def _run_audio(home, audio, suffix, cfg):
    path = None
    try:
        scratch = home
        for part in ('cache', 'scratch', 'smart-dictation'):
            scratch = scratch / part
            if scratch.is_symlink():
                raise ValueError('unsafe scratch path')
            scratch.mkdir(exist_ok=True)
            if scratch.is_symlink() or scratch.resolve() != scratch.absolute():
                raise ValueError('unsafe scratch path')
        with tempfile.NamedTemporaryFile(dir=scratch, suffix=suffix, prefix="audio-", delete=False) as f:
            path = f.name
            f.write(audio)
        raw = _decode_local(home, cfg, path)
        if not isinstance(raw, str) or len(raw) > 16000:
            return _error(502, "transcription_failed")
        return {"ok": True, "raw_transcript": raw, "provider": "local"}
    except STTUnavailable:
        return _error(503, "stt_unavailable")
    except Exception:
        return _error(502, "transcription_failed")
    finally:
        if path:
            try:
                os.unlink(path)
            except OSError:
                pass


@router.post('/transcribe')
async def transcribe(request: Request):
    if not _owner_ok(request):
        return _error(403, "invalid_owner")
    try:
        home = _home()
        if home is None:
            return _error(403, "invalid_owner")
        cfg = _stt()
        if cfg is None or not _has_faster_whisper():
            return _error(503, "stt_unavailable")
    except Exception:
        return _error(503, "stt_unavailable")
    return await _submit_audio(request, home, _identity(), cfg)


@router.post('/cloud-transcribe')
async def cloud_transcribe(request: Request):
    admitted = _cloud_admission(request)
    if isinstance(admitted, JSONResponse):
        return admitted
    return await _submit_audio(request, *admitted, cloud=True)


async def _submit_audio(request, home, identity, cfg, *, cloud=False):
    with _GUARD:
        if identity in _BUSY or not _local.SLOT.acquire(blocking=False):
            return _error(429, "busy")
        _BUSY.add(identity)
    handed_off = False
    try:
        content_type = request.headers.get("content-type", "")
        if not content_type.lower().startswith("multipart/form-data;"):
            return _error(415, "invalid_content_type")
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > MAX_BODY_BYTES:
                return _error(413, "audio_too_large")
        # Keep Starlette's multipart spool in memory: only our own worker creates
        # an on-disk file, in the profile-specific scratch directory.
        from starlette.formparsers import MultiPartParser
        class MemoryParser(MultiPartParser):
            spool_max_size = MAX_BODY_BYTES + 1
        async def body_stream():
            yield bytes(body)
        form = None
        try:
            form = await MemoryParser(request.headers, body_stream(), max_files=1, max_fields=0).parse()
            items = list(form.multi_items())
            if len(items) != 1 or items[0][0] != "file" or not isinstance(items[0][1], UploadFile):
                return _error(400, "invalid_upload")
            upload = items[0][1]
            suffix = MIMES.get((upload.content_type or "").lower())
            if not suffix:
                return _error(415, "unsupported_audio_type")
            audio = await upload.read(MAX_AUDIO_BYTES + 1)
        except Exception:
            return _error(400, "invalid_upload")
        finally:
            if form is not None:
                await form.close()
        if len(audio) > MAX_AUDIO_BYTES:
            return _error(413, "audio_too_large")
        if not audio:
            return _error(400, "empty_audio")
        if cloud:
            # Upload and multipart parsing crossed awaits. Recheck consent and
            # refuse owner/config drift instead of retargeting the recording.
            current = _cloud_admission(request, expected_owner=identity)
            if isinstance(current, JSONResponse):
                return current
            if current[2] != cfg:
                return _error(503, 'stt_unavailable')
        job_id = secrets.token_hex(16)
        context = contextvars.copy_context()
        with _GUARD:
            _JOBS[job_id] = {'owner': identity, 'state': 'running'}
        worker = threading.Thread(target=lambda: context.run(_job_worker, identity, job_id, home, audio, suffix, cfg), daemon=True)
        try:
            worker.start()
        except Exception:
            with _GUARD:
                _JOBS.pop(job_id, None)
            raise
        handed_off = True
        return JSONResponse(status_code=202, content={'ok': True, 'profile': identity[1], 'job_id': job_id, 'state': 'running'})
    finally:
        if not handed_off:
            with _GUARD:
                _BUSY.discard(identity)
                _local.SLOT.release()


def _expire(job_id):
    with _GUARD:
        _JOBS.pop(job_id, None)
        _TIMERS.pop(job_id, None)


def _job_worker(identity, job_id, home, audio, suffix, cfg):
    try:
        result = _run_audio(home, audio, suffix, cfg)
        if isinstance(result, dict) and result.get('ok'):
            outcome = {'state': 'done', 'raw_transcript': result['raw_transcript']}
        else:
            outcome = {'state': 'error', 'error': 'stt_unavailable' if isinstance(result, JSONResponse) and result.status_code == 503 else 'transcription_failed'}
    except Exception:
        outcome = {'state': 'error', 'error': 'transcription_failed'}
    finally:
        audio = None
    with _GUARD:
        _BUSY.discard(identity)
        _local.SLOT.release()
        job = _JOBS.get(job_id)
        if job is None:
            return
        job.update(outcome)
        completed = [key for key, value in _JOBS.items() if value['owner'] == identity and value['state'] != 'running']
        for old in completed[:-MAX_RETAINED]:
            _JOBS.pop(old, None)
            old_timer = _TIMERS.pop(old, None)
            if old_timer:
                old_timer.cancel()
        timer = threading.Timer(JOB_TTL, _expire, args=(job_id,))
        timer.daemon = True
        _TIMERS[job_id] = timer
        try:
            timer.start()
        except Exception:
            _JOBS.pop(job_id, None)
            _TIMERS.pop(job_id, None)


@router.get('/transcribe/jobs/{job_id}')
async def transcribe_job(job_id: str, request: Request):
    if not _owner_ok(request):
        return _error(403, 'invalid_owner')
    identity = _identity()
    with _GUARD:
        job = _JOBS.get(job_id)
        if not job or job['owner'] != identity:
            return _error(404, 'job_not_found')
        result = {k: v for k, v in job.items() if k != 'owner'}
    return {'ok': True, 'profile': identity[1], 'job_id': job_id, **result}


@router.delete('/transcribe/jobs/{job_id}')
async def delete_transcribe_job(job_id: str, request: Request):
    if not _owner_ok(request):
        return _error(403, 'invalid_owner')
    identity = _identity()
    with _GUARD:
        job = _JOBS.get(job_id)
        if not job or job['owner'] != identity:
            return _error(404, 'job_not_found')
        _JOBS.pop(job_id, None)
        timer = _TIMERS.pop(job_id, None)
        if timer:
            timer.cancel()
        # An in-flight native decoder cannot be killed safely. Keep the owner
        # busy until its worker exits, but discard its result on completion.
    return {'ok': True, 'profile': identity[1], 'job_id': job_id, 'state': 'cancelled'}
