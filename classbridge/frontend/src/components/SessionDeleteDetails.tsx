import { useI18n } from "../i18n/I18nProvider";
import type { Session } from "../lib/types";

export function SessionDeleteDetails({ session }: { session: Session }) {
  const { t } = useI18n();
  const kind = session.kind === "classroom" || session.kind === "meeting" || session.kind === "interview"
    ? t(`home.${session.kind}`) : session.kind;
  const audio = session.audio_status === "available" ? t("workspace.saved")
    : session.audio_status === "not_saved" ? t("workspace.unsaved") : t("workspace.statusUnknown");
  const pending = session.has_pending_tasks || session.tasks?.some(task => ["pending", "retry", "running"].includes(task.status));
  return <>
    <p>{t("workspace.removeConfirm", { title: session.title })}</p>
    <p className="muted">{kind} · {t("workspace.audio")} {audio}</p>
    {pending && <p>{t("workspace.pendingRemoval")}</p>}
  </>;
}
