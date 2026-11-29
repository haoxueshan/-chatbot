import json
import subprocess
import sys
import pytest
from app.providers.asr.evaluation import audit_comparison


def reports():
    return {'auto':{'pcm_sha256':'a'*64,'evaluation_parameters':{'language_hints':[],'max_sentence_silence':800}},
        'ko_en':{'pcm_sha256':'a'*64,'evaluation_parameters':{'language_hints':['ko','en'],'max_sentence_silence':800}}}


def test_controls_keep_language_and_vad_attribution_separate():
    data=reports();r=audit_comparison(data)
    assert r['runs'][1]['changed_parameters']==['language_hints'] and not r['runs'][1]['confounded']
    data['ko_en']['evaluation_parameters']['max_sentence_silence']=500
    assert audit_comparison(data)['runs'][1]['confounded']


def test_mismatched_audio_and_missing_control_factors_are_rejected():
    data=reports();data['ko_en']['pcm_sha256']='b'*64
    with pytest.raises(ValueError):audit_comparison(data)
    data=reports();data['ko_en']['evaluation_parameters'].pop('max_sentence_silence')
    with pytest.raises(ValueError):audit_comparison(data)


def test_offline_cli_needs_no_paid_authorization_or_microphone(tmp_path):
    source=tmp_path/'mock-reports.json';source.write_text(json.dumps(reports()),encoding='utf-8')
    result=subprocess.run([sys.executable,'-m','app.providers.asr.evaluation','--audit-reports',str(source)],capture_output=True,text=True)
    assert result.returncode==0,result.stderr
    assert json.loads(result.stdout)['mode']=='offline_control_audit'
