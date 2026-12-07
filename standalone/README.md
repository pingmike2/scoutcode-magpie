# ScoutCode Magpie — 独立反代（可选）

> 这是脚手架版的常驻 HTTP 反代。**不装 magpie 的人**用它；装了 magpie 的人用仓库根目录的插件就够了，两者协议相同。

**ScoutCode 免费模型的 OpenAI 兼容反代。** 一个不用注册、不用 API key 的 `sk-` 兜底通道：把这台机器的 `http://127.0.0.1:8787/v1` 当成 OpenAI 端点用，请求会被转发到 [ScoutCode](https://scoutcode.dev) 的免费桌面端模型池，并自动做配额轮换与故障转移。

> 上游是 ScoutCode 自己开源的桌面客户端所用的公开接口（<https://github.com/gentraxyz/scoutcode>，MIT）。协议细节与复现命令见 [`docs/PROTOCOL.md`](../docs/PROTOCOL.md)。

## 特性

- **OpenAI 兼容**：`/v1/chat/completions`（含 `stream`）、`/v1/models`，流式原样透传，工具调用（`tools` / `tool_calls`）可用。
- **免账号**：默认走 guest 档，只加一个 `x-scoutcode-desktop-guest: 1` 头，不需要注册、不需要 key。
- **配额感知的出口池**：每个出口（一个 IP 或一个 `sk-scout-` 账号）独立计数，实时读上游 `x-scoutcode-free-*` 响应头校准；快满时自动挑最富余的出口。
- **故障转移**：429 / 403 人机验证 / 5xx / 网络错误自动换出口重试；单出口额度耗尽立刻返回带 `Retry-After` 的 429，不打空转。
- **代理池**：出口可以是 `http(s)://` 或 `socks5://` 代理，零依赖手写 CONNECT / SOCKS5 握手，带 Basic 与用户密码鉴权。
- **模型别名**：客户端继续写 `gpt-4o` 也没关系，会被映射到 guest 可用的真实 preset；`auto` 会被自动展开（guest 档不接受 `auto`）。
- **零依赖**：只用 Node 内置模块，`node src/server.js` 直接跑。

## 快速开始

```bash
git clone https://github.com/pingmike2/scoutcode-magpie && cd scoutcode-magpie/standalone
cp .env.example .env      # 按需改端口 / 鉴权 / 代理
node src/server.js
```

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3.8-27b","messages":[{"role":"user","content":"你好"}]}'
```

OpenAI SDK：

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="any")
print(client.chat.completions.create(
    model="gpt-4o",                     # 会被映射到真实 preset
    messages=[{"role": "user", "content": "写个快排"}],
).choices[0].message.content)
```

## 免费模型（guest 档实测）

| preset id | 工具调用 | 视觉 | 上下文 |
| --- | --- | --- | --- |
| `qwen3.8-27b` | ✅ | ✅ | 1M |
| `nemotron-3-ultra` | ✅ | — | 1M |
| `nemotron-3.5-super-vl` | ✅ | ✅ | 1M |
| `agnes-3.0-flash` | ✅ | ✅ | 512K |
| `minimax-m3.1-flash` | — | — | — |

额度按 **IP** 计：guest `10 次/分钟、200 次/天`；用 `sk-scout-` 账号 key 则 `15 次/分钟、400 次/天`。想要更多就是加出口（换 IP 的代理，或加账号 key），Magpie 会自动分摊。

## 配置

全部走环境变量（见 [`.env.example`](.env.example)），常用的几个：

- `MAGPIE_PORT`：监听端口，默认 `8787`
- `MAGPIE_API_KEYS`：客户端鉴权，逗号分隔；留空表示不校验
- `MAGPIE_PROXIES`：出口代理列表，如 `socks5://user:pass@1.2.3.4:1080,http://5.6.7.8:8080`
- `MAGPIE_SCOUT_KEYS`：ScoutCode 账号 key 列表（`sk-scout-` 开头）
- `MAGPIE_EGRESSES`：JSON 精确配置，可给每个出口单独设 `perMinute` / `perDay`
- `MAGPIE_MODEL_MAP`：客户端模型名 → preset 的 JSON 映射
- `MAGPIE_MAX_ATTEMPTS`：单次请求最多试几个出口，默认 `3`
- `MAGPIE_USE_RELAY`：是否先试官方 relay（默认 `1`，失败 5 分钟内自动回落站点）
- `MAGPIE_STATE_FILE`：配额计数落盘路径，留空则只在内存

运维接口：

- `GET /health`：存活 + 模型清单 + 出口状态
- `GET /v1/limits`：每个出口的今日剩余、本分钟剩余、冷却原因

## 部署

**Docker**

```bash
cd standalone && docker compose up -d --build
```

**systemd**

```bash
sudo useradd -r -s /usr/sbin/nologin magpie
sudo cp -r . /opt/scoutcode-magpie && sudo cp .env.example /opt/scoutcode-magpie/.env
sudo cp deploy/scoutcode-magpie.service /etc/systemd/system/
sudo systemctl enable --now scoutcode-magpie
```

## 测试

```bash
npm test                    # 冒烟：models / 非流 / 流式 / 工具调用 / 鉴权
node test/proxy-test.mjs    # HTTP CONNECT 与 SOCKS5 隧道
node test/failover-test.mjs # 出口故障转移与额度耗尽
```

## 已知边界

- 上游速率限制按 IP，Cloudflare Worker 这类共享出口 IP 基本已被别人用满，故本项目定位是 **自己机器上的常驻服务**。
- 偶尔会触发 `403` + `x-scoutcode-challenge`（人机验证）。Magpie 会把该出口冷却 15 分钟并换下一个；要解除验证得在浏览器里打开上游给出的 `/verify?c=...` 链接。
- 上游返回的 `reasoning_content` 原样透传，不认识的客户端忽略即可。

## License

MIT，见 [LICENSE](LICENSE)。仅供学习与个人自用；上游服务的可用性、条款与额度由其运营方决定。
