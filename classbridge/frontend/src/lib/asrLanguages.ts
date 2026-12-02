export const asrLanguageKeys = {
  auto: "settings.asrAuto",
  ko_en: "settings.asrKoEn",
  ko: "settings.asrKo",
  zh: "settings.asrZh",
} as const;
export type ASRLanguageMode = keyof typeof asrLanguageKeys;
