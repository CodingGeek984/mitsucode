import { LayerNode } from "@mitsucode/util/effect/layer-node"
import { Global } from "@mitsucode/util/global"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { Config } from "../../config"
import { Context, Effect, FileSystem, Option, Queue, Schedule, Semaphore } from "effect"
import { CliError } from "effect/cli"
import { ServerConnection } from "../../services/server-connection"
import { ServiceConfig } from "../../services/service-config"
import { Updater } from "../../services/updater"
import { UpdatePreflight } from "../../services/update-preflight"
import { Npm } from "@mitsucode/util/npm"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_HIGHLIGHTS, OPENCODE_VERSION } from "../../version"
import { Env } from "../../env"
import { Service } from "@mitsucode/client/effect/service"
import { OpenCode } from "@mitsucode/client/promise"
import { findSession } from "../../session-target"
import { errorMessage } from "../../util/error"

export default Runtime.handler(Commands, (input) =>
  Effect.gen(function* () {
    const requestedDirectory = Option.getOrUndefined(input.directory)
    const requestedServer = Option.getOrUndefined(input.server)
    if (requestedDirectory !== undefined) {
      const isDirectory = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.stat(requestedDirectory)),
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      )
      // `opencode login` reads as a mistyped command more often than a directory, so answer with help, not ENOENT.
      if (!isDirectory)
        return yield* new CliError.ShowHelp({
          commandPath: [Commands.name],
          errors: [new CliError.ValidationError({ message: `No directory or command named "${requestedDirectory}"` })],
        })
      process.chdir(requestedDirectory)
    }

    // Stage 3: Headless / Unix-Pipe mode (`stdin | mitsucode -p "..." [--json|--no-tools|--read-only|--quiet]`)
    const headlessPrompt = Option.getOrUndefined(input.prompt)
    const wantsHeadless =
      headlessPrompt !== undefined ||
      input.json ||
      input.noTools ||
      input.readOnly ||
      input.quiet

    if (wantsHeadless) {
      const headlessMod = yield* Effect.promise(() => import("../../../../core/src/mitsu/headless"))
      const removeEpipe = headlessMod.installEpipeGuard(process.stdout)
      try {
        const piped = process.stdin.isTTY
          ? { text: "", truncated: false, totalBytes: 0 }
          : yield* Effect.promise(() => headlessMod.readBoundedStdin(process.stdin))
        const mockRaw = process.env.MITSUCODE_HEADLESS_MOCK
        const resolvedServer =
          mockRaw === undefined
            ? yield* ServerConnection.resolve({
                server: requestedServer,
                standalone: input.standalone,
                autostart: true,
                mismatch: "replace",
              })
            : undefined

        const result = yield* Effect.promise(() =>
          headlessMod.runHeadlessPipe({
            prompt: headlessPrompt,
            stdinText: piped.text,
            stdinTruncated: piped.truncated,
            model: Option.getOrUndefined(input.model),
            agent: Option.getOrUndefined(input.agent),
            json: input.json,
            noTools: input.noTools,
            readOnly: input.readOnly,
            quiet: input.quiet,
            directory: process.cwd(),
            executePrompt: async (req) => {
              if (mockRaw !== undefined) {
                if (mockRaw.startsWith("ERROR:")) throw new Error(mockRaw.slice(6))
                return {
                  model: req.model ?? "mock/test-model",
                  response: mockRaw.replace("{{prompt}}", req.prompt),
                  usage: { inputTokens: Math.ceil(req.prompt.length / 4), outputTokens: 12 },
                }
              }
              const endpoint = resolvedServer!.endpoint
              const client = OpenCode.make({
                baseUrl: endpoint.url,
                headers: Service.headers(endpoint),
              })
              const created = await client.session.create({
                location: { directory: req.directory },
                title: "headless-pipe",
              })
              const chunks: string[] = []
              const subCtrl = new AbortController()
              const collect = (async () => {
                try {
                  for await (const ev of client.event.subscribe({ signal: subCtrl.signal })) {
                    const anyEv = ev as { type?: string; properties?: Record<string, unknown> }
                    if (anyEv.type === "message.part.updated" && anyEv.properties) {
                      const part = anyEv.properties.part as { type?: string; text?: string; sessionID?: string } | undefined
                      if (part?.sessionID === created.id && part.type === "text" && typeof part.text === "string") {
                        chunks.push(part.text)
                      }
                    }
                  }
                } catch {
                  // aborted on completion
                }
              })()
              await client.session.prompt({
                sessionID: created.id,
                text: req.prompt,
                files: [],
                delivery: "steer",
              })
              await client.experimental.session.wait({ sessionID: created.id })
              subCtrl.abort()
              await collect.catch(() => {})
              return {
                model: req.model ?? "default",
                response: chunks.length > 0 ? chunks[chunks.length - 1]! : "",
              }
            },
          }),
        )
        process.exitCode = result.exitCode
      } finally {
        removeEpipe()
      }
      return
    }
    const preflight = UpdatePreflight.make()
    yield* Effect.addFinalizer(() => Effect.promise(() => preflight.close()))
    const serviceStarts = yield* Queue.unbounded<{
      readonly reason: "missing" | "version-mismatch"
      readonly previousVersion?: string
    }>()
    yield* Queue.take(serviceStarts).pipe(
      Effect.flatMap((event) => Effect.logInfo("background service starting", event)),
      Effect.forever,
      Effect.forkScoped,
    )
    const server = yield* ServerConnection.resolve({
      server: requestedServer,
      standalone: input.standalone,
      mismatch: "replace",
      onStart: (reason, previousVersion) => {
        Queue.offerUnsafe(serviceStarts, { reason, previousVersion })
        if (reason === "version-mismatch" && preflight.begin(previousVersion)) return
        process.stderr.write(
          reason === "version-mismatch"
            ? "Restarting background server (version mismatch)...\n"
            : "Starting background server...\n",
        )
      },
    }).pipe(
      Effect.tapError(() =>
        Effect.promise(() => preflight.fail("OpenCode update could not start the new background service")),
      ),
    )
    const session = Option.getOrUndefined(input.session)
    // A missing --session ID becomes the ID of the session the first prompt creates.
    const sessionExists =
      session !== undefined &&
      (yield* Effect.tryPromise({
        try: () =>
          findSession(OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) }), session),
        catch: (cause) => new Error(errorMessage(cause)),
      })) !== undefined
    const updater = yield* Updater.Service
    let installing: string | undefined
    let latest: Updater.RunResult | undefined
    const installListeners = new Set<(version: string) => void>()
    const resultListeners = new Set<(result: Updater.RunResult) => void>()
    // Background checks, `/update` lookups, and manual installs take turns so two installs never overlap.
    const checking = yield* Semaphore.make(1)
    yield* updater
      .run((version) => {
        installing = version
        installListeners.forEach((notify) => notify(version))
      })
      .pipe(
        Effect.ensuring(Effect.sync(() => (installing = undefined))),
        Effect.tap((result) =>
          Effect.sync(() => {
            if (!result || (result.type === latest?.type && result.version === latest.version)) return
            latest = result
            resultListeners.forEach((notify) => notify(result))
          }),
        ),
        checking.withPermits(1),
        Effect.repeat(Schedule.spaced("10 minutes")),
        Effect.forkScoped({ startImmediately: true }),
      )
    preflight.loading()
    const config = yield* Config.Service
    const npm = yield* Npm.Service
    const fileSystem = yield* FileSystem.FileSystem
    const runServicePromise = Effect.runPromiseWith(Context.make(FileSystem.FileSystem, fileSystem))
    const context = yield* Effect.context<FileSystem.FileSystem>()
    const runFork = Effect.runForkWith(context)
    const runPromise = Effect.runPromiseWith(context)
    const service = server.service
    const channel = process.env.OPENCODE_TUI_CHANNEL ?? OPENCODE_CHANNEL
    const { run } = yield* Effect.promise(() => import("@mitsucode/tui"))
    yield* run({
      app: {
        name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
        version: OPENCODE_VERSION,
        channel,
        highlights: OPENCODE_HIGHLIGHTS,
      },
      server: {
        endpoint: server.endpoint,
        storageKey:
          requestedServer === undefined ? undefined : yield* ServiceConfig.storageKey(requestedServer, channel),
        // Managed and standalone servers run here; an explicit --server may be on another machine.
        local: requestedServer === undefined,
        service: service
          ? {
              reconnect: (signal) => runServicePromise(service.reconnect(), { signal }),
              restart: () => runServicePromise(service.restart()),
            }
          : undefined,
      },
      args: {
        continue: input.continue,
        sessionID: sessionExists ? session : undefined,
        newSessionID: sessionExists ? undefined : session,
        prompt: Option.getOrUndefined(input.prompt),
        auto: input.auto || input.yolo || input.dangerouslySkipPermissions,
      },
      config: {
        path: config.path,
        get: () => runPromise(config.get()),
        update: (update) => runPromise(config.update(update)),
      },
      updater: {
        remote: requestedServer !== undefined,
        subscribe: (notify) => {
          if (latest) notify(latest)
          resultListeners.add(notify)
          return () => resultListeners.delete(notify)
        },
        check: (signal, notify) => {
          if (installing) notify(installing)
          installListeners.add(notify)
          return runPromise(checking.withPermits(1)(updater.check()), { signal }).finally(() =>
            installListeners.delete(notify),
          )
        },
        apply: (version) => runPromise(checking.withPermits(1)(updater.apply(version))),
      },
      packages: {
        prepare: (spec, install = true) => runPromise(install ? npm.add(spec) : npm.resolve(spec)),
      },
      environment: requestedServer === undefined ? Env.session() : undefined,
      terminalHandoff: () => preflight.finish(),
      log: (level, message, tags) => {
        const effect =
          level === "debug"
            ? Effect.logDebug(message, tags)
            : level === "warn"
              ? Effect.logWarning(message, tags)
              : level === "error"
                ? Effect.logError(message, tags)
                : Effect.logInfo(message, tags)
        runFork(effect)
      },
    }).pipe(Effect.provide(LayerNode.compile(Global.node)))
  }),
)
