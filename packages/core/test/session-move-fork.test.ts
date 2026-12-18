import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { ChatCompletions } from "@mitsucode/ai/apis"
import { TestLLM } from "@mitsucode/ai/testing"
import { Agent } from "@mitsucode/core/agent"
import { AppNodeBuilder } from "@mitsucode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@mitsucode/core/effect/app-node-platform"
import { Watcher } from "@mitsucode/core/filesystem/watcher"
import { Job } from "@mitsucode/core/job"
import { LocationServiceMap } from "@mitsucode/core/location-service-map"
import { Model } from "@mitsucode/core/model"
import { Provider } from "@mitsucode/core/provider"
import { AbsolutePath } from "@mitsucode/core/schema"
import { Session } from "@mitsucode/core/session"
import { SessionRunnerModel } from "@mitsucode/core/session/runner/model"
import { LayerNode } from "@mitsucode/util/effect/layer-node"
import { Global } from "@mitsucode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { languageModel } from "../../ai/test/lib/model"

// CORE-13: a move wakes the fork to apply the Location handoff, and that drain also promotes the
// pending <fork-notice> steer, so a fresh fork burns a model turn with no user prompt.
const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Unexpected turn", "unexpected") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, Job.node, LocationServiceMap.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: "test",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: false, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

describe("Session move on a fresh fork", () => {
  it.live(
    "does not run the pending fork notice as a model turn",
    () =>
      Effect.gen(function* () {
        const source = yield* tmpdirScoped()
        const destination = yield* tmpdirScoped()
        const sessions = yield* Session.Service
        const llm = yield* TestLLM.Test
        const session = yield* sessions.create({
          location: { directory: AbsolutePath.make(source.path) },
          agent: Agent.ID.make("build"),
          title: "Fork source",
          model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("test") }),
        })

        yield* sessions.prompt({ sessionID: session.id, text: "alpha" })
        yield* sessions.wait(session.id)
        expect(yield* llm.requests()).toHaveLength(1)

        const fork = yield* sessions.fork({ sessionID: session.id })
        // The fork notice is admitted without a wake: it waits for the fork's first real turn.
        expect((yield* sessions.inbox(fork.id)).map((item) => item.type)).toEqual(["synthetic"])
        expect(yield* llm.requests()).toHaveLength(1)

        yield* sessions.move({ sessionID: fork.id, directory: AbsolutePath.make(destination.path) })
        yield* sessions.wait(fork.id)

        // Applying the move must not promote the notice or start a model turn without a user prompt.
        expect(yield* llm.requests()).toHaveLength(1)
        // The notice stays parked until the fork receives real input.
        expect((yield* sessions.inbox(fork.id)).map((item) => item.type)).toEqual(["synthetic"])
      }).pipe(Effect.timeout("30 seconds")),
    { timeout: 30_000 },
  )
})
