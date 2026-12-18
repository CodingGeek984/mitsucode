// TODO: Keep additional network capabilities inside Schema and Protocol as the client grows; /effect must never import
// Core or Server. Preserve these datatype exports so internal model reorganizations do not require caller migrations.
import type { Effect } from "effect"
import type { OpenCode } from "./client.js"

export * from "./generated/index"
export { OpenCode } from "./client.js"
export type {
  AgentApi,
  AppApi,
  CommandApi,
  ConfigApi,
  EventApi,
  IntegrationApi,
  ModelApi,
  PluginApi,
  ProviderApi,
  ReferenceApi,
  RpcApi,
  RpcClient,
  WebSearchApi,
  SessionApi,
  SkillApi,
} from "./api.js"
export { Agent } from "@mitsucode/schema/agent"
export { Command } from "@mitsucode/schema/command"
export { Config } from "@mitsucode/schema/config"
export { Credential } from "@mitsucode/schema/credential"
export { Event } from "@mitsucode/schema/event"
export { EventLog } from "@mitsucode/schema/event-log"
export { FileSystem } from "@mitsucode/schema/filesystem"
export { Form } from "@mitsucode/schema/form"
export { Integration } from "@mitsucode/schema/integration"
export { Location } from "@mitsucode/schema/location"
export { Model } from "@mitsucode/schema/model"
export { Permission } from "@mitsucode/schema/permission"
export { PermissionSaved } from "@mitsucode/schema/permission-saved"
export { Project } from "@mitsucode/schema/project"
export { Worktree } from "@mitsucode/schema/worktree"
export { Vcs } from "@mitsucode/schema/vcs"
export { Provider } from "@mitsucode/schema/provider"
export { Pty } from "@mitsucode/schema/pty"
export { Question } from "@mitsucode/schema/question"
export { Reference } from "@mitsucode/schema/reference"
export { WebSearch } from "@mitsucode/schema/websearch"
export { AbsolutePath, RelativePath } from "@mitsucode/schema/schema"
export { Session } from "@mitsucode/schema/session"
export { SessionInbox } from "@mitsucode/schema/session-inbox"
export { SessionMessage } from "@mitsucode/schema/session-message"
export { Skill } from "@mitsucode/schema/skill"
export { Prompt } from "@mitsucode/schema/prompt"
export { PromptInput } from "@mitsucode/schema/prompt-input"
export type { OpenCodeEvent } from "@mitsucode/protocol/groups/event"
export type OpenCodeClient = Effect.Success<ReturnType<typeof OpenCode.make>>
