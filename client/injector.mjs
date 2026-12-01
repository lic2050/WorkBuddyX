#!/usr/bin/env node
/**
 * WorkBuddyX — desktop client injector.
 *
 * WorkBuddy's Electron client ships an official switch for the Chrome DevTools
 * Protocol: `WORKBUDDY_REMOTE_DEBUGGING_PORT=<port>`. When that env var is set,
 * the main process calls `app.commandLine.appendSwitch('remote-debugging-port', …)`.
 *
 * This daemon connects to that port, finds the renderer windows
 * (`file://…/renderer/index.html`), and injects `WorkBuddyX.user.js` into them.
 * Nothing on disk inside WorkBuddy.app is touched, so app updates stay safe.
 *
 * Usage:  node injector.mjs [port]
 * Env:    WBX_PORT (default 9223), WBX_PAYLOAD (path to the payload script)
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

const PORT = Number(process.env.WBX_PORT || process.argv[2] || 9223)
const ORIGIN = `http://127.0.0.1:${PORT}`
const PAYLOAD_FILE = process.env.WBX_PAYLOAD || join(HERE, '..', 'WorkBuddyX.user.js')

/** Only the main renderer shell gets the UI; auxiliary windows stay untouched. */
const RENDERER_PATH = /\/renderer\/index\.html$/
const POLL_MS = 2000

function log(message) {
  process.stderr.write(`[workbuddyx ${new Date().toISOString()}] ${message}\n`)
}

/**
 * Reads the payload script and wraps it in a version guard.
 *
 * The guard is keyed by a content hash rather than a boolean: scripts registered by
 * `Page.addScriptToEvaluateOnNewDocument` survive the DevTools session that added them,
 * so after a daemon restart an older copy is still in the renderer. A boolean would make
 * that stale copy win; a hash lets the newest payload take over.
 *
 * Re-read on every attach so editing the payload + reloading picks the change up.
 */
function buildPayload() {
  const source = readFileSync(PAYLOAD_FILE, 'utf8')
  const body = source.replace(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==\s*/, '')
  const instance = createHash('sha1').update(body).digest('hex').slice(0, 12)
  return `(() => {
  if (window.__WBX_INSTANCE__ === '${instance}') return;
  window.__WBX_INSTANCE__ = '${instance}';
  const __wbxAlive = () => window.__WBX_INSTANCE__ === '${instance}';
  const __wbxBoot = () => {
    if (!__wbxAlive()) return;
    try {
${body}
    } catch (error) {
      console.error('[WorkBuddyX] injection failed', error)
    }
  };
  // addScriptToEvaluateOnNewDocument runs before the document exists, so wait for it.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', __wbxBoot, { once: true });
  } else {
    __wbxBoot();
  }
})()`
}

class CdpSession {
  constructor(target) {
    this.target = target
    this.closed = false
    this.nextId = 1
    this.pending = new Map()
    this.ws = new WebSocket(target.webSocketDebuggerUrl)
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true })
      this.ws.addEventListener('error', () => reject(new Error('websocket error')), { once: true })
    })
    this.ws.addEventListener('message', event => {
      let message
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : '')
      } catch {
        return
      }
      const slot = message.id ? this.pending.get(message.id) : null
      if (!slot) return
      this.pending.delete(message.id)
      if (message.error) slot.reject(new Error(message.error.message))
      else slot.resolve(message.result)
    })
    this.ws.addEventListener('close', () => {
      this.closed = true
      for (const slot of this.pending.values()) slot.reject(new Error('session closed'))
      this.pending.clear()
    })
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('session closed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  close() {
    try {
      this.ws.close()
    } catch {
      /* already gone */
    }
  }
}

async function attach(target) {
  const session = new CdpSession(target)
  try {
    await session.ready
  } catch {
    session.close()
    return null
  }

  const payload = buildPayload()
  try {
    await session.send('Page.enable')
    await session.send('Runtime.enable')
    // Survives reloads and in-app navigation for as long as this session lives.
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source: payload })
    // Cover the window that is already loaded.
    await session.send('Runtime.evaluate', { expression: payload, returnByValue: false })
    log(`injected → ${target.url}`)
  } catch (error) {
    log(`inject failed on ${target.url}: ${error.message}`)
  }
  return session
}

async function listTargets() {
  const response = await fetch(`${ORIGIN}/json/list`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`http ${response.status}`)
  return response.json()
}

const sessions = new Map()
let waiting = false

async function tick() {
  let targets
  try {
    targets = await listTargets()
    waiting = false
  } catch {
    if (!waiting) {
      log(`waiting for WorkBuddy on ${ORIGIN} — launch the client with WORKBUDDY_REMOTE_DEBUGGING_PORT=${PORT}`)
      waiting = true
    }
    for (const session of sessions.values()) session.close()
    sessions.clear()
    return
  }

  for (const [id, session] of sessions) {
    if (session.closed) sessions.delete(id)
  }

  for (const target of targets) {
    if (target.type !== 'page' || !target.webSocketDebuggerUrl) continue
    let pathname
    try {
      pathname = new URL(target.url).pathname
    } catch {
      continue
    }
    if (!RENDERER_PATH.test(pathname)) continue
    const existing = sessions.get(target.id)
    if (existing && !existing.closed) continue
    const session = await attach(target)
    if (session) sessions.set(target.id, session)
  }
}

let timer = null

async function run() {
  await tick()
  timer = setInterval(() => {
    void tick()
  }, POLL_MS)
}

function shutdown(signal) {
  if (timer !== null) clearInterval(timer)
  for (const session of sessions.values()) session.close()
  sessions.clear()
  log(`stopped (${signal})`)
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

if (process.argv.includes('--once')) {
  await tick()
  log(`attached ${sessions.size} window(s)`)
  for (const session of sessions.values()) session.close()
  process.exit(sessions.size > 0 ? 0 : 1)
}

log(`payload: ${PAYLOAD_FILE}`)
log(`target: ${ORIGIN}`)
await run()
