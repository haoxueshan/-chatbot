import type { TargetLanguage } from "./translationLanguages";
export type Mode = "demo" | "real";
export interface ASRSnapshot {
  profile_id: string; provider: string; model_id: string; display_name: string; provenance?: string;
}
export interface ASRValidation { valid: boolean; code: string; message: string; paid_request?: boolean }
export interface ASRProfile {
  id: string; provider: string; model_id: string; display_name: string;
  language_hints: string[] | null; enabled: boolean; is_default: boolean;
  credential_ref: string; provider_options: Record<string, unknown>;
  validation: ASRValidation;
}
export interface ASRProviderInfo {
  id: string; name: string; default_model: string; credential_ref: string;
  implemented: boolean; status: string; capabilities: { language_hints: string[]; realtime: boolean };
  options_schema: { properties?: Record<string, unknown> };
}
export type Page = "home" | "session" | "library" | "settings";
export interface User {
  id: string;
  username: string;
  status: "active" | "disabled" | "deleting" | "deletion_failed";
  must_change_password: boolean;
  created_at: string;
  last_login_at: string | null;
}
export type SourceStatus = "partial" | "final" | "interrupted" | "retired";
export type TranslationStatus = "pending" | "translating" | "final" | "failed";
export interface SourceState {
  sentence_id: string;
  stream_id: string;
  text: string;
  revision: number;
  status: SourceStatus;
  start_ms: number;
  end_ms: number;
  end_time_state?: "confirmed" | "provisional" | "unknown";
  mode: Mode;
  source_event_seq?: number;
  previous_partial?: { text: string; revision: number }; // one bounded diagnostic, never evidence
  speaker?: string | null;
  provenance?: string;
  latency?: Segment["latency"];
}
export interface TranslationSnapshot {
  target_language?: TargetLanguage;
  sentence_id: string;
  stream_id: string;
  text: string;
  source_revision: number;
  revision: number;
  status: TranslationStatus;
  translation_event_seq?: number;
  error?: string;
  latency?: Segment["latency"];
}
export type SegmentTranslation = {
  target_language: TargetLanguage;
  source_revision: number;
  translation_revision: number;
  text: string;
  status: TranslationStatus;
  error?: string | null;
  latency?: Segment["latency"] | null;
};
export type SegmentTranslations = Partial<Record<TargetLanguage, SegmentTranslation>>;
export interface Segment {
  target_language?: TargetLanguage | null;
  translations?: SegmentTranslations;
  source_status?: SourceStatus;
  translation_status?: TranslationStatus;
  translation_error?: string;
  provenance?: string;
  sentence_id: string;
  stream_id: string;
  source_revision: number;
  translation_revision: number;
  start_ms: number;
  end_ms: number;
  end_time_state?: "confirmed" | "provisional" | "unknown";
  text: string;
  translation: string;
  status: string;
  mode: Mode;
  source_final?: boolean;
  translation_final?: boolean;
  source_event_seq?: number;
  translation_event_seq?: number;
  speaker?: string | null;
  latency?: Record<string, number | string | boolean | null>;
}
export interface Stage {
  id: string;
  superseded?: boolean;
  topic: string;
  summary: string;
  knowledge_points: unknown[];
  terms: unknown[];
  decisions: unknown[];
  action_items: unknown[];
  source_sentence_ids: string[];
  sources?: {
    sentence_id: string;
    source_revision: number;
    session_id: string;
  }[];
}
export interface SessionFolder {
  id: string;
  name: string;
  session_count: number;
  created_at: string;
  updated_at: string;
}
export interface Session {
  folder_id?: string | null;
  asr_profile_id?: string | null;
  asr_snapshot?: ASRSnapshot | null;
  asr_streams?: { stream_id: string; offset_ms: number; snapshot: ASRSnapshot | null }[];
  target_language?: TargetLanguage | null;
  target_languages?: TargetLanguage[];
  target_languages_locked?: boolean;
  id: string;
  title: string;
  kind: string;
  mode: Mode;
  status: string;
  retain_audio: boolean;
  created_at: string;
  duration_ms: number;
  captured_ms?: number;
  segments?: Segment[];
  unconfirmed_segments?: Segment[];
  stages?: Stage[];
  audio_status?: string;
  audio_assets?: unknown[];
  event_seq?: number;
  cleared_seq?: number | null;
  speaker_names?: Record<string, string>;
  tasks?: { id: string; kind: string; status: string; error?: string }[];
  has_pending_tasks?: boolean;
  gaps?: BridgeEvent[];
  capture_diagnostic_event?: BridgeEvent | null;
  capture_diagnostic_history?: BridgeEvent[];
}
export interface BridgeEvent extends Partial<Segment> {
  type: string;
  diagnostic_saved_at?: string;
  event_id: string;
  event_seq: number;
  session_id: string;
  message?: string;
  state?: string;
  code?: string;
  queue_size?: number;
  latency?: Record<string, number | string | boolean | null>;
  snapshot_seq?: number;
  cleared?: boolean;
  recovered?: boolean;
  task_kind?: string;
  target_languages?: TargetLanguage[];
  offset_ms?: number;
  captured_ms?: number;
  ready?: boolean;
  request_id?: string;
  asr_provider?: string;
  asr_model?: string;
  asr_effective_language_hints?: string[];
  asr_language_mode?: import("./asrLanguages").ASRLanguageMode;
  asr_acoustic_profile?: "far" | "near";
  asr_enhancement?: { hotword_count: number; weight: number; context_chars: number };
  diagnostics?: import("./captureHealth").CaptureHealth;
  audio_runtime?: import("./audioRuntime").AudioRuntime;
  incident_id?: string;
  gap_kind?: "audio_missing" | "audio_delayed" | "asr_interrupted" | "asr_result_uncertain" | "translation_delayed" | "user_paused" | "connection_recovering" | "connection_recovered" | "storage_failed";
  reason_code?: string;
  duration_ms?: number | null;
  missing_audio_ms?: number | null;
  uncertain_audio_ms?: number | null;
  capture_id?: string;
  data?: Record<string, unknown>;
}
export interface Document {
  id: string;
  name?: string;
  filename?: string;
  status: string;
  index_status?: string;
  index_mode?: Mode;
  error?: string;
  page_count?: number;
  size_bytes?: number;
  created_at?: string;
  version?: number;
  chunks?: {
    id: string;
    page?: number;
    position?: number;
    location?: string;
    text: string;
  }[];
}
export interface Citation {
  id: string;
  chunk_id?: string;
  label?: string;
  kind: "sentence" | "document";
  sentence_id?: string;
  source_revision?: number;
  session_id?: string;
  document_id?: string;
  page?: number;
  location?: string;
  position?: number;
  quote: string;
}
export interface ChatReply {
  answer: string;
  citations: Citation[];
  mode: Mode;
}
export interface Preferences {
  ui_language?: import("../i18n").UILanguage;
  audio_runtime?: import("./audioRuntime").AudioRuntime;
  default_asr_profile_id?: string | null;
  aliyun_services_error?: { code:string;message:string } | null;
  asr_hotword_weight?: 2 | 3 | 4;
  asr_acoustic_profile?: "far" | "near";
  audio_processing_mode?: "standard" | "natural";
  asr_context?: string;
  asr_terms_status?: { enabled_count: number; skipped: { index: number; reason: string }[] };
  asr_language_mode?: import("./asrLanguages").ASRLanguageMode;
  theme: "light" | "dark";
  subtitle_size: number;
  show_original: boolean;
  retain_audio: boolean;
  audio_retention_days: number;
  terms: (string | Record<string, string>)[];
  target_language?: TargetLanguage | null;
  target_languages?: TargetLanguage[];
  multilingual_subtitles_enabled?: boolean;
  real_ready?: boolean;
  configuration_error?: { code: string; message: string } | null;
  model_status?: string;
  api_key_configured?: boolean;
  workspace_configured?: boolean;
  models?: Record<string, string>;
  region?: string;
  [key: string]: unknown;
}
