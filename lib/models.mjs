// 模型表：/v1/models 在 guest 档只回 5 个 free preset，字段带 context_length / tools / vision。
import { BASE, scoutHeaders } from "./upstream.mjs"

// 上游 /v1/models 的元数据不可全信，下面几条是实测校正（见 README「实测」）：
// - minimax-m3.1-flash：标 tools:false，实测能正常出 tool_calls；没给 context_length，实测 400K tokens 可过；
//   给图能收（不报错）但认不出内容，是真盲，所以 vision 保持 false。
// - nemotron-3-ultra：标 vision:false，实测能正确读图。
const CAPS = {
  "minimax-m3.1-flash": { context: 400000, tool: true, vision: false },
  "nemotron-3-ultra": { vision: true },
}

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
    const caps = CAPS[m.id] || {}
    out[m.id] = modelEntry({
      id: m.id,
      name: m.name,
      context: caps.context ?? m.context_length,
      tool: caps.tool ?? m.tools,
      vision: caps.vision ?? m.vision,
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
