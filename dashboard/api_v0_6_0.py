"""Manifest entry for the 0.6.0 Cloud API generation."""
from pathlib import Path
import importlib.util

_spec = importlib.util.spec_from_file_location(
    'smart_dictation_api_v0_6_0_impl', Path(__file__).with_name('plugin_api.py'))
if _spec is None or _spec.loader is None:
    raise ImportError('Smart Dictation API entry unavailable')
_impl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_impl)
router = _impl.router
