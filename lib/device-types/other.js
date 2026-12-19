/** 未分类/暂不支持：没有控制动作，只能改类别。 */
export const kind = 'other'
export const label = '未分类'
export const limits = {}
export const ai = null
export const actions = []

export function initialState() {
  return {}
}

export function execute(state, action) {
  return { ok: false, error: '未分类设备不支持操作：' + String(action || '') }
}
