// 零依赖网络层：直连 / HTTP(S) 代理 CONNECT / SOCKS5，全部支持 TLS + 流式响应。
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';

export function parseProxy(value) {
  if (!value) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  const u = new URL(withScheme);
  const protocol = u.protocol.slice(0, -1).toLowerCase();
  const isSocks = protocol.startsWith('socks');
  return {
    raw,
    protocol,
    host: u.hostname.replace(/^\[|\]$/g, ''),
    port: Number(u.port || (isSocks ? 1080 : 8080)),
    user: decodeURIComponent(u.username || ''),
    pass: decodeURIComponent(u.password || ''),
  };
}

function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`connect timeout ${host}:${port}`));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.setNoDelay(true);
      resolve(sock);
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// 读取器：握手阶段需要按字节/分隔符读取，剩余的字节回退给 socket。
class Reader {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.waiter = null;
    this.onData = (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.flush();
    };
    this.onFail = (err) => this.fail(err || new Error('socket closed during handshake'));
    sock.on('data', this.onData);
    sock.once('error', this.onFail);
    sock.once('close', this.onFail);
  }
  flush() {
    const w = this.waiter;
    if (w && w.check()) {
      this.waiter = null;
      w.resolve();
    }
  }
  fail(err) {
    const w = this.waiter;
    this.waiter = null;
    if (w) w.reject(err);
    else this.error = err;
  }
  wait(check) {
    return new Promise((resolve, reject) => {
      if (this.error) return reject(this.error);
      this.waiter = { check, resolve, reject };
      this.flush();
    });
  }
  async take(n) {
    while (this.buf.length < n) await this.wait(() => this.buf.length >= n);
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async until(delim, max = 65536) {
    while (!this.buf.includes(delim)) {
      if (this.buf.length > max) throw new Error('proxy handshake: header too large');
      await this.wait(() => this.buf.includes(delim));
    }
    const idx = this.buf.indexOf(delim) + delim.length;
    const out = this.buf.subarray(0, idx);
    this.buf = this.buf.subarray(idx);
    return out;
  }
  detach() {
    this.sock.off('data', this.onData);
    this.sock.off('error', this.onFail);
    this.sock.off('close', this.onFail);
    if (this.buf.length) this.sock.unshift(this.buf);
    this.buf = Buffer.alloc(0);
  }
}

async function httpConnect(proxy, host, port, timeoutMs) {
  const sock = await connectTcp(proxy.host, proxy.port, timeoutMs);
  const auth = proxy.user
    ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.user}:${proxy.pass}`).toString('base64')}\r\n`
    : '';
  sock.write(
    `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}Proxy-Connection: keep-alive\r\n\r\n`,
  );
  const reader = new Reader(sock);
  try {
    const head = (await reader.until(Buffer.from('\r\n\r\n'))).toString('latin1');
    const status = Number(head.split(' ')[1] || 0);
    if (status !== 200) throw new Error(`proxy CONNECT failed: ${head.split('\r\n')[0]}`);
  } catch (err) {
    sock.destroy();
    throw err;
  } finally {
    reader.detach();
  }
  return sock;
}

async function socks5Connect(proxy, host, port, timeoutMs) {
  const sock = await connectTcp(proxy.host, proxy.port, timeoutMs);
  const reader = new Reader(sock);
  try {
    const methods = proxy.user ? [0x00, 0x02] : [0x00];
    sock.write(Buffer.from([0x05, methods.length, ...methods]));
    const [ver, method] = await reader.take(2);
    if (ver !== 5) throw new Error('socks5: bad version');
    if (method === 0xff) throw new Error('socks5: no acceptable auth method');
    if (method === 0x02) {
      const u = Buffer.from(proxy.user);
      const p = Buffer.from(proxy.pass);
      sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
      const [, status] = await reader.take(2);
      if (status !== 0) throw new Error('socks5: auth rejected');
    }
    let addr;
    if (net.isIPv4(host)) addr = Buffer.from([0x01, ...host.split('.').map(Number)]);
    else if (net.isIPv6(host)) addr = Buffer.concat([Buffer.from([0x04]), ipv6Bytes(host)]);
    else {
      const h = Buffer.from(host);
      addr = Buffer.concat([Buffer.from([0x03, h.length]), h]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port);
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, portBuf]));
    const rep = await reader.take(4);
    if (rep[1] !== 0) throw new Error(`socks5: connect failed code ${rep[1]}`);
    if (rep[3] === 0x01) await reader.take(4 + 2);
    else if (rep[3] === 0x03) {
      const len = (await reader.take(1))[0];
      await reader.take(len + 2);
    } else if (rep[3] === 0x04) await reader.take(16 + 2);
  } catch (err) {
    sock.destroy();
    throw err;
  } finally {
    reader.detach();
  }
  return sock;
}

function ipv6Bytes(host) {
  const [head, tail = ''] = host.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const groups = host.includes('::')
    ? [...a, ...Array(8 - a.length - b.length).fill('0'), ...b]
    : host.split(':');
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || '0', 16), i * 2));
  return out;
}

function tlsWrap(sock, servername, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`tls timeout ${servername}`));
    }, timeoutMs);
    const s = tls.connect({ socket: sock, servername, ALPNProtocols: ['http/1.1'] }, () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * 发起一次 HTTP 请求，返回 { status, headers, stream }。
 * stream 是 IncomingMessage，调用方负责消费或 destroy。
 */
export async function request({ url, method = 'GET', headers = {}, body = null, proxy = null, timeoutMs = 120000 }) {
  const u = new URL(url);
  const isTls = u.protocol === 'https:';
  const port = Number(u.port || (isTls ? 443 : 80));
  let sock = proxy
    ? proxy.protocol.startsWith('socks')
      ? await socks5Connect(proxy, u.hostname, port, Math.min(timeoutMs, 30000))
      : await httpConnect(proxy, u.hostname, port, Math.min(timeoutMs, 30000))
    : await connectTcp(u.hostname, port, Math.min(timeoutMs, 30000));
  if (isTls) sock = await tlsWrap(sock, u.hostname, Math.min(timeoutMs, 30000));

  return new Promise((resolve, reject) => {
    const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
    // eslint-disable-next-line no-param-reassign
    agent.createConnection = () => sock;
    const req = http.request(
      {
        host: u.hostname,
        port,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        agent,
      },
      (res) => resolve({ status: res.statusCode, headers: res.headers, stream: res, socket: sock, request: req }),
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`upstream timeout after ${timeoutMs}ms`));
    });
    req.on('error', (err) => {
      sock.destroy();
      reject(err);
    });
    if (body) req.write(body);
    req.end();
  });
}

export async function readBody(stream, limit = 32 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new Error('response body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
