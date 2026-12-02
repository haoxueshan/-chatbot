from typing import Literal
from pydantic import BaseModel, Field
from app.services.translation_languages import SupportedTargetLanguage, TargetLanguages


class SessionTargets(BaseModel):
    target_language: SupportedTargetLanguage = 'zh-CN'
    target_languages: TargetLanguages = Field(default_factory=list)


class CreateSession(SessionTargets):
    title: str = Field(default='未命名课堂', min_length=1, max_length=250)
    kind: Literal['classroom', 'meeting', 'interview'] = 'classroom'
    mode: Literal['demo', 'real'] = 'demo'
    retain_audio: bool = False
    asr_profile_id: str | None = Field(default=None,max_length=36)
    folder_id: str | None = Field(default=None, min_length=1, max_length=36)


class ExportRequest(BaseModel):
    format: Literal['md', 'txt', 'pdf'] = 'pdf'
    include_source: bool = True
    include_unconfirmed: bool = False
    target_languages: TargetLanguages = Field(default_factory=list)
