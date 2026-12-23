import { expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { createSignal } from "solid-js"
import { createTestRenderer } from "@opentui/core/testing"
import { render } from "@opentui/solid"
import {
  executeBackdropCommand,
  executeKatanaCommand,
  resetBackdropConfigCache,
  type BackdropMode,
  type BackdropView,
} from "@mitsucode/core/mitsu/backdrop"
import { MitsuBackdrop } from "../src/component/mitsu-backdrop"

test("MitsuBackdrop renders SDF katana on home, skips intro on keypress, persists into session, and responds to /katana & /bg", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-backdrop-tui-"))
  resetBackdropConfigCache()
  const setup = await createTestRenderer({ width: 120, height: 34 })

  try {
    const [view, setView] = createSignal<BackdropView>("home")
    const [mode, setMode] = createSignal<BackdropMode>("Vibe-Build")

    await render(
      () => (
        <box width={120} height={34} position="relative">
          <MitsuBackdrop view={view()} mode={mode()} configDir={tmpDir} />
          <box zIndex={1} position="relative" flexGrow={1}>
            <text>{view() === "home" ? "HOME_SCREEN" : "SESSION_CHAT_SCREEN"}</text>
          </box>
        </box>
      ),
      setup.renderer,
    )

    const hasBraille = (frame: string) => /[\u2801-\u28FF]/.test(frame)

    // Press any key immediately to verify instant Iaijutsu intro skip without blocking input
    setup.mockInput.pressKey("a")
    await setup.renderOnce()
    const homeFrame = setup.captureCharFrame()
    expect(homeFrame).toContain("HOME_SCREEN")
    expect(hasBraille(homeFrame)).toBe(true)

    // Switch to active session chat — katana must persist with identical Braille geometry
    setView("session")
    setMode("Sec-Audit")
    await setup.renderOnce()
    const sessionFrame = setup.captureCharFrame()
    expect(sessionFrame).toContain("SESSION_CHAT_SCREEN")
    expect(hasBraille(sessionFrame)).toBe(true)

    // Every line below the top foreground label must be character-for-character identical between Home and Session
    const homeLines = homeFrame.replace(/\n$/, "").split("\n")
    const sessionLines = sessionFrame.replace(/\n$/, "").split("\n")
    expect(sessionLines.slice(1)).toEqual(homeLines.slice(1))

    // Verify no rendered line exceeds terminal width (120) or height (34)
    expect(sessionLines.length).toBeLessThanOrEqual(34)
    for (const line of sessionLines) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(120)
    }

    // /katana theme moonlight updates cleanly
    executeKatanaCommand("theme moonlight", { configDir: tmpDir })
    await setup.renderOnce()
    expect(hasBraille(setup.captureCharFrame())).toBe(true)

    // /bg persist off hides backdrop in session, keeps it on home
    executeBackdropCommand("persist off", { configDir: tmpDir })
    await setup.renderOnce()
    const hiddenInSession = setup.captureCharFrame()
    expect(hiddenInSession).toContain("SESSION_CHAT_SCREEN")
    expect(hasBraille(hiddenInSession)).toBe(false)

    setView("home")
    await setup.renderOnce()
    const backOnHome = setup.captureCharFrame()
    expect(backOnHome).toContain("HOME_SCREEN")
    expect(hasBraille(backOnHome)).toBe(true)

    // /katana off hides backdrop everywhere
    executeKatanaCommand("off", { configDir: tmpDir })
    await setup.renderOnce()
    const disabledFrame = setup.captureCharFrame()
    expect(disabledFrame).toContain("HOME_SCREEN")
    expect(hasBraille(disabledFrame)).toBe(false)
  } finally {
    setup.renderer.destroy()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
