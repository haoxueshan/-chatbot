import { useEffect, useState, type ComponentType } from "react";
import { useI18n } from "../i18n/I18nProvider";

export function DeferredView<Props extends object>({ load, props }: {
  load: () => Promise<ComponentType<Props>>;
  props: Props;
}) {
  const { t } = useI18n();
  const [View, setView] = useState<ComponentType<Props>>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void load().then(component => { if (active) setView(() => component); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [load, attempt]);
  if (View) return <View {...props}/>;
  if (failed) return <div className="view-loading" role="alert">{t("common.error")} <button type="button"
    className="text-button" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>{t("workspace.refresh")}</button></div>;
  return <p className="view-loading" role="status">{t("workspace.loadingView")}</p>;
}
