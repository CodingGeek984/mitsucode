import { NodeFileSystem } from "@effect/platform-node"
import { compile, emitEffectImported, emitEffectShape, emitPromise, write } from "@mitsucode/httpapi-codegen"
import {
  ClientApi,
  clientNamespace,
  deprecatedClientPaths,
  effectOmitEndpoints,
  groupNames,
  promiseOmitEndpoints,
} from "@mitsucode/protocol/client"
import { Agent } from "@mitsucode/schema/agent"
import { Artifact } from "@mitsucode/schema/artifact"
import { Automation } from "@mitsucode/schema/automation"
import { BlobStore } from "@mitsucode/schema/blob-store"
import { Command } from "@mitsucode/schema/command"
import { Config } from "@mitsucode/schema/config"
import { Credential } from "@mitsucode/schema/credential"
import { EnvSecret } from "@mitsucode/schema/env-secret"
import { Event } from "@mitsucode/schema/event"
import { EventLog } from "@mitsucode/schema/event-log"
import { FileDiff } from "@mitsucode/schema/file-diff"
import { FileSystem } from "@mitsucode/schema/filesystem"
import { Form } from "@mitsucode/schema/form"
import { Generate } from "@mitsucode/schema/generate"
import { Instruction } from "@mitsucode/schema/instruction"
import { InstructionEntry } from "@mitsucode/schema/instruction-entry"
import { Integration } from "@mitsucode/schema/integration"
import { Job } from "@mitsucode/schema/job"
import { Location } from "@mitsucode/schema/location"
import { Mcp } from "@mitsucode/schema/mcp"
import { Model } from "@mitsucode/schema/model"
import { Money } from "@mitsucode/schema/money"
import { Permission } from "@mitsucode/schema/permission"
import { PermissionSaved } from "@mitsucode/schema/permission-saved"
import { Plugin } from "@mitsucode/schema/plugin"
import { Project } from "@mitsucode/schema/project"
import { Worktree } from "@mitsucode/schema/worktree"
import { AgentAttachment, FileAttachment, Prompt, PromptMention } from "@mitsucode/schema/prompt"
import { PromptInput } from "@mitsucode/schema/prompt-input"
import { Provider } from "@mitsucode/schema/provider"
import { Pty } from "@mitsucode/schema/pty"
import { Push } from "@mitsucode/schema/push"
import { PtyTicket } from "@mitsucode/schema/pty-ticket"
import { Question } from "@mitsucode/schema/question"
import { Reference } from "@mitsucode/schema/reference"
import { AbsolutePath, RelativePath } from "@mitsucode/schema/schema"
import { Session } from "@mitsucode/schema/session"
import { SessionContextUsage } from "@mitsucode/schema/session-context-usage"
import { SessionMessage } from "@mitsucode/schema/session-message"
import { SessionInbox } from "@mitsucode/schema/session-inbox"
import { Shell } from "@mitsucode/schema/shell"
import { Skill } from "@mitsucode/schema/skill"
import { Snapshot } from "@mitsucode/schema/snapshot"
import { UsageLimits } from "@mitsucode/schema/usage-limits"
import { Vcs } from "@mitsucode/schema/vcs"
import { WebSearch } from "@mitsucode/schema/websearch"
import { Workspace } from "@mitsucode/schema/workspace"
import { Effect, Schema } from "effect"
import { fileURLToPath } from "url"

const promiseContract = compile(ClientApi, {
  groupNames,
  omitEndpoints: promiseOmitEndpoints,
  namespace: clientNamespace,
  aliases: deprecatedClientPaths,
})
const effectContract = compile(ClientApi, {
  groupNames,
  omitEndpoints: effectOmitEndpoints,
  namespace: clientNamespace,
  aliases: deprecatedClientPaths,
})
const effectTypeReferences = [
  ...namespaceTypes("Agent", "@mitsucode/schema/agent", Agent),
  ...namespaceTypes("Artifact", "@mitsucode/schema/artifact", Artifact),
  ...namespaceTypes("BlobStore", "@mitsucode/schema/blob-store", BlobStore),
  ...namespaceTypes("Automation", "@mitsucode/schema/automation", Automation),
  ...namespaceTypes("Command", "@mitsucode/schema/command", Command),
  ...namespaceTypes("Config", "@mitsucode/schema/config", Config),
  ...namespaceTypes("Credential", "@mitsucode/schema/credential", Credential),
  ...namespaceTypes("EnvSecret", "@mitsucode/schema/env-secret", EnvSecret),
  ...namespaceTypes("Event", "@mitsucode/schema/event", Event),
  ...namespaceTypes("EventLog", "@mitsucode/schema/event-log", EventLog),
  ...namespaceTypes("FileDiff", "@mitsucode/schema/file-diff", FileDiff),
  ...namespaceTypes("FileSystem", "@mitsucode/schema/filesystem", FileSystem),
  ...namespaceTypes("Form", "@mitsucode/schema/form", Form),
  ...namespaceTypes("Generate", "@mitsucode/schema/generate", Generate),
  ...namespaceTypes("Instruction", "@mitsucode/schema/instruction", Instruction),
  ...namespaceTypes("InstructionEntry", "@mitsucode/schema/instruction-entry", InstructionEntry),
  ...namespaceTypes("Integration", "@mitsucode/schema/integration", Integration),
  ...namespaceTypes("Job", "@mitsucode/schema/job", Job),
  typeReference("Location.PublicRef", "@mitsucode/schema/location", Location.PublicRef),
  typeReference("Location.PublicInfo", "@mitsucode/schema/location", Location.PublicInfo),
  ...namespaceTypes("Mcp", "@mitsucode/schema/mcp", Mcp),
  ...namespaceTypes("Model", "@mitsucode/schema/model", Model),
  ...namespaceTypes("Money", "@mitsucode/schema/money", Money),
  ...namespaceTypes("Permission", "@mitsucode/schema/permission", Permission),
  ...namespaceTypes("PermissionSaved", "@mitsucode/schema/permission-saved", PermissionSaved),
  ...namespaceTypes("Plugin", "@mitsucode/schema/plugin", Plugin),
  ...namespaceTypes("Project", "@mitsucode/schema/project", Project),
  ...namespaceTypes("Worktree", "@mitsucode/schema/worktree", Worktree),
  ...namespaceTypes("PromptInput", "@mitsucode/schema/prompt-input", PromptInput),
  ...namespaceTypes("Provider", "@mitsucode/schema/provider", Provider),
  ...namespaceTypes("Pty", "@mitsucode/schema/pty", Pty),
  ...namespaceTypes("Push", "@mitsucode/schema/push", Push),
  ...namespaceTypes("PtyTicket", "@mitsucode/schema/pty-ticket", PtyTicket),
  ...namespaceTypes("Question", "@mitsucode/schema/question", Question),
  ...namespaceTypes("Reference", "@mitsucode/schema/reference", Reference),
  ...namespaceTypes("Session", "@mitsucode/schema/session", Session),
  ...namespaceTypes("SessionContextUsage", "@mitsucode/schema/session-context-usage", SessionContextUsage),
  ...namespaceTypes("SessionMessage", "@mitsucode/schema/session-message", SessionMessage),
  ...namespaceTypes("SessionInbox", "@mitsucode/schema/session-inbox", SessionInbox),
  ...namespaceTypes("Shell", "@mitsucode/schema/shell", Shell),
  ...namespaceTypes("Skill", "@mitsucode/schema/skill", Skill),
  ...namespaceTypes("Snapshot", "@mitsucode/schema/snapshot", Snapshot),
  ...namespaceTypes("UsageLimits", "@mitsucode/schema/usage-limits", UsageLimits),
  ...namespaceTypes("Vcs", "@mitsucode/schema/vcs", Vcs),
  ...namespaceTypes("WebSearch", "@mitsucode/schema/websearch", WebSearch),
  ...namespaceTypes("Workspace", "@mitsucode/schema/workspace", Workspace),
  typeReference("Prompt", "@mitsucode/schema/prompt", Prompt),
  typeReference("PromptMention", "@mitsucode/schema/prompt", PromptMention),
  typeReference("FileAttachment", "@mitsucode/schema/prompt", FileAttachment),
  typeReference("AgentAttachment", "@mitsucode/schema/prompt", AgentAttachment),
  typeReference("AbsolutePath", "@mitsucode/schema/schema", AbsolutePath),
  typeReference("RelativePath", "@mitsucode/schema/schema", RelativePath),
]

await Effect.runPromise(
  Effect.all(
    [
      write(
        emitPromise(promiseContract, {
          mutableOutputs: true,
        }),
        fileURLToPath(new URL("../src/promise/generated", import.meta.url)),
      ),
      write(
        emitEffectImported(effectContract, {
          module: "../../contract",
          api: "ClientApi",
          shapeModule: "../api/api.js",
        }),
        fileURLToPath(new URL("../src/effect/generated", import.meta.url)),
      ),
      write(
        emitEffectShape(effectContract, {
          typeReferences: effectTypeReferences,
          outputTypes: {
            "event.subscribe": {
              name: "OpenCodeEvent",
              import: 'import type { OpenCodeEvent } from "@mitsucode/protocol/groups/event"',
            },
          },
        }),
        fileURLToPath(new URL("../src/effect/api", import.meta.url)),
      ),
    ],
    { concurrency: 3, discard: true },
  ).pipe(Effect.provide(NodeFileSystem.layer)),
)

function namespaceTypes(namespace: string, module: string, values: object) {
  return Object.entries(values).flatMap(([name, schema]) =>
    Schema.isSchema(schema) ? [typeReference(`${namespace}.${name}`, module, schema)] : [],
  )
}

function typeReference(name: string, module: string, schema: Schema.Top) {
  return {
    schema,
    name,
    import: `import type { ${name.split(".")[0]} } from ${JSON.stringify(module)}`,
  }
}
