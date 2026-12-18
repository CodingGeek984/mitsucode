import type { FileSystem } from "@mitsucode/core/filesystem"
import { Bus } from "@mitsucode/core/bus"
import { Image } from "@mitsucode/core/image"
import { LocationServiceMap } from "@mitsucode/core/location-service-map"
import { makeLocationServiceMap } from "./location-service-map"
import type { LocationServices } from "@mitsucode/core/location-services"
import { Plugin } from "@mitsucode/core/plugin"
import { PluginHooks } from "@mitsucode/core/plugin/hooks"
import { Skill } from "@mitsucode/core/skill"
import type { Location } from "@mitsucode/schema/location"
import { makeGlobalNode } from "@mitsucode/util/effect/app-node"
import { LayerNode } from "@mitsucode/util/effect/layer-node"
import { Effect, Layer } from "effect"

// Plain-prompt unit fixtures use virtual directories.
export const promptLocationNode = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      return yield* makeLocationServiceMap(
        (_ref: Location.Ref) =>
          LayerNode.compile(LayerNode.group([PluginHooks.node, Image.node, Skill.node, Plugin.node]), {
            replacements: [
              Bus.node.replace(Layer.succeed(Bus.Service, bus)),
              Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
            ],
          }) as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      )
    }),
  ),
  deps: [Bus.node],
})
