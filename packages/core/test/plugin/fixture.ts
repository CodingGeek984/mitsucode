import { Agent } from "@mitsucode/core/agent"
import { App } from "@mitsucode/core/app"
import { Artifact } from "@mitsucode/core/artifact"
import { BlobStore } from "@mitsucode/core/blob-store"
import { AISDK } from "@mitsucode/core/aisdk"
import { Automation } from "@mitsucode/core/automation"
import { Command } from "@mitsucode/core/command"
import { Config } from "@mitsucode/core/config"
import { Credential } from "@mitsucode/core/credential"
import { Database } from "@mitsucode/core/database/database"
import { Environment } from "@mitsucode/core/environment/index"
import { FileAccess } from "@mitsucode/core/file-access"
import { Flag } from "@mitsucode/core/flag"
import { LayerNodePlatform } from "@mitsucode/util/effect/app-node-platform"
import { AppProcess } from "@mitsucode/util/process"
import { LayerNode } from "@mitsucode/util/effect/layer-node"
import { Bus } from "@mitsucode/core/bus"
import { FileSystem } from "@mitsucode/core/filesystem"
import { FSUtil } from "@mitsucode/util/fs-util"
import { Global } from "@mitsucode/util/global"
import { Form } from "@mitsucode/core/form"
import { Generate } from "@mitsucode/core/generate"
import { InstructionDiscovery } from "@mitsucode/core/instruction-discovery"
import { Identity } from "@mitsucode/core/identity"
import { Integration } from "@mitsucode/core/integration"
import { Job } from "@mitsucode/core/job"
import { KV } from "@mitsucode/core/kv"
import { Location } from "@mitsucode/core/location"
import { Machines } from "@mitsucode/core/machine/machines"
import { Mcp } from "@mitsucode/core/mcp/index"
import { Model } from "@mitsucode/core/model"
import { ModelsDev } from "@mitsucode/core/models-dev"
import { Npm } from "@mitsucode/util/npm"
import { Plugin } from "@mitsucode/core/plugin"
import { PluginHooks } from "@mitsucode/core/plugin/hooks"
import { ProviderRefresh } from "@mitsucode/core/plugin/provider/refresh"
import { Provider } from "@mitsucode/core/provider"
import { PushList } from "@mitsucode/core/push/list"
import { PushSender } from "@mitsucode/core/push/sender"
import { Session } from "@mitsucode/core/session"
import { SessionInbox } from "@mitsucode/core/session/inbox"
import { SessionRunnerModel } from "@mitsucode/core/session/runner/model"
import { SharedCache } from "@mitsucode/core/shared-cache"
import { InstructionEntry } from "@mitsucode/core/session/instruction-entry"
import { PersistentPty } from "@mitsucode/core/persistent-pty"
import { LocationServiceMap } from "@mitsucode/core/location-service-map"
import { AppNodeBuilder } from "@mitsucode/core/effect/app-node-builder"
import { Permission } from "@mitsucode/core/permission"
import { Reference } from "@mitsucode/core/reference"
import { Rpc } from "@mitsucode/core/rpc"
import { Skill } from "@mitsucode/core/skill"
import { SkillDiscovery } from "@mitsucode/core/skill/discovery"
import { Watcher } from "@mitsucode/core/filesystem/watcher"
import { Tool } from "@mitsucode/core/tool"
import { Vcs } from "@mitsucode/core/vcs"
import { VideoGeneration } from "@mitsucode/core/video-generation"
import { WebSearch } from "@mitsucode/core/websearch"
import { Worktree } from "@mitsucode/core/worktree"
import { WorktreeStrategies } from "@mitsucode/core/worktree/strategies"
import { Effect, Layer } from "effect"
import { tempLocationLayer } from "../fixture/location"
import { emptyMcpLayer } from "../fixture/mcp"
import { offlineModels } from "../fixture/models"

const npmLayer = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: (name) => Effect.succeed({ directory: "", name }),
    resolve: (name) => Effect.succeed({ directory: "", name }),
    check: () => Effect.succeed(false),
    update: (name) => Effect.succeed({ directory: "", name }),
    follows: () => Effect.succeed(false),
    reject: () => Effect.succeed(false),
    which: () => Effect.undefined,
  }),
)

const generateLayer = Layer.succeed(
  Generate.Service,
  Generate.Service.of({
    text: () => Effect.succeed(""),
    speech: () => Effect.die("unused"),
    image: () => Effect.die("unused"),
    decisions: () => Effect.die("unused"),
    transcription: () => Effect.die("unused"),
    video: {
      start: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      result: () => Effect.die("unused"),
      cancel: () => Effect.die("unused"),
    },
  }),
)

const configLayer = Config.testLayer()

const permissionLayer = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    close: Effect.void,
    ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
    assert: () => Effect.void,
    assertNotDenied: () => Effect.void,
    allows: () => Effect.succeed(false),
    reply: () => Effect.void,
    get: () => Effect.succeed(undefined),
    forSession: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    nested: () => Effect.void,
  }),
)

export const makePluginTestLayer = (
  permission = permissionLayer,
  generate = generateLayer,
  replacements: LayerNode.Replacements = [],
) =>
  AppNodeBuilder.build(
    LayerNode.group([
      App.node,
      AppProcess.node,
      FileSystem.node,
      FSUtil.node,
      Location.node,
      Npm.node,
      Credential.node,
      Config.node,
      Flag.node,
      Database.node,
      Environment.node,
      FileAccess.node,
      Global.node,
      Bus.node,
      Form.node,
      Generate.node,
      LayerNodePlatform.httpClient,
      Plugin.node,
      ProviderRefresh.node,
      Agent.node,
      Artifact.node,
      AISDK.node,
      Automation.node,
      BlobStore.node,
      Provider.node,
      Model.node,
      ModelsDev.node,
      Command.node,
      InstructionDiscovery.node,
      Identity.node,
      Integration.node,
      Job.node,
      KV.node,
      Machines.node,
      Mcp.node,
      SessionInbox.node,
      Session.node,
      SessionRunnerModel.node,
      SharedCache.node,
      InstructionEntry.node,
      PersistentPty.node,
      LocationServiceMap.node,
      Permission.node,
      PluginHooks.node,
      PushList.node,
      PushSender.node,
      Reference.node,
      Rpc.node,
      Skill.node,
      SkillDiscovery.node,
      Tool.node,
      Vcs.node,
      VideoGeneration.node,
      Watcher.node,
      WebSearch.node,
      Worktree.node,
      WorktreeStrategies.node,
    ]),
    [
      Location.node.replace(tempLocationLayer),
      Npm.node.replace(npmLayer),
      Config.node.replace(configLayer),
      Mcp.node.replace(emptyMcpLayer),
      Generate.node.replace(generate),
      Permission.node.replace(permission),
      offlineModels,
      ...replacements,
    ],
  ).pipe(Layer.provideMerge(configLayer))

export const PluginTestLayer = makePluginTestLayer()
