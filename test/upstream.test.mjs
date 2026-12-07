import test from "node:test"
import assert from "node:assert/strict"
import {
  scoutHeaders, shapeBody, normalizeRequest, toRelayUrl, fallbackModels, normalizeModels, usageFrom,
  BASE, RELAY, DEFAULT_MODEL,
} from "../lib/internal.mjs"

test("guest 头：不带 authorization，带 guest 标记", () => {
  const h = scoutHeaders({ access: "guest" })
  assert.equal(h.get("x-scoutcode-desktop-guest"), "1")
  assert.equal(h.get("authorization"), null)
  assert.equal(h.get("user-agent"), "scoutcode-desktop/0.1")
  assert.ok(h.get("x-scout-desktop-version"))
})

test("账号 key：走 Bearer，不带 guest 头", () => {
  const h = scoutHeaders({ key: "sk-scout-abc" })
  assert.equal(h.get("authorization"), "Bearer sk-scout-abc")
  assert.equal(h.get("x-scoutcode-desktop-guest"), null)
})

test("model:auto 换成默认 preset，stream 保留", () => {
  const out = JSON.parse(shapeBody(JSON.stringify({ model: "auto", stream: true, messages: [] })))
  assert.equal(out.model, DEFAULT_MODEL)
  assert.equal(out.stream, true)
})

test("非 JSON body 原样透传", () => {
  assert.equal(shapeBody("not json"), "not json")
  assert.equal(shapeBody(""), "")
})

test("normalizeRequest 覆盖 UA 但保留调用方自己的头", () => {
  const { url, options } = normalizeRequest(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-magpie-caller-name": "Claude%20Code" },
    body: JSON.stringify({ model: "auto" }),
  }, { access: "guest" })
  assert.equal(url, `${BASE}/chat/completions`)
  assert.equal(options.headers.get("content-type"), "application/json")
  assert.equal(options.headers.get("x-magpie-caller-name"), "Claude%20Code")
  assert.equal(options.headers.get("x-scoutcode-desktop-guest"), "1")
  assert.equal(JSON.parse(options.body).model, DEFAULT_MODEL)
})

test("relay 地址替换只动自己的前缀", () => {
  assert.equal(toRelayUrl(`${BASE}/chat/completions`), `${RELAY}/chat/completions`)
  assert.equal(toRelayUrl("https://example.com/v1/x"), "https://example.com/v1/x")
})

test("静态模型表 5 个 free preset", () => {
  const m = fallbackModels()
  assert.equal(Object.keys(m).length, 5)
  assert.deepEqual(m["qwen3.8-27b"].modalities, { input: ["text", "image"] })
  assert.equal(m["minimax-m3.1-flash"].tool_call, false)
})

test("上游模型列表过滤掉非 free / 不可用", () => {
  const out = normalizeModels([
    { id: "a", free: true, available: true, tools: true, vision: true, context_length: 1000 },
    { id: "b", free: false },
    { id: "c", available: false },
    {},
  ])
  assert.deepEqual(Object.keys(out), ["a"])
  assert.deepEqual(out.a.modalities, { input: ["text", "image"] })
  assert.equal(out.a.limit.context, 1000)
})

test("配额翻成 magpie 窗口", () => {
  const u = usageFrom({ tier: "desktop", perMinute: 10, perDay: 200, usedToday: 50, leftMinute: 10, leftToday: 150, resetsAt: "2026-12-08T00:00:00.000Z" })
  assert.equal(u.plan, "免账号（guest）")
  const day = u.windows.find((w) => w.name === "今天")
  assert.equal(day.used, 25)
  assert.equal(day.amount, 150)
  assert.equal(day.limit, 200)
  assert.equal(day.resetsAt, "2026-12-08T00:00:00.000Z")
  const minute = u.windows.find((w) => w.name === "分钟")
  assert.equal(minute.used, 0)
})

test("上游元数据撒谎的模型按实测校正", () => {
  const m = normalizeModels([
    { id: "minimax-m3.1-flash", tools: false, vision: false },
    { id: "nemotron-3-ultra", tools: true, vision: false, context_length: 1048576 },
  ])
  assert.equal(m["minimax-m3.1-flash"].tool_call, true)
  assert.equal(m["minimax-m3.1-flash"].limit.context, 400000)
  assert.equal(m["minimax-m3.1-flash"].modalities, undefined)
  assert.deepEqual(m["nemotron-3-ultra"].modalities, { input: ["text", "image"] })
})
