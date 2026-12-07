// 出口池：按 IP/账号计数，配额取自上游响应头，跨重启可落盘。
import fs from 'node:fs';

const DAY = 86400000;

export class Pool {
  constructor(egresses, cfg) {
    this.cfg = cfg;
    this.egresses = egresses.map((e) => ({
      ...e,
      minute: [],
      leftDay: e.perDay,
      leftMinute: e.perMinute,
      dayKey: null,
      cooldownUntil: 0,
      cooldownReason: null,
      lastUsed: 0,
      ok: 0,
      fail: 0,
      tier: e.mode,
    }));
    this.loadState();
  }

  loadState() {
    const file = this.cfg.stateFile;
    if (!file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const e of this.egresses) {
        const s = raw[e.id];
        if (!s) continue;
        if (s.dayKey === dayKeyNow()) {
          e.dayKey = s.dayKey;
          e.leftDay = Number.isFinite(s.leftDay) ? s.leftDay : e.leftDay;
          e.minute = Array.isArray(s.minute) ? s.minute.filter((t) => Date.now() - t < 60000) : [];
        }
      }
    } catch {
      /* 首次运行没有状态文件 */
    }
  }

  saveState() {
    const file = this.cfg.stateFile;
    if (!file) return;
    const out = {};
    for (const e of this.egresses) {
      out[e.id] = { leftDay: e.leftDay, dayKey: dayKeyNow(), minute: e.minute.slice(-64) };
    }
    try {
      fs.writeFileSync(file, JSON.stringify(out));
    } catch {
      /* 只读文件系统时静默 */
    }
  }

  rollDay(e) {
    const now = new Date();
    const key = dayKeyNow();
    if (e.dayKey !== key) {
      e.dayKey = key;
      e.leftDay = e.perDay;
      e.minute = [];
    }
    if (e.resetAt && now.getTime() >= Date.parse(e.resetAt)) {
      e.leftDay = e.perDay;
      e.minute = [];
      e.resetAt = null;
    }
  }

  available(now = Date.now()) {
    return this.egresses.filter((e) => {
      this.rollDay(e);
      if (now < e.cooldownUntil) return false;
      if (e.leftDay <= 0) return false;
      if (e.minute.filter((t) => now - t < 60000).length >= e.perMinute) return false;
      return true;
    });
  }

  /** 选一个最富余的出口；没有可用出口返回 null。 */
  pick(now = Date.now()) {
    const candidates = this.available(now);
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.leftDay - a.leftDay || a.lastUsed - b.lastUsed);
    const chosen = candidates[0];
    chosen.lastUsed = now;
    chosen.minute.push(now);
    return chosen;
  }

  /** 用上游返回的配额头校准本地计数。 */
  note(e, { status, headers = {} }) {
    const h = (k) => headers[k] ?? headers[k.toLowerCase()];
    const n = (k) => {
      const v = h(k);
      const parsed = Number(v);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const tier = h('x-scoutcode-free-tier');
    if (tier) e.tier = tier;
    const limitMinute = n('x-scoutcode-free-limit-minute');
    const limitDay = n('x-scoutcode-free-limit-today');
    const leftMinute = n('x-scoutcode-free-left-minute');
    const leftDay = n('x-scoutcode-free-left-today');
    const resets = h('x-scoutcode-free-resets');
    if (limitMinute) e.perMinute = limitMinute;
    if (limitDay) e.perDay = limitDay;
    if (leftMinute !== null) e.leftMinute = leftMinute;
    if (leftDay !== null) e.leftDay = leftDay;
    if (resets) e.resetAt = resets;
    if (status === 200) e.ok += 1;
    else e.fail += 1;
    this.saveState();
  }

  cooldown(e, ms, reason) {
    const until = Date.now() + Math.max(1000, ms);
    if (until > e.cooldownUntil) {
      e.cooldownUntil = until;
      e.cooldownReason = reason;
    }
    this.saveState();
  }

  snapshot() {
    const now = Date.now();
    return this.egresses.map((e) => ({
      id: e.id,
      mode: e.mode,
      tier: e.tier,
      proxy: e.proxy ? e.proxy.protocol + '://' + e.proxy.host : null,
      leftToday: e.leftDay,
      limitToday: e.perDay,
      leftMinute: Math.max(0, e.perMinute - e.minute.filter((t) => now - t < 60000).length),
      limitMinute: e.perMinute,
      coolingDownFor: Math.max(0, Math.round((e.cooldownUntil - now) / 1000)),
      cooldownReason: e.cooldownReason,
      ok: e.ok,
      fail: e.fail,
    }));
  }

  totalLeftToday() {
    return this.egresses.reduce((sum, e) => sum + Math.max(0, e.leftDay), 0);
  }
}

function dayKeyNow() {
  return new Date().toISOString().slice(0, 10);
}

export { DAY };
