from functools import lru_cache
from pathlib import Path
import re
from pydantic_settings import BaseSettings, SettingsConfigDict
from pydantic import Field, field_validator, model_validator
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError
from urllib.request import url2pathname
from typing import Literal


BACKEND_DIR = Path(__file__).resolve().parents[1]
# Keep credentials issued under older policies verifiable after a policy change.
PASSWORD_VERIFICATION_MAX_LENGTH = 200


def sqlite_database_path(url):
    if url.get_backend_name() != 'sqlite' or not url.database or url.database == ':memory:':
        return None
    uri = url.query.get('uri') == 'true' and url.database.startswith('file:')
    if uri and (url.query.get('mode') == 'memory' or url.database == 'file::memory:'):
        return None
    path = url2pathname(url.database[5:]) if uri else url.database
    return (BACKEND_DIR / path).resolve()


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=str(Path(__file__).resolve().parents[2]/'.env'),
                                      extra='ignore', case_sensitive=False, hide_input_in_errors=True)
    app_name: str = 'ClassBridge · 语音理解工作台'
    environment: str = 'development'
    database_url: str = 'sqlite:///./data/classbridge.db'
    redis_url: str = 'redis://localhost:6379/0'
    task_mode: str = 'local'
    secret_key: str = 'development-only-change-before-deployment'
    cookie_secure: bool = False
    registration_enabled: bool = False
    password_min_length: int = Field(default=12, ge=8, le=PASSWORD_VERIFICATION_MAX_LENGTH)
    password_max_length: int = Field(default=PASSWORD_VERIFICATION_MAX_LENGTH, ge=8, le=PASSWORD_VERIFICATION_MAX_LENGTH)
    admin_enabled: bool = False
    admin_allowed_origins: str = 'http://127.0.0.1:8000'
    admin_session_ttl_hours: int = Field(default=8, ge=1, le=24)
    admin_session_secret: str = Field(default='', repr=False)
    allowed_origins: str = 'http://localhost,http://127.0.0.1,http://localhost:5173,http://127.0.0.1:5173,http://localhost:8000,http://127.0.0.1:8000'
    data_dir: str = './data'
    public_base_url: str = 'http://localhost:8000'
    dashscope_api_key: str = Field(default='', repr=False)
    dashscope_workspace_id: str = ''
    dashscope_region: str = 'cn-beijing'
    openai_base_url: str = ''
    asr_ws_url: str = ''
    dashscope_base_url: str = ''
    asr_model: str = 'qwen-audio-3.1-asr-flash-streaming'
    filetrans_model: str = 'qwen-audio-3.1-asr-flash-filetrans'
    translation_model: str = 'qwen-mt-flash'
    summary_model: str = 'qwen3.7-flash'
    answer_model: str = 'qwen3.7-plus'
    embedding_model: str = 'text-embedding-v4'
    rerank_model: str = 'qwen3-rerank'
    embedding_dimensions: int = 1024
    model_timeout_seconds: float = 30
    asr_send_timeout_seconds: float = Field(default=5, gt=0, le=60)
    aliyun_asr_batch_enabled: bool = True
    aliyun_asr_batch_ms: Literal[20,40,60,80,100,200] = 100
    aliyun_asr_batch_max_wait_ms: int = Field(default=100, ge=1, le=200)
    audio_queue_warning_ms: int = Field(default=1500, ge=20, le=30000)
    audio_queue_high_water_ms: int = Field(default=3000, ge=40, le=30000)
    audio_queue_max_ms: int = Field(default=8000, ge=60, le=30000)
    browser_audio_buffer_warning_ms: int = Field(default=1500, ge=20, le=30000)
    browser_audio_buffer_max_ms: int = Field(default=8000, ge=40, le=30000)
    audio_archive_queue_max_ms: int = Field(default=8000, ge=20, le=30000)
    audio_max_total_buffer_bytes: int = Field(default=4194304, ge=65536, le=16777216)
    audio_process_max_buffer_bytes: int = Field(default=16777216, ge=65536, le=134217728)
    processing_backlog_warning: int = Field(default=100, ge=1, le=10000)
    processing_backlog_degraded: int = Field(default=200, ge=2, le=20000)
    processing_backlog_hard_limit: int = Field(default=5000, ge=3, le=50000)
    asr_diagnostics_enabled: bool = True
    asr_stall_warning_seconds: float = Field(default=20,ge=10,le=300)
    event_loop_lag_sample_ms: int = Field(default=500, ge=100, le=5000)
    asr_recovery_enabled: bool = False
    asr_recovery_buffer_ms: int = Field(default=30000, ge=1000, le=60000)
    asr_recovery_max_attempts: int = Field(default=3, ge=0, le=3)
    asr_recovery_max_duration_seconds: int = Field(default=30, ge=1, le=60)
    asr_recovery_backoff_initial_ms: int = Field(default=1000, ge=100, le=5000)
    asr_recovery_backoff_max_ms: int = Field(default=4000, ge=100, le=10000)
    asr_recovery_auto_replay_uncertain: bool = False
    asr_provider: str = 'aliyun'
    soniox_api_key: str = Field(default='', repr=False)
    asr_event_timeout_seconds: float | None = Field(default=None, gt=0, le=300)
    asr_finish_timeout_seconds: float | None = Field(default=None, gt=0, le=300)
    translation_poll_seconds: float = Field(default=.1, ge=.05, le=.6)
    translation_max_chars: int = Field(default=65536, ge=1024, le=262144)
    multilingual_subtitles_enabled: bool = True
    upload_max_mb: int = 40
    capture_max_seconds: int = 6300
    audio_retention_days: int = 7
    audio_max_queue_frames: int = 100  # Deprecated compatibility input; byte + node budgets govern admission.
    summary_interval_seconds: int = 180
    storage_backend: str = 'local'
    s3_endpoint_url: str = ''
    s3_bucket: str = ''
    s3_region: str = 'us-east-1'
    s3_access_key_id: str = Field(default='', repr=False)
    s3_secret_access_key: str = Field(default='', repr=False)
    oss_endpoint: str = ''
    oss_bucket: str = ''
    oss_region: str = 'cn-beijing'
    oss_access_key_id: str = Field(default='', repr=False)
    oss_access_key_secret: str = Field(default='', repr=False)

    @field_validator('password_min_length', 'password_max_length', mode='before')
    @classmethod
    def parse_password_length(cls, value):
        if type(value) is int or isinstance(value, str) and re.fullmatch(r'[+-]?[0-9]+', value.strip()):
            return value
        raise ValueError('Password length must be an integer')

    @model_validator(mode='after')
    def validate_password_lengths(self):
        if self.password_min_length > self.password_max_length:
            raise ValueError('PASSWORD_MIN_LENGTH must be <= PASSWORD_MAX_LENGTH')
        return self

    @field_validator('database_url')
    @classmethod
    def normalize_database_url(cls, value):
        try:
            url = make_url(value)
        except ArgumentError:
            raise ValueError('DATABASE_URL 格式无效') from None
        path = sqlite_database_path(url)
        if path is None:
            return value
        name = path.as_uri() if url.query.get('uri') == 'true' and url.database.startswith('file:') else path.as_posix()
        return url.set(database=name).render_as_string(hide_password=False)

    @model_validator(mode='after')
    def validate_audio_limits(self):
        if not self.audio_queue_warning_ms < self.audio_queue_high_water_ms < self.audio_queue_max_ms:
            raise ValueError('AUDIO_QUEUE_WARNING_MS < AUDIO_QUEUE_HIGH_WATER_MS < AUDIO_QUEUE_MAX_MS required')
        if self.browser_audio_buffer_warning_ms >= self.browser_audio_buffer_max_ms:
            raise ValueError('BROWSER_AUDIO_BUFFER_WARNING_MS must be below MAX_MS')
        if not self.processing_backlog_warning < self.processing_backlog_degraded < self.processing_backlog_hard_limit:
            raise ValueError('PROCESSING_BACKLOG_WARNING < DEGRADED < HARD_LIMIT required')
        if self.audio_process_max_buffer_bytes < self.audio_max_total_buffer_bytes:
            raise ValueError('Process PCM budget must cover one session budget')
        if self.asr_recovery_backoff_initial_ms > self.asr_recovery_backoff_max_ms:
            raise ValueError('Recovery initial backoff exceeds maximum')
        if self.asr_recovery_enabled or self.asr_recovery_auto_replay_uncertain:
            raise ValueError('ASR recovery is not verified: keep ASR_RECOVERY_ENABLED and AUTO_REPLAY_UNCERTAIN=false')
        return self

    def audio_runtime(self):
        # Public allowlist; credentials / endpoints / filesystem paths never leave the server.
        return dict(browser_buffer_warning_ms=self.browser_audio_buffer_warning_ms,
            browser_buffer_max_ms=self.browser_audio_buffer_max_ms,
            server_queue_warning_ms=self.audio_queue_warning_ms,
            server_queue_high_water_ms=self.audio_queue_high_water_ms,server_queue_max_ms=self.audio_queue_max_ms,
            archive_queue_max_ms=self.audio_archive_queue_max_ms,aliyun_batch_ms=self.aliyun_asr_batch_ms,
            aliyun_batch_enabled=self.aliyun_asr_batch_enabled,recovery_enabled=False,
            recovery_buffer_ms=self.asr_recovery_buffer_ms)

    @property
    def origins(self):
        return {v.strip().rstrip('/') for v in self.allowed_origins.split(',') if v.strip()}

    @property
    def admin_origins(self):
        return {value.strip().rstrip('/') for value in self.admin_allowed_origins.split(',') if value.strip()}


@lru_cache
def get_settings():
    return Settings()


settings = get_settings()
