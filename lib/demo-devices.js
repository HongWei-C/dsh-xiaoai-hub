/**
 * 设备清单 + 本地状态执行层。
 *
 * 清单/房间来自登录脚本写入的 xiaomi-devices.json / xiaomi-rooms.json。
 * 每种设备类型的初始状态与控制动作都在 lib/device-types/<type>.js 自己的文件里：
 *   ac.js = 空调，tv.js = 电视，speaker.js = 音响，other.js = 未分类。
 * 这个文件只负责：设备清单、房间、类别覆盖、持久化和分发到对应类型模块。
 *
 * 目前所有动作仍只改本地状态，不向真实设备下发。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import * as acType from './device-types/ac.js'
import * as tvType from './device-types/tv.js'
import * as speakerType from './device-types/speaker.js'
import { KINDS, KIND_LABELS, LIMITS, getType, initialState, guessKind, isInfrared } from './device-types/index.js'

export { guessKind, isInfrared, KINDS, KIND_LABELS }
export const AC_MIN_TEMP = acType.limits.temperature.min
export const AC_MAX_TEMP = acType.limits.temperature.max
export const TV_VOLUME_STEP = tvType.limits.volume.step
export const SPEAKER_VOLUME_STEP = speakerType.limits.volume.step

function describeState(infrared) {
  return infrared
    ? '红外设备：显示的是上次操作之后的状态，不能回读真实空调/电视状态。'
    : '非红外设备：状态来自设备状态查询回读。'
}

/** 红外标签目前只用于空调、电视两类。 */
function infraredFor(device, kind) {
  return (kind === 'ac' || kind === 'tv') && isInfrared(device)
}

function copyDevice(device) {
  return {
    ...device,
    state: { ...device.state },
    lastAction: device.lastAction ? { ...device.lastAction } : device.lastAction,
  }
}

function readJson(path) {
  try {
    if (path && existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    /* 文件坏了按没有处理，稍后可由登录脚本重写 */
  }
  return null
}

export class DemoDeviceStore {
  constructor(file, options = {}) {
    this.file = file
    this.devicesFile = options.devicesFile || null
    this.roomsFile = options.roomsFile || null
    this.devices = []
    this.assignments = {}
    this.states = {} // did -> { kind, state, updatedAt, lastAction }
    this.limits = {
      acTemperature: { ...LIMITS.acTemperature },
      acFanLevel: { ...LIMITS.acFanLevel },
      tvVolume: { ...LIMITS.tvVolume },
      speakerVolume: { ...LIMITS.speakerVolume },
    }
    this.inventoryLoaded = false
    this.inventoryCount = 0
    this._inventorySignature = null
  }

  _signature() {
    try {
      return [this.devicesFile, this.roomsFile]
        .map((p) => (p && existsSync(p) ? `${p}:${statSync(p).mtimeMs}` : '-'))
        .join('|')
    } catch {
      return '-'
    }
  }

  /** 登录脚本重写清单文件后，让下一次状态查询自动读到新设备与房间。 */
  refreshInventoryIfChanged() {
    const sig = this._signature()
    if (sig !== this._inventorySignature) this.load()
  }

  load() {
    this._inventorySignature = this._signature()
    const inventory = readJson(this.devicesFile)
    const roomsDoc = readJson(this.roomsFile)
    const saved = readJson(this.file)
    if (saved && saved.version === 2 && saved.assignments && saved.states) {
      this.assignments = { ...saved.assignments }
      this.states = { ...saved.states }
    } else {
      this.assignments = {}
      this.states = {}
    }

    const roomOf = new Map()
    this.remoteRooms = []
    for (const r of (roomsDoc?.rooms || [])) {
      const name = String(r.room || '未分配')
      this.remoteRooms.push({
        roomId: r.roomId === undefined ? undefined : String(r.roomId),
        name,
        home: r.home ? String(r.home) : undefined,
      })
      for (const did of (r.dids || [])) {
        roomOf.set(String(did), {
          name,
          roomId: r.roomId ? String(r.roomId) : undefined,
          home: r.home ? String(r.home) : undefined,
        })
      }
    }

    const list = Array.isArray(inventory?.devices) ? inventory.devices : []
    this.inventoryLoaded = Array.isArray(inventory?.devices)
    this.inventoryCount = list.length
    this.devices = list
      .filter((d) => d && d.did)
      .map((raw) => {
        const did = String(raw.did)
        const assigned = this.assignments[did]
        const kind = KINDS.includes(assigned) ? assigned : guessKind(raw)
        const savedState = this.states[did]
        const state = savedState && savedState.kind === kind && savedState.state
          ? { ...savedState.state }
          : initialState(kind)
        // 旧的默认制冷改为默认自动；如果最后一次明确发过模式命令就保留。
        if (kind === 'ac' && state.mode === 'cool' && !/^mode_/.test(String(savedState?.lastAction?.action || ''))) {
          state.mode = 'auto'
        }
        if (kind === 'ac') {
          const fanLevel = Number(state.fanLevel)
          if (!Number.isFinite(fanLevel) || fanLevel < 1 || fanLevel > 4) state.fanLevel = 1
          else state.fanLevel = Math.round(fanLevel)
        }
        const place = roomOf.get(did)
        const infrared = infraredFor(raw, kind)
        return {
          id: did,
          did,
          name: String(raw.name || raw.model || '未命名设备'),
          model: String(raw.model || ''),
          online: raw.isOnline !== false,
          infrared,
          stateDescription: describeState(infrared),
          room: place ? place.name : '未分配',
          roomId: place?.roomId,
          kind,
          volumeRange: kind === 'speaker' ? speakerType.volumeRangeFor(raw.model) : null,
          simulated: true,
          state,
          stateReadAt: null,
          stateError: null,
          statePending: false,
          updatedAt: savedState?.updatedAt || null,
          lastAction: savedState?.lastAction || null,
        }
      })

    this.save()
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify({
      version: 2,
      note: '类别覆盖与最后一次成功下发后的本地状态；原生音响/空调/电视可走真实接口',
      assignments: this.assignments,
      states: this.states,
    }, null, 2) + '\n', 'utf8')
  }

  /** 退出登录：清空内存里的设备/房间/类别/状态，并保存空状态。 */
  clearAll() {
    this.devices = []
    this.remoteRooms = []
    this.assignments = {}
    this.states = {}
    this.inventoryLoaded = false
    this.inventoryCount = 0
    this._inventorySignature = this._signature()
    this.save()
  }

  snapshot(order = []) {
    const rank = new Map()
    for (const raw of Array.isArray(order) ? order : []) {
      const id = String(raw || '')
      if (id && !rank.has(id)) rank.set(id, rank.size)
    }
    const sortedDevices = this.devices.map(copyDevice).sort((a, b) => {
      const ia = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER
      const ib = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER
      return ia - ib
    })
    const groups = new Map()
    for (const r of this.remoteRooms) {
      if (!groups.has(r.name)) groups.set(r.name, { name: r.name, home: r.home, roomId: r.roomId, devices: [] })
    }
    if (!groups.size) groups.set('未分配', { name: '未分配', devices: [] })
    for (const d of sortedDevices) {
      const name = d.room || '未分配'
      if (!groups.has(name)) groups.set(name, { name, devices: [] })
      groups.get(name).devices.push(copyDevice(d))
    }
    const rooms = this.devices.length ? [...groups.values()] : []
    rooms.sort((a, b) => (a.name === '未分配' ? 1 : 0) - (b.name === '未分配' ? 1 : 0))
    return {
      simulated: true,
      note: '设备清单来自小米云；原生小爱音箱音量/静音走真实 MIoT 查询与写入；原生空调/电视红外动作真实下发，状态为最后一次成功下发的本地记录',
      inventoryLoaded: this.inventoryLoaded,
      inventoryCount: this.inventoryCount,
      limits: this.limits,
      kinds: KINDS.map((k) => ({ value: k, label: KIND_LABELS[k] })),
      rooms,
      devices: sortedDevices,
    }
  }

  _find(id) {
    return this.devices.find((x) => x.id === id) || null
  }

  getDevice(id) {
    const d = this._find(id)
    return d ? copyDevice(d) : null
  }

  /** 刷新设备清单里可回读的在线位（红外空调只支持刷新这个，不支持回读运行状态）。 */
  setDeviceOnline(id, online) {
    const index = this.devices.findIndex((d) => d.id === id)
    if (index < 0) return null
    const next = copyDevice(this.devices[index])
    next.online = !!online
    this.devices[index] = next
    return copyDevice(next)
  }

  setDeviceName(id, name) {
    const index = this.devices.findIndex((d) => d.id === id)
    if (index < 0) return null
    const next = copyDevice(this.devices[index])
    next.name = String(name || next.name)
    this.devices[index] = next
    return copyDevice(next)
  }

  listByKind(kind) {
    return this.devices.filter((d) => d.kind === kind).map(copyDevice)
  }

  /** 给 AI 工具/控制接口按名称、did 或唯一设备解析目标。 */
  resolveDevice(kind, query) {
    const items = this.devices.filter((d) => d.kind === kind)
    const q = String(query || '').trim()
    if (!q) {
      if (items.length === 1) return { ok: true, device: copyDevice(items[0]) }
      if (!items.length) return { ok: false, error: '没有归类为' + KIND_LABELS[kind] + '的设备' }
      return { ok: false, error: '有多台' + KIND_LABELS[kind] + '，请用 device 指定名称或 did' }
    }
    const lower = q.toLowerCase()
    let matches = items.filter((d) => d.id.toLowerCase() === lower || d.did.toLowerCase() === lower)
    if (!matches.length) matches = items.filter((d) => d.name.toLowerCase() === lower)
    if (!matches.length) matches = items.filter((d) => d.name.toLowerCase().includes(lower))
    if (matches.length === 1) return { ok: true, device: copyDevice(matches[0]) }
    if (!matches.length) return { ok: false, error: '没找到' + KIND_LABELS[kind] + '设备：' + q }
    return { ok: false, error: '匹配到多台' + KIND_LABELS[kind] + '设备：' + matches.map((d) => d.name).join('、') }
  }

  _saveDevice(device) {
    const index = this.devices.findIndex((d) => d.id === device.id)
    this.devices[index] = device
    this.assignments[device.id] = device.kind
    this.states[device.id] = {
      kind: device.kind,
      state: { ...device.state },
      updatedAt: device.updatedAt,
      lastAction: device.lastAction ? { ...device.lastAction } : null,
    }
    this.save()
  }

  /** 由真实设备查询或真实下发后更新状态（不写盘；下一次查询会再覆盖）。 */
  applyReportedState(id, patch, options = {}) {
    const index = this.devices.findIndex((d) => d.id === id)
    if (index < 0) return null
    const next = copyDevice(this.devices[index])
    next.state = { ...next.state, ...patch }
    next.stateReadAt = options.at || Date.now()
    next.stateError = options.error || null
    next.statePending = !!options.pending
    if (options.lastAction) next.lastAction = options.lastAction
    if (options.updatedAt) next.updatedAt = options.updatedAt
    this.devices[index] = next
    return copyDevice(next)
  }

  markStateError(id, message) {
    const index = this.devices.findIndex((d) => d.id === id)
    if (index < 0) return
    this.devices[index] = { ...this.devices[index], stateError: String(message || '状态查询失败') }
  }

  /** 手动变更设备类别；新类别会给出对应模块的初始状态。 */
  setKind(id, kind) {
    if (!KINDS.includes(kind)) return { ok: false, error: '不支持的设备类型' }
    const device = this._find(id)
    if (!device) return { ok: false, error: '找不到这个设备' }
    if (device.kind === kind) return { ok: true, device: copyDevice(device) }
    const next = copyDevice(device)
    next.kind = kind
    next.state = initialState(kind)
    next.volumeRange = kind === 'speaker' ? speakerType.volumeRangeFor(next.model) : null
    next.stateReadAt = null
    next.stateError = null
    next.statePending = false
    next.infrared = infraredFor(next, kind)
    next.stateDescription = describeState(next.infrared)
    next.updatedAt = Date.now()
    next.lastAction = { action: 'kind.change', label: '类别改为' + KIND_LABELS[kind], at: next.updatedAt }
    this._saveDevice(next)
    return { ok: true, device: copyDevice(next) }
  }

  /** 控制入口：按设备类型分发到 lib/device-types/<kind>.js 的 execute()。 */
  act(id, action, args = {}) {
    const device = this._find(id)
    if (!device) return { ok: false, error: '找不到这个设备' }
    if (!device.online) return { ok: false, error: '设备离线' }
    if (device.kind === 'other') return { ok: false, error: '未分类设备不支持操作，先把类别改成空调 / 电视 / 音响' }

    const type = getType(device.kind)
    if (!type || typeof type.execute !== 'function') return { ok: false, error: '不支持的设备类型' }
    const result = type.execute(device.state, action, args)
    if (!result || !result.ok) return { ok: false, error: (result && result.error) || '操作失败' }

    const next = copyDevice(device)
    next.state = { ...result.state }
    next.updatedAt = Date.now()
    next.lastAction = { action, label: result.label || '已执行', at: next.updatedAt }
    this._saveDevice(next)
    return { ok: true, device: copyDevice(next) }
  }
}
