// 故障转移：1 号出口是指向黑洞端口的代理，2 号直连。请求必须自动落到 2 号。
import assert from 'node:assert';
import { loadConfig } from '../src/config.js';
import { start } from '../src/server.js';

const cfg = loadConfig({
  ...process.env,
  MAGPIE_HOST: '127.0.0.1',
  MAGPIE_PORT: '0',
  MAGPIE_LOG: 'off',
  MAGPIE_STATE_FILE: '',
  MAGPIE_USE_RELAY: '0',
  MAGPIE_MAX_ATTEMPTS: '3',
  MAGPIE_EGRESSES: JSON.stringify([
    { id: 'blackhole', proxy: 'http://127.0.0.1:9' },
    { id: 'direct' },
  ]),
});

const app = await start(cfg);
let failed = 0;
try {
  const r = await fetch(app.url + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3.8-27b', messages: [{ role: 'user', content: 'say ok' }] }),
  });
  const text = await r.text();
  assert.equal(r.status, 200, text.slice(0, 300));
  assert.equal(r.headers.get('x-magpie-egress'), 'direct', '没有换到 2 号出口');
  console.log('PASS failover to healthy egress');
} catch (err) {
  failed += 1;
  console.log(`FAIL failover: ${err.message}`);
}

// 配额为 0 时应立刻 429，而不是打到上游
try {
  const app2Cfg = loadConfig({
    ...process.env,
    MAGPIE_HOST: '127.0.0.1',
    MAGPIE_PORT: '0',
    MAGPIE_LOG: 'off',
    MAGPIE_STATE_FILE: '',
    MAGPIE_USE_RELAY: '0',
    MAGPIE_EGRESSES: JSON.stringify([{ id: 'spent', perDay: 0 }]),
  });
  const app2 = await start(app2Cfg);
  const r = await fetch(app2.url + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3.8-27b', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 429);
  console.log('PASS exhausted quota -> 429');
  await new Promise((res) => app2.server.close(res));
} catch (err) {
  failed += 1;
  console.log(`FAIL exhausted quota: ${err.message}`);
}

await new Promise((r) => app.server.close(r));
console.log(failed ? `\n${failed} 个用例失败` : '\n故障转移全部通过');
process.exit(failed ? 1 : 0);
