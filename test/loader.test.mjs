import test from "node:test"
import assert from "node:assert/strict"
import { ScoutCodePlugin } from "../index.mjs"
import { BASE, RELAY, DEFAULT_MODEL } from "../lib/internal.mjs"

const auth = { access: "guest", accountId: "guest-test" }

test("loader 注入 guest 头、把 auto 换成默认 preset", async () => {
  const plugin = await ScoutCodePlugin({})
  const loader = await plugin.auth.loader(async () => auth)
  assert.equal(loader.baseURL, BASE)
  assert.equal(loader.headers["x-scoutcode-desktop-guest"], "1")
  assert.ok(loader.headers["x-scout-desktop-version"])
})

test("5xx 退回 relay，请求体可复用（Request 流形态）", async () => {
  const plugin = await ScoutCodePlugin({})
  const loader = await plugin.auth.loader(async () => auth)
  const seen = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: init.body })
    if (String(url).startsWith(BASE)) return new Response("upstream boom", { status: 503 })
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const req = new Request(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", stream: true, messages: [] }),
    })
    const res = await loader.fetch(req)
    assert.equal(res.status, 200)
    assert.equal(seen.length, 2)
    assert.ok(seen[1].url.startsWith(RELAY))
    const raw = typeof seen[1].body === "string" ? seen[1].body : new TextDecoder().decode(seen[1].body)
    const body = JSON.parse(raw)
    assert.equal(body.model, DEFAULT_MODEL)
    assert.equal(body.stream, true)
  } finally {
    globalThis.fetch = real
  }
})

test("429 不退回 relay，交给 magpie 换账号", async () => {
  const plugin = await ScoutCodePlugin({})
  const loader = await plugin.auth.loader(async () => auth)
  const seen = []
  const real = globalThis.fetch
  globalThis.fetch = async (url) => {
    seen.push(String(url))
    return new Response("{}", { status: 429, headers: { "retry-after": "0" } })
  }
  try {
    const res = await loader.fetch(`${BASE}/chat/completions`, { method: "POST", body: "{}" })
    assert.equal(res.status, 429)
    assert.equal(seen.length, 1)
  } finally {
    globalThis.fetch = real
  }
})

test("usage 把上游配额翻成窗口，失败时带 error", async () => {
  const plugin = await ScoutCodePlugin({})
  const real = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    tier: "desktop", perMinute: 10, perDay: 200, usedToday: 20, leftMinute: 6, leftToday: 180,
    resetsAt: "2026-12-08T00:00:00.000Z",
  }), { status: 200 })
  try {
    const u = await plugin.auth.usage(async () => auth)
    assert.equal(u.windows.length, 2)
    assert.equal(u.windows[1].amount, 180)
  } finally {
    globalThis.fetch = real
  }
  globalThis.fetch = async () => new Response("nope", { status: 500 })
  try {
    const u = await plugin.auth.usage(async () => auth)
    assert.ok(u.error)
  } finally {
    globalThis.fetch = real
  }
})
