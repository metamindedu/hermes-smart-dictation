"""Public Hermes transcription-provider adapter."""
from agent.transcription_provider import TranscriptionProvider
from hermes_constants import get_hermes_home
from hermes_cli.config import load_config_readonly

class SmartDictationProvider(TranscriptionProvider):
    def __init__(self, ctx, owner_home, local, correction):
        self.ctx, self.home, self.local, self.correction = ctx, owner_home.resolve(), local, correction
        self.closed = False

    @property
    def name(self):
        return 'smart_dictation'

    @property
    def display_name(self):
        return 'Smart Dictation (local)'

    def owner_ok(self):
        return not self.closed and get_hermes_home().resolve() == self.home

    def is_available(self):
        try:
            if not self.owner_ok() or not self.local.library_available():
                return False
            root = load_config_readonly()
            return type(root) is dict and self.local.settings(root) is not None
        except Exception:
            return False

    def _snapshot(self):
        """Return one effective root, correction request and permission to send."""
        # The scoped read can veto, never grant: get_config loses the root's
        # FailedConfigRead marker and can return last-known-good consent.
        try:
            scoped = self.correction.policy(self.ctx.get_config('native', {})) == (True, True)
        except Exception:
            scoped = False
        if not self.owner_ok():
            return None, False, False
        root = load_config_readonly()
        stt = root.get('stt') if type(root) is dict else None
        if (type(stt) is not dict or stt.get('enabled', True) is not True
                or stt.get('provider') != self.name):
            raise self.local.STTUnavailable()

        plugins = root.get('plugins', {})
        entry = plugins.get('entries', {}).get('smart-dictation', {})
        settings = entry.get('settings', {})
        if type(settings) is not dict:
            raise ValueError('invalid plugin settings')
        # Match get_config('native'): a present value shadows the entire
        # legacy policy, even when the new value is empty or invalid.
        native = settings['native'] if 'native' in settings else entry.get('config', {}).get('native', {})
        enabled, consent = self.correction.policy(native)
        disabled = plugins.get('disabled', [])
        active = plugins.get('enabled')
        providers = stt.get('providers', {})
        allowed = (enabled and consent and scoped
                   and type(disabled) is list and 'smart-dictation' not in disabled
                   and ('enabled' not in plugins or (type(active) is list and 'smart-dictation' in active))
                   and type(providers) is dict and self.name not in providers
                   and self.correction.safe_task(root))
        return root, enabled, allowed

    def transcribe(self, file_path, *, model=None, language=None, **extra):
        def fail(code):
            return {'success':False, 'transcript':'', 'provider':self.name, 'error':code}
        if not self.local.SLOT.acquire(blocking=False):
            return fail('busy')
        try:
            if not self.owner_ok():
                return fail('invalid_owner')
            root, enabled, allowed = self._snapshot()
            if root is None or not self.owner_ok():
                return fail('invalid_owner')
            cfg = self.local.settings(root, model=model, language=language, prompt=extra.get('prompt'), prompt_present='prompt' in extra and isinstance(extra['prompt'], str))
            if cfg is None:
                return fail('stt_unavailable')
            if not self.owner_ok():
                return fail('invalid_owner')
            raw = self.local.decode_local(file_path, owner_home=self.home, settings=cfg, max_seconds=600)
            if not self.owner_ok():
                return fail('invalid_owner')
            if not raw or not enabled:
                text = raw
            elif not allowed:
                text = self.correction.WARNING + raw
            else:
                try:
                    complete = self.ctx.llm.complete
                    _, _, still_allowed = self._snapshot()
                except Exception:
                    still_allowed = False
                if not self.owner_ok():
                    return fail('invalid_owner')
                text = self.correction.correct(raw, complete) if still_allowed else self.correction.WARNING + raw
            return {'success':True, 'transcript':text, 'provider':self.name}
        except self.local.STTUnavailable:
            return fail('stt_unavailable')
        except Exception:
            return fail('transcription_failed')
        finally:
            self.local.SLOT.release()

    def close(self):
        self.closed = True
        self.local.clear_models()
