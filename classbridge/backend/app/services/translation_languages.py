"""The JSON registry is shared with the frontend; target codes never go to ASR."""
import json
from pathlib import Path
from typing import Annotated, Literal
from pydantic import AfterValidator, Field

LANGUAGES=json.loads((Path(__file__).resolve().parents[1]/'data'/'translation_languages.json').read_text(encoding='utf8'))
SupportedTargetLanguage=Literal[tuple(LANGUAGES)]
TargetLanguages = Annotated[list[SupportedTargetLanguage], Field(max_length=140),
                            AfterValidator(lambda codes: list(dict.fromkeys(codes)))]


def target_codes(values):
    if not isinstance(values, list):
        raise ValueError('翻译目标语言必须是数组')
    return list(dict.fromkeys(target_code(value) for value in values))


def default_target_codes(preferences):
    return target_codes(preferences['target_languages']) if 'target_languages' in preferences else [
        target_code(preferences.get('target_language', 'zh-CN'))]


def requested_target_codes(body, fallback):
    fields = body.model_fields_set
    if 'target_languages' in fields:
        languages = body.target_languages
        if 'target_language' in fields and languages != [body.target_language]:
            raise ValueError('新旧翻译目标语言字段不一致')
        return languages
    if 'target_language' in fields:
        return [body.target_language]
    return fallback()


def legacy_target(languages):
    """A scalar is representable only for a singleton configuration."""
    return languages[0] if len(languages) == 1 else None


def translation_task_key(segment_id, language):
    return f'translate:{segment_id}:{language}'


def task_target(task, session, segment_id):
    """Legacy omissions are only unambiguous on a single-target session."""
    key = task.idempotency_key
    if key == f'translate:{segment_id}':
        language = task.payload.get('target_language', legacy_target(session.target_languages))
    else:
        language = task.payload.get('target_language')
        if key != translation_task_key(segment_id, language):
            return None
    return language if language in session.target_languages else None


def target_code(value='zh-CN'):
    if not isinstance(value,str) or value not in LANGUAGES:
        raise ValueError('不支持的字幕目标语言')
    return value


def target_name(code='zh-CN'):
    return LANGUAGES[target_code(code)]['mt_name']


def translation_terms(terms,code='zh-CN'):
    target_code(code)
    return [{'source':str(t['source']),'target':str(t['target'])} for t in (terms or [])
            if isinstance(t,dict) and t.get('source') and t.get('target')
            and t.get('target_language','zh-CN')==code][:100]
