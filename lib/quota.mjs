// 配额：GET /v1/free 直接给 tier / perMinute / perDay / usedToday / resetsAt。
import { BASE, scoutHeaders } from "./upstream.mjs"

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

export async function readQuota(auth) {
  const res = await fetch(`${BASE}/free`, { headers: scoutHeaders(auth) })
  if (!res.ok) throw new Error(`ScoutCode /free 回了 ${res.status}`)
  return res.json()
}

/** 把 ScoutCode 的计数翻成 magpie 的 usage 窗口。 */
export function usageFrom(q) {
  const perDay = num(q.perDay)
  const usedToday = num(q.usedToday)
  const perMinute = num(q.perMinute)
  const leftMinute = num(q.leftMinute)
  const windows = []

  if (perMinute && leftMinute !== undefined) {
    windows.push({
      name: "分钟",
      span: 60,
      used: Math.max(0, Math.round(((perMinute - leftMinute) / perMinute) * 100)),
      resetsAt: undefined,
    })
  }
  if (perDay && usedToday !== undefined) {
    windows.push({
      name: "今天",
      span: 86400,
      used: Math.max(0, Math.round((usedToday / perDay) * 100)),
      amount: Math.max(0, perDay - usedToday),
      limit: perDay,
      unit: "次",
      resetsAt: q.resetsAt,
    })
  }
  return {
    plan: q.tier === "account" ? "账号" : "免账号（guest）",
    windows,
  }
}
