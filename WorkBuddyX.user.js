// ==UserScript==
// @name         WorkBuddyX — Balance & Composer Glow
// @namespace    https://github.com/lic2050/WorkBuddyX
// @version      1.2.1
// @description  WorkBuddy 侧边栏 Credits 余额卡片 + AI 工作时输入框流光。
// @author       lic2050
// @match        *://www.workbuddy.cn/*
// @match        *://staging.workbuddy.cn/*
// @match        *://open.workbuddy.cn/*
// @match        *://workbuddy.cn/*
// @match        *://localhost/*
// @match        *://127.0.0.1/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * WorkBuddyX — Credits balance card and composer glow for WorkBuddy.
 *
 *   - Balance is read from WorkBuddy's own Credits endpoints
 *     (POST /billing/meter/get-user-resource-summary for personal accounts,
 *      POST /v2/billing/meter/get-enterprise-user-usage for enterprise accounts).
 *   - Reuses the page's own authenticated requests by observing fetch/XHR, so no token handling.
 *   - UI mounts by probing DOM candidates.
 *   - The composer glow uses an equal-perimeter-speed canvas animation.
 */
(function () {
  'use strict'

  // Supplied by the desktop-client injector. A newer build replaces the token, which
  // lets the stale copy's timers go dormant instead of fighting over the same nodes.
  // Undefined in Tampermonkey, where only one copy ever runs.
  const alive = typeof __wbxAlive === 'function' ? __wbxAlive : () => true

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------

  const STORE_KEY = 'workbuddy-x.settings.v2'
  const PERSONAL_BILLING = '/billing/meter/get-user-resource-summary'
  const ENTERPRISE_BILLING = '/v2/billing/meter/get-enterprise-user-usage'
  const RELEASES_API = 'https://api.github.com/repos/lic2050/WorkBuddyX/releases/latest'
  const UPDATE_TTL_MS = 10 * 60 * 1000
  const DEFAULT_REFRESH_MS = 60 * 1000
  const GLOW_BLEED = 20
  // Fixed corner radius for the glow ring (the composer's own rounded corners are much
  // larger; a tighter ring reads better against them).
  const GLOW_CORNER_RADIUS = 22
  const VERSION = '1.2.9'

  const PALETTES = [
    { id: 'stellar', label: '星途', colors: ['#3b82f6', '#06b6d4', '#10b981', '#f59e0b', '#ec4899'] },
    { id: 'glacier', label: '冰川', colors: ['#38bdf8', '#0ea5e9', '#67e8f9', '#818cf8'] },
    { id: 'sunset', label: '暮霞', colors: ['#fb923c', '#f43f5e', '#d946ef', '#8b5cf6'] },
    { id: 'cyber', label: '赛博', colors: ['#00f5d4', '#00bbf9', '#9b5de5', '#f15bb5'] },
  ]

  // Selectors verified against WorkBuddy Web's shipped frontend bundles (v1, 2026-12).
  const DEFAULT_SETTINGS = {
    glow: true,
    speed: 1,
    palette: 'stellar',
    refreshMs: DEFAULT_REFRESH_MS,
    checkUpdates: true,
    creditsSelector: '',
    sidebarSelector: '',
    composerSelector: '',
    sendSelector: '',
    forceRunning: false,
  }

  const SIDEBAR_CANDIDATES = [
    '.conversation-sidebar',
    '.cb-sidebar-nav',
    'aside',
    '[class*="sidebar"]',
    '[class*="side-bar"]',
    '[data-testid*="sidebar"]',
    '[id*="sidebar"]',
    'nav[aria-label]',
  ]

  const COMPOSER_CANDIDATES = [
    '.conversation-input__box',
    '.cr-input-box__main',
    '.conversation-input-area',
    '.wb-home-composer',
    '[data-conversation-input-id]',
    'textarea',
    '[contenteditable="true"]',
    '[role="textbox"]',
  ]

  const RUNNING_WORDS = ['停止', '取消生成', '生成中', '思考中', '正在', 'stop', 'cancel', 'generating', 'thinking', 'streaming']
  const RUNNING_SELECTOR = '.send-button--stop, .send-button--sending, .conversation-input__stop-button'

  // ---------------------------------------------------------------------------
  // Storage (works in Tampermonkey and in plain userscript environments)
  // ---------------------------------------------------------------------------

  const hasGM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function'

  function storeGet(key, fallback) {
    try {
      if (hasGM) {
        const value = GM_getValue(key, undefined)
        if (value !== undefined) return value
      }
      const raw = localStorage.getItem(key)
      return raw === null ? fallback : JSON.parse(raw)
    } catch {
      return fallback
    }
  }

  function storeSet(key, value) {
    try {
      if (hasGM) GM_setValue(key, value)
      localStorage.setItem(key, JSON.stringify(value))
    } catch {}
  }

  // Earlier builds shipped these as DEFAULT_SETTINGS, so they ended up in localStorage
  // looking exactly like a user override — and then pinned detection to a stale node.
  const LEGACY_SELECTOR_DEFAULTS = [
    '.conversation-sidebar, .cb-sidebar-nav',
    '.conversation-input__box, [data-conversation-input-id]',
    '.send-button--stop, .send-button--sending',
  ]

  function selector(value) {
    const text = typeof value === 'string' ? value.trim() : ''
    return LEGACY_SELECTOR_DEFAULTS.includes(text) ? '' : text
  }

  function normalize(raw) {
    const source = raw !== null && typeof raw === 'object' ? raw : {}
    const speed = Number(source.speed)
    const refresh = Number(source.refreshMs)
    return {
      glow: typeof source.glow === 'boolean' ? source.glow : DEFAULT_SETTINGS.glow,
      speed: Number.isFinite(speed) ? Math.min(2.5, Math.max(0.3, Math.round(speed * 10) / 10)) : 1,
      palette: PALETTES.some(p => p.id === source.palette) ? source.palette : 'stellar',
      refreshMs: Number.isFinite(refresh) && refresh >= 15_000 ? refresh : DEFAULT_REFRESH_MS,
      checkUpdates: typeof source.checkUpdates === 'boolean' ? source.checkUpdates : true,
      creditsSelector: selector(source.creditsSelector),
      sidebarSelector: selector(source.sidebarSelector),
      composerSelector: selector(source.composerSelector),
      sendSelector: selector(source.sendSelector),
      forceRunning: typeof source.forceRunning === 'boolean' ? source.forceRunning : false,
    }
  }

  let settings = normalize(storeGet(STORE_KEY, DEFAULT_SETTINGS))
  const subscribers = new Set()
  const notify = () => { for (const listener of [...subscribers]) listener(settings) }

  // The card's hover ring and its progress bar reuse the composer glow's palette, so the
  // three surfaces all read as one gradient system instead of three unrelated accents.
  // Written on every mount: the app also owns <html style> and can drop our properties.
  function syncPaletteVars() {
    const palette = PALETTES.find(p => p.id === settings.palette) || PALETTES[0]
    const stops = palette.colors.join(', ')
    const root = document.documentElement.style
    root.setProperty('--wbx-grad-ring', `linear-gradient(135deg, ${stops})`)
    root.setProperty('--wbx-grad-bar', `linear-gradient(90deg, ${stops})`)
  }

  function updateSettings(patch) {
    settings = normalize({ ...settings, ...patch })
    storeSet(STORE_KEY, settings)
    syncPaletteVars()
    notify()
  }

  // ---------------------------------------------------------------------------
  // Tiny DOM helpers
  // ---------------------------------------------------------------------------

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === null || value === undefined || value === false) continue
      if (key === 'class') node.className = value
      else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value)
      else if (key === 'text') node.textContent = String(value)
      else if (key === 'dataset') Object.assign(node.dataset, value)
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value)
      } else node.setAttribute(key, value === true ? '' : String(value))
    }
    for (const child of children.flat(2)) {
      if (child === null || child === undefined || child === false) continue
      node.append(child.nodeType ? child : document.createTextNode(String(child)))
    }
    return node
  }

  const SVG_NS = 'http://www.w3.org/2000/svg'
  const GEAR_PATH = 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'

  /** Stroke-based icon, inherits color from the parent. */
  function icon(paths, size = 14) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('width', String(size))
    svg.setAttribute('height', String(size))
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '2')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path')
      path.setAttribute('d', d)
      svg.append(path)
    }
    return svg
  }

  const STYLE_ID = 'workbuddy-x-style'
  function injectStyles() {
    // Re-injection into a page that is already loaded keeps the previous <style> around,
    // and its rules would keep winning the cascade. Key the sheet to the build version.
    const existing = document.getElementById(STYLE_ID)
    if (existing && existing.dataset.wbxVersion === VERSION) return
    if (existing) existing.remove()
    const css = `
:root {
  --wbx-text: var(--dsw-alias-label-primary, var(--text-primary, #1f2328));
  --wbx-text-2: var(--dsw-alias-label-secondary, var(--text-secondary, #59636e));
  --wbx-text-3: var(--dsw-alias-label-tertiary, var(--text-tertiary, #818b98));
  --wbx-bg: var(--dsw-alias-bg-layer-1, var(--bg-primary, #ffffff));
  --wbx-border: var(--dsw-alias-border-l2, var(--border-color, #d8dee4));
  --wbx-accent: var(--dsw-alias-state-business-primary, var(--accent-color, #2563eb));
  --wbx-hover: var(--dsw-alias-interactive-bg-hover, var(--hover-bg, rgba(127,127,127,.1)));
  --wbx-card: var(--dsw-alias-bg-layer-1, var(--bg-primary, #ffffff));
  --wbx-accent-2: #7c3aed;
  --wbx-track: rgba(120,128,140,.18);
  --wbx-warn: #d97706;
}
:root[data-theme="dark"] {
  --wbx-text: var(--dsw-alias-label-primary, var(--text-primary, #e6edf3));
  --wbx-text-2: var(--dsw-alias-label-secondary, var(--text-secondary, #9198a1));
  --wbx-text-3: var(--dsw-alias-label-tertiary, var(--text-tertiary, #6e7681));
  --wbx-bg: var(--dsw-alias-bg-layer-1, var(--bg-primary, #0d1117));
  --wbx-border: var(--dsw-alias-border-l2, var(--border-color, #30363d));
  --wbx-accent: var(--dsw-alias-state-business-primary, var(--accent-color, #4493f8));
  --wbx-card: var(--dsw-alias-bg-layer-2, var(--bg-secondary, #171a1f));
  --wbx-accent-2: #a78bfa;
  --wbx-track: rgba(255,255,255,.14);
  --wbx-warn: #f59e0b;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --wbx-text: var(--dsw-alias-label-primary, var(--text-primary, #e6edf3));
    --wbx-text-2: var(--dsw-alias-label-secondary, var(--text-secondary, #9198a1));
    --wbx-text-3: var(--dsw-alias-label-tertiary, var(--text-tertiary, #6e7681));
    --wbx-bg: var(--dsw-alias-bg-layer-1, var(--bg-primary, #0d1117));
    --wbx-border: var(--dsw-alias-border-l2, var(--border-color, #30363d));
    --wbx-accent: var(--dsw-alias-state-business-primary, var(--accent-color, #4493f8));
    --wbx-card: var(--dsw-alias-bg-layer-2, var(--bg-secondary, #171a1f));
    --wbx-accent-2: #a78bfa;
    --wbx-track: rgba(255,255,255,.14);
    --wbx-warn: #f59e0b;
  }
}
.wbx-card { position:relative; display:flex; flex-direction:column; gap:5px; box-sizing:border-box; width:calc(100% - 16px); min-width:0; margin:4px 8px 8px; padding:9px 11px 10px; border:0.5px solid var(--wbx-border); border-radius:10px; background:var(--wbx-card); color:var(--wbx-text); cursor:pointer; box-shadow:0 1px 2px rgba(0,0,0,.04); transition:border-color 140ms ease, box-shadow 140ms ease; }
/* Hover ring uses the composer glow's palette, so the card, the bar and the input
   ring all read as one gradient system. Painted as a masked ::before because
   border-image ignores border-radius. */
.wbx-card::before { content:''; position:absolute; inset:0; box-sizing:border-box; padding:1px; border-radius:inherit; background:var(--wbx-grad-ring, linear-gradient(135deg, var(--wbx-accent), var(--wbx-accent-2))); -webkit-mask:linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite:xor; mask:linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); mask-composite:exclude; opacity:0; transition:opacity 160ms ease; pointer-events:none; }
.wbx-card:hover::before { opacity:1; }
.wbx-card:hover { border-color:transparent; box-shadow:0 2px 10px rgba(0,0,0,.07); }
.wbx-card:focus-visible { outline:2px solid var(--wbx-accent); outline-offset:1px; }
.wbx-card-head { display:flex; align-items:center; gap:6px; min-width:0; }
.wbx-card-label { flex:none; color:var(--wbx-text-2); font-size:11px; line-height:14px; }
.wbx-card-meta { flex:1; min-width:0; overflow:hidden; color:var(--wbx-text-3); font-size:11px; line-height:14px; text-align:right; text-overflow:ellipsis; white-space:nowrap; font-variant-numeric:tabular-nums; }
.wbx-card-main { display:flex; align-items:baseline; gap:5px; min-width:0; }
.wbx-card-value { min-width:0; overflow:hidden; font-size:17px; font-weight:600; line-height:22px; letter-spacing:-.01em; text-overflow:ellipsis; white-space:nowrap; font-variant-numeric:tabular-nums; }
.wbx-card-total { flex:none; color:var(--wbx-text-3); font-size:11px; line-height:16px; font-variant-numeric:tabular-nums; }
.wbx-card-bar { height:3px; overflow:hidden; border-radius:2px; background:var(--wbx-track); }
.wbx-card-bar > i { display:block; width:0; height:100%; border-radius:2px; background:var(--wbx-grad-bar, linear-gradient(90deg, var(--wbx-accent), var(--wbx-accent-2))); transition:width 320ms ease; }
.wbx-card[data-low="true"] .wbx-card-bar > i { background:linear-gradient(90deg, var(--wbx-warn), #f97316); }
.wbx-card[data-unavailable="true"] .wbx-card-value { color:var(--wbx-text-3); font-weight:500; }
.wbx-card[data-unavailable="true"] .wbx-card-bar { display:none; }
.wbx-card[data-plain="true"] { gap:0; }
.wbx-card[data-plain="true"] .wbx-card-bar { display:none; }
.wbx-rail { display:block; box-sizing:border-box; width:38px; margin:8px auto 0; padding:3px 2px; overflow:hidden; border-radius:7px; color:var(--wbx-text-2); font-size:11px; line-height:15px; text-align:center; text-overflow:ellipsis; white-space:nowrap; font-variant-numeric:tabular-nums; cursor:pointer; }
.wbx-rail:hover { background:var(--wbx-hover); color:var(--wbx-text); }
.wbx-gear { position:fixed; left:10px; bottom:10px; z-index:2147483000; display:flex; align-items:center; justify-content:center; width:28px; height:28px; padding:0; border:0.5px solid var(--wbx-border); border-radius:8px; background:var(--wbx-bg); color:var(--wbx-text-2); box-shadow:0 2px 8px rgba(0,0,0,.12); cursor:pointer; }
.wbx-gear:hover { color:var(--wbx-text); background:var(--wbx-hover); }
.wbx-backdrop { position:fixed; inset:0; z-index:2147483001; display:flex; align-items:center; justify-content:center; box-sizing:border-box; padding:20px; background:rgba(0,0,0,.36); }
.wbx-panel { box-sizing:border-box; width:min(560px,100%); max-height:80vh; overflow:auto; padding:18px 20px; border:0.5px solid var(--wbx-border); border-radius:12px; background:var(--wbx-bg); color:var(--wbx-text); box-shadow:0 12px 40px rgba(0,0,0,.24); font-size:13px; line-height:20px; }
.wbx-panel-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin:0 0 12px; }
.wbx-panel-head h2 { margin:0; font-size:16px; line-height:22px; }
.wbx-panel .wbx-intro { margin:2px 0 0; color:var(--wbx-text-3); font-size:12px; }
.wbx-close { flex:none; display:flex; align-items:center; justify-content:center; width:26px; height:26px; padding:0; border:0; border-radius:7px; background:transparent; color:var(--wbx-text-3); cursor:pointer; }
.wbx-close:hover { color:var(--wbx-text); background:var(--wbx-hover); }
.wbx-group { margin-bottom:12px; padding:12px 14px; border:0.5px solid var(--wbx-border); border-radius:10px; }
.wbx-group h3 { margin:0 0 6px; font-size:13px; }
.wbx-row { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:7px 0; }
.wbx-row + .wbx-row { border-top:0.5px solid var(--wbx-border); }
.wbx-copy { display:flex; flex-direction:column; min-width:0; }
.wbx-desc { color:var(--wbx-text-3); font-size:11px; line-height:16px; }
.wbx-switch { position:relative; flex:none; width:36px; height:20px; padding:0; border:0; border-radius:10px; background:var(--wbx-border); cursor:pointer; transition:background-color 120ms ease; }
.wbx-switch[aria-checked="true"] { background:var(--wbx-accent); }
.wbx-switch::after { content:''; position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%; background:var(--wbx-bg); transition:transform 120ms ease; }
.wbx-switch[aria-checked="true"]::after { transform:translateX(16px); }
.wbx-range { width:130px; accent-color:var(--wbx-accent); }
.wbx-palettes { display:flex; flex-wrap:wrap; gap:6px; justify-content:flex-end; }
.wbx-palette { display:inline-flex; align-items:center; gap:6px; height:28px; padding:0 10px; border:0.5px solid var(--wbx-border); border-radius:999px; background:transparent; color:var(--wbx-text-2); font:inherit; font-size:12px; cursor:pointer; }
.wbx-palette[aria-pressed="true"] { border-color:var(--wbx-accent); background:var(--wbx-hover); color:var(--wbx-text); }
.wbx-palette:disabled { opacity:.5; cursor:default; }
.wbx-dot { flex:none; width:12px; height:12px; border-radius:50%; }
.wbx-btn { flex:none; height:28px; padding:0 12px; border:0.5px solid var(--wbx-border); border-radius:999px; background:transparent; color:var(--wbx-text); font:inherit; font-size:12px; cursor:pointer; }
.wbx-btn:hover { background:var(--wbx-hover); }
.wbx-toast { position:fixed; right:16px; bottom:16px; z-index:2147483002; max-width:320px; padding:8px 12px; border-radius:8px; background:var(--wbx-bg); color:var(--wbx-text); border:0.5px solid var(--wbx-border); box-shadow:0 4px 16px rgba(0,0,0,.16); font-size:12px; }
    `
    document.head.append(el('style', { id: STYLE_ID, 'data-wbx-version': VERSION, text: css }))
  }

  function toast(message) {
    document.querySelector('.wbx-toast')?.remove()
    const node = el('div', { class: 'wbx-toast', role: 'status', text: message })
    document.body.append(node)
    setTimeout(() => { node.remove() }, 3200)
  }

  // ---------------------------------------------------------------------------
  // Network
  // ---------------------------------------------------------------------------

  function httpGet(url, headers) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          headers,
          timeout: 15_000,
          onload: response => resolve({ status: response.status, text: response.responseText }),
          onerror: () => reject(new Error('network')),
          ontimeout: () => reject(new Error('timeout')),
        })
        return
      }
      fetch(url, { headers, cache: 'no-store' })
        .then(async response => resolve({ status: response.status, text: await response.text() }))
        .catch(reject)
    })
  }

  // ---------------------------------------------------------------------------
  // WorkBuddy Credits — read from the page's own authenticated billing requests
  // ---------------------------------------------------------------------------

  const BILLING_PATHS = [PERSONAL_BILLING, ENTERPRISE_BILLING]
  let lastBillingRequest = null

  function isBillingUrl(value) {
    try {
      const path = new URL(String(value), location.href).pathname
      return BILLING_PATHS.some(candidate => path.endsWith(candidate))
    } catch { return false }
  }

  /** Parse both WorkBuddy billing response shapes into { left, total, unlimited, plan }. */
  function parseBilling(text) {
    let payload
    try { payload = JSON.parse(text) } catch { return null }
    if (payload?.code !== undefined && payload.code !== 0) return null
    const data = payload?.data ?? payload
    if (typeof data?.limit_num === 'number') {
      const unlimited = data.limit_num === -1
      return {
        plan: 'enterprise',
        left: unlimited ? -1 : Math.max(0, data.limit_num - (Number(data.used_num) || 0)),
        total: unlimited ? -1 : data.limit_num,
        unlimited,
      }
    }
    const packages = data?.Packages ?? data?.packages
    if (!Array.isArray(packages)) return null
    let left = 0
    let total = 0
    for (const item of packages) {
      const remain = Number(item?.CycleRemainCapacity ?? item?.cycleRemainCapacity)
      const cycle = Number(item?.CycleTotalCapacity ?? item?.cycleTotalCapacity)
      if (Number.isFinite(remain) && remain > 0) left += remain
      if (Number.isFinite(cycle) && cycle > 0) total += cycle
    }
    if (left === 0 && total === 0) return null
    return { plan: 'personal', left, total, unlimited: false }
  }

  /** Observe the page's own fetch/XHR so we inherit WorkBuddy's auth without touching tokens. */
  function observeBilling() {
    const nativeFetch = window.fetch
    if (typeof nativeFetch === 'function') {
      window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || ''
        const match = isBillingUrl(url)
        if (match && init) {
          try {
            lastBillingRequest = {
              url: String(url),
              method: init.method || 'POST',
              body: init.body,
              headers: { ...(init.headers || {}) },
            }
          } catch {}
        }
        return nativeFetch.apply(this, arguments).then(response => {
          if (match) {
            try {
              response.clone().text().then(text => {
                const parsed = parseBilling(text)
                if (parsed) setBalance(parsed, '网络')
              }).catch(() => {})
            } catch {}
          }
          return response
        })
      }
    }

    const proto = XMLHttpRequest.prototype
    const nativeOpen = proto.open
    const nativeSend = proto.send
    const nativeSetHeader = proto.setRequestHeader
    proto.open = function (method, url) {
      this.__wbxUrl = String(url)
      this.__wbxMethod = method
      this.__wbxHeaders = {}
      return nativeOpen.apply(this, arguments)
    }
    proto.setRequestHeader = function (name, value) {
      if (this.__wbxHeaders) this.__wbxHeaders[name] = value
      return nativeSetHeader.apply(this, arguments)
    }
    proto.send = function (body) {
      if (isBillingUrl(this.__wbxUrl)) {
        lastBillingRequest = {
          url: this.__wbxUrl,
          method: this.__wbxMethod || 'POST',
          body: body || '{}',
          headers: { ...(this.__wbxHeaders || {}) },
        }
        this.addEventListener('load', () => {
          const parsed = parseBilling(this.responseText || '')
          if (parsed) setBalance(parsed, '网络')
        })
      }
      return nativeSend.apply(this, arguments)
    }
  }

  /** Fallback: scrape the Credits figure WorkBuddy already renders in its account menu. */
  function readCreditsFromDom() {
    const custom = settings.creditsSelector.trim()
    const css = custom
      ? [custom]
      : ['[class*="credit" i]', '[class*="credits" i]', '[data-testid*="credit" i]', '[aria-label*="credit" i]']
    for (const selector of css) {
      let nodes = []
      try { nodes = [...document.querySelectorAll(selector)] } catch { continue }
      for (const node of nodes) {
        if (node.closest('.wbx-card, .wbx-rail, .wbx-panel, .wbx-toast')) continue
        const text = ((node.getAttribute('aria-label') || '') + ' ' + (node.textContent || '')).slice(0, 200)
        const match = text.match(/([\d,]+(?:\.\d+)?)\s*(?:Credits|credits|积分)/i)
          || text.match(/(?:Credits|积分)\s*[:：]?\s*([\d,]+(?:\.\d+)?)/i)
        if (!match) continue
        const value = Number(match[1].replace(/,/g, ''))
        if (!Number.isFinite(value)) continue
        return { plan: 'page', left: value, total: -1, unlimited: false }
      }
    }
    return null
  }

  let balanceState = { phase: 'idle', left: 0, total: -1, unlimited: false, source: null }
  let balanceTimer = null
  const cardNodes = new Set()

  function setBalance(value, source) {
    balanceState = { phase: 'ready', ...value, source }
    paintCards()
  }

  function paintCards() {
    const ready = balanceState.phase === 'ready'
    const left = Math.max(0, Number(balanceState.left) || 0)
    const total = Number(balanceState.total)
    const unlimited = balanceState.unlimited === true
    const hasTotal = ready && !unlimited && total > 0
    const ratio = hasTotal ? Math.min(1, left / total) : -1

    const valueText = !ready
      ? balanceState.phase === 'loading' ? '读取中…' : '余额不可用'
      : unlimited ? '∞' : left.toLocaleString('en-US', { maximumFractionDigits: 2 })
    const totalText = hasTotal ? `/ ${total.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : ''
    const metaText = !ready ? ''
      : unlimited ? '不限量'
        : ratio >= 0 ? `剩余 ${(ratio * 100).toLocaleString('en-US', { maximumFractionDigits: 1 })}%` : ''
    const compactValue = ready
      ? unlimited ? '∞' : new Intl.NumberFormat('en-US', {
        notation: 'compact', maximumFractionDigits: 1,
      }).format(left)
      : '—'
    const full = !ready
      ? balanceState.phase === 'loading' ? '读取中…' : '余额不可用'
      : unlimited
        ? 'Credits 不限量'
        : `${left.toLocaleString('en-US')}${hasTotal ? ` / ${total.toLocaleString('en-US')}` : ''} Credits`
    const title = ready
      ? `WorkBuddy 余额：${full}${balanceState.source ? ` · 来源：${balanceState.source}` : ''}`
      : full
    for (const node of cardNodes) {
      const rail = node.dataset.wbxRail === 'true'
      const value = node.querySelector('[data-wbx-value]') || node
      value.textContent = rail ? compactValue : valueText
      const totalNode = node.querySelector('[data-wbx-total]')
      if (totalNode) totalNode.textContent = totalText
      const metaNode = node.querySelector('[data-wbx-meta]')
      if (metaNode) metaNode.textContent = metaText
      const bar = node.querySelector('[data-wbx-bar]')
      if (bar) bar.style.width = ratio >= 0 ? `${(ratio * 100).toFixed(2)}%` : '0%'
      node.dataset.unavailable = String(!ready)
      node.dataset.plain = String(ready && ratio < 0)
      node.dataset.low = String(ratio >= 0 && ratio < 0.2)
      node.title = title
      node.setAttribute('aria-label', title)
    }
  }

  /**
   * Desktop client path.
   *
   * The Electron renderer never issues the billing HTTP call itself — the main process
   * does — so the fetch hook below has nothing to observe. `window.wb.http` is the SDK
   * bridge that proxies those authenticated requests, so call it directly.
   */
  /**
   * The desktop client's SDK (`window.wb`) is created after the shell boots, so wait
   * for it instead of giving up on the first tick.
   */
  // The SDK bridge only exists inside the Electron shell; in a plain browser there is
  // nothing to wait for, so don't sit on a 20 s timer before trying the web path.
  const IS_DESKTOP = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent)
  let sdkWait = null
  function whenSdkReady(timeoutMs = IS_DESKTOP ? 6000 : 0) {
    const ready = () => window.wb && window.wb.http && typeof window.wb.http.post === 'function'
    if (ready()) return Promise.resolve(window.wb)
    if (timeoutMs <= 0) return Promise.resolve(null)
    if (sdkWait === null) {
      sdkWait = new Promise(resolve => {
        const deadline = Date.now() + timeoutMs
        const timer = setInterval(() => {
          if (ready()) { clearInterval(timer); resolve(window.wb) }
          else if (Date.now() > deadline) {
            clearInterval(timer)
            sdkWait = null // retry on the next refresh instead of caching the miss
            resolve(null)
          }
        }, 300)
      })
    }
    return sdkWait
  }

  /** Rejects after `ms` so a hung bridge/bridge call can't stall the whole refresh. */
  function withTimeout(promise, ms) {
    let timer = 0
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
    })
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
  }

  const SDK_CALL_TIMEOUT = 5000

  async function readCreditsViaSdk() {
    const sdk = await whenSdkReady()
    if (!sdk) return null
    try {
      const summary = await withTimeout(
        sdk.http.post('/billing/meter/get-user-resource-summary', {}), SDK_CALL_TIMEOUT)
      const parsed = parseBilling(JSON.stringify(summary))
      if (parsed !== null) return { ...parsed, viaSdk: true }
    } catch {}
    return null
  }

  let refreshInFlight = null
  function refreshBalance() {
    if (refreshInFlight !== null) return refreshInFlight
    refreshInFlight = doRefreshBalance().finally(() => { refreshInFlight = null })
    return refreshInFlight
  }

  async function doRefreshBalance() {
    // Show a loading state while probing, but don't flash it on periodic refreshes
    // where a value is already on screen.
    if (balanceState.phase !== 'ready') {
      balanceState = { phase: 'loading', left: 0, total: -1, unlimited: false, source: null }
      paintCards()
    }
    const viaSdk = await readCreditsViaSdk()
    if (viaSdk) { setBalance(viaSdk, '客户端'); return }
    // Web path: WorkBuddy's own endpoint; fall back to the figure it renders in the account menu.
    if (lastBillingRequest !== null) {
      try {
        const response = await fetch(lastBillingRequest.url, {
          method: lastBillingRequest.method,
          headers: { 'content-type': 'application/json', ...lastBillingRequest.headers },
          body: lastBillingRequest.body || '{}',
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        })
        const parsed = parseBilling(await response.text())
        if (parsed !== null) { setBalance(parsed, '网络'); return }
      } catch {}
    }
    // The DOM guess has no total, so it would strip the progress bar off a card that is
    // already showing a proper reading. Keep the good value and let the next tick retry.
    const fromDom = readCreditsFromDom()
    const hasFullReading = balanceState.phase === 'ready' && balanceState.total > 0
    if (fromDom && !hasFullReading) { setBalance(fromDom, '页面'); return }
    if (hasFullReading) return
    balanceState = {
      phase: lastBillingRequest === null ? 'loading' : 'error',
      left: 0, total: -1, unlimited: false, source: null,
    }
    paintCards()
  }

  function restartBalanceTimer() {
    if (balanceTimer !== null) clearInterval(balanceTimer)
    balanceTimer = null
    void refreshBalance()
    balanceTimer = setInterval(() => { if (alive()) void refreshBalance() }, settings.refreshMs)
  }

  // ---------------------------------------------------------------------------
  // DOM mount helpers
  // ---------------------------------------------------------------------------

  function firstMatch(cssList, root) {
    for (const css of cssList) {
      const trimmed = css.trim()
      if (trimmed === '') continue
      try {
        const found = root.querySelector(trimmed)
        if (found) return found
      } catch {}
    }
    return null
  }

  function findSidebar() {
    if (settings.sidebarSelector.trim() !== '') {
      const custom = firstMatch([settings.sidebarSelector], document)
      if (custom) return custom
    }
    const candidates = SIDEBAR_CANDIDATES.map(css => {
      const nodes = [...document.querySelectorAll(css)]
      return nodes.sort((a, b) => {
        const aw = a.getBoundingClientRect().width
        const bw = b.getBoundingClientRect().width
        // A rail is narrow and tall; prefer the leftmost tall container.
        const score = node => {
          const rect = node.getBoundingClientRect()
          return rect.height > 300 && rect.width < 420 ? rect.left : Number.MAX_SAFE_INTEGER
        }
        return score(a) - score(b) || bw - aw
      })
    })
    for (const group of candidates) {
      if (group.length > 0) return group[0]
    }
    return null
  }

  function insertBalanceCard() {
    for (const node of cardNodes) node.remove()
    cardNodes.clear()
    // No card on screen means no visible settings entry, so re-show the fallback gear here;
    // it is hidden again once the card mounts successfully.
    syncGear()
    const sidebar = findSidebar()
    if (!sidebar) return false
    const rect = sidebar.getBoundingClientRect()
    const rail = rect.width > 0 && rect.width < 90
    const openCard = () => { openSettings() }
    const onKey = event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        openSettings()
      }
    }
    let card
    if (rail) {
      card = el('span', {
        class: 'wbx-rail',
        dataset: { wbxRail: 'true', wbxCard: 'true' },
        title: '余额', role: 'button', tabindex: '0',
        onclick: openCard, onkeydown: onKey,
      }, el('span', { dataset: { wbxValue: 'true' } }, '—'))
    } else {
      card = el('div', {
        class: 'wbx-card',
        dataset: { wbxRail: 'false', wbxCard: 'true' },
        title: '余额', role: 'button', tabindex: '0',
        onclick: openCard, onkeydown: onKey,
      },
        el('div', { class: 'wbx-card-head' },
          el('span', { class: 'wbx-card-label', text: 'Credits 余额' }),
          el('span', { class: 'wbx-card-meta', dataset: { wbxMeta: 'true' } }),
        ),
        el('div', { class: 'wbx-card-main' },
          el('span', { class: 'wbx-card-value', dataset: { wbxValue: 'true' } }, '读取中…'),
          el('span', { class: 'wbx-card-total', dataset: { wbxTotal: 'true' } }),
        ),
        el('div', { class: 'wbx-card-bar' }, el('i', { dataset: { wbxBar: 'true' } })),
      )
    }
    const footer = firstMatch(['[class*="footer"]', '[class*="bottom"]', '[data-testid*="footer"]'], sidebar)
    if (footer && footer !== sidebar) {
      // The desktop client's footer is a horizontal avatar row (~40px tall). Prepending
      // into it squeezes the card into a sliver, so sit above it in the flow instead.
      const style = getComputedStyle(footer)
      const isRow = style.display.includes('flex') && style.flexDirection.startsWith('row')
      if (isRow && footer.parentElement) footer.parentElement.insertBefore(card, footer)
      else footer.prepend(card)
    } else sidebar.append(card)
    cardNodes.add(card)
    paintCards()
    syncGear()
    syncPaletteVars()
    return true
  }

  // ---------------------------------------------------------------------------
  // Composer glow — constant perimeter speed along a rounded rectangle
  // ---------------------------------------------------------------------------

  function pointOnRoundedRect(width, height, radius, t) {
    const straightW = Math.max(0, width - radius * 2)
    const straightH = Math.max(0, height - radius * 2)
    const arc = (Math.PI * radius) / 2
    const total = 2 * straightW + 2 * straightH + 4 * arc
    let distance = (((t % 1) + 1) % 1) * total
    if (distance < straightW) return [radius + distance, 0]
    distance -= straightW
    if (distance < arc) {
      const angle = -Math.PI / 2 + (distance / arc) * (Math.PI / 2)
      return [width - radius + Math.cos(angle) * radius, radius + Math.sin(angle) * radius]
    }
    distance -= arc
    if (distance < straightH) return [width, radius + distance]
    distance -= straightH
    if (distance < arc) {
      const angle = (distance / arc) * (Math.PI / 2)
      return [width - radius + Math.cos(angle) * radius, height - radius + Math.sin(angle) * radius]
    }
    distance -= arc
    if (distance < straightW) return [width - radius - distance, height]
    distance -= straightW
    if (distance < arc) {
      const angle = Math.PI / 2 + (distance / arc) * (Math.PI / 2)
      return [radius + Math.cos(angle) * radius, height - radius + Math.sin(angle) * radius]
    }
    distance -= arc
    if (distance < straightH) return [0, height - radius - distance]
    distance -= straightH
    const angle = Math.PI + (distance / arc) * (Math.PI / 2)
    return [radius + Math.cos(angle) * radius, radius + Math.sin(angle) * radius]
  }

  function hexToRgb(hex) {
    return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]
  }

  function sampleRgb(colors, u) {
    if (colors.length === 1) return colors[0]
    const scaled = Math.max(0, Math.min(1, u)) * (colors.length - 1)
    const index = Math.min(colors.length - 2, Math.floor(scaled))
    const fraction = scaled - index
    const one = colors[index]
    const two = colors[index + 1]
    return [
      Math.round(one[0] + (two[0] - one[0]) * fraction),
      Math.round(one[1] + (two[1] - one[1]) * fraction),
      Math.round(one[2] + (two[2] - one[2]) * fraction),
    ]
  }

  function beamGradient(ctx, width, height, radius, phase, rgb, alpha, span) {
    const centerX = width / 2
    const centerY = height / 2
    const [headX, headY] = pointOnRoundedRect(width, height, radius, phase)
    const start = Math.atan2(headY - centerY, headX - centerX)
    const gradient = ctx.createConicGradient(start, centerX, centerY)
    const TWO_PI = Math.PI * 2
    const samples = 24
    let last = -1
    for (let index = 0; index <= samples; index++) {
      const u = index / samples
      const [pointX, pointY] = pointOnRoundedRect(width, height, radius, phase + u * span)
      const angle = Math.atan2(pointY - centerY, pointX - centerX)
      let stop = ((((angle - start) % TWO_PI) + TWO_PI) % TWO_PI) / TWO_PI
      if (index === 0) stop = 0
      else if (stop <= last) stop = Math.min(0.98, last + 0.001)
      last = stop
      const [r, g, b] = sampleRgb(rgb, u)
      const fade = Math.sin(Math.PI * u)
      gradient.addColorStop(stop, `rgba(${r},${g},${b},${(alpha * fade).toFixed(3)})`)
    }
    gradient.addColorStop(Math.min(0.995, last + 0.002), 'rgba(0,0,0,0)')
    gradient.addColorStop(1, 'rgba(0,0,0,0)')
    return gradient
  }

  const paletteCache = new Map()
  function paletteColors(palette) {
    let value = paletteCache.get(palette.id)
    if (value === undefined) {
      value = palette.colors.map(hexToRgb)
      paletteCache.set(palette.id, value)
    }
    return value
  }

  const glow = {
    canvas: null,
    card: null,
    surface: { width: 0, height: 0, dpr: 1 },
    phase: 0,
    running: false,
    raf: 0,
    last: 0,
    observer: null,
    poll: null,
  }

  function drawGlow() {
    const canvas = glow.canvas
    if (!canvas || glow.surface.width === 0) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const { width, height, dpr } = glow.surface
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width + GLOW_BLEED * 2, height + GLOW_BLEED * 2)
    if (!settings.glow || width <= 0 || height <= 0) return
    const palette = PALETTES.find(p => p.id === settings.palette) || PALETTES[0]
    const rgb = paletteColors(palette)
    // Fixed 22px corner so the ring keeps the same tight, even curve on both the home
    // composer and the in-conversation box.
    const corner = Math.max(6, Math.min(GLOW_CORNER_RADIUS, width / 2, height / 2))
    ctx.save()
    ctx.translate(GLOW_BLEED, GLOW_BLEED)
    ctx.beginPath()
    ctx.roundRect(0, 0, width, height, corner)
    ctx.filter = 'blur(4px)'
    ctx.lineWidth = 6
    ctx.strokeStyle = beamGradient(ctx, width, height, corner, glow.phase, rgb, 0.5, 0.36)
    ctx.stroke()
    ctx.filter = 'none'
    ctx.lineWidth = 2
    ctx.strokeStyle = beamGradient(ctx, width, height, corner, glow.phase, rgb, 0.95, 0.36)
    ctx.stroke()
    ctx.restore()
  }

  function measureComposer() {
    if (!glow.canvas || !glow.card) return
    const width = glow.card.offsetWidth
    const height = glow.card.offsetHeight
    if (width === 0 || height === 0) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    glow.surface = { width, height, dpr }
    glow.canvas.width = Math.round((width + GLOW_BLEED * 2) * dpr)
    glow.canvas.height = Math.round((height + GLOW_BLEED * 2) * dpr)
    glow.canvas.style.width = `${width + GLOW_BLEED * 2}px`
    glow.canvas.style.height = `${height + GLOW_BLEED * 2}px`
    drawGlow()
  }

  // A composer is a wide, short, rounded box. Anything bigger is a page shell,
  // and pinning the glow onto it stretches the ring across the whole window.
  const COMPOSER_MIN_WIDTH = 240
  const COMPOSER_MIN_HEIGHT = 40
  const COMPOSER_MAX_WIDTH = 1400
  const COMPOSER_MAX_HEIGHT = 420

  function isComposerSized(rect) {
    return rect.width >= COMPOSER_MIN_WIDTH && rect.width <= COMPOSER_MAX_WIDTH
      && rect.height >= COMPOSER_MIN_HEIGHT && rect.height <= COMPOSER_MAX_HEIGHT
  }

  function findComposerCard() {
    const custom = settings.composerSelector.trim()
    const candidates = custom ? [custom, ...COMPOSER_CANDIDATES] : COMPOSER_CANDIDATES
    let anchor = null
    for (const css of candidates) {
      let nodes = []
      try { nodes = [...document.querySelectorAll(css)] } catch { continue }
      for (const node of nodes) {
        if (isComposerSized(node.getBoundingClientRect())) { anchor = node; break }
      }
      if (anchor) break
    }
    if (!anchor) return null
    let node = anchor
    for (let depth = 0; depth < 6 && node; depth++) {
      const rect = node.getBoundingClientRect()
      if (rect.width > COMPOSER_MAX_WIDTH || rect.height > COMPOSER_MAX_HEIGHT * 1.5) return null
      const radius = parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0
      if (isComposerSized(rect) && (radius >= 6 || depth >= 2)) return node
      node = node.parentElement
    }
    return null
  }

  function detectRunning() {
    if (settings.forceRunning) return true
    // Preferred signal: WorkBuddy toggles these exact classes on its send button while a turn runs.
    if (document.querySelector(RUNNING_SELECTOR)) return true
    const custom = settings.sendSelector.trim()
    if (custom !== '') {
      try { if (document.querySelector(custom)) return true } catch {}
    }
    const card = glow.card
    if (!card) return false
    // Fall back to reading the send button's localized aria-label ("停止" / "Stop").
    const buttons = [...card.querySelectorAll('button')]
    const composer = card.closest('.conversation-input-area, [data-conversation-input-id]') || card.parentElement
    if (composer) buttons.push(...composer.querySelectorAll('button'))
    return buttons.some(button => {
      const text = `${button.getAttribute('aria-label') || ''} ${button.title || ''} ${button.textContent || ''}`.toLowerCase()
      if (button.matches('.send-button--stop, .send-button--sending')) return true
      return RUNNING_WORDS.some(word => text.includes(word.toLowerCase()))
    })
  }

  function tick(timestamp) {
    const dt = glow.last === 0 ? 0.016 : Math.min(0.05, (timestamp - glow.last) / 1000)
    glow.last = timestamp
    glow.phase = (glow.phase + dt * 0.25 * settings.speed) % 1
    drawGlow()
    glow.raf = requestAnimationFrame(tick)
  }

  function syncGlowMotion() {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
    if (glow.raf) { cancelAnimationFrame(glow.raf); glow.raf = 0 }
    glow.last = 0
    if (glow.canvas) glow.canvas.style.opacity = glow.running ? '1' : '0'
    if (!settings.glow || !glow.running) { drawGlow(); return }
    if (reduced) { drawGlow(); return }
    glow.raf = requestAnimationFrame(tick)
  }

  function mountGlow() {
    if (glow.canvas) {
      glow.canvas.remove()
      glow.canvas = null
    }
    if (glow.observer) { glow.observer.disconnect(); glow.observer = null }
    if (glow.poll !== null) { clearInterval(glow.poll); glow.poll = null }
    glow.card = null
    glow.running = false
    if (!settings.glow) return false
    const card = findComposerCard()
    if (!card) return false
    glow.card = card
    const position = getComputedStyle(card).position
    if (position === 'static') card.style.position = 'relative'
    const canvas = el('canvas', {
      'aria-hidden': 'true',
      dataset: { wbxGlow: 'true' },
      style: {
        position: 'absolute', top: `-${GLOW_BLEED}px`, left: `-${GLOW_BLEED}px`,
        display: 'block', pointerEvents: 'none', zIndex: '1', opacity: '0',
        transition: 'opacity 240ms ease',
      },
    })
    card.append(canvas)
    glow.canvas = canvas
    measureComposer()
    glow.observer = new ResizeObserver(measureComposer)
    glow.observer.observe(card)
    const check = () => {
      const next = detectRunning()
      if (next !== glow.running) { glow.running = next; syncGlowMotion() }
    }
    check()
    glow.poll = setInterval(() => { if (alive()) check() }, 400)
    return true
  }

  // ---------------------------------------------------------------------------
  // Settings panel
  // ---------------------------------------------------------------------------

  let panelBackdrop = null

  function switchRow(label, description, checked, onChange) {
    return el('div', { class: 'wbx-row' },
      el('div', { class: 'wbx-copy' },
        el('div', {}, label),
        description ? el('div', { class: 'wbx-desc', text: description }) : null,
      ),
      el('button', {
        type: 'button', class: 'wbx-switch', role: 'switch',
        'aria-checked': String(checked), 'aria-label': label,
        onclick: () => onChange(!checked),
      }),
    )
  }

  let updateCache = { at: 0, value: null }
  async function checkUpdate(force) {
    if (!force && updateCache.value !== null && Date.now() - updateCache.at < UPDATE_TTL_MS) return updateCache.value
    try {
      const response = await httpGet(RELEASES_API, {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'WorkBuddyX',
      })
      if (response.status !== 200) throw new Error('network')
      const release = JSON.parse(response.text)
      const latest = String(release.tag_name || '').replace(/^v/i, '')
      const value = { current: VERSION, latest, url: release.html_url || null, notes: release.body || '' }
      updateCache = { at: Date.now(), value }
      return value
    } catch {
      return { current: VERSION, error: true }
    }
  }

  function openSettings() {
    if (panelBackdrop) { panelBackdrop.remove(); panelBackdrop = null }
    const body = el('div', { class: 'wbx-panel', role: 'dialog', 'aria-modal': 'true' })
    const close = () => {
      document.removeEventListener('keydown', onEscape, true)
      panelBackdrop?.remove()
      panelBackdrop = null
    }
    const onEscape = event => {
      if (event.key === 'Escape') { event.stopPropagation(); close() }
    }
    const render = () => {
      body.replaceChildren()
      const statusText = balanceState.phase === 'ready'
        ? balanceState.unlimited ? 'Credits 不限量' : `${balanceState.left.toLocaleString('en-US')} Credits 可用`
        : balanceState.phase === 'error' ? '余额读取失败' : '等待 WorkBuddy 加载账户信息…'
      const status = `${statusText}${balanceState.source ? ` · 来源：${balanceState.source}` : ''}`
      body.append(
        el('div', { class: 'wbx-panel-head' },
          el('div', {},
            el('h2', {}, 'WorkBuddyX 设置'),
            el('p', { class: 'wbx-intro', text: `v${VERSION}` }),
          ),
          el('button', {
            type: 'button', class: 'wbx-close', title: '关闭', 'aria-label': '关闭',
            onclick: close,
          }, icon(['M18 6 6 18', 'M6 6l12 12'], 14)),
        ),

        el('section', { class: 'wbx-group' },
          el('h3', {}, '账户与余额'),
          el('div', { class: 'wbx-row' },
            el('div', { class: 'wbx-copy' },
              el('div', {}, status),
              el('div', { class: 'wbx-desc', text: '复用 WorkBuddy 自身请求读取 Credits，无需另外登录或填密钥。' }),
            ),
            el('button', {
              type: 'button', class: 'wbx-btn', text: '刷新',
              onclick: () => { void refreshBalance().then(render) },
            }),
          ),
        ),

        el('section', { class: 'wbx-group' },
          el('h3', {}, '输入框流光'),
          switchRow('启用流光', 'AI 工作时沿输入框外框旋转渐变光环。', settings.glow, value => {
            updateSettings({ glow: value })
            mountGlow()
            render()
          }),
          el('div', { class: 'wbx-row', dataset: { disabled: String(!settings.glow) } },
            el('div', { class: 'wbx-copy' }, el('div', {}, '旋转速度')),
            el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
              el('input', {
                type: 'range', class: 'wbx-range', min: '0.3', max: '2.5', step: '0.1',
                value: String(settings.speed), disabled: !settings.glow,
                oninput: event => { updateSettings({ speed: Number(event.target.value) }) },
              }),
              el('span', { text: `${settings.speed.toFixed(1)}×` }),
            ),
          ),
          el('div', { class: 'wbx-row' },
            el('div', { class: 'wbx-copy' }, el('div', {}, '流光配色')),
            el('div', { class: 'wbx-palettes' }, PALETTES.map(palette => el('button', {
              type: 'button', class: 'wbx-palette',
              'aria-pressed': String(settings.palette === palette.id),
              onclick: () => { updateSettings({ palette: palette.id }); drawGlow(); render() },
            },
              el('span', {
                class: 'wbx-dot',
                style: { background: `conic-gradient(${palette.colors.join(',')})` },
              }),
              palette.label,
            ))),
          ),
          switchRow('强制运行（调试）', '始终显示流光，便于确认挂载位置是否正确。', settings.forceRunning, value => {
            updateSettings({ forceRunning: value })
            syncGlowMotion()
            render()
          }),
        ),

        el('section', { class: 'wbx-group' },
          el('h3', {}, '更新'),
          switchRow('自动检查更新', '打开设置页时检查 GitHub Release。', settings.checkUpdates, value => {
            updateSettings({ checkUpdates: value })
            render()
          }),
          el('div', { class: 'wbx-row' },
            el('div', { class: 'wbx-copy' }, el('div', {}, `当前版本 v${VERSION}`)),
            el('button', {
              type: 'button', class: 'wbx-btn', text: '检查更新',
              onclick: async event => {
                event.target.disabled = true
                event.target.textContent = '检查中…'
                const info = await checkUpdate(true)
                event.target.disabled = false
                event.target.textContent = '检查更新'
                if (info.error || !info.latest) return toast('检查更新失败')
                const newer = info.latest.localeCompare(VERSION, undefined, { numeric: true }) > 0
                toast(newer ? `发现新版本 v${info.latest}` : `已是最新版本 v${VERSION}`)
                if (newer && info.url) window.open(info.url, '_blank', 'noopener')
              },
            }),
          ),
        ),

      )
    }
    render()
    panelBackdrop = el('div', {
      class: 'wbx-backdrop', role: 'presentation',
      onclick: event => { if (event.target === panelBackdrop) close() },
    }, body)
    document.body.append(panelBackdrop)
    document.addEventListener('keydown', onEscape, true)
    if (settings.checkUpdates) void checkUpdate(false)
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  // A fresh document never has leftovers, but a manual re-run can stack instances.
  for (const stale of document.querySelectorAll('.wbx-card, .wbx-rail, .wbx-gear, canvas[data-wbx-glow]')) {
    stale.remove()
  }

  injectStyles()
  syncPaletteVars()
  observeBilling()

  const gear = el('button', {
    type: 'button', class: 'wbx-gear', title: 'WorkBuddyX 设置',
    'aria-label': 'WorkBuddyX 设置',
    onclick: event => { event.stopPropagation(); openSettings() },
  })
  // The card is the settings entry point (click / Enter / Space); the floating gear is only
  // a fallback for the rare case where the sidebar could not be found at all.
  const syncGear = () => {
    gear.style.display = cardNodes.size > 0 ? 'none' : ''
  }
  gear.append(icon(['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', GEAR_PATH], 14))
  document.body.append(gear)

  const mountAll = () => {
    insertBalanceCard()
    mountGlow()
  }
  mountAll()

  // Debug handle: lets you re-mount or inspect state from the console / CDP.
  window.__wbx = {
    mount: () => { mountAll(); return { card: cardNodes.size, glow: !!glow.canvas } },
    refresh: () => refreshBalance(),
    state: () => ({
      ...balanceState,
      cards: cardNodes.size,
      glow: !!glow.canvas,
      running: glow.running,
      settings: { glow: settings.glow, composerSelector: settings.composerSelector },
      composer: (() => {
        const node = findComposerCard()
        return node ? `${node.tagName.toLowerCase()}.${String(node.className).split(' ')[0]}` : null
      })(),
    }),
    version: VERSION,
  }

  // Retry mounting while the WorkBuddy shell is still rendering.
  let attempts = 0
  const retry = setInterval(() => {
    if (!alive()) { clearInterval(retry); return }
    attempts++
    const cardMissing = cardNodes.size === 0
    const glowMissing = settings.glow && glow.canvas === null
    if ((cardMissing || glowMissing) && attempts < 60) mountAll()
    else clearInterval(retry)
  }, 500)

  document.addEventListener('keydown', event => {
    if (event.altKey && (event.key === 'w' || event.key === 'W')) {
      event.preventDefault()
      openSettings()
    }
  })
  window.addEventListener('focus', () => { void refreshBalance() })
  // The desktop client swaps whole panes (home ↔ conversation), which drops our nodes.
  // Watch for that and put them back.
  let remountTimer = null
  const scheduleRemount = () => {
    if (remountTimer !== null) return
    remountTimer = setTimeout(() => {
      remountTimer = null
      if (!alive()) return
      const cardGone = cardNodes.size === 0
        || [...cardNodes].every(node => !document.contains(node))
      if (cardGone) insertBalanceCard()
      if (settings.glow) {
        const target = findComposerCard()
        const misParented = glow.canvas !== null && target !== null && glow.canvas.parentElement !== target
        if (!glow.canvas || !document.contains(glow.canvas) || misParented) mountGlow()
      }
    }, 300)
  }
  new MutationObserver(scheduleRemount).observe(document.body, { childList: true, subtree: true })

  subscribers.add(current => {
    if (!current.glow && glow.canvas) {
      glow.canvas.remove()
      glow.canvas = null
      if (glow.observer) { glow.observer.disconnect(); glow.observer = null }
      if (glow.poll !== null) { clearInterval(glow.poll); glow.poll = null }
      glow.running = false
      syncGlowMotion()
    }
  })

  restartBalanceTimer()
})()
