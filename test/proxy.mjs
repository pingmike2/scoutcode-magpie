// 测试用最小代理：HTTP CONNECT 与 SOCKS5（无鉴权），只为验证 net.js 的代理实现。
import net from 'node:net';
import http from 'node:http';

export function startHttpProxy() {
  const stats = { connections: 0 };
  const server = http.createServer((_, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    stats.connections += 1;
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, stats, port: server.address().port, kind: 'http' }));
  });
}

export function startSocks5Proxy() {
  const stats = { connections: 0 };
  const server = net.createServer((client) => {
    let stage = 'greeting';
    let buf = Buffer.alloc(0);
    let target = null;
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (stage === 'greeting') {
          if (buf.length < 2) return;
          const n = buf[1];
          if (buf.length < 2 + n) return;
          buf = buf.subarray(2 + n);
          client.write(Buffer.from([0x05, 0x00]));
          stage = 'request';
        } else if (stage === 'request') {
          if (buf.length < 4) return;
          const atyp = buf[3];
          let addrLen = 0;
          let host;
          if (atyp === 0x01) {
            if (buf.length < 4 + 4 + 2) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            addrLen = 4;
          } else if (atyp === 0x03) {
            if (buf.length < 5) return;
            const len = buf[4];
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString();
            addrLen = 1 + len;
          } else {
            client.destroy();
            return;
          }
          const port = buf.readUInt16BE(4 + addrLen);
          buf = buf.subarray(4 + addrLen + 2);
          client.off('data', onData);
          const upstream = net.connect(port, host, () => {
            stats.connections += 1;
            target = upstream;
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            if (buf.length) upstream.write(buf);
            upstream.pipe(client);
            client.pipe(upstream);
          });
          upstream.on('error', () => client.destroy());
          client.on('error', () => upstream.destroy());
          stage = 'piping';
          return;
        } else {
          return;
        }
      }
    };
    client.on('data', onData);
    client.on('error', () => target && target.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, stats, port: server.address().port, kind: 'socks5' }));
  });
}
