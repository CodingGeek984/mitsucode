import { ensurePluginRuntime, provides } from "@mitsucode/plugin/runtime"
import { Plugin, PluginContextProvider, usePlugin } from "@mitsucode/plugin/tui"
import { ensureRuntimePluginSupport } from "@opentui/solid/runtime-plugin-support/configure"

ensurePluginRuntime()
ensureRuntimePluginSupport({
  additional: {
    "@mitsucode/plugin/tui": { Plugin, PluginContextProvider, usePlugin },
  },
  preserve: provides,
})
