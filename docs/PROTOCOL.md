# ScoutCode 协议笔记

抓取对象：`scoutcode.dev` 的公开 Chat Completions 接口，以及它开源的桌面客户端
<https://github.com/gentraxyz/scoutcode>（Rust + Tauri，MIT）。下面每条都附了可复现命令，日期 2026-12-07。

## 1. 端点

```
BASE = https://scoutcode.dev/v1
```

OpenAI Chat Completions 兼容（`/chat/completions`、`/models`），另有 Scout 私有的 `/free`。

## 2. 免账号：一个头就够

客户端源码 `src/api.rs:236`：

```rust
return Ok(req.header("x-scoutcode-desktop-guest", "1"));
```

即：不登录时，Scout 只加 `x-scoutcode-desktop-guest: 1`。

```bash
curl https://scoutcode.dev/v1/models \
  -H 'User-Agent: scoutcode-desktop/0.1' \
  -H 'x-scoutcode-desktop-guest: 1'
```

→ `200`，返回 5 个 `free:true` 的 preset。

## 3. 流式必须带版本号（最容易踩的坑）

不带 `x-scout-desktop-version` 请求 `stream:true`，HTTP 仍然是 200、仍然是 SSE，
但正文是服务端伪造的一条“请更新客户端”的消息：

```
data: {"...","delta":{"content":"**Scout needs an update.** This version of Scout sends chats in a way ScoutCode no longer accepts..."}}
```

源码 `src/api.rs:2083` 才是真相：

```rust
if crate::relay::is_scoutcode(base) {
    request = request.header("x-scout-desktop-version", env!("CARGO_PKG_VERSION"));
}
```

带上任意版本号（实测 `0.3.6`、`0.1.24`、`0.1.0` 都行）后即为正常流：

```bash
curl -N https://scoutcode.dev/v1/chat/completions \
  -H 'User-Agent: scoutcode-desktop/0.1' \
  -H 'x-scoutcode-desktop-guest: 1' \
  -H 'x-scout-desktop-version: 0.3.6' \
  -H 'Content-Type: application/json' \
  -d '{"model":"nemotron-3-ultra","stream":true,"messages":[{"role":"user","content":"count 1 to 5"}]}'
```

## 4. guest 不接受 `auto`

```bash
curl ... -d '{"model":"auto", ...}'
# 403 {"error":{"message":"\"auto\" isn't available without an account. Pick a free model, or sign in.",
#              "code":"model_not_allowed"}}
```

guest 只能用具体的 preset id；ScoutCode Magpie 因此总是把 `auto` 解析成真实 preset。

## 5. 额度

响应头（每次成功请求都会刷新）：

```
x-scoutcode-free-tier: desktop
x-scoutcode-free-left-minute: 9
x-scoutcode-free-limit-minute: 10
x-scoutcode-free-left-today: 199
x-scoutcode-free-limit-today: 200
x-scoutcode-free-resets: 2026-12-08T00:00:00.000Z
x-scoutcode-cost: 0
```

另有只读探测接口（不计入额度）：

```bash
curl https://scoutcode.dev/v1/free -H 'x-scoutcode-desktop-guest: 1'
# {"tier":"desktop","perMinute":10,"perDay":200,"usedToday":3,"leftMinute":7,"leftToday":197,
#  "resetsAt":"2026-12-08T00:00:00.000Z"}
```

**按 IP 计数**，与账号无关。同一时刻两台机器分别查询：

```
VM  192.x -> {"tier":"desktop","usedToday":3,"leftToday":197}
VPS 192.9.147.193 -> {"usedToday":0,"leftToday":200}
```

这正是 ScoutCode Magpie 做多出口轮换的依据：一个出口 = 一个 IP（或一个账号 key）。

## 6. relay

`src/relay.rs`：

```rust
const RELAYS: &[&str] = &["https://epsilon.scoutcode.dev/relay/v1"];
const SCOUTCODE: &str = "https://scoutcode.dev/v1";
```

站点在 LiteSpeed 共享主机上，并发很低，官方客户端**优先**把聊天流打到 relay，relay 拒绝（`503` + `x-scout-relay-fallback: 1`，或 404/405/502/503/504/520..530，或连不上）时回落到站点本身。

实测 2026-12-07：`epsilon.scoutcode.dev` 返回 `530`（Cloudflare 隧道断开），所以 Magpie 默认先试 relay、失败后 5 分钟内直接走站点，避免每条请求多付一次 RTT。

## 7. 人机验证

`src/api.rs:283`：上游要账号证明是人时返回 `403` + `x-scoutcode-challenge: <url>`，
URL 形如 `https://scoutcode.dev/verify?c=...`。浏览器打开该链接通过验证后，同一 IP 的封禁解除。
ScoutCode Magpie 遇到它会把该出口冷却 15 分钟并换出口，同时在日志里打印验证链接。

## 8. 账号 key（可选，额度更大）

`GET https://scoutcode.dev/api/account/...` 系列接口登录后可签发 `sk-scout-` 开头的 key，
`Authorization: Bearer sk-scout-...`（或 `x-api-key`）。额度 `15/分钟、400/天`，与 IP 无关的账号维度。
不想要账号时完全用 guest 模式即可。

## 9. 请求体差异

上游是统一路由，各 provider 能力不同。Scout 会按目标 provider 改写请求（`developer` → `system`、
tool-call id 重写、丢弃 `logprobs` / `n` / `parallel_tool_calls` / `frequency_penalty` / `presence_penalty` 等）。
ScoutCode Magpie 只做保守裁剪：`n`、`logprobs`、`top_logprobs`、`frequency_penalty`、`presence_penalty` 直接删掉，
其余原样透传。

## 10. 响应里的 `reasoning_content`

`nemotron-*`、`qwen3.8-27b`、`minimax-*` 会返回 `message.reasoning_content`（部分返回 `reasoning`），
这是模型思维链，OpenAI 客户端会忽略；需要展示的话读这个字段即可。
