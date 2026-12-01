# WorkBuddyX

给 **WorkBuddy 桌面客户端**（Electron）加两件事：

- **侧边栏 Credits 余额卡片**：可用额度 / 总额 / 剩余百分比 / 进度条，点卡片打开设置；
- **输入框流光**：AI 工作时，输入框外框出现匀速旋转的渐变光环（Canvas 等周长速度算法，22px 圆角）。

通过官方 CDP 调试端口注入渲染层，**不改 `app.asar`、不破坏签名**，客户端升级不受影响。

## 安装

两步，双击即可：

1. `client/WorkBuddyX Installer.app` — 注册开机自启守护进程，并把 `WORKBUDDY_REMOTE_DEBUGGING_PORT=9223` 写进登录会话；
2. `client/重启 WorkBuddy.app` — 重启客户端，让它继承环境变量（环境变量只对新进程生效，这一步绕不开）。

装完每次启动都会自动注入。

> 必须用 `.app` 而不是终端命令：WorkBuddy 的命令沙箱会拦截 `launchctl`（`bootstrap` 报 `Input/output error`、`setenv` 报 `Not privileged`）。通过 LaunchServices 启动的 `.app` 不受此限制。

## 命令

| 命令 | 作用 |
|---|---|
| `node client/wbx.mjs install` | 安装开机自启 + 守护进程 |
| `node client/wbx.mjs status` | 端口 / 渲染窗口 / 注入状态 / 卡片读数 |
| `node client/wbx.mjs restart` | 重启客户端（会打断正在进行的生成） |
| `node client/wbx.mjs logs` | 注入日志（`~/Library/Logs/WorkBuddyX/injector.log`） |
| `node client/wbx.mjs uninstall` | 卸载守护进程并关闭调试端口 |

## 余额从哪里来

**不碰登录 token，不需要填 API Key。** 渲染层不发计费请求（主进程发的），所以脚本走客户端内置 SDK 桥：

```
window.wb.http.post('/billing/meter/get-user-resource-summary', {})
      ↓ 主进程带鉴权代发
data.Packages[].CycleRemainCapacity / CycleTotalCapacity
```

SDK 最多等 6 秒，读不到时保留上一次读数、60 秒后重试，卡片不会掉进度条。

## 配置

点余额卡片（或 `Alt + W`，`Esc` 关闭）：

- **账户与余额**：当前 Credits 值与读取状态，可手动刷新；
- **输入框流光**：开关、速度 0.3×–2.5×、四套配色（星途 / 冰川 / 暮霞 / 赛博）、强制运行（调试）；
- **更新**：打开设置页时检查 GitHub Release。

挂载点自动探测（侧边栏 `.conversation-sidebar`，输入框 `.cr-input-box__main` / `.conversation-input__box`，运行态 `.send-button--stop`），前端改版后自动重试。

## 注意

- 调试端口只监听 `127.0.0.1`，但本机进程都能连上它；不用时执行 `uninstall`。
- 装完不重启客户端，`status` 会一直显示「CDP 不可达」。
- 余额读不出来先点「刷新」或重启客户端；流光不转先确认没开系统「减少动效」。

## 文件

| 文件 | 说明 |
|---|---|
| `WorkBuddyX.user.js` | 注入脚本本体（v1.3.0），无外部依赖，只面向桌面客户端 |
| `client/injector.mjs` | CDP 注入守护进程（每 2 秒发现新窗口） |
| `client/wbx.mjs` | 安装 / 状态 / 日志 / 卸载 CLI |
| `client/*.app` | 双击安装与重启的引导包 |
