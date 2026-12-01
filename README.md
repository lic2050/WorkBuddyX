# WorkBuddyX

给 **WorkBuddy 桌面客户端**加两件事：

- 侧边栏底部一张 Credits 余额卡片：可用额度、总额、剩余百分比和进度条（悬停时描边与进度条都使用流光同一套渐变色，点卡片打开设置）；
- AI 工作时，输入框外框出现匀速旋转的渐变光环（Canvas，圆角矩形等周长速度算法，固定 22px 圆角）。

只有一个载体：WorkBuddy.app（Electron）。脚本由 `client/injector.mjs` 通过 CDP 注入渲染层。

## 余额从哪里来

脚本**不碰你的登录 token，也不需要另填 API Key**。Electron 渲染层本身不发计费请求（是主进程发的），所以脚本直接走客户端内置的 SDK 桥：

| 账户类型 | 接口 | 字段 |
|---|---|---|
| 个人版 | `POST /billing/meter/get-user-resource-summary` | `data.Packages[].CycleRemainCapacity` / `CycleTotalCapacity` |
| 企业版 | `POST /v2/billing/meter/get-enterprise-user-usage` | `data.limit_num` / `data.used_num` |

调用方式是 `window.wb.http.post('/billing/meter/get-user-resource-summary', {})`，由主进程带鉴权代发，脚本全程不接触凭证。SDK 在壳启动后才创建，脚本会等它最多 6 秒；已有读数时不会因为一次读取失败就把卡片降级。

---

# 桌面客户端

WorkBuddy 客户端是 Electron 应用，没有用户脚本机制，但主进程内置了一个官方开关：

```js
process.env.WORKBUDDY_REMOTE_DEBUGGING_PORT  // → app.commandLine.appendSwitch('remote-debugging-port', …)
```

用上它就能开启本地 CDP 调试端口，再通过 `Page.addScriptToEvaluateOnNewDocument` 把脚本注入渲染进程。**不修改 `app.asar`，不破坏签名**，客户端升级也不受影响。

```
WorkBuddy.app（带 CDP 端口启动）
        │  127.0.0.1:9223
        ▼
client/injector.mjs  ──注入──▶  file://…/renderer/index.html
        ▲                              │
        └──── 每 2 秒发现新窗口 ◀───────┘
```

## 安装

两步，都是双击，不用开终端：

1. **双击 `client/WorkBuddyX Installer.app`** — 注册开机自启的守护进程，并把端口环境变量写进登录会话。
2. **双击 `client/重启 WorkBuddy.app`** — 退出并重新打开客户端，让它继承环境变量。

第 1 步会：

1. 写入 `~/Library/LaunchAgents/com.workbuddyx.injector.plist`，开机自启并常驻；
2. 通过 `launchctl setenv` 把 `WORKBUDDY_REMOTE_DEBUGGING_PORT=9223` 写进登录会话，**之后从 Dock 双击启动的客户端也会自动带调试端口**；
3. 立即拉起守护进程，等客户端出现。

> 为什么需要安装包而不是直接 `node client/wbx.mjs install`：WorkBuddy 的命令沙箱（macOS seatbelt）会拦截 `launchctl`，`bootstrap` 报 `Input/output error`、`setenv` 报 `Not privileged`。通过 LaunchServices 启动的 `.app` 跑在正常用户会话里，不受这层限制。

只有第 2 步会中断当前会话——环境变量只对**新启动**的进程生效，绕不开。

之后每次启动 WorkBuddy 都会自动注入，不用再管。也可在终端里用 `node client/wbx.mjs install` 完成同样的事。

## 命令

| 命令 | 作用 |
|---|---|
| `node client/wbx.mjs install` | 安装开机自启 + 守护进程 |
| `node client/wbx.mjs status` | 检查端口、渲染窗口、注入状态、余额卡片内容 |
| `node client/wbx.mjs restart` | 退出并重启客户端（会打断正在进行的生成） |
| `node client/wbx.mjs logs` | 查看注入日志（`~/Library/Logs/WorkBuddyX/injector.log`） |
| `node client/wbx.mjs uninstall` | 卸载守护进程并关闭调试端口 |

调试时可前台跑：`WBX_PORT=9223 node client/injector.mjs`。

## 验证

已用 Chromium CDP 做过端到端验证：注入后 `window.__WBX_CLIENT__ === true`，侧边栏出现余额卡片（读数为 `1,234 / 2,000` 这类真实 Credits），余额卡片与流光 canvas 均正常创建，识别到 `.send-button--stop` 后流光 opacity 升到 1。

客户端侧已确认开关生效——主进程日志会打印：

```
[WorkBuddy] CDP remote debugging enabled on port 9223 (http://127.0.0.1,http://localhost,…)
```

## 注意

- **调试端口只监听 127.0.0.1**，但本机任何进程理论上都能连上它控制客户端。不用时执行 `uninstall`。
- 客户端由单实例锁保护，装完必须重启一次才会带上端口；`status` 会显示「CDP 不可达」直到你重启。
- 若客户端开启「减少动效」，流光按原项目行为保持静止。

---

# 配置

点侧边栏的余额卡片（或按 `Alt + W`）：

- **账户与余额**：显示当前 Credits 值和读取状态，可手动刷新。
- **余额卡片**：常驻显示（无开关），每 60 秒刷新，窗口重新获得焦点时也刷新。
- **输入框流光**：开关、旋转速度（0.3×–2.5×）、四套配色（星途 / 冰川 / 暮霞 / 赛博）。
- **强制运行（调试）**：让流光一直显示，便于确认挂载位置。
- **更新**：打开设置页时检查 GitHub Release，只提示并打开 Release 页面。

挂载点是自动探测的：侧边栏 `.conversation-sidebar`，输入框首页为 `.cr-input-box__main`、会话内为 `.conversation-input__box`，运行态由 `.send-button--stop` 判断。前端改版导致失效时脚本会自动重试，不需要手动配置。

## 实现的几个取舍

| 方面 | 做法 |
|---|---|
| 余额来源 | 客户端 SDK 桥 `window.wb.http` → WorkBuddy 自身 Credits 计费接口 |
| 设置存储 | localStorage（`workbuddy-x.settings.v2`） |
| 设置入口 | 点余额卡片 / `Alt + W`，`Esc` 关闭；卡片挂不上时左下角出现浮动齿轮兜底 |
| 自动更新 | 只提示新版本并打开 Release 页面 |

## 常见问题

**余额一直显示「读取中…」或「余额读取失败」**

- 客户端可能还没加载账户信息，点设置里的「刷新」或重启客户端；
- SDK 桥（`window.wb`）在壳启动后才创建，脚本最多等 6 秒，之后每次刷新会重试。

**找不到侧边栏 / 输入框**

脚本会在页面加载后自动重试约 30 秒，并对输入框做尺寸校验（避免把光环挂到整页容器上）。切换首页 / 会话内视图时会自动重新挂载。

**流光不转**

确认已启用且系统未开启「减少动效」；勾选「强制运行」验证挂载位置。

## 文件

- `client/injector.mjs` — 注入守护进程（CDP）。
- `client/wbx.mjs` — 安装 / 状态 / 卸载 CLI。
- `client/WorkBuddyX Installer.app` — 双击安装（绕过命令沙箱注册 LaunchAgent）。
- `client/重启 WorkBuddy.app` — 双击重启客户端，让端口生效。
- `client/install.command` — 终端里的等价安装脚本。
- `WorkBuddyX.user.js` — 注入脚本本体（v1.3.0），无外部依赖；文件名沿用旧版，内容只面向桌面客户端。
- `README.md` — 本文档。
