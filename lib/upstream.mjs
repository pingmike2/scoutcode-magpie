// ScoutCode 上游常量与请求整形。
// 逆向结论见 docs/PROTOCOL.md：guest 档只要两个头，缺版本头会拿到假 SSE。

export const PROVIDER_ID = "scoutcode"
export const BASE = "https://scoutcode.dev/v1"
export const RELAY = "https://epsilon.scoutcode.dev/relay/v1"
export const USER_AGENT = "scoutcode-desktop/0.1"
export const DESKTOP_VERSION = process.env.SCOUTCODE_DESKTOP_VERSION || "0.3.6"
// guest 档不收 model:auto（403 model_not_allowed），统一落到默认 preset
export const DEFAULT_MODEL = "nemotron-3-ultra"

const ACCOUNT_PREFIX = "sk-scout-"

export function isAccountKey(auth) {
  return typeof auth?.key === "string" && auth.key.startsWith(ACCOUNT_PREFIX)
}

/** 给一次上游请求补 ScoutCode 的桌面端头。 */
export function scoutHeaders(auth, extra) {
  const h = new Headers(extra || undefined)
  h.set("user-agent", USER_AGENT)
  h.set("x-scout-desktop-version", DESKTOP_VERSION)
  if (isAccountKey(auth)) {
    h.set("authorization", `Bearer ${auth.key}`)
    h.delete("x-scoutcode-desktop-guest")
  } else {
    h.delete("authorization")
    h.set("x-scoutcode-desktop-guest", "1")
  }
  return h
}

/** auto / 空模型名换成默认 preset，其余原样透传。 */
export function shapeBody(body) {
  if (typeof body !== "string" || body.length === 0) return body
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return body
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body
  const model = parsed.model
  if (model === undefined || model === "" || model === "auto" || model === "scoutcode/auto") {
    parsed.model = DEFAULT_MODEL
  }
  return JSON.stringify(parsed)
}

/** input 可能是字符串 URL（magpie 的形态）或 Request（OpenCode 直连时的形态）。 */
export function normalizeRequest(input, init, auth) {
  let url
  let options
  if (typeof input === "string" || input instanceof URL) {
    url = String(input)
    options = { ...(init || {}) }
  } else {
    const req = input
    url = req.url
    options = {
      method: req.method,
      headers: new Headers(req.headers),
      body: req.body,
      signal: req.signal,
      ...(init || {}),
    }
  }
  options.headers = scoutHeaders(auth, options.headers)
  if (options.body !== undefined && options.body !== null) options.body = shapeBody(options.body)
  if (options.body && typeof options.body !== "string" && !(options.body instanceof Uint8Array)) {
    options.duplex = options.duplex || "half"
  }
  return { url, options }
}

export function toRelayUrl(url) {
  return url.startsWith(BASE) ? RELAY + url.slice(BASE.length) : url
}

export function bodyOf(options) {
  return typeof options.body === "string" ? options.body : null
}
