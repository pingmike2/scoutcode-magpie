// 验证代理链路：同一个上游请求分别经 HTTP CONNECT 和 SOCKS5 出口。
import assert from 'node:assert';
import { loadConfig } from '../src/config.js';
import { start } from '../src/server.js';
import { startHttpProxy, startSocks5Proxy } from './proxy.mjs';

const cases = await Promise.all([startHttpProxy(), startSocks5Proxy()]);
let failed = 0;

for (const proxy of cases) {
  const cfg = loadConfig({
    ...process.env,
    MAGPIE_HOST: '127.0.0.1',
    MAGPIE_PORT: '0',
    MAGPIE_LOG: 'off',
    MAGPIE_STATE_FILE: '',
    MAGPIE_USE_RELAY: '0',
    MAGPIE_PROXIES: `${proxy.kind === 'socks5' ? 'socks5' : 'http'}://127.0.0.1:${proxy.port}`,
  });
  const app = await start(cfg);
  try {
    const r = await fetch(app.url + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3.8-27b', messages: [{ role: 'user', content: 'reply with: proxy-ok' }] }),
    });
    const text = await r.text();
    assert.equal(r.status, 200, text.slice(0, 200));
    assert.ok(JSON.parse(text).choices[0].message.content);
    assert.ok(proxy.stats.connections > 0, '流量没走代理');
    console.log(`PASS ${proxy.kind} proxy tunnel`);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${proxy.kind} proxy tunnel: ${err.message}`);
  } finally {
    await new Promise((r) => app.server.close(r));
    proxy.server.close();
  }
}
console.log(failed ? `\n${failed} 个用例失败` : '\n代理链路全部通过');
process.exit(failed ? 1 : 0);
