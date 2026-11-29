"""Formal translation configuration and bounded streaming."""
import asyncio
import contextlib
from datetime import datetime
import hashlib
import json


def translation_spec(settings, terms, target_language='zh-CN'):
    # Mirror exactly the MT adapter's existing options. ASR context is NOT MT
    # context. Include endpoint/region as well as model to prevent cross-config reuse.
    from app.services.translation_languages import translation_terms,target_name
    normalized=translation_terms(terms,target_language)
    return {'model': settings.translation_model, 'terms': normalized,
            'source_lang': 'auto', 'target_lang': target_name(target_language), 'context': '', 'memory': [],
            'endpoint': settings.openai_base_url, 'region': settings.dashscope_region,
            'workspace': settings.dashscope_workspace_id}


def spec_digest(spec):
    return hashlib.sha256(json.dumps(spec, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def validated_legacy_translation(candidate, row, spec, current):
    """Read previously completed candidates from pre-P6.1 Outbox tasks."""
    if not isinstance(candidate,dict):return None
    try:
        saved=datetime.fromisoformat(candidate['saved_at'])
        expiry=datetime.fromisoformat(candidate['expires_at'])
        valid=(candidate.get('complete') is True and saved<=current<expiry
            and candidate['text']==row.text and candidate['stream_id']==row.stream_id
            and candidate['sentence_id']==row.sentence_id and candidate['source_revision']==row.source_revision
            and candidate['spec_digest']==spec_digest(spec)
            and isinstance(candidate['translation'],str) and candidate['translation'].strip())
        return candidate['translation'] if valid else None
    except (KeyError,ValueError,TypeError):return None


async def bounded_translation(provider, text, settings, **kwargs):
    """Close the upstream response on success, timeout or cancellation."""
    try:
        async with asyncio.timeout(settings.model_timeout_seconds):
            async with contextlib.aclosing(provider.translate_stream(text,**kwargs)) as stream:
                async for delta in stream:yield delta
    except TimeoutError as exc:
        from app.providers.errors import ProviderError
        raise ProviderError('timeout','翻译请求超时，未完成的译文不会保存为正式结果。',False) from exc
