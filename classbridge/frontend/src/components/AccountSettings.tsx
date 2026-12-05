import { useRef, useState, type FormEvent } from "react";
import { useI18n } from "../i18n/I18nProvider";
import type { TranslationKey } from "../i18n";
import { ApiError, post } from "../lib/api";
import { hasValidPasswordLength, passwordLimits, useRegistrationPolicy } from "../lib/passwordPolicy";
import type { User } from "../lib/types";
import { Dialog } from "./ui/dialog";
import { LanguageSwitcher } from "./LanguageSwitcher";

export function AccountSettings({ user, close, logout, onSignedOut }: {
  user: User;
  close: () => void;
  logout: () => void;
  onSignedOut: (message: TranslationKey) => void;
}) {
  const { t, language } = useI18n();
  const [page, setPage] = useState<"menu" | "details" | "password">(
    user.must_change_password ? "password" : "menu",
  );
  const [busy, setBusy] = useState(false);
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<TranslationKey>();
  const pending = useRef(false);
  const { policy, refreshPolicy } = useRegistrationPolicy(page === "password");
  const limits = passwordLimits(policy);
  const dateTime = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" });
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const latest = await refreshPolicy();
      if (!hasValidPasswordLength(password, passwordLimits(latest))) {
        setError("account.passwordRule");
        return;
      }
      if (confirmation !== password || password === current) {
        setError(password === current ? "account.samePassword" : "account.passwordMismatch");
        return;
      }
      await post("/auth/change-password", { current_password: current, new_password: password });
      onSignedOut("account.passwordChanged");
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : undefined;
      if (code === "authentication_required") onSignedOut("account.expired");
      else setError(code === "invalid_current_password" ? "account.wrongPassword"
        : code === "password_unchanged" ? "account.samePassword"
        : code === "rate_limited" ? "account.rateLimited" : "common.error");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const title = t(page === "details" ? "account.details" : page === "password" ? "account.changePassword" : "account.menu");
  const content = <>
    <h2>{title}</h2>
    {page === "menu" && <div className="account-menu">
      <button className="secondary" onClick={() => setPage("details")}>{t("account.details")}</button>
      <button className="secondary" onClick={() => setPage("password")}>{t("account.changePassword")}</button>
      <button className="secondary" onClick={logout}>{t("navigation.logout")}</button>
    </div>}
    {page === "details" && <dl className="account-details">
      <dt>{t("auth.username")}</dt><dd>{user.username}</dd>
      <dt>{t("account.status")}</dt><dd>{t(`account.${user.status || "active"}`)}</dd>
      <dt>{t("account.created")}</dt><dd>{user.created_at ? dateTime.format(new Date(user.created_at)) : t("account.unknown")}</dd>
      <dt>{t("account.lastLogin")}</dt><dd>{user.last_login_at ? dateTime.format(new Date(user.last_login_at)) : t("account.unknown")}</dd>
    </dl>}
    {page === "password" && <>
      {user.must_change_password && <p className="muted">{t("account.temporaryPassword")}</p>}
      <form className="account-menu" onSubmit={submit}>
        <input type="text" autoComplete="username" value={user.username} readOnly hidden />
        <label>{t("account.currentPassword")}
          <input type="password" autoComplete="current-password" required value={current} onChange={e => setCurrent(e.target.value)} />
        </label>
        <label>{t("account.newPassword")}
          <input type="password" autoComplete="new-password" aria-describedby={policy ? "account-password-rule" : undefined}
            required value={password} onChange={e => setPassword(e.target.value)} />
        </label>
        {policy && <small id="account-password-rule" className="muted">{t("account.passwordRule", limits)}</small>}
        <label>{t("account.confirmPassword")}
          <input type="password" autoComplete="new-password" aria-describedby={policy ? "account-password-rule" : undefined}
            required value={confirmation} onChange={e => setConfirmation(e.target.value)} />
        </label>
        {error && <div className="error-box" role="alert">{t(error, limits)}</div>}
        <button className="primary" type="submit" disabled={busy}>{t(busy ? "account.saving" : "account.changePassword")}</button>
      </form>
    </>}
    {user.must_change_password
      ? <button type="button" className="secondary" disabled={busy} onClick={logout}>{t("navigation.logout")}</button>
      : <button type="button" className="secondary" disabled={busy} onClick={close}>{t("account.close")}</button>}
  </>;
  if (user.must_change_password) return <main className="login-form account-required">
    <div className="login-box account-panel"><LanguageSwitcher />{content}</div>
  </main>;
  return <Dialog title={title} close={close} busy={busy}><section className="account-panel">{content}</section></Dialog>;
}
