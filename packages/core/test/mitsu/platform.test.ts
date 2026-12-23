import { describe, expect, test } from "bun:test"
import path from "node:path"
import {
  resolveBinaryPath,
  resolveMitsuConfigDir,
  resolveMitsuDataDir,
  terminateProcessTree,
} from "../../src/mitsu/platform.js"

describe("cross-platform helpers (Linux / macOS / Windows)", () => {
  test("resolveMitsuConfigDir resolves APPDATA on win32 and ~/.config on POSIX", () => {
    const winDir = resolveMitsuConfigDir(undefined, {
      platform: "win32",
      homedir: "C:/Users/danik",
      env: { APPDATA: "C:/Users/danik/AppData/Roaming" },
    })
    expect(winDir).toBe(path.join("C:/Users/danik/AppData/Roaming", "mitsucode"))

    const macDir = resolveMitsuConfigDir(undefined, {
      platform: "darwin",
      homedir: "/Users/danik",
      env: {},
    })
    expect(macDir).toBe(path.join("/Users/danik", ".config", "mitsucode"))

    const xdgDir = resolveMitsuConfigDir(undefined, {
      platform: "linux",
      homedir: "/home/danik",
      env: { XDG_CONFIG_HOME: "/tmp/xdg-cfg" },
    })
    expect(xdgDir).toBe(path.join("/tmp/xdg-cfg", "mitsucode"))
  })

  test("resolveMitsuDataDir resolves LOCALAPPDATA on win32 and ~/.local/share on POSIX", () => {
    const winData = resolveMitsuDataDir("audits", undefined, {
      platform: "win32",
      homedir: "C:/Users/danik",
      env: { LOCALAPPDATA: "C:/Users/danik/AppData/Local" },
    })
    expect(winData).toBe(path.join("C:/Users/danik/AppData/Local", "mitsucode", "audits"))

    const linuxData = resolveMitsuDataDir("audits", undefined, {
      platform: "linux",
      homedir: "/home/danik",
      env: {},
    })
    expect(linuxData).toBe(path.join("/home/danik", ".local", "share", "mitsucode", "audits"))
  })

  test("resolveBinaryPath prefers Bun.which and falls back to where on win32 and which on POSIX", () => {
    expect(
      resolveBinaryPath("git", {
        bunWhich: (cmd) => (cmd === "git" ? "/usr/bin/git" : null),
      }),
    ).toBe("/usr/bin/git")

    const winCalls: Array<{ cmd: string; args: readonly string[] }> = []
    const winPath = resolveBinaryPath("nmap", {
      platform: "win32",
      bunWhich: () => null,
      spawnImpl: ((cmd: string, args: readonly string[]) => {
        winCalls.push({ cmd, args })
        return { status: 0, stdout: "C:\\Program Files\\Nmap\\nmap.exe\r\n" }
      }) as never,
    })
    expect(winCalls).toEqual([{ cmd: "where", args: ["nmap"] }])
    expect(winPath).toBe("C:\\Program Files\\Nmap\\nmap.exe")

    const posixCalls: Array<{ cmd: string; args: readonly string[] }> = []
    const posixPath = resolveBinaryPath("curl", {
      platform: "darwin",
      bunWhich: () => null,
      spawnImpl: ((cmd: string, args: readonly string[]) => {
        posixCalls.push({ cmd, args })
        return { status: 0, stdout: "/usr/bin/curl\n" }
      }) as never,
    })
    expect(posixCalls).toEqual([{ cmd: "which", args: ["curl"] }])
    expect(posixPath).toBe("/usr/bin/curl")
  })

  test("terminateProcessTree uses taskkill /PID /T /F on win32 and negative PID on POSIX", () => {
    const winSpawns: Array<{ cmd: string; args: readonly string[] }> = []
    const winKills: Array<{ pid: number; sig: unknown }> = []
    terminateProcessTree(4242, {
      platform: "win32",
      spawnImpl: ((cmd: string, args: readonly string[]) => {
        winSpawns.push({ cmd, args })
        return { status: 0 }
      }) as never,
      killImpl: (pid, sig) => {
        winKills.push({ pid, sig })
      },
    })
    expect(winSpawns).toEqual([{ cmd: "taskkill", args: ["/PID", "4242", "/T", "/F"] }])
    expect(winKills).toEqual([])

    const posixKills: Array<{ pid: number; sig: unknown }> = []
    terminateProcessTree(4242, {
      platform: "linux",
      killImpl: (pid, sig) => {
        posixKills.push({ pid, sig })
      },
    })
    expect(posixKills).toEqual([{ pid: -4242, sig: "SIGTERM" }])
  })
})
