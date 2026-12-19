/** 设备类型模块注册表：每个类型在独立文件里实现自己的状态与控制接口。 */
import * as ac from './ac.js'
import * as tv from './tv.js'
import * as speaker from './speaker.js'
import * as other from './other.js'

export const DEVICE_TYPES = { ac, tv, speaker, other }
export const SUPPORTED_KINDS = ['ac', 'tv', 'speaker']
export const KINDS = ['ac', 'tv', 'speaker', 'other']
export const KIND_LABELS = { ac: ac.label, tv: tv.label, speaker: speaker.label, other: other.label }

export const LIMITS = {
  acTemperature: ac.limits.temperature,
  acFanLevel: ac.limits.fanLevel,
  tvVolume: tv.limits.volume,
  speakerVolume: speaker.limits.volume,
}

export function getType(kind) {
  return DEVICE_TYPES[kind] || null
}

export function initialState(kind) {
  const type = getType(kind)
  return type ? type.initialState() : {}
}

export function guessKind(device) {
  const hay = `${device?.name || ''} ${device?.model || ''}`.toLowerCase()
  if (hay.includes('aircondition') || hay.includes('空调')) return 'ac'
  if (hay.includes('miir.tv') || hay.includes('电视') || /(^|[.\s_-])tv([.\s_-]|$)/.test(hay)) return 'tv'
  if (hay.includes('wifispeaker') || hay.includes('音箱')) return 'speaker'
  return 'other'
}

/** 小米云 `miir.*` 虚拟遥控设备（did 常以 ir. 开头）走红外控制。 */
export function isInfrared(device) {
  return /^miir\./i.test(String(device?.model || '')) || /^ir\./i.test(String(device?.did || device?.id || ''))
}
