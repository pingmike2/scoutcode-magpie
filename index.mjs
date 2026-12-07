// ScoutCode Magpie —— magpie / OpenCode 的 provider 插件。
//
// 它把 scoutcode.dev 的免费桌面模型池接成 magpie 里的一个 provider：
// 免账号（guest）即可用，一个账号 = 一个出口，多账号各自挂代理就是配额池，
// 429 / 403 由 magpie 自己换下一个账号。
//
// 协议细节见 docs/PROTOCOL.md。

import { BASE, PROVIDER_ID, normalizeRequest, scoutHeaders, shapeBody, toRelayUrl } from "./lib/upstream.mjs"
import { fallbackModels, fetchModels } from "./lib/models.mjs"
import { readQuota, usageFrom } from "./lib/quota.mjs"

const USE_RELAY = process.env.SCOUTCODE_RELAY !== "0"

const rnd = () => Math.random().toString(36).slice(2, 8)

/** 免账号直连：不弹任何输入，一次点击就是一个新出口。 */
const guestMethod = {
  type: "oauth",
  label: "免账号直连（guest）",
  async authorize() {
    return {
      url: "https://scoutcode.dev",
      instructions: "ScoutCode 不需要登录，这个页面只是让你看一眼；回到 magpie 即可。",
      method: "auto",
      async callback() {
        return { type: "success", access: "guest", expires: 0, accountId: `guest-${rnd()}` }
      },
    }
  },
}

/** 已经买了 ScoutCode 账号的人：填 sk-scout- 开头的 key，额度翻倍。 */
const keyMethod = {
  type: "api",
  label: "ScoutCode 账号 key",
  placeholder: "sk-scout-…",
}

async function send(url, options) {
  return globalThis.fetch(url, options)
}

/** 请求体可能是 ReadableStream（OpenCode 的 Request 形态）；读成字节，relay 重试才能复用。 */
async function bufferBody(options) {
  const body = options.body
  if (!body || typeof body.getReader !== "function") return options
  const reader = body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    bytes.set(c, at)
    at += c.byteLength
  }
  options.body = bytes
  options.duplex = undefined
  options.headers?.delete?.("content-length")
  // 流形态的 body 还没被 shapeBody 过（model:auto 之类），能当 JSON 就当 JSON 处理
  const contentType = options.headers?.get?.("content-type") || ""
  const text = new TextDecoder().decode(bytes)
  if (contentType.includes("json") || text.trimStart().startsWith("{")) {
    options.body = shapeBody(text)
  }
  return options
}

/** 5xx / 网络错误退到 relay；429 与 403 交回 magpie 换账号。 */
async function sendWithRelay(url, options) {
  let res
  try {
    res = await send(url, options)
  } catch (err) {
    if (!USE_RELAY) throw err
    const relayUrl = toRelayUrl(url)
    if (relayUrl === url) throw err
    return send(relayUrl, options)
  }
  if (!USE_RELAY || res.status < 500) return res
  const relayUrl = toRelayUrl(url)
  if (relayUrl === url) return res
  try {
    await res.body?.cancel?.()
    return await send(relayUrl, options)
  } catch {
    return res
  }
}

export const ScoutCodePlugin = async ({ client, magpie } = {}) => ({
  // 先于任何人登录就把 provider 和默认模型摆好
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER_ID] ??= {
      name: "ScoutCode",
      npm: "@ai-sdk/openai-compatible",
      api: BASE,
      models: fallbackModels(),
    }
  },

  auth: {
    provider: PROVIDER_ID,
    methods: [guestMethod, keyMethod],

    // 每个账号的请求都从这里出去
    async loader(getAuth) {
      const auth = await getAuth()
      return {
        baseURL: BASE,
        headers: Object.fromEntries(scoutHeaders(auth)),
        async fetch(input, init) {
          const { url, options } = normalizeRequest(input, init, auth)
          await bufferBody(options)
          return sendWithRelay(url, options)
        },
      }
    },

    // magpie 的额度卡片：分钟窗 + 当天窗
    async usage(getAuth) {
      const auth = await getAuth()
      try {
        const q = await readQuota(auth)
        return usageFrom(q)
      } catch (err) {
        return { error: err?.message || String(err), windows: [] }
      }
    },
  },

  // 账号自己能看到的模型（guest 固定 5 个 free preset）
  provider: {
    id: PROVIDER_ID,
    async models(provider, ctx) {
      const auth = ctx?.auth
      if (!auth) return provider.models
      try {
        return await fetchModels(auth, provider.models)
      } catch {
        // 拿不到就沿用 magpie 手里的表，别把模型列表清空
        return provider.models
      }
    },
  },
})

