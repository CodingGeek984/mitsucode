import os from "os"
import path from "path"
import type { AIError } from "@mitsucode/ai/effect"
import type { SessionError } from "@mitsucode/schema/session-error"
import { ModelRetry } from "../model-retry.js"

const QUOTA_TEXT =
  /free usage limit reached|used today['’]?s free messages|requires more credits|insufficient[-_\s]?(?:quota|balance)|(?<!token_)quota/i

const TPM_LIMIT_TEXT = /tokens per minute|\bI?TPM\b/i

const TPM_OR_TOO_LARGE_TEXT =
  /tokens per minute|\bI?TPM\b|request too large|request entity too large|payload too large/i

const RATE_LIMIT_TEXT =
  /rate[-_\s]?limit|too many requests|temporarily rate[-_\s]?limited|provider returned (?:an )?error/i

const SWITCH_OR_CONNECT_HINT = "Switch models with /models or connect a provider with /connect."

export function resolveMitsuConfigDir(configDir?: string): string {
  if (configDir) return configDir
  const envDir = process.env.MITSUCODE_CONFIG_DIR?.trim()
  if (envDir) return envDir
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  if (xdg) return path.join(xdg, "mitsucode")
  return path.join(os.homedir(), ".config", "mitsucode")
}

/**
 * Returns true if the error explicitly indicates a provider tokens-per-minute (TPM) limit.
 */
export function isTpmLimitError(cause: AIError): boolean {
  const reason = cause.reason
  const text = reason.body ? `${reason.message}\n${reason.body}` : reason.message
  return TPM_LIMIT_TEXT.test(text)
}

/**
 * Returns true if the error is caused by a provider TPM (tokens per minute) cap
 * or HTTP 413 / Request too large rejection.
 */
export function isTpmOrRequestTooLargeError(cause: AIError): boolean {
  const reason = cause.reason
  if (reason._tag === "PayloadTooLarge" || reason.http?.status === 413) return true
  const text = reason.body ? `${reason.message}\n${reason.body}` : reason.message
  return TPM_OR_TOO_LARGE_TEXT.test(text)
}

function isDirectModelSwitchableError(cause: AIError): boolean {
  const reason = cause.reason
  if (ModelRetry.isCertificateFailure(reason)) return false
  if (reason._tag === "ContentFilter" || reason._tag === "InvalidRequest") return false

  const text = reason.body ? `${reason.message}\n${reason.body}` : reason.message
  if (reason._tag === "QuotaExceeded" || reason.http?.status === 402 || QUOTA_TEXT.test(text)) return true
  if (isTpmOrRequestTooLargeError(cause)) return true
  if (
    reason._tag === "RateLimit" ||
    reason.http?.status === 429 ||
    (reason._tag === "Provider" && RATE_LIMIT_TEXT.test(text))
  ) {
    return true
  }
  if (reason._tag === "Timeout" || reason._tag === "Network") return true
  if (reason.http?.status !== undefined && reason.http.status >= 500 && reason.http.status < 600) return true
  if (reason._tag === "Provider" && reason.problem === "internal") return true
  return false
}

/**
 * Formats a single, concise error message for the active model when a request fails
 * (quota, rate-limit, 429, TPM/413 after compact retry, network/timeout, or 5xx),
 * guiding the user to switch via /models or /connect without hidden model switching.
 */
export function formatModelFailureError(
  model: { readonly providerID: string; readonly id: string },
  error: SessionError.Error,
  cause: AIError,
): SessionError.Error {
  if (!isDirectModelSwitchableError(cause)) return error

  const modelKey = `${model.providerID}/${model.id}`
  const compact = error.message.replace(/\s+/g, " ").trim()
  const base = compact.length > 260 ? `${compact.slice(0, 257)}...` : compact || "Request failed."
  const withModel = base.includes(modelKey) ? base : `${modelKey}: ${base}`
  if (withModel.includes("/models") || withModel.includes("/connect")) {
    return withModel === error.message ? error : { ...error, message: withModel }
  }
  const sep = /[.!?]$/.test(withModel) ? "" : "."
  return {
    ...error,
    message: `${withModel}${sep} ${SWITCH_OR_CONNECT_HINT}`,
  }
}
