/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { onMount } from "solid-js"
import { FindingsOverlay } from "../../src/component/findings-overlay"
import { ConfigProvider } from "../../src/config"
import { ClientProvider } from "../../src/context/client"
import { DataProvider } from "../../src/context/data"
import { Keymap } from "../../src/context/keymap"
import { LocationProvider } from "../../src/context/location"
import { PromptRefProvider } from "../../src/context/prompt"
import { RouteProvider } from "../../src/context/route"
import { ThemeProvider } from "../../src/context/theme"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { createApi, createEventStream, createFetch } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

function OpenFindings() {
  const dialog = useDialog()
  onMount(() => dialog.replace(() => <FindingsOverlay />))
  return null
}

test("app.tsx wraps DialogProvider inside PromptRefProvider", () => {
  const appSource = fs.readFileSync(path.resolve(import.meta.dir, "../../src/app.tsx"), "utf8")
  const promptIdx = appSource.indexOf("<PromptRefProvider>")
  const dialogIdx = appSource.indexOf("<DialogProvider>")
  expect(promptIdx).toBeGreaterThan(-1)
  expect(dialogIdx).toBeGreaterThan(-1)
  expect(promptIdx).toBeLessThan(dialogIdx)
})

test("FindingsOverlay renders inside DialogProvider with PromptRefProvider and empty promptRef.current", async () => {
  await using temporary = await tmpdir()
  const events = createEventStream()
  const calls = createFetch(undefined, events)
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ToastProvider>
              <RouteProvider initialRoute={{ type: "home" }}>
                <ClientProvider api={createApi(calls.fetch)}>
                  <DataProvider directory={temporary.path}>
                    <LocationProvider>
                      <ThemeProvider mode="dark" source={emptyThemeSource}>
                        <PromptRefProvider>
                          <DialogProvider>
                            <OpenFindings />
                          </DialogProvider>
                        </PromptRefProvider>
                      </ThemeProvider>
                    </LocationProvider>
                  </DataProvider>
                </ClientProvider>
              </RouteProvider>
            </ToastProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 90, height: 26, kittyKeyboard: true },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("SECURITY FINDING")
  } finally {
    app.renderer.destroy()
  }
})

test("FindingsOverlay renders safely inside DialogProvider even without PromptRefProvider", async () => {
  await using temporary = await tmpdir()
  const events = createEventStream()
  const calls = createFetch(undefined, events)
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ToastProvider>
              <RouteProvider initialRoute={{ type: "home" }}>
                <ClientProvider api={createApi(calls.fetch)}>
                  <DataProvider directory={temporary.path}>
                    <LocationProvider>
                      <ThemeProvider mode="dark" source={emptyThemeSource}>
                        <DialogProvider>
                          <OpenFindings />
                        </DialogProvider>
                      </ThemeProvider>
                    </LocationProvider>
                  </DataProvider>
                </ClientProvider>
              </RouteProvider>
            </ToastProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 90, height: 26, kittyKeyboard: true },
  )
  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("SECURITY FINDING")
  } finally {
    app.renderer.destroy()
  }
})
