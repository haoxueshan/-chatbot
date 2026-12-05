import { useCallback, useEffect, useRef, useState } from "react";
import { request } from "./api";

interface RegistrationPolicy {
  enabled: boolean;
  username_min_length: number;
  username_max_length: number;
  password_min_length: number;
  password_max_length?: number;
}

export function passwordLimits(policy?: RegistrationPolicy) {
  return { min: policy?.password_min_length ?? 12, max: policy?.password_max_length ?? 200 };
}

export function hasValidPasswordLength(password: string, { min, max }: ReturnType<typeof passwordLimits>) {
  const length = [...password].length;
  return length >= min && length <= max;
}

export function useRegistrationPolicy(active = true) {
  const [policy, setPolicy] = useState<RegistrationPolicy>();
  const pending = useRef<AbortController>();
  const refreshPolicy = useCallback(async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const latest = await request<RegistrationPolicy>("/auth/registration-policy", {
      signal: controller.signal, cache: "no-store",
    });
    if (!controller.signal.aborted) setPolicy(latest);
    return latest;
  }, []);

  useEffect(() => {
    if (!active) return;
    void refreshPolicy().catch(() => {});
    return () => pending.current?.abort();
  }, [active, refreshPolicy]);

  return { policy, setPolicy, refreshPolicy };
}
