#!/usr/bin/env node
/**
 * WorkBuddyX — desktop client control CLI.
 *
 * Commands:
 *   install     install a LaunchAgent that keeps the injector running and
 *               exports WORKBUDDY_REMOTE_DEBUGGING_PORT for the client
 *   uninstall   remove the LaunchAgent and stop the daemon
 *   status      report whether the client is reachable and the UI is injected
 *   restart     quit and relaunch WorkBuddy so it picks the env var up
 *   logs        tail the injector log
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(HERE, 'injector.mjs')
const NODE = process.execPath
const LABEL = 'com.workbuddyx.injector'
const PLIST = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
const LOG_DIR = join(homedir(), 'Library', 'Logs', 'WorkBuddyX')
const LOG_FILE = join(LOG_DIR, 'injector.log')
const APP = '/Applications/WorkBuddy.app'

const DEFAULT_PORT = 9223
const port = Number(process.env.WBX_PORT || DEFAULT_PORT)

function say(message = '') {
  process.stdout.write(`${message}\n`)
}

function readPortFromPlist() {
  if (!existsSync(PLIST)) return null
  const match = readFileSync(PLIST, 'utf8').match(/WORKBUDDY_REMOTE_DEBUGGING_PORT\s+(\d+)/)
  return match ? Number(match[1]) : null
}

const activePort = readPortFromPlist() || port

function plistXml() {
  const command = [
    `/bin/launchctl setenv WORKBUDDY_REMOTE_DEBUGGING_PORT ${activePort}`,
    `exec "${NODE}" "${INJECTOR}" ${activePort}`,
  ].join('; ')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${command}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>WBX_PORT</key>
    <string>${activePort}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_FILE}</string>
</dict>
</plist>
`
}

function launchctl(args) {
  const result = spawnSync('launchctl', args, { encoding: 'utf8' })
  return { ok: result.status === 0, stderr: (result.stderr || '').trim() }
}

function isRunning() {
  // The GUI main process runs as `Electron`; its GPU/utility helpers only exist while it is alive.
  const result = spawnSync('pgrep', ['-f', 'WorkBuddy.app/Contents/Frameworks/WorkBuddy Helper'], { encoding: 'utf8' })
  return result.status === 0
}

function serviceState() {
  if (!existsSync(PLIST)) return '未安装'
  const loaded = launchctl(['print', `gui/${process.getuid()}/${LABEL}`]).ok
  return loaded ? '已加载' : '已写入但未加载'
}

async function cdp(path) {
  const response = await fetch(`http://127.0.0.1:${activePort}${path}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(1500),
  })
  if (!response.ok) throw new Error(`http ${response.status}`)
  return response.json()
}

async function probeInjected(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true })
    ws.addEventListener('error', () => reject(new Error('socket error')), { once: true })
  })
  try {
    await opened
  } catch {
    return null
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {}
      resolve(null)
    }, 2000)
    ws.addEventListener('message', event => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      clearTimeout(timer)
      try {
        ws.close()
      } catch {}
      if (message.error || !message.result) return resolve(null)
      resolve(message.result.result?.value ?? null)
    })
    ws.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: {
        expression: `(() => {
          const card = document.querySelector('.wbx-card')
          const value = card && card.querySelector('[data-wbx-value]')
          const total = card && card.querySelector('[data-wbx-total]')
          const glow = document.querySelector('canvas[data-wbx-glow]')
          const gearEl = document.querySelector('.wbx-gear')
          const gearShown = !!gearEl && getComputedStyle(gearEl).display !== 'none'
          return {
            injected: typeof window.__WBX_INSTANCE__ === 'string',
            card: value
              ? value.textContent.trim() + (total && total.textContent.trim() ? ' ' + total.textContent.trim() : '')
              : card ? card.textContent.trim() : null,
            glow: !!glow,
            gear: gearShown,
          }
        })()`,
        returnByValue: true,
      },
    }))
  })
}

const commands = {
  install() {
    mkdirSync(LOG_DIR, { recursive: true })
    mkdirSync(dirname(PLIST), { recursive: true })
    writeFileSync(PLIST, plistXml(), 'utf8')

    launchctl(['bootout', `gui/${process.getuid()}`, PLIST])
    const boot = launchctl(['bootstrap', `gui/${process.getuid()}`, PLIST])
    if (!boot.ok) {
      say(`注册 LaunchAgent 失败：${boot.stderr}`)
      if (/input\/output error|not privileged/i.test(boot.stderr)) {
        say('')
        say('当前进程没有管理系统服务的权限（WorkBuddy 的命令沙箱会拦截 launchctl）。')
        say('改用不会被沙箱约束的安装包：双击')
        say(`  ${join(HERE, 'WorkBuddyX Installer.app')}`)
      }
      process.exit(1)
    }
    launchctl(['enable', `gui/${process.getuid()}/${LABEL}`])
    launchctl(['kickstart', '-k', `gui/${process.getuid()}/${LABEL}`])
    const env = launchctl(['setenv', 'WORKBUDDY_REMOTE_DEBUGGING_PORT', String(activePort)])

    say('已安装。')
    say(`  调试端口  127.0.0.1:${activePort}`)
    say(`  守护进程  ${LABEL}（开机自启）`)
    say(`  日志      ${LOG_FILE}`)
    if (!env.ok) {
      say('')
      say(`注意：环境变量写入被拒绝（${env.stderr}）。`)
      say('这会由 LaunchAgent 在下次登录时重新写入，但这次重启后端口可能仍不生效。')
    }
    say('')
    say('还需要做一件事：重启 WorkBuddy 客户端，让它继承端口环境变量。')
    say(`  双击 → ${join(HERE, '重启 WorkBuddy.app')}`)
    say('  （或手动退出 WorkBuddy 后再打开）')
  },

  uninstall() {
    launchctl(['bootout', `gui/${process.getuid()}`, PLIST])
    if (existsSync(PLIST)) rmSync(PLIST)
    launchctl(['unsetenv', 'WORKBUDDY_REMOTE_DEBUGGING_PORT'])
    say('已卸载，调试端口关闭。重启 WorkBuddy 后生效。')
  },

  async status() {
    say(`Node      ${NODE}`)
    say(`端口      ${activePort}`)
    say(`客户端    ${isRunning() ? '运行中' : '未运行'}`)
    const state = serviceState()
    say(`守护进程  ${state}`)
    if (state === '已写入但未加载') {
      say('          在「终端」里执行 bash client/install.command 完成加载')
    }

    let version
    try {
      version = await cdp('/json/version')
      say(`CDP       ${version.Browser || '可达'}`)
    } catch {
      say('CDP       不可达（客户端未带调试端口启动，或已退出）')
      return
    }

    let targets = []
    try {
      targets = await cdp('/json/list')
    } catch {
      return
    }
    const renderers = targets.filter(t => {
      if (t.type !== 'page') return false
      try {
        return /\/renderer\/index\.html$/.test(new URL(t.url).pathname)
      } catch {
        return false
      }
    })
    say(`渲染窗口  ${renderers.length}`)
    for (const target of renderers) {
      const state = await probeInjected(target)
      if (!state) {
        say('  · 探测超时')
        continue
      }
      const card = state.card ? `余额卡片「${state.card}」` : '无余额卡片'
      say(`  · 注入=${state.injected ? '是' : '否'}  ${card}  浮窗齿轮=${state.gear ? '显示' : '隐藏'}  流光=${state.glow ? '是' : '否'}`)
    }
  },

  restart() {
    if (isRunning()) {
      say('正在退出 WorkBuddy…')
      execFileSync('osascript', ['-e', 'tell application "WorkBuddy" to quit'], { stdio: 'ignore' })
      const deadline = Date.now() + 15000
      while (isRunning() && Date.now() < deadline) {
        execFileSync('sleep', ['0.4'])
      }
      if (isRunning()) {
        say('客户端未退出，请手动退出后重试。')
        process.exit(1)
      }
    }
    launchctl(['setenv', 'WORKBUDDY_REMOTE_DEBUGGING_PORT', String(activePort)])
    execFileSync('open', ['-a', APP])
    say('已重新启动。')
  },

  logs() {
    if (!existsSync(LOG_FILE)) {
      say('暂无日志。')
      return
    }
    const lines = readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-40)
    say(lines.join('\n'))
  },
}

const command = process.argv[2] || 'status'

if (!commands[command]) {
  say('用法: node wbx.mjs <install|uninstall|status|restart|logs>')
  process.exit(1)
}

await commands[command]()
