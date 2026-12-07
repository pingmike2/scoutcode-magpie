// 模型目录：拉 /v1/models 缓存，并把客户端模型名映射到 guest 可用的 preset。
const TTL = 5 * 60 * 1000;

export class ModelCatalog {
  constructor(cfg, upstream) {
    this.cfg = cfg;
    this.upstream = upstream;
    this.cache = { at: 0, models: [], intelligence: {}, dreaming: null };
    this.inflight = null;
  }

  async load(force = false) {
    if (!force && Date.now() - this.cache.at < TTL && this.cache.models.length) return this.cache;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const { body } = await this.upstream.get('/models');
      const data = JSON.parse(body);
      const models = (data.data || []).map((m) => ({
        id: m.id,
        name: m.name || m.id,
        context_length: m.context_length || null,
        tools: m.tools !== false,
        vision: !!m.vision,
        free: m.free !== false,
        available: m.available !== false,
        intelligence: m.intelligence || null,
      }));
      this.cache = {
        at: Date.now(),
        models,
        intelligence: data.intelligence || {},
        dreaming: data.dreaming_model || null,
      };
      return this.cache;
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /**
   * "auto"/"scoutcode"/空 → 默认模型；
   * 命中别名表 → 别名目标；命中 preset → preset；不认识 → 按能力挑一个。
   */
  async resolve(requested, { needsTools = false, needsVision = false } = {}) {
    const models = (await this.load().catch(() => this.cache)).models || [];
    const ids = models.map((m) => m.id);
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const wanted = String(requested || 'auto');
    const alias = this.cfg.modelMap[wanted] || this.cfg.modelMap[wanted.toLowerCase()];
    if (alias) return alias;
    if (wanted && !/^(auto|scoutcode|scout|default|)$/i.test(wanted)) {
      const exact = ids.find((id) => id === wanted);
      if (exact) return exact;
      const loose = models.find((m) => norm(m.id) === norm(wanted) || norm(m.name) === norm(wanted));
      if (loose) return loose.id;
    }
    const usable = models.filter((m) => m.available);
    const byCapability = usable.find(
      (m) => (!needsTools || m.tools) && (!needsVision || m.vision),
    );
    if (byCapability) return byCapability.id;
    return ids.includes(this.cfg.defaultModel) ? this.cfg.defaultModel : this.cfg.defaultModel;
  }

  async list() {
    const cache = await this.load().catch(() => this.cache);
    return cache.models;
  }
}
