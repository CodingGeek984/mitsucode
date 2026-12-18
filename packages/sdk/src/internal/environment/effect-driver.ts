import { EnvironmentDriver } from "@mitsucode/core/environment/driver"
import { makeMemoryDriver } from "@mitsucode/core/environment/memory"

export type Driver = EnvironmentDriver.Driver
export type DriverOptions = EnvironmentDriver.DriverOptions
export type LazyOptions = EnvironmentDriver.LazyOptions
export type SpawnToFileInput = EnvironmentDriver.SpawnToFileInput
export type SpawnedFileExit = EnvironmentDriver.SpawnedFileExit
export type SpawnedFileProcess = EnvironmentDriver.SpawnedFileProcess
export type { MemoryDriver } from "@mitsucode/core/environment/memory"

export const lazy = EnvironmentDriver.lazy
export const memory = makeMemoryDriver
