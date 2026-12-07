// 上游调用：出口选择 + 重试 + relay 回落。
import { request, readBody } from './net.js';

const RETRYABLE = new Set([0, 403, 408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 529, 530]);

export class Upstream {
  constructor(cfg, pool, log) {
    this.cfg = cfg;
    this.pool = pool;
    this.log = log;
    this.relayDown = 0;
  }

  headersFor(egress, { stream = false, json = true } = {}) {
    const headers = {
      'content-type': 'application/json',
      accept: stream ? 'text/event-stream' : 'application/json',
      'user-agent': this.cfg.userAgent,
      'accept-encoding': 'identity',
      // 0.3.x 的桌面端聊天流必须带版本号，否则站点回一句“请更新客户端”
      'x-scout-desktop-version': this.cfg.desktopVersion,
    };
    if (egress.key) headers.authorization = `Bearer ${egress.key}`;
    else headers['x-scoutcode-desktop-guest'] = '1';
    return headers;
  }

  baseCandidates() {
    const out = [];
    if (this.cfg.useRelay && Date.now() > this.relayDown) out.push(...this.cfg.relays);
    out.push(this.cfg.upstream);
    return out;
  }

  async get(path, { attempts = 2 } = {}) {
    let lastErr = null;
    for (let i = 0; i < attempts; i += 1) {
      const egress = this.pool.pick();
      if (!egress) throw new Error('没有可用出口（今日/每分钟配额已用尽）');
      for (const base of this.baseCandidates()) {
        try {
          const res = await request({
            url: `${base}${path}`,
            method: 'GET',
            headers: this.headersFor(egress),
            proxy: egress.proxy,
            timeoutMs: 30000,
          });
          const body = await readBody(res.stream);
          this.pool.note(egress, res);
          if (res.status >= 500 && base !== this.cfg.upstream) {
            this.relayDown = Date.now() + 300000;
            continue;
          }
          if (res.status !== 200) throw new Error(`upstream ${res.status}: ${body.slice(0, 200)}`);
          return { body, egress, headers: res.headers };
        } catch (err) {
          lastErr = err;
          if (base !== this.cfg.upstream) this.relayDown = Date.now() + 300000;
          else this.pool.cooldown(egress, 15000, `get: ${err.message}`);
        }
      }
    }
    throw lastErr || new Error('upstream unavailable');
  }

  /**
   * 聊天补全。返回 { ok, status, headers, stream|body, egress }。
   * 会跨出口重试；只有确定可重试的状态才换出口。
   */
  async chat(payload, { stream = false } = {}) {
    const bodyBuf = Buffer.from(JSON.stringify(payload));
    const attempts = Math.min(this.cfg.maxAttempts, Math.max(1, this.pool.egresses.length + 1));
    let last = null;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const egress = this.pool.pick();
      if (!egress) {
        return {
          ok: false,
          status: 429,
          error: {
            message: 'Magpie 的所有出口都用完了（按 IP 的每日额度耗尽或全部冷却中）',
            type: 'rate_limit_error',
            code: 'egress_exhausted',
          },
          retryAfter: 60,
        };
      }

      for (const base of this.baseCandidates()) {
        let res;
        try {
          res = await request({
            url: `${base}/chat/completions`,
            method: 'POST',
            headers: { ...this.headersFor(egress, { stream }), 'content-length': bodyBuf.length },
            body: bodyBuf,
            proxy: egress.proxy,
            timeoutMs: this.cfg.headersTimeout,
          });
        } catch (err) {
          last = { ok: false, status: 0, error: { message: `上游连接失败: ${err.message}`, type: 'upstream_error', code: 'network' } };
          this.pool.cooldown(egress, 20000, `network: ${err.message}`);
          this.log.warn('upstream network error', { egress: egress.id, base, error: err.message });
          break; // 换出口，而不是换 base
        }

        this.pool.note(egress, res);
        if (res.status === 200) {
          return { ok: true, status: 200, headers: res.headers, stream: res.stream, egress };
        }

        const text = await readBody(res.stream).catch(() => '');
        const relayRefused = base !== this.cfg.upstream;
        if (relayRefused) {
          this.relayDown = Date.now() + 300000;
          this.log.warn('relay refused, falling back to site', { base, status: res.status });
          last = { ok: false, status: res.status, error: parseError(text, res.status) };
          continue;
        }

        if (RETRYABLE.has(res.status)) {
          const retryAfter = Number(res.headers['retry-after']);
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : res.status === 429 ? 60000 : 15000;
          const challenge = res.headers['x-scoutcode-challenge'];
          if (challenge) {
            this.pool.cooldown(egress, 15 * 60000, `challenge: ${challenge}`);
            this.log.warn('上游要求人机验证，出口冷却 15 分钟', { egress: egress.id, verify: challenge });
          } else {
            this.pool.cooldown(egress, wait, `status ${res.status}`);
          }
          last = { ok: false, status: res.status, error: parseError(text, res.status), retryAfter: Math.ceil(wait / 1000) };
          break; // 换出口
        }

        // 非可重试错误（400/401/404…）原样回给客户端
        return {
          ok: false,
          status: res.status,
          headers: pickHeaders(res.headers),
          error: parseError(text, res.status),
        };
      }
    }

    return last || { ok: false, status: 502, error: { message: 'upstream unavailable', type: 'upstream_error', code: 'unavailable' } };
  }
}

export function parseError(text, status) {
  try {
    const data = JSON.parse(text);
    if (data?.error) {
      const e = data.error;
      return {
        message: typeof e === 'string' ? e : e.message || text.slice(0, 500),
        type: typeof e === 'object' && e.type ? e.type : 'upstream_error',
        code: typeof e === 'object' && e.code ? e.code : status,
      };
    }
  } catch {
    /* 非 JSON */
  }
  return { message: text.slice(0, 500) || `upstream ${status}`, type: 'upstream_error', code: status };
}

function pickHeaders(headers) {
  const out = {};
  for (const k of ['x-scoutcode-preset', 'x-scoutcode-model', 'x-scoutcode-cost', 'x-scoutcode-free-left-today']) {
    if (headers[k]) out[k] = headers[k];
  }
  return out;
}
