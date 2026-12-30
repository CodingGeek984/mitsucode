export * as App from "./app.js"

import { Context, Layer } from "effect"
import { makeGlobalNode } from "@mitsucode/util/effect/app-node"
import {
  DEFAULT_UPSTREAM_OPENCODE_VERSION,
  getUpstreamProtocolVersion,
} from "./mitsu/upstream-protocol-version.js"

export interface Info {
  readonly name: string
  readonly version: string
  readonly channel: string
}

export class Service extends Context.Service<Service, Info>()("@opencode/App") {}

export function make(input: Partial<Info> = {}): Info {
  return {
    name: input.name ?? "opencode",
    version: input.version ?? "unknown",
    channel: input.channel ?? "unknown",
  }
}

export const UPSTREAM_OPENCODE_VERSION = DEFAULT_UPSTREAM_OPENCODE_VERSION

export function useragent(app: Info) {
  const channel = app.channel === "local" ? "latest" : app.channel
  const version =
    app.version === "local" ||
    app.channel === "local" ||
    app.version === "1.0.0" ||
    app.version === "1.1.0" ||
    app.name === "mitsucode"
      ? getUpstreamProtocolVersion()
      : app.version
  const name = app.name === "mitsucode" ? "cli" : app.name
  return `opencode/${channel}/${version}/${name}`
}

export const layer = (input?: Partial<Info>) => Layer.succeed(Service, make(input))

export const configured = (input?: Partial<Info>) =>
  makeGlobalNode({ service: Service, layer: layer(input), deps: [] })

export const node = configured()
