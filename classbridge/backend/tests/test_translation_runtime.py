from pathlib import Path

from app.config import Settings, settings
from test_core import client, factory


def test_template_sets_formal_translation_limits():
    example = Path(__file__).resolve().parents[2] / '.env.example'
    content = example.read_text(encoding='utf-8')
    assert 'TRANSLATION_POLL_SECONDS=0.1' in content
    assert 'TRANSLATION_MAX_CHARS=65536' in content
    assert 'PREVIEW_' not in content and 'INCREMENTAL_TRANSLATION_ENABLED' not in content


def test_legacy_env_is_ignored_and_formal_limit_is_configurable(monkeypatch):
    monkeypatch.setenv('INCREMENTAL_TRANSLATION_ENABLED', 'false')
    monkeypatch.setenv('PREVIEW_INTERVAL_SECONDS', '1.2')
    monkeypatch.setenv('TRANSLATION_MAX_CHARS', '12000')
    config = Settings()
    assert config.translation_max_chars == 12000
    assert not hasattr(config, 'incremental_translation_enabled')


def test_authenticated_runtime_reports_formal_settings(client, monkeypatch):
    monkeypatch.setattr(settings, 'translation_max_chars', 12000)
    runtime = client.get('/api/settings').json()['translation_runtime']
    assert runtime == {
        'mode': 'final_only', 'model': settings.translation_model,
        'translation_poll_seconds': settings.translation_poll_seconds, 'translation_max_chars': 12000,
    }
