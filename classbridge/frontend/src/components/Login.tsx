import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowRight,
  AudioLines,
  BookOpen,
  Languages,
  LockKeyhole,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { ApiError, post, request } from "../lib/api";
import type { User } from "../lib/types";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { useI18n } from "../i18n/I18nProvider";
import type { TranslationKey } from "../i18n";

interface RegistrationPolicy {
  enabled: boolean;
  username_min_length: number;
  username_max_length: number;
  password_min_length: number;
}

export function Login({ done }: { done: (u: User) => void }) {
  const { t } = useI18n();
  const [username, setUsername] = useState(""),
    [password, setPassword] = useState(""),
    [confirmation, setConfirmation] = useState(""),
    [error, setError] = useState<TranslationKey>(),
    [notice, setNotice] = useState<TranslationKey>(),
    [busy, setBusy] = useState(false),
    [registering, setRegistering] = useState(false),
    [show, setShow] = useState(false),
    [policy, setPolicy] = useState<RegistrationPolicy>();
  const pending = useRef(false);
  const usernameLimits = { min: policy?.username_min_length ?? 3, max: policy?.username_max_length ?? 32 };
  const passwordLimits = { min: policy?.password_min_length ?? 12, max: 200 };
  useEffect(() => {
    const controller = new AbortController();
    void request<RegistrationPolicy>("/auth/registration-policy", { signal: controller.signal })
      .then(setPolicy).catch(() => {});
    return () => controller.abort();
  }, []);
  const changeMode = (next: boolean) => {
    setRegistering(next);
    setPassword("");
    setConfirmation("");
    setShow(false);
    setError(undefined);
    setNotice(undefined);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pending.current) return;
    const name = registering ? username.trim() : username;
    if (registering) {
      if (!policy?.enabled) return;
      const characters = [...name];
      if (/\p{C}/u.test(username) || characters.length < usernameLimits.min || characters.length > usernameLimits.max ||
          characters.some(c => !/^[A-Za-z0-9_-]$/u.test(c) &&
            !(/^\p{L}$/u.test(c) && /[\p{Script=Han}\p{Script=Hangul}]/u.test(c)))) {
        setError("account.usernameRule");
        return;
      }
      if ([...password].length < passwordLimits.min || [...password].length > passwordLimits.max) {
        setError("account.passwordRule");
        return;
      }
      if (password !== confirmation) {
        setError("account.passwordMismatch");
        return;
      }
    }
    pending.current = true;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      if (registering) {
        const account = await post<User>("/auth/register", { username, password });
        changeMode(false);
        setUsername(account.username);
        setNotice("account.registered");
      } else {
        done(await post<User>("/auth/login", { username: name, password }));
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.code : undefined;
      if (code === "registration_disabled" && policy) {
        changeMode(false);
        setPolicy({ ...policy, enabled: false });
      } else {
        setError(code === "username_taken" ? "account.usernameTaken"
          : code === "invalid_username" ? "account.usernameRule"
          : code === "rate_limited" ? "account.rateLimited"
          : registering ? "common.error" : "auth.failed");
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <main className="login">
      <div style={{ position: "absolute", right: 16, top: 16, zIndex: 2 }}><LanguageSwitcher /></div>
      <section className="login-story">
        <div className="brand light">
          <span className="brand-icon">
            <AudioLines />
          </span>
          <span>
            ClassBridge<small>{t("auth.brand")}</small>
          </span>
        </div>
        <div className="login-main">
          <span className="eyebrow light">
            <span />
            {t("auth.eyebrow")}
          </span>
          <h1>
            {t("auth.focus")}
            <br />
            {t("auth.understand")}
          </h1>
          <p>
            {t("auth.intro")}
            <br />
            {t("auth.explore")}
          </p>
          <div className="sample-caption">
            <div>
              <span className="tag">{t("auth.sample")}</span>
              <Languages size={18} />
            </div>
            <p>Learning begins with asking good questions.</p>
            <strong>学习，始于提出好问题。</strong>
            <span className="sample-line" />
          </div>
          <div className="feature-row">
            <span>
              <AudioLines size={17} />
              {t("auth.captions")}
            </span>
            <span>
              <BookOpen size={17} />
              {t("auth.knowledge")}
            </span>
            <span>
              <Sparkles size={17} />
              {t("auth.evidence")}
            </span>
          </div>
        </div>
        <span className="login-foot">{t("auth.footer")}</span>
      </section>
      <section className="login-form">
        <div className="login-box">
          <div className="lock-mark">
            <LockKeyhole size={25} />
          </div>
          <span className="eyebrow">{t("auth.private")}</span>
          <h2>{t(registering ? "account.create" : "auth.welcome")}</h2>
          {!registering && <p className="muted">{t("auth.continue")}</p>}
          {notice && <p role="status">{t(notice)}</p>}
          <form onSubmit={submit}>
            <label>
              {t("auth.username")}
              <input
                autoComplete="username"
                aria-describedby={registering ? "registration-username-rule" : undefined}
                required
                maxLength={100}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </label>
            {registering && <small id="registration-username-rule" className="muted">{t("account.usernameRule", usernameLimits)}</small>}
            <label>
              {t("auth.password")}
              <input
                autoComplete={registering ? "new-password" : "current-password"}
                aria-describedby={registering ? "registration-password-rule" : undefined}
                required
                type={show ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            {registering && <small id="registration-password-rule" className="muted">{t("account.passwordRule", passwordLimits)}</small>}
            {registering && <>
              <label>
                {t("account.confirmPassword")}
                <input type={show ? "text" : "password"} autoComplete="new-password" required
                  value={confirmation} onChange={e => setConfirmation(e.target.value)} />
              </label>
              <button type="button" className="secondary" aria-pressed={show} onClick={() => setShow(!show)}>
                {t("account.showPassword")}
              </button>
            </>}
            {error && (
              <div role="alert" className="error-box">
                {t(error, error === "account.usernameRule" ? usernameLimits : passwordLimits)}
              </div>
            )}
            <button className="primary full" disabled={busy}>
              {t(busy ? (registering ? "account.saving" : "auth.busy") : (registering ? "account.create" : "auth.submit"))}
              <ArrowRight size={17} />
            </button>
          </form>
          <div className="login-note">
            <ShieldCheck size={17} />
            {policy?.enabled
              ? <button type="button" className="secondary" disabled={busy} onClick={() => changeMode(!registering)}>
                  {t(registering ? "account.backToLogin" : "account.register")}
                </button>
              : policy && <p>{t("account.registrationClosed")}</p>}
          </div>
          {!registering && <p className="tiny muted">
            {t("auth.demo")}
          </p>}
        </div>
      </section>
    </main>
  );
}
