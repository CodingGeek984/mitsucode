import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export interface LocaleDescriptor {
  readonly code: string
  readonly nativeName: string
  readonly englishName: string
  readonly tag: string
  readonly dir: "ltr" | "rtl"
  readonly core: boolean
}

/**
 * All 18 core OpenCode locales (from @mitsucode/locale) plus all 45 additional
 * UI dictionary locales bundled in packages/ui/src/i18n/*.ts (63 total).
 */
export const OPENCODE_CORE_LOCALES: readonly LocaleDescriptor[] = [
  { code: "en", nativeName: "English", englishName: "English", tag: "en", dir: "ltr", core: true },
  { code: "ru", nativeName: "Русский", englishName: "Russian", tag: "ru", dir: "ltr", core: true },
  { code: "uk", nativeName: "Українська", englishName: "Ukrainian", tag: "uk", dir: "ltr", core: true },
  { code: "it", nativeName: "Italiano", englishName: "Italian", tag: "it", dir: "ltr", core: true },
  { code: "es", nativeName: "Español", englishName: "Spanish", tag: "es", dir: "ltr", core: true },
  { code: "zh", nativeName: "简体中文", englishName: "Chinese (Simplified)", tag: "zh-Hans", dir: "ltr", core: true },
  { code: "zht", nativeName: "繁體中文", englishName: "Chinese (Traditional)", tag: "zh-Hant", dir: "ltr", core: true },
  { code: "de", nativeName: "Deutsch", englishName: "German", tag: "de", dir: "ltr", core: true },
  { code: "fr", nativeName: "Français", englishName: "French", tag: "fr", dir: "ltr", core: true },
  { code: "ja", nativeName: "日本語", englishName: "Japanese", tag: "ja", dir: "ltr", core: true },
  { code: "ko", nativeName: "한국어", englishName: "Korean", tag: "ko", dir: "ltr", core: true },
  { code: "br", nativeName: "Português (Brasil)", englishName: "Portuguese (Brazil)", tag: "pt-BR", dir: "ltr", core: true },
  { code: "pl", nativeName: "Polski", englishName: "Polish", tag: "pl", dir: "ltr", core: true },
  { code: "ar", nativeName: "العربية", englishName: "Arabic", tag: "ar", dir: "rtl", core: true },
  { code: "da", nativeName: "Dansk", englishName: "Danish", tag: "da", dir: "ltr", core: true },
  { code: "no", nativeName: "Norsk", englishName: "Norwegian", tag: "no", dir: "ltr", core: true },
  { code: "th", nativeName: "ไทย", englishName: "Thai", tag: "th", dir: "ltr", core: true },
  { code: "tr", nativeName: "Türkçe", englishName: "Turkish", tag: "tr", dir: "ltr", core: true },
] as const

export const OPENCODE_EXTENDED_LOCALES: readonly LocaleDescriptor[] = [
  { code: "am", nativeName: "አማርኛ", englishName: "Amharic", tag: "am", dir: "ltr", core: false },
  { code: "az", nativeName: "Azərbaycan", englishName: "Azerbaijani", tag: "az", dir: "ltr", core: false },
  { code: "bg", nativeName: "Български", englishName: "Bulgarian", tag: "bg", dir: "ltr", core: false },
  { code: "bn", nativeName: "বাংলা", englishName: "Bengali", tag: "bn", dir: "ltr", core: false },
  { code: "bs", nativeName: "Bosanski", englishName: "Bosnian", tag: "bs", dir: "ltr", core: false },
  { code: "ca", nativeName: "Català", englishName: "Catalan", tag: "ca", dir: "ltr", core: false },
  { code: "cs", nativeName: "Čeština", englishName: "Czech", tag: "cs", dir: "ltr", core: false },
  { code: "dv", nativeName: "ދިވެހި", englishName: "Divehi", tag: "dv", dir: "rtl", core: false },
  { code: "dz", nativeName: "རྫོང་ཁ", englishName: "Dzongkha", tag: "dz", dir: "ltr", core: false },
  { code: "el", nativeName: "Ελληνικά", englishName: "Greek", tag: "el", dir: "ltr", core: false },
  { code: "et", nativeName: "Eesti", englishName: "Estonian", tag: "et", dir: "ltr", core: false },
  { code: "fa", nativeName: "فارسی", englishName: "Persian", tag: "fa", dir: "rtl", core: false },
  { code: "fi", nativeName: "Suomi", englishName: "Finnish", tag: "fi", dir: "ltr", core: false },
  { code: "fo", nativeName: "Føroyskt", englishName: "Faroese", tag: "fo", dir: "ltr", core: false },
  { code: "he", nativeName: "עברית", englishName: "Hebrew", tag: "he", dir: "rtl", core: false },
  { code: "hi", nativeName: "हिन्दी", englishName: "Hindi", tag: "hi", dir: "ltr", core: false },
  { code: "hr", nativeName: "Hrvatski", englishName: "Croatian", tag: "hr", dir: "ltr", core: false },
  { code: "hu", nativeName: "Magyar", englishName: "Hungarian", tag: "hu", dir: "ltr", core: false },
  { code: "hy", nativeName: "Հայերեն", englishName: "Armenian", tag: "hy", dir: "ltr", core: false },
  { code: "id", nativeName: "Bahasa Indonesia", englishName: "Indonesian", tag: "id", dir: "ltr", core: false },
  { code: "is", nativeName: "Íslenska", englishName: "Icelandic", tag: "is", dir: "ltr", core: false },
  { code: "ka", nativeName: "ქართული", englishName: "Georgian", tag: "ka", dir: "ltr", core: false },
  { code: "km", nativeName: "ខ្មែរ", englishName: "Khmer", tag: "km", dir: "ltr", core: false },
  { code: "lo", nativeName: "ລາວ", englishName: "Lao", tag: "lo", dir: "ltr", core: false },
  { code: "lt", nativeName: "Lietuvių", englishName: "Lithuanian", tag: "lt", dir: "ltr", core: false },
  { code: "lv", nativeName: "Latviešu", englishName: "Latvian", tag: "lv", dir: "ltr", core: false },
  { code: "mk", nativeName: "Македонски", englishName: "Macedonian", tag: "mk", dir: "ltr", core: false },
  { code: "mn", nativeName: "Монгол", englishName: "Mongolian", tag: "mn", dir: "ltr", core: false },
  { code: "ms", nativeName: "Bahasa Melayu", englishName: "Malay", tag: "ms", dir: "ltr", core: false },
  { code: "my", nativeName: "မြန်မာ", englishName: "Burmese", tag: "my", dir: "ltr", core: false },
  { code: "ne", nativeName: "नेपाली", englishName: "Nepali", tag: "ne", dir: "ltr", core: false },
  { code: "nl", nativeName: "Nederlands", englishName: "Dutch", tag: "nl", dir: "ltr", core: false },
  { code: "pa", nativeName: "ਪੰਜਾਬੀ", englishName: "Punjabi", tag: "pa", dir: "ltr", core: false },
  { code: "ro", nativeName: "Română", englishName: "Romanian", tag: "ro", dir: "ltr", core: false },
  { code: "si", nativeName: "සිංහල", englishName: "Sinhala", tag: "si", dir: "ltr", core: false },
  { code: "sk", nativeName: "Slovenčina", englishName: "Slovak", tag: "sk", dir: "ltr", core: false },
  { code: "sl", nativeName: "Slovenščina", englishName: "Slovenian", tag: "sl", dir: "ltr", core: false },
  { code: "sq", nativeName: "Shqip", englishName: "Albanian", tag: "sq", dir: "ltr", core: false },
  { code: "sr", nativeName: "Српски", englishName: "Serbian", tag: "sr", dir: "ltr", core: false },
  { code: "sv", nativeName: "Svenska", englishName: "Swedish", tag: "sv", dir: "ltr", core: false },
  { code: "tg", nativeName: "Тоҷикӣ", englishName: "Tajik", tag: "tg", dir: "ltr", core: false },
  { code: "tk", nativeName: "Türkmençe", englishName: "Turkmen", tag: "tk", dir: "ltr", core: false },
  { code: "ur", nativeName: "اردو", englishName: "Urdu", tag: "ur", dir: "rtl", core: false },
  { code: "uz", nativeName: "Oʻzbekcha", englishName: "Uzbek", tag: "uz", dir: "ltr", core: false },
  { code: "vi", nativeName: "Tiếng Việt", englishName: "Vietnamese", tag: "vi", dir: "ltr", core: false },
] as const

export const ALL_OPENCODE_LOCALES: readonly LocaleDescriptor[] = [
  ...OPENCODE_CORE_LOCALES,
  ...OPENCODE_EXTENDED_LOCALES,
]

export type LanguageSetting = "auto" | string

export interface MitsuLanguageConfig {
  readonly language: LanguageSetting
}

export const DEFAULT_LANGUAGE_CONFIG: MitsuLanguageConfig = {
  language: "auto",
}

const LOCALE_BY_CODE = new Map<string, LocaleDescriptor>(ALL_OPENCODE_LOCALES.map((loc) => [loc.code, loc]))

const ALIAS_MAP: Record<string, string> = {
  english: "en",
  russian: "ru",
  русский: "ru",
  ukrainian: "uk",
  українська: "uk",
  italian: "it",
  italiano: "it",
  spanish: "es",
  español: "es",
  chinese: "zh",
  中文: "zh",
  "zh-cn": "zh",
  "zh-hans": "zh",
  "zh-sg": "zh",
  "zh-tw": "zht",
  "zh-hk": "zht",
  "zh-mo": "zht",
  "zh-hant": "zht",
  german: "de",
  deutsch: "de",
  french: "fr",
  français: "fr",
  japanese: "ja",
  日本語: "ja",
  korean: "ko",
  한국어: "ko",
  portuguese: "br",
  pt: "br",
  "pt-br": "br",
  "pt-pt": "br",
  polish: "pl",
  polski: "pl",
  arabic: "ar",
  danish: "da",
  norwegian: "no",
  nb: "no",
  nn: "no",
  thai: "th",
  turkish: "tr",
  türkçe: "tr",
  dutch: "nl",
  swedish: "sv",
  finnish: "fi",
  czech: "cs",
  vietnamese: "vi",
  hindi: "hi",
}

export function getLocaleDescriptor(code: string): LocaleDescriptor | undefined {
  return LOCALE_BY_CODE.get(code.trim().toLowerCase())
}

export function listAvailableLocales(options?: { readonly coreOnly?: boolean }): readonly LocaleDescriptor[] {
  return options?.coreOnly ? OPENCODE_CORE_LOCALES : ALL_OPENCODE_LOCALES
}

export function parseLanguageSetting(input: unknown): LanguageSetting | null {
  if (typeof input !== "string") return null
  const normalized = input.trim().toLowerCase().replaceAll("_", "-")
  if (!normalized) return null
  if (normalized === "auto" || normalized === "default") return "auto"
  if (LOCALE_BY_CODE.has(normalized)) return normalized
  const alias = ALIAS_MAP[normalized]
  if (alias && LOCALE_BY_CODE.has(alias)) return alias
  // Match BCP-47 primary subtag (e.g. "ru-RU" -> "ru", "en-US" -> "en", "it-IT" -> "it")
  const primary = normalized.split("-")[0]
  if (primary && LOCALE_BY_CODE.has(primary)) return primary
  const primaryAlias = primary ? ALIAS_MAP[primary] : undefined
  if (primaryAlias && LOCALE_BY_CODE.has(primaryAlias)) return primaryAlias
  return null
}

export function languageConfigPath(configDir?: string): string {
  const base =
    configDir ??
    process.env.MITSUCODE_CONFIG_DIR?.trim() ??
    (process.env.XDG_CONFIG_HOME?.trim()
      ? path.join(process.env.XDG_CONFIG_HOME.trim(), "mitsucode")
      : path.join(os.homedir(), ".config", "mitsucode"))
  return path.join(base, "language.json")
}

export function loadLanguageConfig(configDir?: string): MitsuLanguageConfig {
  const file = languageConfigPath(configDir)
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_LANGUAGE_CONFIG }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>
    const language = parseLanguageSetting(parsed?.language) ?? "auto"
    return { language }
  } catch {
    return { ...DEFAULT_LANGUAGE_CONFIG }
  }
}

export function saveLanguageConfig(language: LanguageSetting, configDir?: string): MitsuLanguageConfig {
  const parsed = parseLanguageSetting(language)
  if (!parsed) {
    throw new Error(`Unsupported language code: "${language}". Run /lang list to view available locales.`)
  }
  const next: MitsuLanguageConfig = { language: parsed }
  const file = languageConfigPath(configDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  return next
}

export function getActiveLanguage(configDir?: string): LanguageSetting {
  return loadLanguageConfig(configDir).language
}

export function resolveUiLocale(language?: LanguageSetting, envLocale?: string): string {
  const active = language ?? getActiveLanguage()
  if (active !== "auto" && LOCALE_BY_CODE.has(active)) return active
  const rawEnv = envLocale ?? process.env.LC_ALL ?? process.env.LC_MESSAGES ?? process.env.LANG ?? ""
  const cleanEnv = rawEnv.split(".")[0] ?? ""
  const matched = parseLanguageSetting(cleanEnv)
  if (matched && matched !== "auto") return matched
  return "en"
}

export function getLanguageSystemPromptBlock(configDir?: string): string {
  const active = getActiveLanguage(configDir)
  if (active === "auto") {
    return [
      "[LANGUAGE_POLICY]",
      "Response language mode: AUTO.",
      "- Always detect the language of the user's latest message and reply in that exact same language (English, Русский, Українська, Italiano, Español, 简体中文, Deutsch, Français, 日本語, 한국어, or any other language the user writes in).",
      "- Keep source code, CLI commands, file paths, symbol names, config keys, and standard technical terms in their original form.",
    ].join("\n")
  }
  const desc = getLocaleDescriptor(active)
  const label = desc ? `${desc.nativeName} (${desc.englishName}, code: ${desc.code})` : active
  return [
    "[LANGUAGE_POLICY]",
    `Response language mode: FIXED (${label}).`,
    `- Always reply strictly in ${label}, unless the user explicitly asks in a specific message to translate or respond in another language.`,
    "- Keep source code, CLI commands, file paths, symbol names, config keys, and standard technical terms in their original form.",
  ].join("\n")
}

export function formatLanguageList(): string {
  const coreCodes = OPENCODE_CORE_LOCALES.map((l) => `${l.code} (${l.nativeName})`).join(", ")
  const extraCount = OPENCODE_EXTENDED_LOCALES.length
  return `auto (Auto-detect)\nCore locales (${OPENCODE_CORE_LOCALES.length}): ${coreCodes}\nPlus ${extraCount} additional OpenCode UI locales (${ALL_OPENCODE_LOCALES.length} total).`
}

export type MitsuUiStringKey =
  | "lang.dialog.title"
  | "lang.dialog.placeholder"
  | "lang.auto.title"
  | "lang.auto.description"
  | "lang.toast.updated.title"
  | "lang.toast.updated.auto"
  | "lang.toast.updated.fixed"
  | "lang.toast.invalid.title"
  | "lang.toast.invalid.message"
  | "lang.toast.list.title"
  | "lang.command.title"

const MITSU_UI_STRINGS: Record<string, Partial<Record<MitsuUiStringKey, string>>> = {
  en: {
    "lang.dialog.title": "Language (/lang)",
    "lang.dialog.placeholder": "Search language or locale code...",
    "lang.auto.title": "Auto (match user message language)",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "Language: {{label}}",
    "lang.toast.updated.auto": "Agent automatically replies in the language of your latest message.",
    "lang.toast.updated.fixed": "Agent will reply in {{label}}. Saved to ~/.config/mitsucode/language.json.",
    "lang.toast.invalid.title": "Unknown language: {{input}}",
    "lang.toast.invalid.message": "Use /lang auto, /lang list, or a valid OpenCode locale code (e.g. en, ru, uk, it, es, zh).",
    "lang.toast.list.title": "Available Languages ({{count}} locales, active: {{active}})",
    "lang.command.title": "Switch response & UI language (/lang [auto|<code>|list])",
  },
  ru: {
    "lang.dialog.title": "Язык (/lang)",
    "lang.dialog.placeholder": "Поиск языка или кода локали...",
    "lang.auto.title": "Auto (автоопределение по языку сообщения)",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "Язык: {{label}}",
    "lang.toast.updated.auto": "Агент автоматически отвечает на языке вашего последнего сообщения.",
    "lang.toast.updated.fixed": "Агент будет отвечать на языке {{label}}. Сохранено в ~/.config/mitsucode/language.json.",
    "lang.toast.invalid.title": "Неизвестный язык: {{input}}",
    "lang.toast.invalid.message": "Используйте /lang auto, /lang list или код локали OpenCode (например: en, ru, uk, it, es, zh).",
    "lang.toast.list.title": "Доступные языки ({{count}} локалей, активен: {{active}})",
    "lang.command.title": "Переключить язык ответов и интерфейса (/lang [auto|<code>|list])",
  },
  uk: {
    "lang.dialog.title": "Мова (/lang)",
    "lang.dialog.placeholder": "Пошук мови або коду локалі...",
    "lang.auto.title": "Auto (автовизначення за мовою повідомлення)",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "Мова: {{label}}",
    "lang.toast.updated.auto": "Агент автоматично відповідає мовою вашого останнього повідомлення.",
    "lang.toast.updated.fixed": "Агент відповідатиме мовою {{label}}. Збережено в ~/.config/mitsucode/language.json.",
    "lang.toast.invalid.title": "Невідома мова: {{input}}",
    "lang.toast.invalid.message": "Використовуйте /lang auto, /lang list або код локалі OpenCode (en, ru, uk, it, es, zh).",
    "lang.toast.list.title": "Доступні мови ({{count}} локалей, активна: {{active}})",
    "lang.command.title": "Змінити мову відповідей та інтерфейсу (/lang [auto|<code>|list])",
  },
  it: {
    "lang.dialog.title": "Lingua (/lang)",
    "lang.dialog.placeholder": "Cerca lingua o codice locale...",
    "lang.auto.title": "Auto (rileva lingua del messaggio)",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "Lingua: {{label}}",
    "lang.toast.updated.auto": "L'agente risponde automaticamente nella lingua del tuo ultimo messaggio.",
    "lang.toast.updated.fixed": "L'agente risponderà in {{label}}. Salvato in ~/.config/mitsucode/language.json.",
    "lang.toast.invalid.title": "Lingua sconosciuta: {{input}}",
    "lang.toast.invalid.message": "Usa /lang auto, /lang list o un codice locale OpenCode valido (en, ru, uk, it, es, zh).",
    "lang.toast.list.title": "Lingue disponibili ({{count}} locali, attiva: {{active}})",
    "lang.command.title": "Cambia lingua delle risposte e dell'interfaccia (/lang [auto|<code>|list])",
  },
  es: {
    "lang.dialog.title": "Idioma (/lang)",
    "lang.dialog.placeholder": "Buscar idioma o código local...",
    "lang.auto.title": "Auto (detectar idioma del mensaje)",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "Idioma: {{label}}",
    "lang.toast.updated.auto": "El agente responde automáticamente en el idioma de tu último mensaje.",
    "lang.toast.updated.fixed": "El agente responderá en {{label}}. Guardado en ~/.config/mitsucode/language.json.",
    "lang.toast.invalid.title": "Idioma desconocido: {{input}}",
    "lang.toast.invalid.message": "Usa /lang auto, /lang list o un código de OpenCode válido (en, ru, uk, it, es, zh).",
    "lang.toast.list.title": "Idiomas disponibles ({{count}} locales, activo: {{active}})",
    "lang.command.title": "Cambiar idioma de respuestas e interfaz (/lang [auto|<code>|list])",
  },
  zh: {
    "lang.dialog.title": "语言 (/lang)",
    "lang.dialog.placeholder": "搜索语言或区域代码...",
    "lang.auto.title": "Auto（自动匹配用户消息语言）",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "语言：{{label}}",
    "lang.toast.updated.auto": "代理将自动使用您最新消息的语言回复。",
    "lang.toast.updated.fixed": "代理将使用 {{label}} 回复。已保存至 ~/.config/mitsucode/language.json。",
    "lang.toast.invalid.title": "未知语言：{{input}}",
    "lang.toast.invalid.message": "请使用 /lang auto、/lang list 或有效的 OpenCode 语言代码（如 en、ru、uk、it、es、zh）。",
    "lang.toast.list.title": "可用语言（共 {{count}} 种，当前：{{active}}）",
    "lang.command.title": "切换回复与界面语言 (/lang [auto|<code>|list])",
  },
  de: {
    "lang.dialog.title": "Sprache (/lang)",
    "lang.dialog.placeholder": "Sprache oder Gebietsschema suchen...",
    "lang.auto.title": "Auto (Sprache der Benutzernachricht erkennen)",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "Sprache: {{label}}",
    "lang.toast.updated.auto": "Der Agent antwortet automatisch in der Sprache deiner letzten Nachricht.",
    "lang.toast.updated.fixed": "Der Agent antwortet auf {{label}}. Gespeichert in ~/.config/mitsucode/language.json.",
    "lang.toast.invalid.title": "Unbekannte Sprache: {{input}}",
    "lang.toast.invalid.message": "Verwende /lang auto, /lang list oder einen gültigen OpenCode-Code (en, ru, uk, it, es, zh).",
    "lang.toast.list.title": "Verfügbare Sprachen ({{count}} Locales, aktiv: {{active}})",
    "lang.command.title": "Antwort- und UI-Sprache wechseln (/lang [auto|<code>|list])",
  },
  fr: {
    "lang.dialog.title": "Langue (/lang)",
    "lang.dialog.placeholder": "Rechercher une langue ou un code...",
    "lang.auto.title": "Auto (détecter la langue du message)",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "Langue : {{label}}",
    "lang.toast.updated.auto": "L'agent répond automatiquement dans la langue de votre dernier message.",
    "lang.toast.updated.fixed": "L'agent répondra en {{label}}. Enregistré dans ~/.config/mitsucode/language.json.",
    "lang.toast.invalid.title": "Langue inconnue : {{input}}",
    "lang.toast.invalid.message": "Utilisez /lang auto, /lang list ou un code OpenCode valide (en, ru, uk, it, es, zh).",
    "lang.toast.list.title": "Langues disponibles ({{count}} locales, actif : {{active}})",
    "lang.command.title": "Changer la langue des réponses et de l'interface (/lang [auto|<code>|list])",
  },
  ja: {
    "lang.dialog.title": "言語 (/lang)",
    "lang.dialog.placeholder": "言語またはロケールコードを検索...",
    "lang.auto.title": "Auto（メッセージの言語を自動検出）",
    "lang.auto.description": "auto",
    "lang.toast.updated.title": "言語: {{label}}",
    "lang.toast.updated.auto": "エージェントは最新メッセージの言語で自動的に応答します。",
    "lang.toast.updated.fixed": "エージェントは {{label}} で応答します。~/.config/mitsucode/language.json に保存されました。",
    "lang.toast.invalid.title": "不明な言語: {{input}}",
    "lang.toast.invalid.message": "/lang auto、/lang list、または有効な OpenCode ロケールコードを使用してください。",
    "lang.toast.list.title": "利用可能な言語（{{count}} ロケール、現在: {{active}}）",
    "lang.command.title": "応答と UI の言語を切り替え (/lang [auto|<code>|list])",
  },
}

/**
 * Translates MitsuCode custom UI strings with automatic fallback to English
 * so any of the 63 OpenCode locales renders cleanly without missing keys.
 */
export function tMitsu(
  key: MitsuUiStringKey,
  locale?: string,
  params?: Record<string, string | number>,
): string {
  const resolved = resolveUiLocale(locale)
  const template = MITSU_UI_STRINGS[resolved]?.[key] ?? MITSU_UI_STRINGS.en?.[key] ?? key
  if (!params) return template
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, k) => {
    const val = params[String(k).trim()]
    return val === undefined ? "" : String(val)
  })
}
