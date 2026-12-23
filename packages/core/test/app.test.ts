import { expect, test } from "bun:test"
import { App } from "@mitsucode/core/app"

test("formats app metadata as a user agent", () => {
  expect(App.useragent(App.make({ name: "sdk", version: "1.2.3", channel: "beta" }))).toBe("opencode/beta/1.2.3/sdk")
  expect(App.useragent(App.make({ name: "cli", version: "local", channel: "local" }))).toBe(
    `opencode/latest/${App.UPSTREAM_OPENCODE_VERSION}/cli`,
  )
  expect(App.useragent(App.make({ name: "mitsucode", version: "local", channel: "local" }))).toBe(
    `opencode/latest/${App.UPSTREAM_OPENCODE_VERSION}/cli`,
  )
  expect(App.useragent(App.make({ name: "cli", version: "1.0.0", channel: "local" }))).toBe(
    `opencode/latest/${App.UPSTREAM_OPENCODE_VERSION}/cli`,
  )
  expect(App.useragent(App.make({ name: "mitsucode", version: "1.0.0", channel: "latest" }))).toBe(
    `opencode/latest/${App.UPSTREAM_OPENCODE_VERSION}/cli`,
  )
})
