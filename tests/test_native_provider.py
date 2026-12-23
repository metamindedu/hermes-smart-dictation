import importlib.util
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
import pytest

ROOT=Path(__file__).resolve().parents[1]
def module(name, file):
    spec=importlib.util.spec_from_file_location(name,ROOT/file)
    result=importlib.util.module_from_spec(spec); spec.loader.exec_module(result); return result

@pytest.fixture
def fixture(monkeypatch,tmp_path):
    settings = {'native': {}}
    entry = {'settings': settings}
    root = {'stt': {'enabled': True, 'provider': 'smart_dictation'},
            'plugins': {'entries': {'smart-dictation': entry}}}
    state = {'home': tmp_path, 'settings': settings, 'entry': entry, 'root': root,
             'raw': 'raw words', 'calls': []}
    monkeypatch.setitem(sys.modules,'agent.transcription_provider',SimpleNamespace(TranscriptionProvider=object))
    monkeypatch.setitem(sys.modules,'hermes_constants',SimpleNamespace(get_hermes_home=lambda:state['home']))
    monkeypatch.setitem(sys.modules,'hermes_cli.config',SimpleNamespace(load_config_readonly=lambda:state['root']))
    provider=module('provider_unit','native_provider.py'); correction=module('correction_unit','correction.py')
    class Unavailable(Exception): pass
    local=SimpleNamespace(SLOT=threading.Lock(), STTUnavailable=Unavailable, settings=lambda *a,**k:{}, library_available=lambda:True, clear_models=lambda:None,
        decode_local=lambda *a,**kw:state['raw'])
    def complete(messages,**kwargs):
        state['calls'].append((messages,kwargs)); return SimpleNamespace(text='{"transcript":"corrected"}')
    def get_config(key, default):
        if key in entry.get('settings', {}):
            return entry['settings'][key]
        return entry.get('config', {}).get(key, default)
    ctx=SimpleNamespace(get_config=get_config, llm=SimpleNamespace(complete=complete))
    return provider.SmartDictationProvider(ctx,tmp_path,local,correction),state,local,correction

def test_default_on_without_consent_preserves_raw_and_no_speech(fixture):
    p,s,_,c=fixture
    assert c.policy({}) == (True, False)
    assert p.transcribe('file')['transcript']==c.WARNING+'raw words' and not s['calls']
    s['settings']['native']={'correction_enabled':False}
    assert p.transcribe('file')['transcript']=='raw words' and not s['calls']
    s['settings']['native']={'correction_enabled':True,'consent_version':'native-v1'}; s['raw']=''
    assert p.transcribe('file')['transcript']=='' and not s['calls']

def test_enabled_single_original_facade_and_revocation(fixture):
    p,s,local,c=fixture
    s['settings']['native']={'correction_enabled':True,'consent_version':'native-v1'}
    assert p.transcribe('file')['transcript']=='corrected' and len(s['calls'])==1
    def revoke(*a,**k): s['settings']['native']={'correction_enabled':False}; return 'raw words'
    local.decode_local=revoke
    assert p.transcribe('file')['transcript']==c.WARNING+'raw words' and len(s['calls'])==1

def test_owner_change_never_transmits(fixture,tmp_path):
    p,s,local,_=fixture
    s['settings']['native']={'correction_enabled':True,'consent_version':'native-v1'}
    def changed(*a,**kw): s['home']=tmp_path/'different'; return 'raw'
    local.decode_local=changed
    result=p.transcribe('file'); assert result['error']=='invalid_owner' and not s['calls']

def test_invalid_policy_and_unsafe_task_and_busy(fixture):
    p,s,local,c=fixture
    s['settings']['native']={'correction_enabled':True}
    assert not p.transcribe('file')['success'] and not s['calls']
    s['settings']['native']={'correction_enabled':True,'consent_version':'native-v1'}
    s['root']['auxiliary']={'smart_dictation_correction':{'extra_body':{'tools':[]}}}
    assert p.transcribe('file')['transcript']==c.WARNING+'raw words' and not s['calls']
    local.SLOT.acquire()
    try: assert p.transcribe('file')['error']=='busy'
    finally: local.SLOT.release()
    p.close(); assert p.transcribe('file')['error']=='invalid_owner'

@pytest.mark.parametrize('extra', [
    {'plugins':[{'id':'web','max_results':1}]},
    {'web_search_options':{'search_context_size':'low'}},
    {'nested':{'plugins':[{'id':'web'}]}},
    {'Web_Search_Options':{}},
])
def test_hosted_tool_overrides_never_reach_facade_and_preserve_entire_raw(fixture, extra):
    import copy
    p,s,_,c=fixture
    s['settings']['native']={'correction_enabled':True,'consent_version':'native-v1'}
    s['raw']='원문 42 not /tmp — preserve every character'
    s['root']['auxiliary']={'smart_dictation_correction':{'extra_body':extra}}
    before=copy.deepcopy(s['root'])
    result=p.transcribe('file')
    assert result['success'] and result['transcript']==c.WARNING+s['raw']
    assert s['calls']==[]
    assert s['root']==before, 'unsafe saved settings must be preserved, not scrubbed'


def test_reasoning_only_override_still_allows_one_bounded_correction(fixture):
    p,s,_,_=fixture
    s['settings']['native']={'correction_enabled':True,'consent_version':'native-v1'}
    s['root']['auxiliary']={'smart_dictation_correction':{'extra_body':{'reasoning':{'effort':'low'}}}}
    assert p.transcribe('file')['transcript']=='corrected'
    assert len(s['calls'])==1


def test_default_on_with_recorded_consent_and_explicit_off_preserved(fixture):
    p,s,_,c=fixture
    s['settings']['native']={'consent_version':'native-v1'}
    assert c.policy(s['settings']['native']) == (True, True)
    assert p.transcribe('file')['transcript']=='corrected'
    assert len(s['calls'])==1
    s['settings']['native']={'correction_enabled':False,'consent_version':'native-v1'}
    assert c.policy(s['settings']['native']) == (False, True)
    assert p.transcribe('file')['transcript']=='raw words'
    assert len(s['calls'])==1


def test_fresh_default_never_invents_consent_or_mutates_settings(fixture):
    import copy
    p,s,_,c=fixture
    before=copy.deepcopy(s['settings']['native'])
    result=p.transcribe('file')
    assert result['success'] and result['transcript']==c.WARNING+s['raw']
    assert s['calls']==[] and s['settings']['native']==before


class FailedConfigRead(dict):
    """A failed read can still carry every value from a prior successful read."""


@pytest.mark.parametrize('change', ['failed_read', 'off', 'scoped_off', 'scoped_error'])
def test_final_read_must_agree_with_scoped_policy(fixture, change):
    p, s, local, c = fixture
    grant = {'correction_enabled': True, 'consent_version': 'native-v1'}
    s['settings']['native'] = grant
    s['entry']['config'] = {'native': grant}
    s['raw'] = '원문 42 — keep all words and spaces  '

    def final_scoped_read(key, default):
        # Simulate a change between get_config and load_config_readonly.
        if change == 'failed_read':
            s['root'] = FailedConfigRead(s['root'])
        elif change == 'off':
            s['settings']['native'] = dict(grant, correction_enabled=False)
        elif change == 'scoped_off':
            return dict(grant, correction_enabled=False)
        elif change == 'scoped_error':
            raise OSError('unreadable')
        return grant

    def decode(*args, **kwargs):
        p.ctx.get_config = final_scoped_read
        return s['raw']

    local.decode_local = decode
    result = p.transcribe('file')
    assert not s['calls']
    assert result == {'success': True, 'provider': p.name, 'transcript': c.WARNING + s['raw']}


@pytest.mark.parametrize('section,key,value', [
    ('settings', 'native', {}),
    ('settings', 'native', {'correction_enabled': 1, 'consent_version': 'native-v1'}),
    ('settings', 'native', {'consent_version': 'native-v0'}),
    ('entry', 'settings', None),
    ('plugins', 'entries', {}),
    ('plugins', 'disabled', ['smart-dictation']),
    ('plugins', 'enabled', []),
    ('stt', 'enabled', False),
    ('stt', 'enabled', 1),
    ('stt', 'provider', 'local'),
    ('stt', 'providers', {'smart_dictation': {'command': 'synthetic'}}),
    ('task', 'extra_body', {'tools': []}),
    ('task', 'provider', []),
    ('task', 'model', None),
    ('task', 'reasoning_effort', {}),
    ('task', 'fallback_chain', {}),
])
def test_last_snapshot_can_veto_even_a_positive_context(fixture, section, key, value):
    p, s, local, c = fixture
    grant = {'correction_enabled': True, 'consent_version': 'native-v1'}
    s['settings']['native'] = grant
    s['entry']['config'] = {'native': grant}
    p.ctx.get_config = lambda key, default: grant
    task = {}
    s['root']['auxiliary'] = {c.TASK: task}
    sections = {'task': task, 'plugins': s['root']['plugins'], 'stt': s['root']['stt'],
                'entry': s['entry'], 'settings': s['settings']}

    def revoke(*args, **kwargs):
        sections[section][key] = value
        return s['raw']

    local.decode_local = revoke
    result = p.transcribe('file')
    assert not s['calls']
    assert result == {'success': True, 'provider': p.name, 'transcript': c.WARNING + s['raw']}


@pytest.mark.parametrize('change', ['failed_read', 'stt_off', 'wrong_provider'])
def test_invalid_initial_root_never_decodes(fixture, change):
    p, s, local, _ = fixture
    s['settings']['native'] = {'consent_version': 'native-v1'}
    if change == 'failed_read':
        s['root'] = FailedConfigRead(s['root'])
        assert not p.is_available()
    elif change == 'stt_off':
        s['root']['stt']['enabled'] = False
    else:
        s['root']['stt']['provider'] = 'local'
    local.decode_local = lambda *a, **kw: pytest.fail('invalid STT snapshot')
    assert p.transcribe('file')['error'] == 'stt_unavailable'
    assert not s['calls']


@pytest.mark.parametrize('change', ['no_consent', 'unsafe_task', 'explicit_off'])
def test_late_grant_never_authorizes_earlier_audio(fixture, change):
    p, s, local, c = fixture
    grant = {'consent_version': 'native-v1'}
    if change == 'unsafe_task':
        s['settings']['native'] = grant
        s['root']['auxiliary'] = {c.TASK: {'extra_body': {'tool_choice': 'auto'}}}
    elif change == 'explicit_off':
        s['settings']['native'] = dict(grant, correction_enabled=False)

    def grant_late(*args, **kwargs):
        s['settings']['native'] = grant
        s['root'].pop('auxiliary', None)
        return s['raw']

    local.decode_local = grant_late
    prefix = '' if change == 'explicit_off' else c.WARNING
    assert p.transcribe('file')['transcript'] == prefix + s['raw']
    assert not s['calls']


def test_settings_native_takes_precedence_as_a_whole_over_legacy(fixture):
    p, s, _, c = fixture
    s['entry']['config'] = {'native': {'consent_version': 'native-v1'}}
    assert p.transcribe('file')['transcript'] == c.WARNING + s['raw']
    s['settings']['native'] = {'correction_enabled': False}
    assert p.transcribe('file')['transcript'] == s['raw']
    assert not s['calls']
    del s['settings']['native']
    assert p.transcribe('file')['transcript'] == 'corrected'
    assert len(s['calls']) == 1
