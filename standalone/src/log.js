// 极简日志：pretty 给人看，json 给采集，off 全关。
export function createLogger(mode = 'pretty') {
  const off = mode === 'off';
  const out = (level, msg, extra) => {
    if (off) return;
    const line = { t: new Date().toISOString(), level, msg, ...(extra || {}) };
    if (mode === 'json') {
      process.stdout.write(JSON.stringify(line) + '\n');
      return;
    }
    const tail = extra && Object.keys(extra).length
      ? ' ' + Object.entries(extra).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ')
      : '';
    process.stdout.write(`${line.t} ${level.toUpperCase().padEnd(5)} ${msg}${tail}\n`);
  };
  return {
    info: (m, e) => out('info', m, e),
    warn: (m, e) => out('warn', m, e),
    error: (m, e) => out('error', m, e),
    raw: (m) => {
      if (!off) process.stdout.write(m + '\n');
    },
  };
}
