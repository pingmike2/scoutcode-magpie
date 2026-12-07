// 冒烟测试：起一个本地实例，打真实上游，验证 models / 非流 / 流式 / 工具调用。
import assert from 'node:assert';
import { loadConfig } from '../src/config.js';
import { start } from '../src/server.js';

const cfg = loadConfig({
  ...process.env,
  MAGPIE_HOST: '127.0.0.1',
  MAGPIE_PORT: '0',
  MAGPIE_LOG: 'off',
  MAGPIE_STATE_FILE: '',
  MAGPIE_API_KEYS: 'test-key',
});

const app = await start(cfg);
const base = app.url;
const auth = { authorization: 'Bearer test-key', 'content-type': 'application/json' };

const j = async (path, init) => {
  const r = await fetch(base + path, init);
  return { status: r.status, headers: r.headers, body: await r.text() };
};

let failed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${name}: ${err.message}`);
  }
};

await check('health', async () => {
  const r = await j('/health');
  assert.equal(r.status, 200);
  assert.ok(JSON.parse(r.body).models.length > 0, '无可用模型');
});

await check('models', async () => {
  const r = await j('/v1/models', { headers: auth });
  const data = JSON.parse(r.body);
  assert.ok(data.data.some((m) => m.id === 'qwen3.8-27b'));
});

await check('unauthorized', async () => {
  const r = await j('/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
});

await check('chat non-stream (alias gpt-4o)', async () => {
  const r = await j('/v1/chat/completions', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'say: pong' }] }),
  });
  assert.equal(r.status, 200, r.body.slice(0, 300));
  const data = JSON.parse(r.body);
  assert.ok(data.choices[0].message.content, '空回复');
  assert.equal(r.headers.get('x-magpie-model'), 'qwen3.8-27b');
});

await check('chat stream', async () => {
  const r = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ model: 'nemotron-3-ultra', stream: true, messages: [{ role: 'user', content: 'count 1 to 3' }] }),
  });
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.ok(text.includes('data:'), '不是 SSE');
  assert.ok(text.trim().endsWith('data: [DONE]'), 'SSE 没结束');
});

await check('tool call', async () => {
  const r = await j('/v1/chat/completions', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      model: 'auto',
      messages: [{ role: 'user', content: 'Weather in Paris? Call the tool.' }],
      tools: [{ type: 'function', function: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
    }),
  });
  const data = JSON.parse(r.body);
  assert.ok(data.choices[0].message.tool_calls?.length, '没有 tool_calls');
});

const limits = await j('/v1/limits');
console.log('limits:', limits.body);
await new Promise((r) => app.server.close(r));
console.log(failed ? `\n${failed} 个用例失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
