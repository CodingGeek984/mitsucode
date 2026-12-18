#!/usr/bin/env node
const childProcess = require("child_process")
const path = require("path")

const entry = path.resolve(__dirname, "..", "src", "index.ts")
const resolvedPreload = require.resolve("@opentui/solid/preload", { paths: [path.resolve(__dirname, "..")] })
const preload = resolvedPreload.replace(/preload\.node\.js$/, "preload.js")
const bunBin = process.env.MITSUCODE_BUN || "bun"

const child = childProcess.spawn(bunBin, ["--preload", preload, entry, ...process.argv.slice(2)], {
  cwd: process.cwd(),
  stdio: "inherit",
  env: process.env,
})

child.on("error", (err) => {
  console.error(`Failed to launch MitsuCode via ${bunBin}:`, err.message)
  process.exit(1)
})

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(typeof code === "number" ? code : 0)
})
