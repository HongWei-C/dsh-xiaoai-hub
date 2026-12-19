/**
 * 语音入口的局域网安检。
 *
 * 云端接口本身不限制“哪台音箱在哪个网络”，所以只对能确认在**本机直连
 * 局域网内**的同账号音箱开放唤醒词控制：
 *   1. 小米云端设备清单的 localip 属于本机某个 IPv4 网卡的同一网段；
 *   2. 该 IP 本机 ICMP 可达；
 *   3. ARP 解析出的 MAC 与云端该音箱 MAC 一致。
 * 任一项无法确认都按不在局域网处理（安全优先）。云端 IP 表缓存 30 秒。
 */
import os from 'node:os'
import { execFile } from 'node:child_process'
import { MiioClient } from './miio-client.js'

export function ipv4ToInt(value) {
  const parts = String(value || '').trim().split('.')
  if (parts.length !== 4) return null
  const nums = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN))
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return (((nums[0] << 24) >>> 0) + (nums[1] << 16) + (nums[2] << 8) + nums[3]) >>> 0
}

export function localIpv4(interfaces = os.networkInterfaces()) {
  const out = []
  for (const list of Object.values(interfaces || {})) {
    for (const address of list || []) {
      if (!address || address.internal) continue
      if (address.family !== 'IPv4' && address.family !== 4) continue
      const ip = ipv4ToInt(address.address)
      const mask = ipv4ToInt(address.netmask)
      if (ip === null || mask === null) continue
      out.push({ address: address.address, netmask: address.netmask, ip, mask })
    }
  }
  return out
}

export function matchingLocalIp(remoteIp, interfaces = os.networkInterfaces()) {
  const target = ipv4ToInt(remoteIp)
  if (target === null) return null
  for (const local of localIpv4(interfaces)) {
    if (((target & local.mask) >>> 0) === ((local.ip & local.mask) >>> 0)) return local
  }
  return null
}

export function normalizeMac(value) {
  return String(value || '').toLowerCase().replace(/[^0-9a-f]/g, '')
}

export function macFromArpOutput(text, ip) {
  const lines = String(text || '').split(/\r?\n/)
  const line = lines.find((item) => item.includes(String(ip || '')))
  if (!line) return ''
  const match = line.match(/([0-9a-f]{2}(?:[-:][0-9a-f]{2}){5})/i)
  return match ? normalizeMac(match[1]) : ''
}

function runFile(command, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(command, args, { windowsHide: true, timeout: timeoutMs }, (error, stdout) => {
        resolve({ ok: !error, stdout: String(stdout || '') })
      })
    } catch {
      resolve({ ok: false, stdout: '' })
    }
  })
}

export async function pingIpv4(ip, { timeoutMs = 1200 } = {}) {
  const args = process.platform === 'win32'
    ? ['-n', '1', '-w', String(timeoutMs), String(ip)]
    : ['-c', '1', '-W', String(Math.max(1, Math.round(timeoutMs / 1000))), String(ip)]
  const result = await runFile('ping', args, timeoutMs + 800)
  return result.ok
}

export async function arpMac(ip) {
  const args = process.platform === 'win32' ? ['-a', String(ip)] : ['-n', String(ip)]
  const result = await runFile('arp', args, 2000)
  return result.ok ? macFromArpOutput(result.stdout, ip) : ''
}

export class LanGuard {
  constructor({
    getToken,
    createMiio = (token) => new MiioClient({ token }),
    interfaces = null,
    ping = pingIpv4,
    resolveMac = arpMac,
    cacheMs = 30000,
    logger = console,
  } = {}) {
    this.getToken = getToken
    this._createMiio = createMiio
    this._interfaces = interfaces || os.networkInterfaces
    this._ping = ping
    this._resolveMac = resolveMac
    this.cacheMs = cacheMs
    this.logger = logger
    this._cache = { at: 0, devices: new Map() }
    this._inflight = null
    this.lastCheck = null
    this.lastBlocked = null
  }

  async _deviceMap(force = false) {
    if (!force && this._cache.at && Date.now() - this._cache.at < this.cacheMs) return this._cache.devices
    if (this._inflight) return await this._inflight
    this._inflight = (async () => {
      try {
        const token = await this.getToken()
        if (!token || !token.xiaomiio) throw new Error('尚未登录小米账号')
        const list = await this._createMiio(token).deviceList()
        const devices = new Map()
        for (const item of list || []) {
          const did = String(item?.did || item?.id || '')
          if (!did) continue
          devices.set(did, {
            localip: String(item.localip || '').trim(),
            mac: normalizeMac(item.mac),
            ssid: String(item.ssid || ''),
          })
        }
        this._cache = { at: Date.now(), devices }
        return devices
      } finally {
        this._inflight = null
      }
    })()
    return await this._inflight
  }

  async _checkOnce(did, force = false) {
    let devices
    try {
      devices = await this._deviceMap(force)
    } catch (error) {
      return { ok: false, reason: '无法读取音箱局域网地址：' + String((error && error.message) || error).slice(0, 120) }
    }
    const record = devices.get(String(did || ''))
    if (!record || !record.localip) return { ok: false, reason: '云端没有该音箱的局域网地址' }
    const local = matchingLocalIp(record.localip, this._interfaces())
    if (!local) return { ok: false, reason: '音箱 IP 不在本机任一局域网网段' }
    if (!(await this._ping(record.localip))) return { ok: false, reason: '音箱局域网地址不可达' }
    const mac = normalizeMac(await this._resolveMac(record.localip))
    if (!record.mac || !mac || mac !== record.mac) return { ok: false, reason: '局域网设备 MAC 与云端音箱不一致' }
    return { ok: true, ip: record.localip, interface: local.address, mac: record.mac, checkedAt: Date.now() }
  }

  async check(did) {
    let result = await this._checkOnce(did, false)
    if (!result.ok) result = await this._checkOnce(did, true)
    this.lastCheck = { ...result, did: String(did || ''), at: Date.now() }
    if (!result.ok) {
      this.lastBlocked = { ...this.lastCheck }
      try { this.logger?.warn?.('[dsh-xiaoai-hub] 语音局域网安检未通过：' + result.reason) } catch { /* ignore */ }
    }
    return result
  }

  snapshot() {
    return {
      knownDevices: this._cache.devices.size,
      cacheAt: this._cache.at || null,
      lastCheck: this.lastCheck,
      lastBlocked: this.lastBlocked,
    }
  }
}
