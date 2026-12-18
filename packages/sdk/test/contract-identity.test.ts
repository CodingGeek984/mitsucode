import { expect, test } from "bun:test"
import { EnvironmentDriver } from "@mitsucode/core/environment/driver"
import { EnvironmentFiles } from "@mitsucode/core/environment/files"
import { Location as CoreLocation } from "@mitsucode/core/location"
import { Identity } from "@mitsucode/core/machine/identity"
import { WorkerClient } from "@mitsucode/core/machine/worker-client"
import { WorkspaceDriver } from "@mitsucode/core/workspace/driver"
import { SessionInbox as CoreSessionInbox } from "@mitsucode/core/session/inbox"
import { SessionMessage as CoreSessionMessage } from "@mitsucode/core/session/message"
import { Agent } from "@mitsucode/schema/agent"
import { Config } from "@mitsucode/schema/config"
import { Environment } from "@mitsucode/schema/environment"
import { Event } from "@mitsucode/schema/event"
import { Location } from "@mitsucode/schema/location"
import { Model } from "@mitsucode/schema/model"
import { Project } from "@mitsucode/schema/project"
import { Provider } from "@mitsucode/schema/provider"
import { WebSearch } from "@mitsucode/schema/websearch"
import { Session } from "@mitsucode/schema/session"
import { SessionInbox } from "@mitsucode/schema/session-inbox"
import { SessionMessage } from "@mitsucode/schema/session-message"
import { Tool } from "@mitsucode/schema/tool"
import { Workspace } from "@mitsucode/schema/workspace"
import { Worktree } from "@mitsucode/schema/worktree"
import { Api } from "@mitsucode/server/api"
import { ClientApi } from "@mitsucode/protocol/client"

const SDK = await import("../src/index")
const SDKEffect = await import("../src/effect")
const CoreAgent = await import("@mitsucode/core/agent")
const CoreEnvironment = await import("@mitsucode/core/environment/index")
const CoreTool = await import("@mitsucode/core/tool")
const CoreWorkspace = await import("@mitsucode/core/workspace")
const CoreModel = await import("@mitsucode/core/model")
const CoreProject = await import("@mitsucode/core/project")
const CoreSession = await import("@mitsucode/core/session")
const CoreWorktree = await import("@mitsucode/core/worktree")

test("re-exports canonical contracts directly from Schema", () => {
  expect(SDK.Agent).toBe(Agent)
  expect(SDK.Config).toBe(Config)
  expect(SDK.Environment).toBe(Environment)
  expect(SDK.Event).toBe(Event)
  expect(SDK.Model).toBe(Model)
  expect(SDK.WebSearch).toBe(WebSearch)
  expect(SDK.Session).toBe(Session)
  expect(SDK.Worktree).toBe(Worktree)
  expect(SDK.Workspace).toBe(Workspace)
  expect(SDK.Tool.RegistrationError).toBe(Tool.RegistrationError)
  expect(SDKEffect.Tool.RegistrationError).toBe(Tool.RegistrationError)
  expect(Object.keys(SDK).sort()).toEqual([
    "AbsolutePath",
    "Agent",
    "ClientError",
    "Command",
    "Config",
    "Credential",
    "Environment",
    "Event",
    "FileSystem",
    "Integration",
    "Location",
    "Model",
    "OpenCode",
    "Permission",
    "PermissionSaved",
    "Project",
    "Prompt",
    "PromptInput",
    "Provider",
    "Pty",
    "Question",
    "Reference",
    "RelativePath",
    "Session",
    "SessionInbox",
    "SessionMessage",
    "Skill",
    "Tool",
    "WebSearch",
    "Workspace",
    "Worktree",
  ])
})

test("Core and Server reuse the authoritative Schema and Protocol values", () => {
  expect(CoreAgent.ID).toBe(Agent.ID)
  expect(CoreLocation.Ref).toBe(Location.Ref)
  expect(CoreModel.Ref).toBe(Model.Ref)
  expect(CoreSession.Info).toBe(Session.Info)
  expect(CoreProject.Current).toBe(Project.Current)
  expect(CoreWorktree.DirectoryUnavailableError).toBeDefined()
  expect(CoreWorktree.List).toBe(Worktree.List)
  expect(CoreWorktree.Info).toBe(Worktree.Info)
  expect(CoreSessionInbox.Item).toBe(SessionInbox.Item)
  expect(CoreSessionInbox.User).toBe(SessionInbox.User)
  expect(CoreSessionInbox.Synthetic).toBe(SessionInbox.Synthetic)
  expect(CoreSessionMessage.Info).toBe(SessionMessage.Info)
  expect(CoreSessionMessage.AssistantText).toBe(SessionMessage.AssistantText)
  expect(CoreEnvironment.ID).toBe(Environment.ID)
  expect(CoreEnvironment.localID).toBe(Environment.localID)
  expect(CoreEnvironment.Place).toBe(Environment.Place)
  expect(CoreEnvironment.NotFound).toBe(Environment.NotFound)
  expect(CoreEnvironment.WrongKind).toBe(Environment.WrongKind)
  expect(CoreEnvironment.Failed).toBe(Environment.Failed)
  expect(CoreWorkspace.Info).toBe(Workspace.Info)
  expect(CoreWorkspace.NotFound).toBe(Workspace.NotFound)
  expect(CoreWorkspace.CreateConflict).toBe(Workspace.CreateConflict)
  expect(WorkspaceDriver.Binding).toBe(Workspace.Binding)
  expect(WorkspaceDriver.Error).toBe(Workspace.ProviderError)
  expect(WorkspaceDriver.ProviderNotFound).toBe(Workspace.ProviderNotFound)
  expect(CoreTool.RegistrationError).toBe(Tool.RegistrationError)
  expect(Api.groups["server.session"].identifier).toBe("server.session")
  expect(Api.groups["server.project"].identifier).toBe("server.project")
  expect(Object.keys(ClientApi.groups)).toEqual(Object.keys(Api.groups))
  expect(Session.ID.create()).toStartWith("ses_")
  expect(String(Project.ID.global)).toBe("global")
  expect(String(Provider.ID.anthropic)).toBe("anthropic")
  expect(Workspace.ID.create()).toStartWith("wrk_")
})


test("re-exports workspace and environment driver contracts from @mitsucode/sdk/effect", () => {
  expect(SDKEffect.WorkspaceDriver).toBe(WorkspaceDriver)
  expect(SDKEffect.EnvironmentDriver).toBe(EnvironmentDriver)
  expect(SDKEffect.EnvironmentFiles).toBe(EnvironmentFiles)
  expect(SDKEffect.Identity).toBe(Identity)
  expect(SDKEffect.WorkerClient).toBe(WorkerClient)
})
