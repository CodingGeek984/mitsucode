import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  ALL_OPENCODE_LOCALES,
  formatLanguageList,
  getActiveLanguage,
  getLanguageSystemPromptBlock,
  getLocaleDescriptor,
  languageConfigPath,
  listAvailableLocales,
  loadLanguageConfig,
  OPENCODE_CORE_LOCALES,
  parseLanguageSetting,
  resolveUiLocale,
  saveLanguageConfig,
  tMitsu,
} from "@mitsucode/core/mitsu/i18n"

let tmpDir: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-i18n-"))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("mitsu/i18n multi-language support", () => {
  test("includes all 18 OpenCode core locales and all 63 UI dictionary locales from packages/ui/src/i18n", () => {
    const coreCodes = OPENCODE_CORE_LOCALES.map((l) => l.code)
    for (const expected of ["en", "ru", "uk", "it", "es", "zh", "zht", "de", "fr", "ja", "ko", "br", "pl", "ar", "da", "no", "th", "tr"]) {
      expect(coreCodes).toContain(expected)
    }
    expect(OPENCODE_CORE_LOCALES.length).toBe(18)

    // Verify every single .ts locale file in packages/ui/src/i18n is registered
    const uiI18nDir = path.resolve(import.meta.dirname, "../../../ui/src/i18n")
    const diskLocales = fs
      .readdirSync(uiI18nDir)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => f.replace(/\.ts$/, ""))
      .sort()
    const registeredCodes = listAvailableLocales().map((l) => l.code).sort()
    expect(registeredCodes).toEqual(diskLocales)
    expect(ALL_OPENCODE_LOCALES.length).toBe(diskLocales.length)
  })

  test("parses locale codes, BCP-47 tags, aliases, and rejects unknown values", () => {
    expect(parseLanguageSetting("auto")).toBe("auto")
    expect(parseLanguageSetting("default")).toBe("auto")
    expect(parseLanguageSetting("ru")).toBe("ru")
    expect(parseLanguageSetting("RU-ru")).toBe("ru")
    expect(parseLanguageSetting("uk")).toBe("uk")
    expect(parseLanguageSetting("it_IT")).toBe("it")
    expect(parseLanguageSetting("italian")).toBe("it")
    expect(parseLanguageSetting("zh-CN")).toBe("zh")
    expect(parseLanguageSetting("zh-TW")).toBe("zht")
    expect(parseLanguageSetting("pt-BR")).toBe("br")
    expect(parseLanguageSetting("vi")).toBe("vi")
    expect(parseLanguageSetting("not-a-real-locale-xyz")).toBeNull()
  })

  test("persists and reads /lang configuration in configDir/language.json", () => {
    expect(loadLanguageConfig(tmpDir)).toEqual({ language: "auto" })
    expect(getActiveLanguage(tmpDir)).toBe("auto")

    const saved = saveLanguageConfig("it", tmpDir)
    expect(saved).toEqual({ language: "it" })
    expect(fs.existsSync(languageConfigPath(tmpDir))).toBe(true)
    expect(getActiveLanguage(tmpDir)).toBe("it")

    saveLanguageConfig("auto", tmpDir)
    expect(getActiveLanguage(tmpDir)).toBe("auto")

    expect(() => saveLanguageConfig("invalid-lang-999", tmpDir)).toThrow(/Unsupported language code/)
  })

  test("generates accurate system prompt language instructions for auto and fixed locales", () => {
    const autoBlock = getLanguageSystemPromptBlock(tmpDir)
    expect(autoBlock).toContain("[LANGUAGE_POLICY]")
    expect(autoBlock).toContain("Response language mode: AUTO.")
    expect(autoBlock).toContain("detect the language of the user's latest message")

    for (const [code, nativeName] of [
      ["it", "Italiano"],
      ["zh", "简体中文"],
      ["uk", "Українська"],
      ["en", "English"],
    ] as const) {
      saveLanguageConfig(code, tmpDir)
      const block = getLanguageSystemPromptBlock(tmpDir)
      expect(block).toContain("[LANGUAGE_POLICY]")
      expect(block).toContain(`Response language mode: FIXED (${nativeName}`)
      expect(block).toContain(`code: ${code}`)
      expect(block).toContain("unless the user explicitly asks")
    }
  })

  test("falls back cleanly to English for custom MitsuCode UI strings on any locale", () => {
    expect(tMitsu("lang.dialog.title", "ru")).toBe("Язык (/lang)")
    expect(tMitsu("lang.dialog.title", "it")).toBe("Lingua (/lang)")
    expect(tMitsu("lang.dialog.title", "uk")).toBe("Мова (/lang)")
    expect(tMitsu("lang.dialog.title", "zh")).toBe("语言 (/lang)")
    // Extended locale without custom MitsuCode translation falls back cleanly to English
    expect(tMitsu("lang.dialog.title", "vi")).toBe("Language (/lang)")
    expect(tMitsu("lang.toast.updated.title", "sv", { label: "Svenska (sv)" })).toBe("Language: Svenska (sv)")

    expect(resolveUiLocale("auto", "it_IT.UTF-8")).toBe("it")
    expect(resolveUiLocale("auto", "C")).toBe("en")
    expect(resolveUiLocale("uk", "en_US.UTF-8")).toBe("uk")
    expect(getLocaleDescriptor("uk")?.nativeName).toBe("Українська")
    expect(formatLanguageList()).toContain("auto (Auto-detect)")
  })
})
