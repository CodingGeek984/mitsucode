/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { beforeEach, expect, test } from "bun:test"
import {
  dispatchVoiceTranscriptToComposer,
  formatVoiceTimer,
  resetVoiceUiStateForTest,
  VoiceMicButton,
} from "../../src/component/voice-mic-button"
import type { PromptRef } from "../../src/component/prompt"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { PromptRefProvider } from "../../src/context/prompt"
import { ThemeProvider } from "../../src/context/theme"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

beforeEach(() => {
  resetVoiceUiStateForTest()
})

test("VoiceMicButton renders pill 🎤 inside input row and click is not intercepted by sibling textarea", async () => {
  expect(formatVoiceTimer(4)).toBe("0:04")
  expect(formatVoiceTimer(65)).toBe("1:05")

  await using temporary = await tmpdir()
  let toggled = 0
  let textareaClicks = 0
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ToastProvider>
              <ThemeProvider mode="dark" source={emptyThemeSource}>
                <PromptRefProvider>
                  <box width="100%" flexDirection="row" alignItems="flex-start" gap={1} paddingRight={1}>
                    <textarea
                      flexGrow={1}
                      flexShrink={1}
                      minWidth={0}
                      placeholder="Ask anything..."
                      onMouseDown={() => { textareaClicks++ }}
                    />
                    <VoiceMicButton onToggle={() => { toggled++ }} />
                  </box>
                </PromptRefProvider>
              </ThemeProvider>
            </ToastProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 40, height: 6, kittyKeyboard: true },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Ask anything...")
    expect(frame).toContain("🎤")
    // Click on the mic button pill at the right edge of row 0 (width 40, paddingRight 1 -> col 36..38)
    await app.mockMouse.click(36, 0)
    await app.renderOnce()
    expect(toggled).toBe(1)
    expect(textareaClicks).toBe(0)
  } finally {
    app.renderer.destroy()
  }
})

test("dispatchVoiceTranscriptToComposer merges existing text and auto-submits when autosend=true", async () => {
  let currentText = "в файле auth.ts"
  let submitted = 0
  let focused = 0
  const fakeComposer: PromptRef = {
    focused: false,
    get current() {
      return { text: currentText, files: [], agents: [], pasted: [] }
    },
    mode: "normal",
    setMode() {},
    set(p) {
      currentText = p.text
    },
    reset() {
      currentText = ""
    },
    blur() {},
    focus() {
      focused++
    },
    submit() {
      submitted++
    },
  }

  const sent = await dispatchVoiceTranscriptToComposer({
    text: "добавь проверку токена",
    durationMs: 420,
    autosend: true,
    composer: fakeComposer,
  })
  expect(sent).toBe(true)
  expect(currentText).toBe("в файле auth.ts добавь проверку токена")
  expect(submitted).toBe(1)

  // With autosend=false: populates input and focuses without submitting
  currentText = ""
  const sentOff = await dispatchVoiceTranscriptToComposer({
    text: "только вставь",
    durationMs: 310,
    autosend: false,
    composer: fakeComposer,
  })
  expect(sentOff).toBe(false)
  expect(currentText).toBe("только вставь")
  expect(submitted).toBe(1)
  expect(focused).toBe(1)
})
