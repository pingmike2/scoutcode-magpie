// 模型表：/v1/models 在 guest 档只回 5 个 free preset，字段带 context_length / tools / vision。
import { BASE, scoutHeaders } from "./upstream.mjs"

const FALLBACK = [
  { id: "qwen3.8-27b", name: "Qwen 3.8 27B", context: 1048576, tool: true, vision: true },
  { id: "nemotron-3-ultra", name: "Nemotron 3 Ultra", context: 1048576, tool: true, vision: false },
  { id: "nemotron-3.5-super-vl", name: "Nemotron 3.5 Super VL", context: 1048576, tool: true, vision: true },
  { id: "minimax-m3.1-flash", name: "MiniMax M3.1 Flash", context: 200000, tool: false, vision: false },
  { id: "agnes-3.0-flash", name: "Agnes 3.0 Flash", context: 524288, tool: true, vision: true },
]

export function modelEntry(m) {
  const entry = {
    name: m.name || m.id,
    limit: { context: m.context || 200000, output: 32768 },
    tool_call: m.tool !== false,
  }
  if (m.vision) entry.modalities = { input: ["text", "image"] }
  return entry
}

export function fallbackModels() {
  return Object.fromEntries(FALLBACK.map((m) => [m.id, modelEntry(m)]))
}

export function normalizeModels(data) {
  const out = {}
  for (const m of data || []) {
    if (!m || typeof m.id !== "string") continue
    if (m.free === false || m.available === false) continue
    out[m.id] = modelEntry({
      id: m.id,
      name: m.name,
      context: m.context_length,
      tool: m.tools,
      vision: m.vision,
    })
  }
  return out
}

/** 这个账号能看到哪些模型；失败由调用方回落到静态表。 */
export async function fetchModels(auth, providerModels) {
  const res = await fetch(`${BASE}/models`, { headers: scoutHeaders(auth) })
  if (!res.ok) throw new Error(`ScoutCode /models 回了 ${res.status}`)
  const json = await res.json()
  const list = normalizeModels(json.data)
  return Object.keys(list).length ? list : providerModels
}
