// 配置装载：全部来自环境变量，零依赖。
import { parseProxy } from './net.js';

const GUEST_LIMITS = { perMinute: 10, perDay: 200 };
const ACCOUNT_LIMITS = { perMinute: 15, perDay: 400 };

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const bool = (v, d) => {
  if (v == null || v === '') return d;
  return /^(1|true|yes|on)$/i.test(String(v));
};

function parseEgresses(env) {
  if (env.MAGPIE_EGRESSES) {
    let arr;
    try {
      arr = JSON.parse(env.MAGPIE_EGRESSES);
    } catch (err) {
      throw new Error(`MAGPIE_EGRESSES 不是合法 JSON: ${err.message}`);
    }
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new Error('MAGPIE_EGRESSES 必须是非空数组，例如 [{"id":"direct"}]');
    }
    return arr.map((e, i) => makeEgress({
      id: e.id || `egress-${i + 1}`,
      key: e.key || null,
      proxy: e.proxy || null,
      perMinute: e.perMinute,
      perDay: e.perDay,
    }));
  }

  const keys = list(env.MAGPIE_SCOUT_KEYS);
  const proxies = list(env.MAGPIE_PROXIES);
  if (keys.length && proxies.length) {
    const n = Math.max(keys.length, proxies.length);
    return Array.from({ length: n }, (_, i) => makeEgress({
      id: `mixed-${i + 1}`,
      key: keys[i] || null,
      proxy: proxies[i] || null,
    }));
  }
  if (keys.length) return keys.map((k, i) => makeEgress({ id: `acct-${i + 1}`, key: k }));
  if (proxies.length) return proxies.map((p, i) => makeEgress({ id: `egress-${i + 1}`, proxy: p }));
  return [makeEgress({ id: 'direct' })];
}

function makeEgress({ id, key = null, proxy = null, perMinute, perDay }) {
  const limits = key ? ACCOUNT_LIMITS : GUEST_LIMITS;
  return {
    id,
    key: key || null,
    proxy: proxy ? parseProxy(proxy) : null,
    perMinute: num(perMinute, limits.perMinute),
    perDay: num(perDay, limits.perDay),
    mode: key ? 'account' : 'guest',
  };
}

export function loadConfig(env = process.env) {
  const cfg = {
    host: env.MAGPIE_HOST || '0.0.0.0',
    port: num(env.MAGPIE_PORT, 8787),
    upstream: (env.MAGPIE_UPSTREAM || 'https://scoutcode.dev/v1').replace(/\/+$/, ''),
    relays: list(env.MAGPIE_RELAYS ?? 'https://epsilon.scoutcode.dev/relay/v1').map((r) => r.replace(/\/+$/, '')),
    useRelay: bool(env.MAGPIE_USE_RELAY, true),
    apiKeys: list(env.MAGPIE_API_KEYS),
    defaultModel: env.MAGPIE_DEFAULT_MODEL || 'qwen3.8-27b',
    modelMap: parseJson(env.MAGPIE_MODEL_MAP, {}),
    maxAttempts: Math.max(1, num(env.MAGPIE_MAX_ATTEMPTS, 3)),
    headersTimeout: num(env.MAGPIE_HEADERS_TIMEOUT, 120000),
    idleTimeout: num(env.MAGPIE_IDLE_TIMEOUT, 300000),
    stateFile: env.MAGPIE_STATE_FILE === '' ? null : env.MAGPIE_STATE_FILE || '.state.json',
    log: (env.MAGPIE_LOG || 'pretty').toLowerCase(),
    desktopVersion: env.MAGPIE_DESKTOP_VERSION || '0.3.6',
    userAgent: env.MAGPIE_USER_AGENT || 'scoutcode-desktop/0.1',
    egresses: parseEgresses(env),
    maxBodyBytes: num(env.MAGPIE_MAX_BODY, 40 * 1024 * 1024),
  };
  return cfg;
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return fallback;
    return parsed;
  } catch {
    return fallback;
  }
}

export const LIMITS = { GUEST_LIMITS, ACCOUNT_LIMITS };
