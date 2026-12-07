#!/usr/bin/env node
// Magpie — ScoutCode 免费模型的 OpenAI 兼容反代
import http from 'node:http';
import { loadConfig } from './config.js';
import { Pool } from './pool.js';
import { Upstream } from './upstream.js';
import { ModelCatalog } from './models.js';
import { createLogger } from './log.js';
import { readBody } from './net.js';

const VERSION = '1.0.0';

export function createApp(cfg = loadConfig()) {
  const log = createLogger(cfg.log);
  const pool = new Pool(cfg.egresses, cfg);
  const upstream = new Upstream(cfg, pool, log);
  const catalog = new ModelCatalog(cfg, upstream);

  const authorized = (req) => {
    if (!cfg.apiKeys.length) return true;
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const alt = req.headers['x-api-key'] || '';
    return cfg.apiKeys.includes(bearer) || cfg.apiKeys.includes(String(alt));
  };

  const sendJson = (res, status, obj, extraHeaders = {}) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'access-control-allow-origin': '*',
      ...extraHeaders,
    });
    res.end(body);
  };

  const sendError = (res, status, error, extraHeaders = {}) =>
    sendJson(res, status, { error: { message: error.message, type: error.type || 'invalid_request_error', code: error.code || status } }, extraHeaders);

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    let path;
    try {
      // 固定 base：Host 头是用户可控的，不能参与 URL 解析
      path = new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '') || '/';
    } catch {
      return sendError(res, 400, { message: '非法请求路径', type: 'invalid_request_error', code: 'bad_path' });
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, x-api-key',
        'access-control-max-age': '86400',
      });
      return res.end();
    }

    try {
      if (path === '/' || path === '/health') {
        return sendJson(res, 200, {
          name: 'scoutcode-magpie',
          version: VERSION,
          upstream: cfg.upstream,
          models: (await catalog.load().catch(() => catalog.cache)).models.map((m) => m.id),
          egresses: pool.snapshot(),
          leftToday: pool.totalLeftToday(),
        });
      }

      if (path === '/v1/limits' || path === '/limits') {
        return sendJson(res, 200, { leftToday: pool.totalLeftToday(), egresses: pool.snapshot() });
      }

      if ((path === '/v1/models' || path === '/models') && req.method === 'GET') {
        const models = await catalog.list();
        const map = cfg.modelMap;
        const aliases = Object.entries(map).map(([alias, target]) => ({
          id: alias,
          object: 'model',
          owned_by: 'magpie',
          alias_of: target,
        }));
        return sendJson(res, 200, { object: 'list', data: [...models.map((m) => ({ ...m, object: 'model', owned_by: 'scoutcode' })), ...aliases] });
      }

      if ((path === '/v1/chat/completions' || path === '/chat/completions') && req.method === 'POST') {
        if (!authorized(req)) {
          return sendError(res, 401, { message: 'ScoutCode Magpie: 无效的 API key', type: 'invalid_request_error', code: 'invalid_api_key' });
        }
        const raw = await readRaw(req, cfg.maxBodyBytes);
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          return sendError(res, 400, { message: '请求体不是合法 JSON', type: 'invalid_request_error', code: 'invalid_json' });
        }
        if (!Array.isArray(payload.messages) || !payload.messages.length) {
          return sendError(res, 400, { message: 'messages 不能为空', type: 'invalid_request_error', code: 'invalid_messages' });
        }

        const wantStream = !!payload.stream;
        const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
        const hasImages = payload.messages.some(
          (m) => Array.isArray(m.content) && m.content.some((c) => c && c.type === 'image_url'),
        );
        const model = await catalog.resolve(payload.model, { needsTools: hasTools, needsVision: hasImages });

        payload.model = model;
        payload.stream = wantStream;
        if (wantStream) payload.stream_options = { include_usage: true };
        // 上游不吃的字段直接丢掉，避免 400
        for (const k of ['n', 'logprobs', 'top_logprobs', 'frequency_penalty', 'presence_penalty']) {
          if (k in payload) delete payload[k];
        }

        const result = await upstream.chat(payload, { stream: wantStream });
        const baseHeaders = {
          'x-magpie-model': model,
          'x-magpie-egress': result.egress ? result.egress.id : '-',
          'x-magpie-ms': Date.now() - started,
        };

        if (!result.ok) {
          log.warn('chat failed', { model, status: result.status, egress: result.egress?.id });
          const headers = { ...baseHeaders, ...(result.retryAfter ? { 'retry-after': String(result.retryAfter) } : {}) };
          return sendError(res, result.status && result.status >= 400 ? result.status : 502, result.error || { message: 'upstream error' }, headers);
        }

        const upstreamType = String(result.headers['content-type'] || '');
        if (wantStream && upstreamType.includes('event-stream')) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
            'access-control-allow-origin': '*',
            ...baseHeaders,
          });
          result.stream.pipe(res);
          result.stream.on('error', () => res.destroy());
          req.on('close', () => result.stream.destroy());
          log.info('chat ok (stream)', { model, egress: result.egress.id, ms: Date.now() - started });
          return undefined;
        }

        const text = await readBody(result.stream);
        if (wantStream) {
          log.info('chat ok (json->sse)', { model, egress: result.egress.id, ms: Date.now() - started });
          return writeSseFromJson(res, text, baseHeaders);
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', ...baseHeaders });
        res.end(text);
        log.info('chat ok', { model, egress: result.egress.id, ms: Date.now() - started });
        return undefined;
      }

      return sendError(res, 404, { message: `未知路径 ${path}`, type: 'invalid_request_error', code: 'not_found' });
    } catch (err) {
      log.error('request failed', { path, error: err.message });
      if (!res.headersSent) return sendError(res, 500, { message: err.message, type: 'server_error', code: 'internal_error' });
      return res.destroy();
    }
  });

  server.keepAliveTimeout = 65000;
  return { server, pool, upstream, catalog, cfg, log };
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeSseFromJson(res, text, headers) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return res.end();
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'access-control-allow-origin': '*',
    ...headers,
  });
  const base = {
    id: data.id || `chatcmpl-magpie-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: data.created || Math.floor(Date.now() / 1000),
    model: data.model,
  };
  const msg = data.choices?.[0]?.message || {};
  const send = (delta, finish = null) =>
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);

  send({ role: 'assistant', content: '' });
  if (msg.reasoning_content || msg.reasoning) send({ reasoning_content: msg.reasoning_content || msg.reasoning });
  if (msg.content) send({ content: msg.content });
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) send({ tool_calls: msg.tool_calls });
  send({}, data.choices?.[0]?.finish_reason || 'stop');
  if (data.usage) res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: data.usage })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
  return undefined;
}

export function start(cfg = loadConfig()) {
  const app = createApp(cfg);
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    app.server.once('error', onError);
    app.server.listen(cfg.port, cfg.host, () => {
      app.server.off('error', onError);
      const addr = app.server.address();
      const url = `http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${addr.port}`;
      app.log.raw(`magpie v${VERSION} listening on ${url}  upstream=${cfg.upstream}  egresses=${cfg.egresses.length}`);
      resolve({ ...app, url });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('server.js')) {
  start().then(({ server }) => {
    const shutdown = () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}
