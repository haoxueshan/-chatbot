import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, BookOpen, Ellipsis, LoaderCircle, Maximize2, MessageSquare, Minimize2, Sparkles } from "lucide-react";
import { request } from "../lib/api";
import { useI18n } from "../i18n/I18nProvider";
import type { ChatReply, Citation, Document, Mode } from "../lib/types";

export type ChatLayout = "transcript" | "balanced" | "focus";
type Scope = "session" | "recent" | "documents" | "history";
type AnswerLanguage = "auto" | "zh-CN" | "en" | "ko";
type Question = { question: string; scope: Scope; document_ids: string[]; answer_language?: AnswerLanguage };
type Reply = ChatReply & { id: string };
type HistoryRow = Reply & { question: string };
type Turn = {
  key: string;
  question: string;
  query?: Question;
  status: "pending" | "failed" | "answered";
  reply?: Reply;
};
type DocumentState = "loading" | "ready" | "failed";

const readyDocument = (doc: Document) => ["ready", "ready_keyword"].includes(doc.status);
function questionError(query: Question) {
  const length = query.question.trim().length;
  if (length < 1 || length > 4000) return "chat.requireQuestion";
  if (query.scope === "documents" && (!query.document_ids.length || query.document_ids.length > 100)) {
    return "chat.requireDocuments";
  }
  return null;
}
const readPosition = (list: HTMLDivElement) => {
  const top = list.getBoundingClientRect().top;
  const first = Array.from(list.querySelectorAll<HTMLElement>("[data-chat-turn]"))
    .find(turn => turn.getBoundingClientRect().bottom > top);
  return { key: first?.dataset.chatTurn, offset: first ? first.getBoundingClientRect().top - top : 0, top: list.scrollTop };
};
const Markdown = lazy(() => import("react-markdown"));
const AnswerMarkdown = memo(function AnswerMarkdown({ answer }: { answer: string }) {
  return <div className="answer-text">
    <Suspense fallback={<p className="answer-loading-markdown">{answer}</p>}>
      <Markdown skipHtml disallowedElements={["img"]}>{answer}</Markdown>
    </Suspense>
  </div>;
});

export function Chat({ sessionId, mode, kind, onCitation, layout = "transcript", onLayout, onToggleFocus }: {
  sessionId?: string;
  mode: Mode;
  kind?: string;
  onCitation: (c: Citation) => void;
  layout?: ChatLayout;
  onLayout?: (layout: ChatLayout) => void;
  onToggleFocus?: () => void;
}) {
  const { t } = useI18n();
  const { language } = useI18n();
  const [draft, setDraft] = useState("");
  const [answerLanguage, setAnswerLanguage] = useState<AnswerLanguage>(() => {
    try {
      const saved = localStorage.getItem("classbridge.answers.language");
      return saved === "zh-CN" || saved === "en" || saved === "ko" ? saved : "auto";
    } catch { return "auto"; }
  });
  const [scope, setScope] = useState<Scope>(sessionId ? "session" : "history");
  const [history, setHistory] = useState<Turn[]>([]);
  const [historyState, setHistoryState] = useState<"loading" | "ready" | "failed">("loading");
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [local, setLocal] = useState<Turn[]>([]);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [documentsState, setDocumentsState] = useState<DocumentState>("loading");
  const [documentsAttempt, setDocumentsAttempt] = useState(0);
  const [documentsOpen, setDocumentsOpen] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [validation, setValidation] = useState<"chat.requireQuestion" | "chat.requireDocuments" | null>(null);
  const [copyStatus, setCopyStatus] = useState<{ key: string; copied: boolean } | null>(null);
  const [away, setAway] = useState(false);

  const pending = useRef<AbortController | null>(null);
  const deferredHistory = useRef<Turn[] | null>(null);
  const nextTurn = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const following = useRef(true);
  const anchor = useRef<ReturnType<typeof readPosition>>();
  const busy = local.some(turn => turn.status === "pending");
  const turns = useMemo(() => {
    const posted = new Set(local.map(turn => turn.reply?.id).filter(Boolean));
    return [...history.filter(turn => !posted.has(turn.reply?.id)), ...local];
  }, [local, history]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ mode });
    if (sessionId) params.set("session_id", sessionId);
    setHistoryState("loading");
    request<HistoryRow[]>("/chat?" + params, { signal: controller.signal }).then(rows => {
      if (controller.signal.aborted) return;
      const saved = rows.filter(row => row.question && row.answer).map((row, i): Turn => ({
        key: "saved-" + (row.id ?? i), question: row.question, status: "answered",
        reply: { ...row, citations: row.citations ?? [], mode: row.mode ?? mode },
      }));
      // A GET can see a committed answer before that answer's POST response arrives.
      if (pending.current) deferredHistory.current = saved;
      else setHistory(saved);
      setHistoryState("ready");
    }).catch(() => {
      if (!controller.signal.aborted) setHistoryState("failed");
    });
    return () => {
      controller.abort();
      deferredHistory.current = null;
    };
  }, [sessionId, mode, historyAttempt]);

  useEffect(() => () => pending.current?.abort(), []);

  useEffect(() => {
    if (!documentsAttempt) return;
    const controller = new AbortController();
    setDocumentsState("loading");
    request<Document[]>("/documents", { signal: controller.signal }).then(rows => {
      if (controller.signal.aborted) return;
      setDocuments(rows);
      setSelected(ids => ids.filter(id => rows.some(doc => doc.id === id && readyDocument(doc))));
      setDocumentsState("ready");
    }).catch(() => {
      if (!controller.signal.aborted) setDocumentsState("failed");
    });
    return () => controller.abort();
  }, [documentsAttempt]);

  const restorePosition = useCallback(() => {
    const el = list.current;
    if (!el?.clientHeight) return;
    if (following.current) {
      el.scrollTop = el.scrollHeight;
    } else if (anchor.current) {
      const saved = anchor.current;
      const row = Array.from(el.querySelectorAll<HTMLElement>("[data-chat-turn]")).find(turn => turn.dataset.chatTurn === saved.key);
      el.scrollTop = row ? el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset : saved.top;
    }
    setAway(el.scrollHeight - el.clientHeight - el.scrollTop > 16);
  }, []);
  useLayoutEffect(restorePosition, [turns, layout, restorePosition]);
  const sizeComposer = useCallback(() => {
    const input = composer.current;
    if (!input?.clientWidth) return;
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
  }, []);
  useLayoutEffect(sizeComposer, [draft, layout, sizeComposer]);
  useEffect(() => {
    if (!list.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      sizeComposer();
      restorePosition();
    });
    observer.observe(list.current);
    return () => observer.disconnect();
  }, [restorePosition, sizeComposer]);
  const trackScroll = () => {
    const el = list.current;
    if (!el?.clientHeight) return;
    const atLatest = el.scrollHeight - el.clientHeight - el.scrollTop <= 16;
    following.current = atLatest;
    anchor.current = readPosition(el);
    setAway(!atLatest);
  };
  const showLatest = () => {
    following.current = true;
    restorePosition();
  };
  const rememberReadingPosition = () => {
    const el = list.current;
    if (el?.clientHeight) anchor.current = readPosition(el);
  };

  function send(query: Question, retryKey?: string, clearDraft = false) {
    if (pending.current) return;
    const error = questionError(query);
    if (error) {
      setValidation(error);
      return;
    }

    const question = query.question.trim();
    const controller = new AbortController();
    pending.current = controller;
    setValidation(null);
    if (clearDraft) setDraft("");
    if (!retryKey) showLatest();
    const turn: Turn = { key: retryKey ?? "local-" + ++nextTurn.current, question, query: { ...query, question }, status: "pending" };
    setLocal(previous => retryKey ? previous.map(item => item.key === retryKey ? turn : item) : [...previous, turn]);
    const finish = (update: Pick<Turn, "status" | "reply">) =>
      setLocal(previous => previous.map(item => item.key === turn.key ? { ...item, ...update } : item));

    void request<Reply>("/chat", {
      method: "POST", signal: controller.signal,
      body: JSON.stringify({ ...turn.query, session_id: sessionId, mode }),
    }).then(reply => {
      if (!controller.signal.aborted) finish({ status: "answered", reply });
    }).catch(() => {
      if (!controller.signal.aborted) finish({ status: "failed" });
    }).finally(() => {
      if (pending.current !== controller) return;
      pending.current = null;
      if (deferredHistory.current && !controller.signal.aborted) setHistory(deferredHistory.current);
      deferredHistory.current = null;
    });
  }

  const currentQuery = (question: string): Question => ({
    question, scope, ...(answerLanguage === "auto" ? {} : { answer_language: answerLanguage }), document_ids: scope === "documents" && documentsState === "ready" ? selected : [],
  });
  const sendDraft = () => send(currentQuery(draft), undefined, true);
  const cannotSend = busy || !!questionError(currentQuery(draft));
  const copyAnswer = async (turn: Turn, answer: string) => {
    try {
      await navigator.clipboard.writeText(answer);
      setCopyStatus({ key: turn.key, copied: true });
    } catch {
      setCopyStatus({ key: turn.key, copied: false });
    }
  };

  return <div className="chat-panel">
    <div className="chat-scope">
      <div className="chat-toolbar">
        <select aria-label={t("chat.scopeLabel")} value={scope} onChange={event => {
          const next = event.target.value as Scope;
          rememberReadingPosition();
          setScope(next);
          setValidation(null);
          if (next === "documents" && !documentsAttempt) setDocumentsAttempt(1);
        }}>
          {sessionId && <><option value="session">{t("chat.session")}</option><option value="recent">{t("chat.recent")}</option></>}
          <option value="documents">{t("chat.documents")}</option>
          <option value="history">{t("chat.history")}</option>
        </select>
        <select aria-label={t("workspace.answerLanguage")} value={answerLanguage}
          onChange={event => setAnswerLanguage(event.target.value as AnswerLanguage)}>
          <option value="auto">{t("subtitles.auto")}</option>
          {(["zh-CN", "en", "ko"] as const).map(code => <option key={code} value={code}>
            {new Intl.DisplayNames(language, { type: "language" }).of(code)}
          </option>)}
        </select>
        {onLayout && <select className="chat-layout-select" aria-label={t("chat.layout")} value={layout} onChange={event => {
          rememberReadingPosition();
          onLayout(event.target.value as ChatLayout);
        }}>
          <option value="transcript">{t("chat.transcriptPriority")}</option>
          <option value="balanced">{t("chat.balanced")}</option>
          <option value="focus">{t("chat.focus")}</option>
        </select>}
        {onToggleFocus && <button type="button" className="icon-button chat-layout-toggle"
          aria-label={t(layout === "focus" ? "chat.restore" : "chat.maximize")}
          title={t(layout === "focus" ? "chat.restore" : "chat.maximize")} onClick={() => {
            rememberReadingPosition();
            onToggleFocus();
          }}>
          {layout === "focus" ? <Minimize2 size={15} aria-hidden="true"/> : <Maximize2 size={15} aria-hidden="true"/>}
        </button>}
      </div>
      {scope === "documents" && <details className="chat-documents" open={documentsOpen}
        onToggle={event => setDocumentsOpen(event.currentTarget.open)}>
        <summary>{t("chat.selectedDocuments", { count: selected.length })}</summary>
        <div className="doc-picks">
          {documentsState === "loading" ? <p role="status">{t("chat.loadingDocuments")}</p>
            : documentsState === "failed" ? <div role="alert">{t("chat.documentsFailed")}{" "}
              <button type="button" className="text-button" onClick={() => setDocumentsAttempt(attempt => attempt + 1)}>{t("chat.retry")}</button>
            </div> : !documents.length ? <p>{t("chat.upload")}</p>
            : documents.map(doc => {
              const ready = readyDocument(doc);
              const checked = selected.includes(doc.id);
              return <label key={doc.id}>
                <input type="checkbox" checked={checked} disabled={!ready || (!checked && selected.length >= 100)}
                  onChange={event => {
                    const include = event.target.checked;
                    setValidation(null);
                    setSelected(ids => include ? [...ids, doc.id] : ids.filter(id => id !== doc.id));
                  }}/>
                <span>{doc.name || doc.filename}{!ready &&
                  <small> · {t(doc.status === "failed" ? "library.failed" : "chat.documentPending")}</small>}
                </span>
              </label>;
            })}
        </div>
      </details>}
    </div>

    <div className="chat-reading">
      <div className="chat-turns" ref={list} onScroll={trackScroll} tabIndex={0} aria-label={t("chat.tab")}>
        {historyState === "loading" && <p className="chat-notice" role="status">{t("chat.loadingHistory")}</p>}
        {historyState === "failed" && <div className="chat-notice" role="alert">
          {t("chat.historyFailed")} <button type="button" className="text-button" onClick={() => setHistoryAttempt(attempt => attempt + 1)}>{t("chat.retry")}</button>
        </div>}
        {!turns.length && <div className="chat-empty">
          <span className="chat-spark"><Sparkles size={22} aria-hidden="true"/></span>
          <h3>{t("chat.heading")}</h3>
          <p>{t("chat.intro")} {t("chat.evidence")}</p>
          {(["chat.suggestion1", "chat.suggestion2", "chat.suggestion3", "workspace.summaryQuestion",
            ...(kind === "meeting" ? ["workspace.actionQuestion" as const] : [])] as const).map(key =>
            <button key={key} type="button" disabled={busy} onClick={() => {
              setDraft(t(key)); setValidation(null); composer.current?.focus();
            }}><MessageSquare size={14} aria-hidden="true"/> {t(key)}</button>)}

        </div>}
        {turns.map(turn => <article className="chat-turn" data-chat-turn={turn.key} key={turn.key}>
          <p className="user-bubble">{turn.question}</p>
          {turn.status === "pending" && <p className="chat-working" role="status">
            <LoaderCircle size={15} className="spin" aria-hidden="true"/> {t("chat.busy")}
          </p>}
          {turn.status === "failed" && <div className="chat-notice chat-failure">
            <span role="alert">{t("chat.failed")}</span>{" "}
            <button type="button" className="text-button" disabled={busy}
              onClick={() => turn.query && send(turn.query, turn.key)}>{t("chat.retry")}</button>
          </div>}
          {turn.reply && <>
            <div className="assistant-heading">
              <Sparkles size={15} aria-hidden="true"/> ClassBridge
              {turn.reply.mode === "demo" && <span className="badge amber">{t("chat.demo")}</span>}
              <details className="chat-actions">
                <summary aria-label={t("chat.more")}><Ellipsis size={16} aria-hidden="true"/></summary>
                <div>
                  <button type="button" className="text-button" onClick={() => void copyAnswer(turn, turn.reply!.answer)}>{t("chat.copy")}</button>
                  <button type="button" className="text-button" disabled={busy} onClick={() => send(currentQuery(turn.question))}>{t("chat.askAgain")}</button>
                </div>
              </details>
            </div>
            <AnswerMarkdown answer={turn.reply.answer}/>
            {copyStatus?.key === turn.key && (copyStatus.copied ? <p className="chat-notice" role="status">{t("chat.copied")}</p>
              : <label className="chat-manual-copy">{t("chat.manualCopy")}<textarea readOnly rows={3}
                  value={turn.reply.answer} onFocus={event => event.currentTarget.select()}/></label>)}
            {!!turn.reply.citations?.length && <details className="chat-references">
              <summary onClick={() => {
                following.current = false;
                rememberReadingPosition();
                requestAnimationFrame(restorePosition);
              }}>{t("chat.references", { count: turn.reply.citations.length })}</summary>
              <div className="citation-list">
                {turn.reply.citations.map((source, i) => <button type="button" className="citation-card" key={source.id + "-" + i}
                  onClick={() => { rememberReadingPosition(); onCitation(source); }}>
                  <BookOpen size={13} aria-hidden="true"/>
                  <span>
                    [{source.label || "E" + (i + 1)}] {source.kind === "document"
                      ? t("chat.document", { location: source.location || (source.page ? t("chat.page", { page: source.page }) : t("chat.location")) })
                      : t("chat.source")}
                    <small>{source.quote}</small>
                  </span>
                </button>)}
              </div>
            </details>}
          </>}
        </article>)}
      </div>
      {away && <button type="button" className="follow-button chat-latest" onClick={showLatest}>
        <ArrowDown size={14} aria-hidden="true"/> {t("chat.latest")}
      </button>}
    </div>

    <form className="chat-compose" onSubmit={event => { event.preventDefault(); sendDraft(); }}>
      {validation && <p className="chat-notice" role="alert">{t(validation)}</p>}
      <div>
        <textarea ref={composer} aria-label={t("chat.input")} placeholder={t("chat.placeholder")} rows={1}
          maxLength={4000} value={draft} onChange={event => { setDraft(event.target.value); setValidation(null); }}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
              event.preventDefault();
              sendDraft();
            }
          }}/>
        <button type="submit" className="send-button" aria-label={t("chat.send")} disabled={cannotSend}><ArrowUp size={18}/></button>
      </div>
      <small>{t(mode === "demo" ? "chat.demoHint" : "chat.disclaimer")}</small>
    </form>
  </div>;
}
