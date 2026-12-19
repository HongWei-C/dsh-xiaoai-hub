/**
 * 按小米账号保存设备卡片自定义顺序。
 * 文件只存 userId -> 设备 id 顺序，不含 token/密码；同一账号重新进入页面仍能恢复。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const DEFAULT_UI = Object.freeze({ settingsOpen: true, devicesOpen: true, roomTab: 'all' })

function cleanOrder(order) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(order) ? order : []) {
    const id = String(raw || '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export class DeviceLayoutStore {
  constructor(file) {
    this.file = file
    this.accounts = {}
  }

  load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      if (raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object') {
        this.accounts = raw.accounts
      }
    } catch {
      this.accounts = {}
    }
  }

  getOrder(accountId) {
    if (accountId === undefined || accountId === null || String(accountId) === '') return []
    const entry = this.accounts[String(accountId)]
    return entry && Array.isArray(entry.order) ? cleanOrder(entry.order) : []
  }

  setOrder(accountId, order) {
    const key = String(accountId || '')
    if (!key) return null
    const clean = cleanOrder(order)
    this.accounts[key] = { ...(this.accounts[key] || {}), order: clean, updatedAt: Date.now() }
    this.save()
    return clean
  }

  getTabOrder(accountId) {
    if (accountId === undefined || accountId === null || String(accountId) === '') return []
    const entry = this.accounts[String(accountId)]
    return entry && Array.isArray(entry.tabs) ? cleanOrder(entry.tabs) : []
  }

  setTabOrder(accountId, tabs) {
    const key = String(accountId || '')
    if (!key) return null
    const clean = cleanOrder(tabs)
    this.accounts[key] = { ...(this.accounts[key] || {}), tabs: clean, updatedAt: Date.now() }
    this.save()
    return clean
  }

  getUi(accountId) {
    if (accountId === undefined || accountId === null || String(accountId) === '') return { ...DEFAULT_UI }
    const entry = this.accounts[String(accountId)]
    const ui = entry && entry.ui && typeof entry.ui === 'object' ? entry.ui : {}
    const roomTab = typeof ui.roomTab === 'string' && ui.roomTab.trim() ? ui.roomTab.trim().slice(0, 200) : 'all'
    return {
      settingsOpen: ui.settingsOpen !== false,
      devicesOpen: ui.devicesOpen !== false,
      roomTab,
    }
  }

  setUi(accountId, patch) {
    const key = String(accountId || '')
    if (!key || !patch || typeof patch !== 'object') return null
    const next = this.getUi(key)
    if (typeof patch.settingsOpen === 'boolean') next.settingsOpen = patch.settingsOpen
    if (typeof patch.devicesOpen === 'boolean') next.devicesOpen = patch.devicesOpen
    if (typeof patch.roomTab === 'string') {
      const roomTab = patch.roomTab.trim().slice(0, 200)
      if (roomTab) next.roomTab = roomTab
    }
    this.accounts[key] = { ...(this.accounts[key] || {}), ui: next, updatedAt: Date.now() }
    this.save()
    return { ...next }
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify({ version: 1, accounts: this.accounts }, null, 2))
  }
}
