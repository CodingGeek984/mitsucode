import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { ChatCompletions } from "@mitsucode/ai/apis"
import { TestLLM } from "@mitsucode/ai/testing"
import { Agent } from "@mitsucode/core/agent"
import { Bus } from "@mitsucode/core/bus"
import { Config } from "@mitsucode/core/config"
import { Database } from "@mitsucode/core/database/database"
import { AppNodeBuilder } from "@mitsucode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@mitsucode/core/effect/app-node-platform"
import { Environment } from "@mitsucode/core/environment/index"
import { FileAccess } from "@mitsucode/core/file-access"
import { Flag } from "@mitsucode/core/flag"
import { Job } from "@mitsucode/core/job"
import { KV } from "@mitsucode/core/kv"
import { Location } from "@mitsucode/core/location"
import { LocationServiceMap } from "@mitsucode/core/location-service-map"
import { Model } from "@mitsucode/core/model"
import { Permission } from "@mitsucode/core/permission"
import { Plugin } from "@mitsucode/core/plugin"
import { PluginHooks } from "@mitsucode/core/plugin/hooks"
import { PluginSupervisor } from "@mitsucode/core/plugin/supervisor"
import { Provider } from "@mitsucode/core/provider"
import { RipgrepBinary } from "@mitsucode/core/ripgrep/binary"
import { AbsolutePath } from "@mitsucode/core/schema"
import { Session } from "@mitsucode/core/session"
import { SessionEvent } from "@mitsucode/core/session/event"
import { SessionExecution } from "@mitsucode/core/session/execution"
import { SessionRestart } from "@mitsucode/core/session/execution/restart"
import { SessionRunnerModel } from "@mitsucode/core/session/runner/model"
import { SessionTable } from "@mitsucode/core/session/sql"
import { SessionStore } from "@mitsucode/core/session/store"
import { Shell } from "@mitsucode/core/shell"
import { ShellSelect } from "@mitsucode/core/shell/select"
import { Tool } from "@mitsucode/core/tool"
import { ShellTool } from "@mitsucode/core/tool/plugin/shell"
import { makeLocationNode } from "@mitsucode/util/effect/app-node"
import { LayerNode } from "@mitsucode/util/effect/layer-node"
import { Global } from "@mitsucode/util/global"
import { Context, Effect, Layer, Stream } from "effect"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { eventually } from "./lib/eventually"
import { registerToolPlugin } from "./lib/tool"
import { languageModel } from "../../ai/test/lib/model"

const e2e = testEffect(Layer.empty)

const pluginSupervisor = makeLocationNode({
  name: "test/session-permission-decline-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(ShellTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
    }),
  ),
  deps: [
    Agent.node,
    Bus.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Job.node,
    Location.node,
    Model.node,
    Permission.node,
    PluginHooks.node,
    RipgrepBinary.node,
    Session.node,
    Shell.node,
    ShellSelect.node,
    Tool.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  SessionRestart.node,
  LocationServiceMap.node,
  SessionStore.node,
  KV.node,
])

const modelLayer = Layer.succeed(
  SessionRunnerModel.Service,
  SessionRunnerModel.Service.of({
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: () =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: "build",
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("unexpected request", "unexpected") })

const harness = Effect.fnUntraced(function* () {
  const dir = yield* tmpdirScoped()
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const global = yield* Layer.buildWithScope(tempGlobalLayer, yield* Effect.scope)
  const llmContext = yield* Layer.buildWithScope(llmLayer, yield* Effect.scope)
  const context = yield* Layer.buildWithScope(
    AppNodeBuilder.build(nodes, [
      Database.node.replace(Database.configured({ path: ":memory:" })),
      Global.node.replace(Layer.succeedContext(global)),
      offlineModels,
      PluginSupervisor.node.replace(pluginSupervisor),
      LayerNodePlatform.aiClient.replace(Layer.succeedContext(llmContext)),
      SessionRunnerModel.node.replace(modelLayer),
    ]),
    yield* Effect.scope,
  )
  const services = Context.get(context, LocationServiceMap.Service).get(location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(services))
  // The shell tool asks the user before running anything.
  yield* Agent.Service.use((agents) =>
    agents.transform((editor) => {
      editor.update(Agent.ID.make("build"), (agent) => {
        agent.permissions = [{ action: "shell", resource: "*", effect: "ask" }]
      })
    }),
  ).pipe(Effect.provide(services))
  const sessions = Context.get(context, Session.Service)
  const parent = yield* sessions.create({
    location,
    model: Model.Ref.make({ id: Model.ID.make("build"), providerID: Provider.ID.make("test") }),
  })
  return {
    sessions,
    parent,
    services,
    bus: Context.get(context, Bus.Service),
    llm: Context.get(llmContext, TestLLM.Test),
    store: Context.get(context, SessionStore.Service),
    restart: Context.get(context, SessionRestart.Service),
    database: Context.get(context, Database.Service),
  }
})

type Harness = Effect.Success<ReturnType<typeof harness>>

/** Starts a turn whose shell call waits for permission, then rejects it. */
const decline = Effect.fnUntraced(function* (h: Harness) {
  yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Run it" })
  const asked = yield* eventually(
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      return yield* permission.forSession(h.parent.id)
    }).pipe(Effect.provide(h.services)),
    (requests) => requests.length > 0,
  )
  yield* Effect.gen(function* () {
    const permission = yield* Permission.Service
    yield* permission.reply({ requestID: asked[0]!.id, reply: "reject" })
  }).pipe(Effect.provide(h.services))
  yield* h.sessions.wait(h.parent.id)
})

const row = (h: Harness) =>
  h.database.db
    .select({
      suspended: SessionTable.time_suspended,
      idle: SessionTable.time_idle,
      outcome: SessionTable.idle_outcome,
    })
    .from(SessionTable)
    .where(eq(SessionTable.id, h.parent.id))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((value) => value!),
    )

describe("declining a permission", () => {
  e2e.live("settles as a user interruption and releases the execution claim", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      const interruptions: string[] = []
      yield* h.bus.subscribe(SessionEvent.Execution.Interrupted).pipe(
        Stream.filter((event) => event.data.sessionID === h.parent.id),
        Stream.runForEach((event) => Effect.sync(() => void interruptions.push(event.data.reason))),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* h.llm.push(TestLLM.toolCall("call-decline", "shell", { command: "printf declined" }))
      yield* decline(h)

      // Declining is the user stopping the turn: one interrupted terminal, no durable claim.
      expect(interruptions).toEqual(["user"])
      expect(yield* h.store.listSuspended()).not.toContain(h.parent.id)
      expect(yield* row(h)).toMatchObject({ suspended: null, outcome: "interrupted" })
      expect((yield* row(h)).idle).not.toBeNull()
      expect(yield* h.llm.requests()).toHaveLength(1)

      // A restart does not mistake the declined turn for one that was interrupted by a shutdown.
      yield* h.restart.resumeSuspendedSessions
      yield* h.sessions.wait(h.parent.id)
      expect(yield* h.llm.requests()).toHaveLength(1)
      expect(yield* h.sessions.context(h.parent.id)).not.toContainEqual(
        expect.objectContaining({
          type: "synthetic",
          metadata: expect.objectContaining({ notice: "restart" }),
        }),
      )
    }),
  )

  e2e.live("leaves input admitted during the permission wait parked", () =>
    Effect.gen(function* () {
      const h = yield* harness()
      yield* h.llm.push(TestLLM.toolCall("call-decline", "shell", { command: "printf declined" }))
      yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Run it" })
      const asked = yield* eventually(
        Effect.gen(function* () {
          const permission = yield* Permission.Service
          return yield* permission.forSession(h.parent.id)
        }).pipe(Effect.provide(h.services)),
        (requests) => requests.length > 0,
      )
      // Admitted while the permission waits, so it belongs behind the declined turn.
      yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Follow up" })
      yield* Effect.gen(function* () {
        const permission = yield* Permission.Service
        yield* permission.reply({ requestID: asked[0]!.id, reply: "reject" })
      }).pipe(Effect.provide(h.services))
      yield* h.sessions.wait(h.parent.id)

      expect(yield* h.llm.requests()).toHaveLength(1)
    }),
  )
})
