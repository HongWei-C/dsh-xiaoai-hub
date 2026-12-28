/**
 * dsh-xiaoai-hub（小爱中枢）—— Client 端
 *
 * 像 QQ 机器人一样：侧栏多一个「小爱中枢」入口，点开后在主面板里看输入和操作设备卡片。
 * 注册的是 sidebar.panellist + main；不再用浮层。
 * 不依赖任何 Harness Client 包；只 require('react')、fetch 自家 Host API。
 */
window.__ModuleLoader__.load({
  id: 'dsh-xiaoai-hub',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React
    // HTTP 路由沿用历史前缀 xiaoai-home，与 Host 端 index.js 保持一致。
    const API = '/api/xiaoai-home'
    const POLL_MS = 1200
    const PANEL_ID = 'xiaoai'
    const LOGIN_CMD = 'python ./plugin/dsh-xiaoai-hub/bin/xiaoai_login.py'

    function svg(props, children) {
      return h(
        'svg',
        {
          width: props.size || 26,
          height: props.size || 26,
          viewBox: '0 0 28 28',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          focusable: 'false',
        },
        ...children,
      )
    }

    function AcIcon(props) {
      return svg(props, [
        h('rect', { key: 'body', x: 3, y: 7, width: 22, height: 9, rx: 2.5 }),
        h('path', { key: 'vent', d: 'M7 12h14' }),
        h('path', { key: 'air1', d: 'M8 19c0 1.6 1.4 2 1.4 3.6' }),
        h('path', { key: 'air2', d: 'M14 19c0 1.6 1.4 2 1.4 3.6' }),
        h('path', { key: 'air3', d: 'M20 19c0 1.6 1.4 2 1.4 3.6' }),
      ])
    }

    function TvIcon(props) {
      return svg(props, [
        h('rect', { key: 'body', x: 3, y: 5, width: 22, height: 15, rx: 2 }),
        h('path', { key: 'stand', d: 'M10 24h8M14 20v4' }),
      ])
    }

    function SpeakerIcon(props) {
      return svg(props, [
        h('rect', { key: 'body', x: 8, y: 3, width: 12, height: 22, rx: 5 }),
        h('circle', { key: 'driver', cx: 14, cy: 17, r: 3.2 }),
        h('path', { key: 'grill', d: 'M11 8h6' }),
      ])
    }

    function OtherIcon(props) {
      return svg(props, [
        h('rect', { key: 'body', x: 4, y: 4, width: 20, height: 20, rx: 5 }),
        h('circle', { key: 'dot1', cx: 9.5, cy: 10, r: 1.1 }),
        h('circle', { key: 'dot2', cx: 18.5, cy: 10, r: 1.1 }),
        h('path', { key: 'mouth', d: 'M9.5 17c2.8 2 6.2 2 9 0' }),
      ])
    }

    const KIND_OPTIONS = [
      { value: 'other', label: '未分类' },
      { value: 'ac', label: '空调' },
      { value: 'tv', label: '电视' },
      { value: 'speaker', label: '音响' },
    ]

    /** 侧栏入口图标：线描小音箱 + 声波，currentColor 跟随主题。 */
    function SidebarIcon({ size = 18, active = false }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 2 : 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('rect', { x: 4.5, y: 2.5, width: 11, height: 19, rx: 4.5 }),
        h('circle', { cx: 10, cy: 13, r: 2.6 }),
        h('path', { d: 'M18.2 8.3a5.4 5.4 0 0 1 0 7.4' }),
        h('path', { d: 'M20.8 5.8a9 9 0 0 1 0 12.4', opacity: 0.55 }),
      )
    }

    function fmtTime(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      if (Number.isNaN(d.getTime())) return '—'
      const pad = (n) => (n < 10 ? '0' + n : '' + n)
      return pad(d.getHours()) + ':' + pad(d.getMinutes())
    }

    function phaseInfo(input) {
      const phase = input && input.phase
      if (phase === 'live') return { tone: 'ok', label: '已登录' }
      if (phase === 'connecting') return { tone: 'warn', label: '连接中' }
      if (phase === 'error') return { tone: 'bad', label: '异常' }
      if (phase === 'stopped') return { tone: 'idle', label: '已停止' }
      return { tone: 'idle', label: '未连接' }
    }

    function OnlineBadge({ online }) {
      return h(
        'span',
        { className: 'xiaoai-conn-badge ' + (online ? 'is-online' : 'is-offline') },
        online ? '在线' : '离线',
      )
    }

    function UnsupportedBadge() {
      return h('span', { className: 'xiaoai-conn-badge is-unsupported' }, '不支持')
    }

    function IrBadge() {
      return h('span', { className: 'xiaoai-ir-badge' }, '红外')
    }

    function TypeIcon({ kind, icons, model }) {
      const svg = (model && icons && icons.models && icons.models[model]) || (icons && icons[kind])
      if (svg) {
        return h('span', {
          className: 'xiaoai-mdi',
          'aria-hidden': true,
          dangerouslySetInnerHTML: { __html: svg },
        })
      }
      if (kind === 'ac') return h(AcIcon)
      if (kind === 'tv') return h(TvIcon)
      if (kind === 'speaker') return h(SpeakerIcon)
      return h(OtherIcon)
    }

    function RefreshIcon({ spinning }) {
      return h(
        'svg',
        {
          className: spinning ? 'xiaoai-refresh-icon is-spinning' : 'xiaoai-refresh-icon',
          width: 15,
          height: 15,
          viewBox: '0 0 24 24',
          fill: 'currentColor',
          'aria-hidden': true,
        },
        h('path', {
          d: 'M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.75 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z',
        }),
      )
    }

    function FanSignal({ level }) {
      const heights = [4, 7, 10, 13]
      return h(
        'span',
        { className: 'xiaoai-ac-fan-signal', title: '风力 ' + level + '档', 'aria-label': '风力 ' + level + '档', role: 'img' },
        h(
          'svg',
          { width: 22, height: 16, viewBox: '0 0 26 17', 'aria-hidden': true },
          heights.map(function (height, index) {
            return h('rect', {
              key: index,
              x: 2 + index * 6,
              y: 16 - height,
              width: 4,
              height: height,
              rx: 1,
              fill: 'currentColor',
              opacity: index < level ? 1 : 0.22,
            })
          }),
        ),
      )
    }

    function PowerIcon({ size = 17 }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M12 3v9' }),
        h('path', { d: 'M7.05 6.05a7 7 0 1 0 9.9 0' }),
      )
    }

    function VolumeMuteIcon({ muted, size = 17 }) {
      const children = [
        h('path', { key: 'speaker', d: 'M4 9.5h3.2L12 5.5v13l-4.8-4H4z' }),
      ]
      if (muted) {
        children.push(h('path', { key: 'cross1', d: 'm16 9 5 6' }))
        children.push(h('path', { key: 'cross2', d: 'm21 9-5 6' }))
      } else {
        children.push(h('path', { key: 'wave1', d: 'M15.5 8.7a4.8 4.8 0 0 1 0 6.6' }))
        children.push(h('path', { key: 'wave2', d: 'M18.3 6a8.3 8.3 0 0 1 0 12', opacity: .62 }))
      }
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        ...children,
      )
    }

    function CardRefreshButton({ device, spinning, disabled, onClick }) {
      return h(
        'button',
        {
          type: 'button',
          className: 'xiaoai-icon-btn xiaoai-card-refresh',
          title: '刷新 ' + device.name + ' 的状态',
          'aria-label': '刷新 ' + device.name + ' 的状态',
          disabled: !!disabled,
          onClick: onClick,
        },
        h(RefreshIcon, { spinning: !!spinning }),
      )
    }

    async function fetchState() {
      const res = await fetch(API + '/state', {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.ok) throw new Error(data.error || 'HTTP ' + res.status)
      return data
    }

    async function fetchIcons() {
      const res = await fetch(API + '/icons', {
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.ok) throw new Error(data.error || 'icon HTTP ' + res.status)
      return data.icons || {}
    }

    async function sendAction(id, action, args) {
      const res = await fetch(API + '/devices/action', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(args && Object.keys(args).length ? { id, action, args } : { id, action }),
      })
      const data = await res.json().catch(() => ({}))
      const err = new Error(data.error || '操作失败（HTTP ' + res.status + '）')
      err.state = data.state
      if (!res.ok || data.ok === false) throw err
      return data
    }

    async function sendKind(id, kind) {
      const res = await fetch(API + '/devices/kind', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ id, kind }),
      })
      const data = await res.json().catch(() => ({}))
      const err = new Error(data.error || '修改类别失败（HTTP ' + res.status + '）')
      err.state = data.state
      if (!res.ok || data.ok === false) throw err
      return data
    }

    async function requestSpeakerRefresh(force) {
      const res = await fetch(API + '/speakers/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ force: !!force }),
      })
      const data = await res.json().catch(() => ({}))
      const err = new Error(data.error || '刷新设备状态失败（HTTP ' + res.status + '）')
      err.state = data.state
      if (!res.ok || data.ok === false) throw err
      return data
    }

    async function requestDeviceRefresh(id) {
      const res = await fetch(API + '/devices/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ id }),
      })
      const data = await res.json().catch(() => ({}))
      const err = new Error(data.error || '刷新设备状态失败（HTTP ' + res.status + '）')
      err.state = data.state
      if (!res.ok || data.ok === false) throw err
      return data
    }

    async function requestLayout(payload) {
      const body = Array.isArray(payload) ? { order: payload } : payload
      const res = await fetch(API + '/layout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      const err = new Error(data.error || '保存布局失败（HTTP ' + res.status + '）')
      err.state = data.state
      if (!res.ok || data.ok === false) throw err
      return data
    }

    async function requestVoiceSettings(patch) {
      const res = await fetch(API + '/voice/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(patch),
      })
      const data = await res.json().catch(() => ({}))
      const err = new Error(data.error || '保存语音设置失败（HTTP ' + res.status + '）')
      err.state = data.state
      if (!res.ok || data.ok === false) throw err
      return data
    }

    async function requestPickWorkspace() {
      const res = await fetch(API + '/voice/pick-workspace', {
        method: 'POST',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      })
      const data = await res.json().catch(() => ({}))
      const err = new Error(data.error || '打开系统文件夹选择窗口失败（HTTP ' + res.status + '）')
      err.state = data.state
      if (!res.ok || data.ok === false) throw err
      return data
    }

    async function postLogin(path, body) {
      const res = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body || {}),
      })
      const data = await res.json().catch(() => ({}))
      const err = new Error(data.error || '登录请求失败（HTTP ' + res.status + '）')
      err.login = data.login
      err.loginQr = data.loginQr
      if (!res.ok || data.ok === false) throw err
      return data
    }

    function TinyButton(props) {
      return h(
        'button',
        {
          type: 'button',
          className: 'xiaoai-btn' + (props.className ? ' ' + props.className : ''),
          onClick: props.onClick,
          disabled: props.disabled,
          title: props.title,
          'aria-label': props.label || props.title,
        },
        props.children,
      )
    }

    function AcCard({ device, busy, refreshing, onRefresh, onAction, limits, icons, dragProps }) {
      const on = !!device.state.power
      const bounds = (limits && limits.acTemperature) || { min: 16, max: 30 }
      const temp = Number(device.state.temperature)
      const atMin = temp <= bounds.min
      const atMax = temp >= bounds.max
      const fanLimits = (limits && limits.acFanLevel) || { min: 1, max: 4 }
      const fanLevel = Number(device.state.fanLevel) || fanLimits.min
      const atFanMin = fanLevel <= fanLimits.min
      const atFanMax = fanLevel >= fanLimits.max
      const run = (action) => onAction(device.id, action)
      const acButton = (action, text, options = {}) =>
        h(
          TinyButton,
          {
            key: options.key,
            className: 'xiaoai-ac-btn' + (options.className ? ' ' + options.className : ''),
            title: options.title || text,
            label: device.name + ' ' + text,
            disabled: busy || !device.online || !!options.disabled,
            onClick: () => run(action),
          },
          text,
        )
      const acWedgeButton = (action, caption, glyph, position, options = {}) =>
        h(
          'button',
          {
            type: 'button',
            className: 'xiaoai-ac-wedge xiaoai-ac-wedge-' + position,
            title: options.title || caption + glyph,
            'aria-label': device.name + ' ' + caption + glyph,
            disabled: busy || !device.online || !!options.disabled,
            onClick: () => run(action),
          },
          h(
            'span',
            { className: 'xiaoai-ac-wedge-label' },
            h('span', { className: 'xiaoai-ac-wedge-caption' }, caption),
            h('span', { className: 'xiaoai-ac-wedge-glyph', 'aria-hidden': true }, glyph),
          ),
        )
      const modes = [
        { value: 'auto', action: 'mode_auto', label: '自动模式' },
        { value: 'heat', action: 'mode_heat', label: '制热模式' },
        { value: 'cool', action: 'mode_cool', label: '制冷模式' },
      ]
      return h(
        'article',
        { className: 'xiaoai-device xiaoai-ac-card', 'data-kind': 'ac', 'aria-busy': busy ? 'true' : undefined },
        h(
          'div',
          { className: 'xiaoai-dev-top', ...(dragProps || {}) },
          h(
            'div',
            { className: 'xiaoai-dev-ident' },
            h('span', { className: 'xiaoai-dev-icon' }, h(TypeIcon, { kind: 'ac', icons, model: device.model })),
            h(
              'div',
              { className: 'xiaoai-dev-text' },
              h('div', { className: 'xiaoai-dev-name', title: device.name }, device.name),
              h('div', { className: 'xiaoai-dev-sub' }, '空调 · ' + (device.model || '未知型号')),
            ),
          ),
          h(
            'div',
            { className: 'xiaoai-dev-badges' },
            h(CardRefreshButton, {
              device,
              spinning: refreshing,
              disabled: busy || refreshing,
              onClick: () => onRefresh && onRefresh(device.id),
            }),
            device.infrared ? h(IrBadge) : null,
            h(OnlineBadge, { online: device.online }),
          ),
        ),
        h(
          'div',
          { className: 'xiaoai-ac-controls' },
          h(
            'div',
            { className: 'xiaoai-ac-dial' },
            acWedgeButton('temperature_up', '温度', '＋', 'top', {
              disabled: atMax,
              title: atMax ? '已是最高温度' : '升高目标温度',
            }),
            acWedgeButton('fan_speed_down', '风力', '−', 'left', {
              disabled: atFanMin,
              title: atFanMin ? '已是最小风力' : '降低风力（fan-speed-down）',
            }),
            h(
              'div',
              { className: 'xiaoai-ac-temp-display', 'aria-live': 'polite' },
              on
                ? [
                    h(
                      'span',
                      { key: 'temp', className: 'xiaoai-ac-temp-value' },
                      String(device.state.temperature ?? '—'),
                      h('span', { className: 'xiaoai-ac-temp-unit' }, '°C'),
                    ),
                    h(FanSignal, { key: 'fan', level: fanLevel }),
                  ]
                : null,
            ),
            acWedgeButton('fan_speed_up', '风力', '＋', 'right', {
              disabled: atFanMax,
              title: atFanMax ? '已是最大风力' : '升高风力（fan-speed-up）',
            }),
            acWedgeButton('temperature_down', '温度', '−', 'bottom', {
              disabled: atMin,
              title: atMin ? '已是最低温度' : '降低目标温度',
            }),
          ),
          h(
            'div',
            { className: 'xiaoai-ac-power-row' },
            h(
              TinyButton,
              {
                className: 'xiaoai-ac-btn xiaoai-ac-mode-btn xiaoai-ac-power-btn' + (on ? ' is-on' : ''),
                title: on ? '发送关闭指令（turn-off）' : '发送开启指令（turn-on）',
                label: device.name + (on ? ' 关闭空调' : ' 开启空调'),
                disabled: busy || !device.online,
                onClick: () => run(on ? 'power_off' : 'power_on'),
              },
              on ? '关　闭' : '开　启',
            ),
          ),
          h(
            'div',
            { className: 'xiaoai-ac-mode-row' },
            modes.map(function (mode) {
              return acButton(mode.action, mode.label, {
                key: mode.value,
                title: '发送' + mode.label + '指令',
                className: 'xiaoai-ac-mode-btn' + (device.state.mode === mode.value ? ' is-on' : ''),
              })
            }),
          ),
        ),
      )
    }

    function TvCard({ device, busy, onAction, limits, icons, dragProps }) {
      const on = !!device.state.power
      const muted = !!device.state.muted
      const bounds = (limits && limits.tvVolume) || { min: 0, max: 100 }
      const volume = Number(device.state.volume)
      const atMin = volume <= bounds.min
      const atMax = volume >= bounds.max
      const run = (action) => onAction(device.id, action)
      const tvWedge = (action, caption, glyph, position, options = {}) =>
        h(
          'button',
          {
            type: 'button',
            className: 'xiaoai-ac-wedge xiaoai-ac-wedge-' + position,
            title: options.title || caption + glyph,
            'aria-label': device.name + ' ' + caption + glyph,
            disabled: busy || !device.online || !!options.disabled,
            onClick: () => run(action),
          },
          h(
            'span',
            { className: 'xiaoai-ac-wedge-label' },
            h('span', { className: 'xiaoai-ac-wedge-caption' }, caption),
            h('span', { className: 'xiaoai-ac-wedge-glyph', 'aria-hidden': true }, glyph),
          ),
        )
      return h(
        'article',
        { className: 'xiaoai-device xiaoai-tv-card', 'data-kind': 'tv', 'aria-busy': busy ? 'true' : undefined },
        h(
          'div',
          { className: 'xiaoai-dev-top', ...(dragProps || {}) },
          h(
            'div',
            { className: 'xiaoai-dev-ident' },
            h('span', { className: 'xiaoai-dev-icon' }, h(TypeIcon, { kind: 'tv', icons, model: device.model })),
            h(
              'div',
              { className: 'xiaoai-dev-text' },
              h('div', { className: 'xiaoai-dev-name', title: device.name }, device.name),
              h('div', { className: 'xiaoai-dev-sub' }, '电视 · ' + (device.model || '未知型号')),
            ),
          ),
          h(
            'div',
            { className: 'xiaoai-dev-badges' },
            device.infrared ? h(IrBadge) : null,
            h(OnlineBadge, { online: device.online }),
          ),
        ),
        h(
          'div',
          { className: 'xiaoai-tv-controls' },
          h(
            'div',
            { className: 'xiaoai-tv-toolbar' },
            h(
              TinyButton,
              {
                className: 'xiaoai-tv-tool-btn xiaoai-tv-power-btn' + (on ? ' is-on' : ''),
                title: on ? '发送关闭指令（turn-off）' : '发送开启指令（turn-on）',
                label: device.name + (on ? ' 关闭电视' : ' 开启电视'),
                disabled: busy || !device.online,
                onClick: () => run(on ? 'power_off' : 'power_on'),
              },
              h(PowerIcon, { size: 17 }),
            ),
            h(
              TinyButton,
              {
                className: 'xiaoai-tv-source-btn',
                title: '切换信号源（循环切换，不能指定具体接口）',
                label: device.name + ' 切换信号源',
                disabled: busy || !device.online,
                onClick: () => run('input_source_switch'),
              },
              '信号源',
            ),
            h(
              TinyButton,
              {
                className: 'xiaoai-tv-tool-btn xiaoai-tv-mute-btn' + (muted ? ' is-on' : ''),
                title: muted ? '取消静音（unmute）' : '静音（mute）',
                label: device.name + (muted ? ' 取消静音' : ' 静音'),
                disabled: busy || !device.online,
                onClick: () => run(muted ? 'unmute' : 'mute'),
              },
              h(VolumeMuteIcon, { muted, size: 17 }),
            ),
          ),
          h(
            'div',
            { className: 'xiaoai-tv-dial-wrap' },
            h(
              'div',
              { className: 'xiaoai-ac-dial xiaoai-tv-dial' },
              tvWedge('volume_down', '音量', '−', 'left', {
                disabled: atMin,
                title: atMin ? '已是最低音量' : '降低音量（volume-down）',
              }),
              h(
                'div',
                { className: 'xiaoai-ac-temp-display xiaoai-tv-volume-display', 'aria-live': 'polite' },
                h('span', { className: 'xiaoai-ac-temp-value' }, String(device.state.volume ?? '—')),
                h('span', { className: 'xiaoai-tv-volume-label' + (muted ? ' is-muted' : '') }, muted ? '静音' : '音量'),
              ),
              tvWedge('volume_up', '音量', '＋', 'right', {
                disabled: atMax,
                title: atMax ? '已是最高音量' : '升高音量（volume-up）',
              }),
            ),
          ),
        ),
      )
    }

    function SpeakerCard({ device, busy, refreshing, onRefresh, onAction, onSetVolume, limits, icons, dragProps, deepseekControl }) {
      const muted = !!device.state.muted
      const native = /^xiaomi\.wifispeaker\./i.test(String(device.model || ''))
      const bounds = device.volumeRange || (limits && limits.speakerVolume) || { min: 0, max: 100, step: 1 }
      const serverVolume = Number(device.state.volume)
      const [draft, setDraft] = useState(serverVolume)
      const draggingRef = useRef(false)
      const draftRef = useRef(serverVolume)
      const sentRef = useRef(serverVolume)
      const [deepseekSaving, setDeepseekSaving] = useState('')
      const [deepseekErr, setDeepseekErr] = useState('')

      useEffect(function () {
        if (draggingRef.current) return
        draftRef.current = serverVolume
        sentRef.current = serverVolume
        setDraft(serverVolume)
      }, [serverVolume])

      function sendVolume(value) {
        if (typeof onSetVolume !== 'function') return
        sentRef.current = value
        Promise.resolve(onSetVolume(device.id, value)).then(function (ok) {
          if (ok === false) {
            draggingRef.current = false
            draftRef.current = serverVolume
            sentRef.current = serverVolume
            setDraft(serverVolume)
          }
        })
      }

      function changeVolume(e) {
        const v = Number(e.target.value)
        draftRef.current = v
        setDraft(v)
      }

      function releaseSlider() {
        draggingRef.current = false
        if (draftRef.current === sentRef.current) return
        sendVolume(draftRef.current)
      }

      function cancelSlider() {
        draggingRef.current = false
        draftRef.current = serverVolume
        setDraft(serverVolume)
      }

      async function toggleDeepseek(kind) {
        if (!deepseekControl || deepseekSaving) return
        setDeepseekSaving(kind)
        setDeepseekErr('')
        try {
          await (kind === 'input' ? deepseekControl.onToggleInput() : deepseekControl.onToggleOutput())
        } catch (err) {
          setDeepseekErr(String((err && err.message) || err))
        } finally {
          setDeepseekSaving('')
        }
      }

      const readAtText = device.stateError
        ? '查询失败：' + device.stateError
        : device.statePending
          ? '已发送，等待查询确认…'
          : device.stateReadAt
            ? '查询于 ' + fmtTime(device.stateReadAt)
            : '正在查询当前音量…'

      return h(
        'article',
        { className: 'xiaoai-device', 'data-kind': 'speaker', 'aria-busy': busy ? 'true' : undefined },
        h(
          'div',
          { className: 'xiaoai-dev-top', ...(dragProps || {}) },
          h(
            'div',
            { className: 'xiaoai-dev-ident' },
            h('span', { className: 'xiaoai-dev-icon' }, h(TypeIcon, { kind: 'speaker', icons, model: device.model })),
            h(
              'div',
              { className: 'xiaoai-dev-text' },
              h('div', { className: 'xiaoai-dev-name', title: device.name }, device.name),
              h('div', { className: 'xiaoai-dev-sub' }, '音响 · ' + (device.model || '未知型号')),
            ),
          ),
          h(
            'div',
            { className: 'xiaoai-dev-badges' },
            h(CardRefreshButton, {
              device,
              spinning: refreshing,
              disabled: busy || refreshing,
              onClick: () => onRefresh && onRefresh(device.id),
            }),
            device.infrared ? h(IrBadge) : null,
            h(OnlineBadge, { online: device.online }),
          ),
        ),
        h(
          'div',
          { className: 'xiaoai-speaker-volume' },
          h(
            'div',
            { className: 'xiaoai-volume-head' },
            h('span', { className: 'xiaoai-volume-label' }, native ? '小爱音量' : '音量'),
            h(
              'span',
              { className: 'xiaoai-volume-number' },
              String(draft),
              muted ? h('span', { className: 'xiaoai-volume-muted' }, ' · 静音') : null,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'xiaoai-btn xiaoai-btn-mute' + (muted ? ' is-on' : ''),
                title: muted ? '取消静音' : '静音',
                'aria-label': device.name + (muted ? ' 取消静音' : ' 静音'),
                disabled: busy || !device.online,
                onClick: () => onAction(device.id, muted ? 'unmute' : 'mute'),
              },
              muted ? '取消静音' : '静音',
            ),
          ),
          h('input', {
            type: 'range',
            className: 'xiaoai-slider',
            min: bounds.min,
            max: bounds.max,
            step: bounds.step || 1,
            value: draft,
            disabled: busy || !device.online,
            'aria-label': device.name + ' 音量',
            onPointerDown: () => { draggingRef.current = true },
            onPointerUp: releaseSlider,
            onPointerCancel: cancelSlider,
            onKeyDown: () => { draggingRef.current = true },
            onKeyUp: releaseSlider,
            onBlur: releaseSlider,
            onChange: changeVolume,
          }),
          h(
            'div',
            { className: 'xiaoai-volume-scale' },
            h('span', null, String(bounds.min)),
            h('span', { className: device.stateError ? 'xiaoai-sync-error' : '' }, readAtText),
            h('span', null, String(bounds.max)),
          ),
        ),
        deepseekControl
          ? h(
              'div',
              { className: 'xiaoai-card-deepseek' },
              h('span', { className: 'xiaoai-card-deepseek-title' }, 'DeepSeek'),
              h(
                'div',
                { className: 'xiaoai-card-deepseek-row' },
                h('span', { className: 'xiaoai-card-deepseek-label' }, '输入 · 语音接入AI分析'),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': deepseekControl.inputEnabled,
                    'aria-label': device.name + (deepseekControl.inputEnabled ? ' 关闭语音接入AI分析' : ' 开启语音接入AI分析'),
                    title: deepseekControl.inputEnabled ? '点击关闭语音接入AI分析：带唤醒词的语音不再交给 AI 分析' : '点击开启语音接入AI分析：带唤醒词的语音交给 AI 分析',
                    className: 'xiaoai-switch' + (deepseekControl.inputEnabled ? ' is-on' : ''),
                    disabled: !!deepseekSaving,
                    onClick: () => toggleDeepseek('input'),
                  },
                  h('span', { className: 'xiaoai-switch-track', 'aria-hidden': true }, h('span', { className: 'xiaoai-switch-thumb' })),
                ),
              ),
              h(
                'div',
                { className: 'xiaoai-card-deepseek-row' },
                h('span', { className: 'xiaoai-card-deepseek-label' }, '输出 · AI分析结果播报'),
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': deepseekControl.outputEnabled,
                    'aria-label': device.name + (deepseekControl.outputEnabled ? ' 关闭 AI 分析结果播报' : ' 开启 AI 分析结果播报'),
                    title: deepseekControl.outputEnabled ? '点击关闭 AI 分析结果播报（不影响音箱原生语音）' : '点击开启 AI 分析结果播报（不影响音箱原生语音）',
                    className: 'xiaoai-switch' + (deepseekControl.outputEnabled ? ' is-on' : ''),
                    disabled: !!deepseekSaving,
                    onClick: () => toggleDeepseek('output'),
                  },
                  h('span', { className: 'xiaoai-switch-track', 'aria-hidden': true }, h('span', { className: 'xiaoai-switch-thumb' })),
                ),
              ),
            )
          : null,
        deepseekErr ? h('div', { className: 'xiaoai-card-deepseek-error', role: 'alert' }, deepseekErr) : null,
      )
    }

    function OtherCard({ device, icons, dragProps }) {
      const hasModelIcon = !!(icons && icons.models && icons.models[device.model])
      return h(
        'article',
        { className: 'xiaoai-device', 'data-kind': 'other' },
        h(
          'div',
          { className: 'xiaoai-dev-top', ...(dragProps || {}) },
          h(
            'div',
            { className: 'xiaoai-dev-ident' },
            h('span', { className: 'xiaoai-dev-icon' + (hasModelIcon ? '' : ' xiaoai-dev-icon-muted') }, h(TypeIcon, { kind: 'other', icons, model: device.model })),
            h(
              'div',
              { className: 'xiaoai-dev-text' },
              h('div', { className: 'xiaoai-dev-name', title: device.name }, device.name),
              h('div', { className: 'xiaoai-dev-sub' }, device.model || '未知型号'),
            ),
          ),
          h('div', { className: 'xiaoai-dev-badges' }, h(UnsupportedBadge), device.infrared ? h(IrBadge) : null, h(OnlineBadge, { online: device.online })),
        ),
        h('div', { className: 'xiaoai-unsupported' }, '选择下面的类型后，会显示对应的本地操作。'),
      )
    }

    function KindSelect({ device, busy, onKind }) {
      return h(
        'div',
        { className: 'xiaoai-kind-row' },
        h('span', { className: 'xiaoai-kind-label' }, '设备类型'),
        h(
          'select',
          {
            className: 'xiaoai-kind-select',
            value: device.kind || 'other',
            disabled: busy,
            'aria-label': device.name + ' 的设备类型',
            onChange: (e) => onKind(device.id, e.target.value),
          },
          KIND_OPTIONS.map(function (opt) {
            return h('option', { key: opt.value, value: opt.value }, opt.label)
          }),
        ),
      )
    }

    function DeviceCard(props) {
      const d = props.device
      if (!d) return null
      // 离线时也不允许点这些本地操作按钮。
      const dragProps = props.onCardDragStart
        ? {
            draggable: true,
            onDragStart: (e) => props.onCardDragStart(e, d),
            onDragEnd: props.onCardDragEnd,
          }
        : null
      const cardProps = { ...props, busy: !!props.busy || !d.online, dragProps }
      let card
      if (d.kind === 'ac') card = h(AcCard, cardProps)
      else if (d.kind === 'tv') card = h(TvCard, cardProps)
      else if (d.kind === 'speaker') card = h(SpeakerCard, cardProps)
      else card = h(OtherCard, cardProps)
      return h(
        'div',
        {
          className: 'xiaoai-device-wrap' + (props.draggingCard ? ' is-dragging' : '') + (props.dropPos ? ' is-drop-' + props.dropPos : ''),
          'data-kind': d.kind || 'other',
          'data-online': d.online === false ? '0' : '1',
          onDragOver: (e) => props.onCardDragOver && props.onCardDragOver(e, d),
          onDragLeave: (e) => props.onCardDragLeave && props.onCardDragLeave(e, d),
          onDrop: (e) => props.onCardDrop && props.onCardDrop(e, d),
        },
        card,
        h(KindSelect, { device: d, busy: props.busy, onKind: props.onKind }),
      )
    }

    const LOGIN_STEPS = {
      authenticating: '正在验证小米账号…',
      xiaomiio: '正在申请全屋设备权限…',
      syncing: '正在同步设备和房间…',
      verifying_otp: '正在验证验证码…',
      saving_token: '登录成功，正在保存登录状态…',
    }

    function LoginBox({ expired, login, onStart, onOtp, onCancel, onRefresh, embedded = false }) {
      const [username, setUsername] = useState('')
      const [password, setPassword] = useState('')
      const [otp, setOtp] = useState('')
      const [localErr, setLocalErr] = useState('')
      const [sending, setSending] = useState(false)
      const phase = (login && login.phase) || 'idle'
      const active = phase === 'working' || phase === 'otp_required' || phase === 'saving'
      const stepText = LOGIN_STEPS[(login && login.step) || ''] || '正在登录…'

      useEffect(function () {
        // 一旦交给 Host 登录，就不在页面状态里继续保留密码。
        if (phase !== 'idle' && phase !== 'error') setPassword('')
      }, [phase])

      useEffect(function () {
        if (phase === 'done' && typeof onRefresh === 'function') onRefresh()
      }, [phase, onRefresh])

      async function submitCredentials(e) {
        if (e && e.preventDefault) e.preventDefault()
        const name = username.trim()
        if (!name || !password) {
          setLocalErr('请填写小米账号和密码。')
          return
        }
        setSending(true)
        setLocalErr('')
        try {
          await onStart(name, password)
          setPassword('')
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSending(false)
        }
      }

      async function submitOtp(e) {
        if (e && e.preventDefault) e.preventDefault()
        const code = otp.trim()
        if (!code) {
          setLocalErr('请输入验证码。')
          return
        }
        setSending(true)
        setLocalErr('')
        try {
          await onOtp(code)
          setOtp('')
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSending(false)
        }
      }

      async function cancel() {
        setLocalErr('')
        try {
          await onCancel()
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        }
      }

      const loginErr = localErr || (phase === 'error' ? (login && login.message) || '登录失败，请重试。' : '')

      return h(
        'div',
        { className: 'xiaoai-login' },
        embedded
          ? null
          : h(
              'div',
              { className: 'xiaoai-login-title' },
              phase === 'done'
                ? '登录成功'
                : phase === 'otp_required'
                  ? '需要小米验证码'
                  : active
                    ? '正在登录小米账号'
                    : expired
                      ? '小米登录已失效，请重新登录'
                      : '登录小米账号',
            ),
        phase === 'otp_required'
          ? h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'xiaoai-login-text' },
                ((login && login.method) === 'Email' ? '小米已向你的邮箱' : '小米已向你的手机') +
                  '发送验证码；输入后继续。收不到可取消后重试。',
              ),
              h(
                'form',
                { className: 'xiaoai-login-form', onSubmit: submitOtp },
                h(
                  'label',
                  { className: 'xiaoai-field' },
                  h('span', { className: 'xiaoai-field-label' }, '验证码'),
                  h('input', {
                    className: 'xiaoai-input',
                    type: 'text',
                    inputMode: 'numeric',
                    autoComplete: 'one-time-code',
                    maxLength: 12,
                    value: otp,
                    placeholder: '短信 / 邮箱验证码',
                    'aria-label': '小米验证码',
                    disabled: sending,
                    onChange: (e) => setOtp(e.target.value),
                  }),
                ),
                h(
                  'div',
                  { className: 'xiaoai-login-row' },
                  h('button', { type: 'submit', className: 'xiaoai-btn xiaoai-btn-primary', disabled: sending }, sending ? '验证中…' : '验证并登录'),
                  h('button', { type: 'button', className: 'xiaoai-btn', onClick: cancel, disabled: sending }, '取消登录'),
                ),
              ),
            )
          : active || phase === 'done'
            ? h(
                React.Fragment,
                null,
                h('div', { className: 'xiaoai-login-text' }, phase === 'done' ? '登录成功，正在刷新设备清单…' : stepText),
                phase === 'done'
                  ? null
                  : h(
                      'div',
                      { className: 'xiaoai-login-row' },
                      h('button', { type: 'button', className: 'xiaoai-btn', onClick: cancel, disabled: sending }, '取消登录'),
                    ),
              )
            : h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'xiaoai-login-text' },
                  '密码只在本机 DSH 后端内存中转一次去登录小米，不保存、不写日志；登录后的 token 存入 DSH 凭据服务。如果浏览器提示保存密码，建议选「不保存」。',
                ),
                h(
                  'form',
                  { className: 'xiaoai-login-form', onSubmit: submitCredentials, autoComplete: 'off' },
                  h(
                    'label',
                    { className: 'xiaoai-field' },
                    h('span', { className: 'xiaoai-field-label' }, '小米账号'),
                    h('input', {
                      className: 'xiaoai-input',
                      type: 'text',
                      autoComplete: 'username',
                      value: username,
                      placeholder: '手机号 / 邮箱 / 小米 ID',
                      'aria-label': '小米账号',
                      disabled: sending,
                      onChange: (e) => setUsername(e.target.value),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'xiaoai-field' },
                    h('span', { className: 'xiaoai-field-label' }, '小米密码'),
                    h('input', {
                      className: 'xiaoai-input',
                      type: 'password',
                      autoComplete: 'current-password',
                      value: password,
                      placeholder: '只用于本次登录',
                      'aria-label': '小米密码',
                      disabled: sending,
                      onChange: (e) => setPassword(e.target.value),
                    }),
                  ),
                  h(
                    'div',
                    { className: 'xiaoai-login-row' },
                    h('button', { type: 'submit', className: 'xiaoai-btn xiaoai-btn-primary', disabled: sending }, sending ? '正在提交…' : expired ? '重新登录' : '登录'),
                  ),
                ),
                embedded
                  ? null
                  : h(
                      'details',
                      { className: 'xiaoai-login-fallback' },
                      h('summary', null, '终端登录备用方式'),
                      h('code', { className: 'xiaoai-login-cmd' }, LOGIN_CMD),
                    ),
              ),
        loginErr ? h('div', { className: 'xiaoai-error', role: 'alert' }, loginErr) : null,
      )
    }

    function LoginDialog({ expired, login, loginQr, onStart, onOtp, onQrStart, onCancel, onRefresh, onClose }) {
      const [mode, setMode] = useState('qr')
      const [localErr, setLocalErr] = useState('')
      const [startingQr, setStartingQr] = useState(false)
      const [clockNow, setClockNow] = useState(function () { return Date.now() })
      const autoStarted = useRef(false)
      const qr = loginQr || {}
      const qrPhase = qr.phase || 'idle'
      const loginPhase = (login && login.phase) || 'idle'
      const passwordActive = loginPhase === 'working' || loginPhase === 'otp_required' || loginPhase === 'saving'
      const qrActive = qrPhase === 'starting' || qrPhase === 'waiting' || qrPhase === 'working' || qrPhase === 'saving'

      async function startQr(force) {
        if (startingQr) return
        setStartingQr(true)
        setLocalErr('')
        try {
          if (force && qrActive) await onCancel()
          await onQrStart()
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setStartingQr(false)
        }
      }

      useEffect(function () {
        if (mode !== 'qr' || qrPhase !== 'waiting' || !Number.isFinite(Number(qr.expiresAt))) return
        setClockNow(Date.now())
        const timer = setInterval(function () { setClockNow(Date.now()) }, 1000)
        return function () { clearInterval(timer) }
      }, [mode, qrPhase, qr.expiresAt])

      useEffect(function () {
        if (mode !== 'qr' || autoStarted.current) return
        if (qrPhase === 'idle' || qrPhase === 'error' || qrPhase === 'done') {
          autoStarted.current = true
          void startQr()
        }
      }, [mode, qrPhase])

      useEffect(function () {
        if (qrPhase === 'done' && typeof onRefresh === 'function') onRefresh()
      }, [qrPhase, onRefresh])

      useEffect(function () {
        function onKeyDown(event) {
          if (event.key === 'Escape') onClose()
        }
        window.addEventListener('keydown', onKeyDown)
        return function () { window.removeEventListener('keydown', onKeyDown) }
      }, [onClose])

      async function chooseMode(next) {
        if (next === mode) return
        setLocalErr('')
        if ((mode === 'qr' && qrActive) || (mode === 'password' && passwordActive)) {
          try { await onCancel() } catch { /* 取消失败不阻止切换，下一次启动会给出明确错误 */ }
        }
        autoStarted.current = false
        setMode(next)
      }

      const qrExpiresAt = Number(qr.expiresAt)
      const hasQrCountdown = qrPhase === 'waiting' && Number.isFinite(qrExpiresAt) && qrExpiresAt > 0
      const qrSecondsLeft = hasQrCountdown ? Math.max(0, Math.ceil((qrExpiresAt - clockNow) / 1000)) : null
      const qrTimedOut = qrPhase === 'waiting' && qrSecondsLeft === 0
      const qrExpired = qrTimedOut || (qrPhase === 'error' && (qr.code === 'qr_expired' || /过期|失效/.test(String(qr.message || ''))))
      const qrRefreshable = qrTimedOut || qrPhase === 'error'
      const qrCountdownText = hasQrCountdown
        ? (qrSecondsLeft > 0 ? '二维码将在 ' + qrSecondsLeft + ' 秒后失效' : '二维码已失效')
        : ''

      let qrStatus = ''
      if (qrPhase === 'starting' || (qrPhase === 'idle' && startingQr)) qrStatus = '正在生成二维码…'
      else if (qrTimedOut) qrStatus = '二维码已失效，点击二维码区域刷新。'
      else if (qrPhase === 'waiting') qrStatus = '请用米家 App 扫一扫并确认登录'
      else if (qrPhase === 'working') qrStatus = qr.step === 'syncing' ? '扫码成功，正在同步设备和房间…' : '扫码成功，正在获取授权…'
      else if (qrPhase === 'saving') qrStatus = '登录成功，正在保存登录状态…'
      else if (qrPhase === 'done') qrStatus = '登录成功，正在刷新设备清单…'
      else if (qrPhase === 'error') qrStatus = qrExpired ? '二维码已失效，点击二维码区域刷新。' : (qr.message || '扫码登录失败，请重试。')

      const qrPanel = h(
        'div',
        { className: 'xiaoai-qr-login' },
        h(
          'button',
          {
            type: 'button',
            className: 'xiaoai-qr-area' + (qrRefreshable ? ' is-refreshable' : ''),
            disabled: !qrRefreshable || startingQr,
            onClick: function () { if (qrRefreshable && !startingQr) void startQr(qrTimedOut) },
            title: qrRefreshable ? '点击刷新登录二维码' : '小米账号登录二维码',
            'aria-label': qrRefreshable ? '二维码已失效，点击刷新登录二维码' : '小米账号登录二维码',
          },
          qr.qrDataUrl
            ? h('img', {
                className: 'xiaoai-qr-image',
                src: qr.qrDataUrl,
                alt: '小米账号登录二维码',
                draggable: false,
              })
            : h('div', { className: 'xiaoai-qr-placeholder', 'aria-hidden': true }, qrPhase === 'error' ? '!' : '···'),
          qrRefreshable
            ? h('span', { className: 'xiaoai-qr-expired' }, qrExpired ? '已失效，点击刷新' : '点击刷新')
            : null,
        ),
        h('div', { className: 'xiaoai-qr-status' + ((qrPhase === 'error' || qrTimedOut) ? ' is-error' : '') }, qrStatus || '准备扫码登录…'),
        qrCountdownText
          ? h('div', {
              className: 'xiaoai-qr-countdown' + (qrSecondsLeft <= 10 ? ' is-expiring' : '') + (qrSecondsLeft === 0 ? ' is-expired' : ''),
              role: 'status',
              'aria-live': 'polite',
            }, qrCountdownText)
          : null,
        h(
          'div',
          { className: 'xiaoai-login-row xiaoai-qr-actions' },
          (qrPhase === 'idle' || qrPhase === 'error' || qrPhase === 'done')
            ? h('button', {
                type: 'button',
                className: 'xiaoai-btn xiaoai-btn-primary',
                disabled: startingQr,
                onClick: () => { void startQr(false) },
              }, qrPhase === 'idle' ? '生成二维码' : '重新生成二维码')
            : null,
          (qrActive && qrPhase !== 'saving')
            ? h('button', {
                type: 'button',
                className: 'xiaoai-btn',
                onClick: () => { onCancel().catch(function (err) { setLocalErr(String((err && err.message) || err)) }) },
              }, '取消')
            : null,
        ),
      )

      return h(
        'div',
        {
          className: 'xiaoai-modal-backdrop',
          onMouseDown: function (event) { if (event.target === event.currentTarget) onClose() },
        },
        h(
          'div',
          {
            className: 'xiaoai-login-modal',
            role: 'dialog',
            'aria-modal': true,
            'aria-labelledby': 'xiaoai-login-modal-title',
          },
          h(
            'div',
            { className: 'xiaoai-login-modal-head' },
            h('h2', { id: 'xiaoai-login-modal-title', className: 'xiaoai-login-modal-title' }, '登录小米账号'),
            h('button', {
              type: 'button',
              className: 'xiaoai-icon-btn xiaoai-login-modal-close',
              title: '关闭登录弹窗',
              'aria-label': '关闭登录弹窗',
              onClick: onClose,
            }, '×'),
          ),
          h(
            'div',
            { className: 'xiaoai-login-methods', role: 'tablist', 'aria-label': '登录方式' },
            h('button', {
              type: 'button',
              role: 'tab',
              id: 'xiaoai-login-tab-qr',
              'aria-selected': mode === 'qr',
              'aria-controls': 'xiaoai-login-panel',
              className: 'xiaoai-login-method' + (mode === 'qr' ? ' is-active' : ''),
              onClick: () => { void chooseMode('qr') },
            }, '扫码登录'),
            h('button', {
              type: 'button',
              role: 'tab',
              id: 'xiaoai-login-tab-password',
              'aria-selected': mode === 'password',
              'aria-controls': 'xiaoai-login-panel',
              className: 'xiaoai-login-method' + (mode === 'password' ? ' is-active' : ''),
              onClick: () => { void chooseMode('password') },
            }, '账号密码登录'),
          ),
          localErr ? h('div', { className: 'xiaoai-error', role: 'alert' }, localErr) : null,
          h(
            'div',
            {
              id: 'xiaoai-login-panel',
              role: 'tabpanel',
              'aria-labelledby': mode === 'qr' ? 'xiaoai-login-tab-qr' : 'xiaoai-login-tab-password',
            },
            mode === 'qr'
              ? qrPanel
              : h(LoginBox, { embedded: true, expired, login, onStart, onOtp, onCancel, onRefresh }),
          ),
        ),
      )
    }

    const CSS = [
      '.xiaoai-page{height:100%;min-height:0;overflow:auto;box-sizing:border-box;padding:28px clamp(16px,4vw,48px) 40px;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.5}',
      '.xiaoai-page *{box-sizing:border-box}',
      '.xiaoai-page button{font:inherit;color:inherit}',
      '.xiaoai-page-inner{max-width:1040px;margin:0 auto;display:flex;flex-direction:column;gap:16px}',
      '.xiaoai-page-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:4px 2px}',
      '.xiaoai-eyebrow{font-size:11px;font-weight:600;letter-spacing:.11em;color:var(--dsw-alias-label-secondary);text-transform:uppercase}',
      '.xiaoai-page-title{margin:2px 0 0;font-size:24px;line-height:1.3;font-weight:650;letter-spacing:-.01em}',
      '.xiaoai-page-head > div:first-child{min-width:0;flex:1 1 auto}',
      '.xiaoai-page-state{display:flex;flex-direction:column;align-items:flex-end;gap:3px;padding-top:4px;margin-left:auto;flex:0 0 auto;max-width:100%;text-align:right}',
      '.xiaoai-page-state-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}',
      '.xiaoai-logout-btn{height:28px;min-width:0;font-size:11.5px;padding:0 10px}',
      '.xiaoai-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);cursor:pointer;transition:transform .06s ease,background .12s ease}',
      '.xiaoai-icon-btn:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,var(--dsw-alias-bg-base))}',
      '.xiaoai-icon-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.xiaoai-icon-btn:disabled{opacity:.55;cursor:default}',
      '.xiaoai-icon-btn:active:not(:disabled){transform:scale(.9)}',
      '.xiaoai-card-refresh{width:24px;height:24px;border-radius:7px;flex:none}',
      '.xiaoai-card-refresh .xiaoai-refresh-icon{width:13px;height:13px}',
      '.xiaoai-refresh-icon{display:block}',
      '.xiaoai-refresh-icon.is-spinning{animation:xiaoai-spin .8s linear infinite}',
      '@keyframes xiaoai-spin{to{transform:rotate(360deg)}}',
      '.xiaoai-status-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;font-size:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}',
      '.xiaoai-status-text{min-width:0;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.xiaoai-page-state-sub{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary)}',
      '.xiaoai-dot.tone-ok{background:var(--dsw-alias-state-success-primary)}',
      '.xiaoai-dot.tone-warn{background:var(--dsw-alias-state-warn-primary)}',
      '.xiaoai-dot.tone-bad{background:var(--dsw-alias-state-error-primary)}',
      '.xiaoai-panel{border:1px solid var(--dsw-alias-border-l1);border-radius:16px;background:var(--dsw-alias-bg-layer-1);padding:16px 18px 18px;min-width:0}',
      '.xiaoai-panel-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}',
      '.xiaoai-panel-head.xiaoai-collapsible{align-items:center;cursor:pointer;user-select:none;border-radius:8px;outline-offset:2px}',
      '.xiaoai-panel-head.xiaoai-collapsible:hover .xiaoai-panel-title{color:var(--dsw-alias-brand-primary)}',
      '.xiaoai-collapse-toggle{display:inline-flex;align-items:center;gap:5px;flex:none;padding:3px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-1);font-size:11px;line-height:1.4;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-collapse-arrow{display:inline-block;font-size:11px;line-height:1;transition:transform .15s ease}',
      '.xiaoai-collapsed .xiaoai-collapse-arrow{transform:rotate(-90deg)}',
      '.xiaoai-panel.xiaoai-collapsed{padding-bottom:16px}',
      '.xiaoai-panel.xiaoai-collapsed > :not(.xiaoai-panel-head){display:none}',
      '.xiaoai-panel.xiaoai-collapsed > .xiaoai-panel-head{margin-bottom:0}',
      '.xiaoai-panel-title{margin:0;font-size:15px;font-weight:650;line-height:1.5}',
      '.xiaoai-panel-sub{margin:2px 0 0;color:var(--dsw-alias-label-secondary);font-size:11.5px}',
      '.xiaoai-panel-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;color:var(--dsw-alias-label-secondary);font-size:11.5px;white-space:nowrap;padding-top:2px}',
      '.xiaoai-panel-meta .xiaoai-dot{width:6px;height:6px}',
      '.xiaoai-speakers{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px}',
      '.xiaoai-speaker-chip{max-width:100%;padding:2px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:var(--dsw-alias-bg-layer-2)}',
      '.xiaoai-voice-settings{margin-top:12px;padding:10px 11px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:9px;min-width:0}',
      '.xiaoai-voice-settings > .xiaoai-workspace-form{padding-top:10px;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.xiaoai-command-board{display:flex;flex-direction:column;gap:9px;min-width:0;padding:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 24%,var(--dsw-alias-border-l1));border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 4%,var(--dsw-alias-bg-layer-1))}',
      '.xiaoai-command-board > .xiaoai-workspace-form{padding-top:10px;border-top:1px solid var(--dsw-alias-border-l2)}',
      '.xiaoai-command-board:not(.is-expanded) > :nth-child(n+5):not(.xiaoai-command-more-toggle){display:none}',
      '.xiaoai-command-more-toggle{align-self:flex-end;gap:5px;cursor:pointer}',
      '.xiaoai-command-title{display:flex;align-items:center;gap:7px;font-size:14px;line-height:1.4;font-weight:700;color:var(--dsw-alias-label-primary)}',
      '.xiaoai-command-title::before{content:"";width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-brand-primary)}',
      '.xiaoai-wake-example{margin:0 0 10px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 28%,transparent);border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,transparent);font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary)}',
      '.xiaoai-settings-label{display:block;font-size:13px;line-height:1.4;font-weight:700;color:var(--dsw-alias-label-primary);margin-bottom:5px}',
      '.xiaoai-workspace-form{display:flex;flex-direction:column;min-width:0}',
      '.xiaoai-workspace-row{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}',
      '.xiaoai-workspace-input{flex:1 1 160px;min-width:120px;height:30px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;line-height:1.2;box-sizing:border-box}',
      '.xiaoai-workspace-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.xiaoai-workspace-input:disabled{opacity:.55}',
      '.xiaoai-workspace-input.xiaoai-voice-prompt-input{flex-basis:100%;width:100%;min-height:64px;height:auto;padding:6px 8px;line-height:1.5;resize:vertical}',
      '.xiaoai-btn.xiaoai-workspace-pick,.xiaoai-btn.xiaoai-workspace-save{height:30px;padding:0 10px;font-size:12px;white-space:nowrap}',
      '.xiaoai-btn.xiaoai-workspace-pick{min-width:92px}',
      '.xiaoai-btn.xiaoai-workspace-save{min-width:56px}',
      '.xiaoai-settings-error{font-size:11px;line-height:1.4;color:var(--dsw-alias-state-error-primary)}',
      '.xiaoai-switch{display:inline-flex;align-items:center;justify-content:center;flex:none;width:38px;height:24px;padding:0;border:1px solid transparent;border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:10.5px;line-height:1;cursor:pointer}',
      '.xiaoai-switch-track{position:relative;display:inline-flex;align-items:center;width:26px;height:14px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 42%,transparent);transition:background .12s ease}',
      '.xiaoai-switch-thumb{position:absolute;left:2px;width:10px;height:10px;border-radius:50%;background:var(--dsw-alias-bg-base);box-shadow:0 1px 2px rgba(0,0,0,.2);transition:transform .12s ease}',
      '.xiaoai-switch.is-on{color:var(--dsw-alias-state-success-primary)}',
      '.xiaoai-switch.is-on .xiaoai-switch-track{background:var(--dsw-alias-state-success-primary)}',
      '.xiaoai-switch.is-on .xiaoai-switch-thumb{transform:translateX(12px)}',
      '.xiaoai-switch:disabled{opacity:.55;cursor:default}',
      '.xiaoai-switch:active:not(:disabled){transform:scale(.96)}',
      '.xiaoai-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.xiaoai-settings-hint{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-input-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:8px}',
      '.xiaoai-input-item{padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);min-width:0}',
      '.xiaoai-input-meta{display:flex;justify-content:space-between;gap:8px;margin-bottom:3px;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-input-text{font-size:13px;line-height:1.55;overflow-wrap:anywhere}',
      '.xiaoai-empty{padding:12px 14px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6}',
      '.xiaoai-error{margin-top:8px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);border-radius:8px;color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);font-size:12px;line-height:1.5}',
      '.xiaoai-error-banner{margin:0}',
      '.xiaoai-retry{border:0;background:transparent;padding:0;color:var(--dsw-alias-brand-primary);cursor:pointer;font-size:12px;text-decoration:underline}',
      '.xiaoai-login{padding:14px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2)}',
      '.xiaoai-login-title{font-size:13px;font-weight:600;margin-bottom:4px}',
      '.xiaoai-login-text{font-size:12px;color:var(--dsw-alias-label-secondary);margin-bottom:8px;line-height:1.6}',
      '.xiaoai-login-cmd{display:block;width:100%;margin:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:ui-monospace,Consolas,monospace;font-size:11px;line-height:1.55;overflow-wrap:anywhere;white-space:pre-wrap;user-select:text}',
      '.xiaoai-login-row{display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap}',
      '.xiaoai-login-copied{font-size:11px;color:var(--dsw-alias-state-success-primary)}',
      '.xiaoai-login-form{display:flex;flex-direction:column;gap:8px;margin-top:8px}',
      '.xiaoai-field{display:flex;flex-direction:column;gap:3px}',
      '.xiaoai-field-label{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-input{width:100%;height:34px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}',
      '.xiaoai-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.xiaoai-input:disabled{opacity:.55}',
      '.xiaoai-btn-primary{min-width:92px;color:var(--dsw-alias-bg-base);background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.xiaoai-btn-primary:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 85%,var(--dsw-alias-label-primary))}',
      '.xiaoai-login-fallback{margin-top:10px;font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-login-fallback summary{cursor:pointer}',
      '.xiaoai-login-open-btn{height:30px;min-width:76px;padding:0 14px;font-size:12px}',
      '.xiaoai-modal-backdrop{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.48);backdrop-filter:blur(2px)}',
      '.xiaoai-login-modal{width:min(420px,100%);max-height:min(700px,calc(100vh - 40px));overflow:auto;padding:16px 18px 18px;border:1px solid var(--dsw-alias-border-l2);border-radius:16px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 20px 60px rgba(0,0,0,.35)}',
      '.xiaoai-login-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px}',
      '.xiaoai-login-modal-title{margin:0;font-size:18px;line-height:1.4;font-weight:650}',
      '.xiaoai-login-modal-close{font-size:20px;line-height:1}',
      '.xiaoai-login-methods{display:flex;align-items:center;gap:4px;padding:3px;border-radius:9px;background:var(--dsw-alias-bg-layer-2);margin-bottom:14px}',
      '.xiaoai-login-method{flex:1;height:30px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}',
      '.xiaoai-login-method.is-active{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.12)}',
      '.xiaoai-login-modal .xiaoai-login{padding:0;border:0;border-radius:0;background:transparent}',
      '.xiaoai-qr-login{display:flex;flex-direction:column;align-items:center;gap:10px;padding:4px 0 2px}',
      '.xiaoai-qr-area{position:relative;display:block;margin:0;padding:0;border:0;border-radius:12px;background:transparent;line-height:0;cursor:default;overflow:hidden}',
      '.xiaoai-qr-area.is-refreshable{cursor:pointer}',
      '.xiaoai-qr-area:disabled{opacity:1}',
      '.xiaoai-qr-area:not(:disabled):hover .xiaoai-qr-expired{background:rgba(0,0,0,.72)}',
      '.xiaoai-qr-expired{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:14px;border-radius:12px;background:rgba(0,0,0,.62);color:#fff;font-size:13px;line-height:1.5;font-weight:600;text-align:center}',
      '.xiaoai-qr-image{display:block;width:220px;height:220px;max-width:100%;object-fit:contain;box-sizing:border-box;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:#fff}',
      '.xiaoai-qr-placeholder{display:flex;align-items:center;justify-content:center;width:220px;height:220px;max-width:100%;border:1px dashed var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:20px}',
      '.xiaoai-qr-status{min-height:18px;font-size:12px;line-height:1.5;text-align:center;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-qr-status.is-error{color:var(--dsw-alias-state-error-primary)}',
      '.xiaoai-qr-countdown{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
      '.xiaoai-qr-countdown.is-expiring{color:var(--dsw-alias-state-error-primary);font-weight:600}',
      '.xiaoai-qr-countdown.is-expired{color:var(--dsw-alias-state-error-primary);font-weight:600}',
      '.xiaoai-qr-actions{justify-content:center}',
      '.xiaoai-device-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:12px}',
      '.xiaoai-device{border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:14px 16px;background:var(--dsw-alias-bg-layer-2);min-width:0}',
      '.xiaoai-device[aria-busy="true"]{opacity:.72}',
      '.xiaoai-device-wrap{height:368px;min-height:368px;max-height:368px;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:14px 16px;background:var(--dsw-alias-bg-layer-2);min-width:0}',
      '.xiaoai-device-wrap > .xiaoai-device{flex:1;min-height:0;display:flex;flex-direction:column;border:0;border-radius:0;padding:0;background:transparent;min-width:0}',
      '.xiaoai-device-wrap[data-online="0"] > .xiaoai-device{opacity:.68}',
      '.xiaoai-dev-icon-muted{color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-unsupported{margin-top:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.5}',
      '.xiaoai-state-help{margin:0 0 12px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-dev-ident .xiaoai-dev-badges{margin-left:auto}',
      '.xiaoai-kind-row{display:flex;align-items:center;justify-content:flex-end;gap:6px;margin-top:10px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.xiaoai-kind-label{font-size:10.5px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-kind-select{font:inherit;font-size:11.5px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:2px 6px;height:26px;cursor:pointer}',
      '.xiaoai-kind-select:disabled{opacity:.45;cursor:default}',
      '.xiaoai-kind-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.xiaoai-room + .xiaoai-room{margin-top:16px;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.xiaoai-room-head{display:flex;align-items:center;gap:8px;margin-bottom:10px}',
      '.xiaoai-room-title{margin:0;font-size:13px;font-weight:650;line-height:1.5}',
      '.xiaoai-room-count{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-room-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0 0 14px;padding:0 0 10px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.xiaoai-room-tab{display:inline-flex;align-items:center;gap:4px;padding:5px 10px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:550;line-height:1.4;cursor:grab;user-select:none;transition:background .12s ease,border-color .12s ease,color .12s ease,transform .06s ease}',
      '.xiaoai-room-tab:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);color:var(--dsw-alias-label-primary)}',
      '.xiaoai-room-tab.is-active{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-weight:650}',
      '.xiaoai-room-tab:active{transform:scale(.97)}',
      '.xiaoai-room-tab:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.xiaoai-room-tab-count{font-size:10px;opacity:.72;font-variant-numeric:tabular-nums}',
      '.xiaoai-room-tab.is-dragging{opacity:.5}',
      '.xiaoai-room-tab.is-drop-before{box-shadow:-3px 0 0 0 var(--dsw-alias-brand-primary)}',
      '.xiaoai-room-tab.is-drop-after{box-shadow:3px 0 0 0 var(--dsw-alias-brand-primary)}',
      '.xiaoai-dev-top{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:10px;cursor:grab;user-select:none}',
      '.xiaoai-dev-top:active{cursor:grabbing}',
      '.xiaoai-device-wrap.is-dragging{opacity:.55}',
      '.xiaoai-device-wrap.is-drop-before{box-shadow:inset 4px 0 0 var(--dsw-alias-brand-primary)}',
      '.xiaoai-device-wrap.is-drop-after{box-shadow:inset -4px 0 0 var(--dsw-alias-brand-primary)}',
      '.xiaoai-dev-ident{display:flex;align-items:center;gap:9px;min-width:0;flex:1}',
      '.xiaoai-dev-icon{display:flex;align-items:center;justify-content:center;flex:none;color:var(--dsw-alias-brand-primary)}',
      '.xiaoai-mdi{display:inline-flex;width:26px;height:26px;min-width:26px;flex:none;line-height:0;overflow:visible}',
      '.xiaoai-mdi svg{display:block;width:26px;height:26px;max-width:none;overflow:visible}',
      '.xiaoai-dev-text{min-width:0}',
      '.xiaoai-dev-name{font-size:14px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.xiaoai-dev-sub{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.xiaoai-dev-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;flex:none;margin-left:auto}',
      '.xiaoai-badge{padding:2px 6px;border-radius:5px;font-size:10px;line-height:1.5;white-space:nowrap}',
      '.xiaoai-badge-demo{color:var(--dsw-alias-state-warn-primary);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 9%,transparent)}',
      '.xiaoai-state{font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.xiaoai-state.is-on{color:var(--dsw-alias-state-success-primary)}',
      '.xiaoai-conn-badge{display:inline-flex;align-items:center;justify-content:center;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1.5;white-space:nowrap}',
      '.xiaoai-conn-badge.is-online{background:rgba(52,199,89,.34);color:#0a0a0a}',
      '.xiaoai-conn-badge.is-offline{background:rgba(128,128,128,.55);color:#fff}',
      '.xiaoai-conn-badge.is-unsupported{background:rgba(255,159,67,.42);color:#0a0a0a}',
      '.xiaoai-ir-badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1.5;white-space:nowrap;background:rgba(239,68,68,.36);color:#0a0a0a}',
      '.xiaoai-dev-main{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;flex-wrap:wrap}',
      '.xiaoai-ac-controls{display:flex;flex-direction:column;gap:6px;margin-top:2px}',
      '.xiaoai-ac-card .xiaoai-ac-controls{flex:1;min-height:0;justify-content:space-between}',
      '.xiaoai-ac-power-row{display:flex;justify-content:center;gap:10px}',
      '.xiaoai-btn.xiaoai-ac-btn{height:27px;min-width:56px;padding:0 9px;font-size:12px;border-radius:7px}',
      '.xiaoai-btn.xiaoai-ac-power-btn{min-width:70px;height:27px;font-size:11.5px;padding:0 7px;letter-spacing:.14em}',
      '.xiaoai-btn.xiaoai-ac-power-btn.is-on{color:var(--dsw-alias-bg-base);background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.xiaoai-ac-dial{position:relative;width:220px;height:160px;margin:0 auto;border-radius:50%;background:color-mix(in srgb,var(--dsw-alias-bg-base) 82%,var(--dsw-alias-brand-primary) 18%);box-shadow:0 2px 10px color-mix(in srgb,var(--dsw-alias-label-primary) 10%,transparent)}',
      '.xiaoai-ac-wedge{position:absolute;inset:0;width:220px;height:160px;margin:0;padding:0;border:0;border-radius:0;background:color-mix(in srgb,var(--dsw-alias-bg-base) 78%,var(--dsw-alias-brand-primary) 22%);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1;cursor:pointer;overflow:hidden;transition:filter .08s ease,transform .08s ease;-webkit-appearance:none;appearance:none}',
      '.xiaoai-ac-wedge:hover:not(:disabled){filter:brightness(1.04) saturate(1.15)}',
      '.xiaoai-ac-wedge:focus-visible{filter:brightness(1.05);outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-4px}',
      '.xiaoai-ac-wedge:active:not(:disabled){filter:brightness(.88);transform:scale(.975)}',
      '.xiaoai-ac-wedge:disabled{opacity:.4;cursor:default}',
      '.xiaoai-ac-wedge-top{clip-path:path("M110 80 L32.2 23.4 A110 80 0 0 1 187.8 23.4 Z")}',
      '.xiaoai-ac-wedge-right{clip-path:path("M110 80 L187.8 23.4 A110 80 0 0 1 187.8 136.6 Z");background:color-mix(in srgb,var(--dsw-alias-bg-base) 83%,var(--dsw-alias-brand-primary) 17%)}',
      '.xiaoai-ac-wedge-bottom{clip-path:path("M110 80 L187.8 136.6 A110 80 0 0 1 32.2 136.6 Z")}',
      '.xiaoai-ac-wedge-left{clip-path:path("M110 80 L32.2 136.6 A110 80 0 0 1 32.2 23.4 Z");background:color-mix(in srgb,var(--dsw-alias-bg-base) 83%,var(--dsw-alias-brand-primary) 17%)}',
      '.xiaoai-ac-wedge-label{position:absolute;display:flex;flex-direction:column;align-items:center;gap:2px;pointer-events:none}',
      '.xiaoai-ac-wedge-top .xiaoai-ac-wedge-label{left:50%;top:12px;transform:translateX(-50%)}',
      '.xiaoai-ac-wedge-bottom .xiaoai-ac-wedge-label{left:50%;bottom:10px;transform:translateX(-50%)}',
      '.xiaoai-ac-wedge-left .xiaoai-ac-wedge-label{left:24px;top:50%;transform:translateY(-50%)}',
      '.xiaoai-ac-wedge-right .xiaoai-ac-wedge-label{right:24px;top:50%;transform:translateY(-50%)}',
      '.xiaoai-ac-wedge-caption{font-size:10px;line-height:1.05;opacity:.76;letter-spacing:.03em;white-space:nowrap}',
      '.xiaoai-ac-wedge-glyph{font-size:21px;font-weight:600;line-height:1}',
      '.xiaoai-ac-temp-display{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;box-sizing:border-box;width:62px;height:62px;padding:0;border-radius:50%;background:var(--dsw-alias-bg-layer-2);box-shadow:0 0 0 1px var(--dsw-alias-border-l2),0 3px 9px color-mix(in srgb,var(--dsw-alias-label-primary) 12%,transparent);font-variant-numeric:tabular-nums;pointer-events:none}',
      '.xiaoai-ac-temp-value{display:flex;align-items:baseline;justify-content:center;font-size:25px;line-height:1;font-weight:650}',
      '.xiaoai-ac-fan-signal{display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-brand-primary);line-height:0}',
      '.xiaoai-ac-temp-unit{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);margin-left:2px}',
      '.xiaoai-ac-mode-row{display:flex;justify-content:center;gap:6px;flex-wrap:wrap}',
      '.xiaoai-btn.xiaoai-ac-mode-btn{min-width:70px;height:27px;font-size:11.5px;padding:0 7px}',
      '.xiaoai-btn.xiaoai-ac-mode-btn.is-on{color:var(--dsw-alias-bg-base);background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.xiaoai-reading{min-width:0}',
      '.xiaoai-reading-line{display:flex;align-items:baseline;gap:4px;min-height:32px}',
      '.xiaoai-reading-value{font-size:30px;line-height:1;font-weight:650;font-variant-numeric:tabular-nums;letter-spacing:-.02em}',
      '.xiaoai-reading-unit{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-reading-label{font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:3px;white-space:nowrap}',
      '.xiaoai-controls{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}',
      '.xiaoai-speaker-volume{margin-top:10px}',
      '.xiaoai-card-deepseek{display:flex;flex-direction:column;align-items:stretch;gap:4px;min-width:0;margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.xiaoai-card-deepseek-title{font-size:11px;font-weight:650;line-height:1.4;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-card-deepseek-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}',
      '.xiaoai-card-deepseek-label{min-width:0;font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-card-deepseek-error{margin-top:5px;font-size:11px;line-height:1.4;color:var(--dsw-alias-state-error-primary)}',
      '.xiaoai-volume-head{display:flex;align-items:center;gap:8px;margin-bottom:5px}',
      '.xiaoai-volume-label{flex:1;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-volume-number{font-size:22px;line-height:1;font-weight:650;font-variant-numeric:tabular-nums}',
      '.xiaoai-volume-muted{font-size:11px;font-weight:500;color:var(--dsw-alias-state-warn-primary)}',
      '.xiaoai-slider{display:block;width:100%;height:22px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
      '.xiaoai-slider:disabled{opacity:.45;cursor:default}',
      '.xiaoai-volume-scale{display:flex;justify-content:space-between;gap:8px;margin-top:1px;font-size:10px;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-sync-error{color:var(--dsw-alias-state-error-primary)}',
      '.xiaoai-btn{display:inline-flex;align-items:center;justify-content:center;min-width:34px;height:32px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1;cursor:pointer;transition:background .12s ease,border-color .12s ease,transform .06s ease,filter .06s ease}',
      '.xiaoai-btn:active:not(:disabled){transform:translateY(1px) scale(.97);filter:brightness(.92)}',
      '.xiaoai-btn:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,var(--dsw-alias-bg-base))}',
      '.xiaoai-btn.xiaoai-ac-mode-btn.is-on:hover:not(:disabled){background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}',
      '.xiaoai-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.xiaoai-btn:disabled{opacity:.4;cursor:default}',
      '.xiaoai-btn-power{min-width:54px}',
      '.xiaoai-btn-power.is-on{color:var(--dsw-alias-bg-base);background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.xiaoai-btn-mute.is-on{color:var(--dsw-alias-bg-base);background:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.xiaoai-tv-controls{flex:1;min-height:0;display:flex;flex-direction:column;gap:6px}',
      '.xiaoai-tv-toolbar{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:6px;min-height:32px}',
      '.xiaoai-btn.xiaoai-tv-tool-btn{width:32px;min-width:32px;height:32px;padding:0;border-radius:9px}',
      '.xiaoai-btn.xiaoai-tv-power-btn{justify-self:start}',
      '.xiaoai-btn.xiaoai-tv-source-btn{justify-self:center;min-width:0;height:32px;padding:0 12px;font-size:12px;font-weight:550}',
      '.xiaoai-btn.xiaoai-tv-power-btn.is-on{color:var(--dsw-alias-bg-base);background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.xiaoai-btn.xiaoai-tv-power-btn.is-on:hover:not(:disabled){color:var(--dsw-alias-bg-base);background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.xiaoai-btn.xiaoai-tv-mute-btn{justify-self:end;margin-left:0;color:var(--dsw-alias-label-secondary)}',
      '.xiaoai-btn.xiaoai-tv-mute-btn.is-on{color:var(--dsw-alias-bg-base);background:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}',
      '.xiaoai-btn.xiaoai-tv-mute-btn.is-on:hover:not(:disabled){background:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-bg-base)}',
      '.xiaoai-tv-dial-wrap{flex:1;min-height:0;display:flex;align-items:center;justify-content:center}',
      '.xiaoai-tv-dial{background:color-mix(in srgb,var(--dsw-alias-bg-base) 88%,var(--dsw-alias-brand-primary) 12%)}',
      '.xiaoai-tv-volume-display{gap:1px}',
      '.xiaoai-tv-volume-label{font-size:9.5px;line-height:1.1;font-weight:500;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.xiaoai-tv-volume-label.is-muted{color:var(--dsw-alias-state-warn-primary);font-weight:650}',
      '.xiaoai-toast{padding:9px 12px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,var(--dsw-alias-bg-layer-1));border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 30%,transparent);color:var(--dsw-alias-label-primary);font-size:12px}',
      '.xiaoai-loading{padding:28px 20px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '@media (max-width:720px){.xiaoai-page{padding:18px 14px 28px}.xiaoai-page-title{font-size:21px}.xiaoai-panel{padding:14px}.xiaoai-reading-value{font-size:27px}}',
    ].join('\n')

    function VoiceSettingsBox({ settings, models, onSaveWorkspace, onSaveWakeWord, onSaveStopWord, onSaveStopTaskWord, onSaveConfirmWords, onSaveCancelWords, onSaveTaskTimeout, onSaveVoiceModel, onSaveVoicePrompt }) {
      const currentWorkspace = (settings && settings.workspace) || ''
      const currentWakeWord = (settings && settings.wakeWord) || '思考'
      const currentStopWord = (settings && settings.stopWord) || '停止任务播报'
      const currentStopTaskWord = (settings && settings.stopTaskWord) || '停止任务'
      const currentConfirmWords = Array.isArray(settings && settings.confirmWords)
        ? settings.confirmWords.join('，')
        : '确定，确认，好的，可以，是，好，对'
      const currentCancelWords = Array.isArray(settings && settings.cancelWords)
        ? settings.cancelWords.join('，')
        : '取消，不，不用了，算了，不要，否'
      const currentTaskTimeout = String((settings && settings.taskBroadcastTimeoutMinutes) || 10)
      const currentVoiceModel = settings && settings.voiceModel && settings.voiceModel.provider && settings.voiceModel.model
        ? JSON.stringify([settings.voiceModel.provider, settings.voiceModel.model])
        : ''
      const currentVoicePrompt = (settings && settings.voicePrompt) || ''
      const [draft, setDraft] = useState(currentWorkspace)
      const [wakeDraft, setWakeDraft] = useState(currentWakeWord)
      const [stopDraft, setStopDraft] = useState(currentStopWord)
      const [stopTaskDraft, setStopTaskDraft] = useState(currentStopTaskWord)
      const [confirmDraft, setConfirmDraft] = useState(currentConfirmWords)
      const [cancelDraft, setCancelDraft] = useState(currentCancelWords)
      const [timeoutDraft, setTimeoutDraft] = useState(currentTaskTimeout)
      const [modelDraft, setModelDraft] = useState(currentVoiceModel)
      const [promptDraft, setPromptDraft] = useState(currentVoicePrompt)
      const [savingWorkspace, setSavingWorkspace] = useState(false)
      const [savingWakeWord, setSavingWakeWord] = useState(false)
      const [savingStopWord, setSavingStopWord] = useState(false)
      const [savingStopTaskWord, setSavingStopTaskWord] = useState(false)
      const [savingConfirmWords, setSavingConfirmWords] = useState(false)
      const [savingCancelWords, setSavingCancelWords] = useState(false)
      const [savingTaskTimeout, setSavingTaskTimeout] = useState(false)
      const [savingVoiceModel, setSavingVoiceModel] = useState(false)
      const [savingVoicePrompt, setSavingVoicePrompt] = useState(false)
      const [pickingWorkspace, setPickingWorkspace] = useState(false)
      const [localErr, setLocalErr] = useState('')
      const [voiceRulesOpen, setVoiceRulesOpen] = useState(false)

      useEffect(function () {
        setDraft(currentWorkspace)
      }, [currentWorkspace])

      useEffect(function () {
        setWakeDraft(currentWakeWord)
      }, [currentWakeWord])

      useEffect(function () {
        setStopDraft(currentStopWord)
      }, [currentStopWord])

      useEffect(function () {
        setStopTaskDraft(currentStopTaskWord)
      }, [currentStopTaskWord])

      useEffect(function () {
        setConfirmDraft(currentConfirmWords)
      }, [currentConfirmWords])

      useEffect(function () {
        setCancelDraft(currentCancelWords)
      }, [currentCancelWords])

      useEffect(function () {
        setTimeoutDraft(currentTaskTimeout)
      }, [currentTaskTimeout])

      useEffect(function () {
        setModelDraft(currentVoiceModel)
      }, [currentVoiceModel])

      useEffect(function () {
        setPromptDraft(currentVoicePrompt)
      }, [currentVoicePrompt])

      async function saveWakeWord(e) {
        if (e && e.preventDefault) e.preventDefault()
        const value = wakeDraft.trim()
        if (!value) {
          setLocalErr('唤醒词不能为空')
          return
        }
        setSavingWakeWord(true)
        setLocalErr('')
        try {
          await onSaveWakeWord(value)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingWakeWord(false)
        }
      }

      async function saveStopWord(e) {
        if (e && e.preventDefault) e.preventDefault()
        const value = stopDraft.trim()
        if (!value) {
          setLocalErr('终止播报词不能为空')
          return
        }
        setSavingStopWord(true)
        setLocalErr('')
        try {
          await onSaveStopWord(value)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingStopWord(false)
        }
      }

      async function saveStopTaskWord(e) {
        if (e && e.preventDefault) e.preventDefault()
        const value = stopTaskDraft.trim()
        if (!value) {
          setLocalErr('停止任务词不能为空')
          return
        }
        setSavingStopTaskWord(true)
        setLocalErr('')
        try {
          await onSaveStopTaskWord(value)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingStopTaskWord(false)
        }
      }

      async function saveConfirmWords(e) {
        if (e && e.preventDefault) e.preventDefault()
        const words = confirmDraft.split(/[,，、;；\n]+/).map((w) => w.trim()).filter(Boolean)
        if (!words.length) {
          setLocalErr('确认词不能为空')
          return
        }
        setSavingConfirmWords(true)
        setLocalErr('')
        try {
          await onSaveConfirmWords(words)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingConfirmWords(false)
        }
      }

      async function saveCancelWords(e) {
        if (e && e.preventDefault) e.preventDefault()
        const words = cancelDraft.split(/[,，、;；\n]+/).map((w) => w.trim()).filter(Boolean)
        if (!words.length) {
          setLocalErr('取消词不能为空')
          return
        }
        setSavingCancelWords(true)
        setLocalErr('')
        try {
          await onSaveCancelWords(words)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingCancelWords(false)
        }
      }

      async function saveTaskTimeout(e) {
        if (e && e.preventDefault) e.preventDefault()
        const value = Number(timeoutDraft)
        if (!Number.isInteger(value) || value < 1 || value > 1440) {
          setLocalErr('任务播报时限需为 1–1440 的整数分钟')
          return
        }
        setSavingTaskTimeout(true)
        setLocalErr('')
        try {
          await onSaveTaskTimeout(value)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingTaskTimeout(false)
        }
      }

      async function saveVoiceModel(e) {
        if (e && e.preventDefault) e.preventDefault()
        let selected = null
        if (modelDraft) {
          try {
            const pair = JSON.parse(modelDraft)
            if (Array.isArray(pair) && pair.length === 2) selected = { provider: pair[0], model: pair[1] }
          } catch { selected = null }
        }
        setSavingVoiceModel(true)
        setLocalErr('')
        try {
          await onSaveVoiceModel(selected)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingVoiceModel(false)
        }
      }

      async function saveVoicePrompt(e) {
        if (e && e.preventDefault) e.preventDefault()
        setSavingVoicePrompt(true)
        setLocalErr('')
        try {
          await onSaveVoicePrompt(promptDraft)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingVoicePrompt(false)
        }
      }

      async function saveWorkspace(e) {
        if (e && e.preventDefault) e.preventDefault()
        const value = draft.trim()
        if (!value) {
          setLocalErr('工作区路径不能为空')
          return
        }
        setSavingWorkspace(true)
        setLocalErr('')
        try {
          await onSaveWorkspace(value)
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setSavingWorkspace(false)
        }
      }

      async function pickWorkspace() {
        setPickingWorkspace(true)
        setLocalErr('')
        try {
          const result = await requestPickWorkspace()
          if (result && result.workspace) {
            setDraft(result.workspace)
            await onSaveWorkspace(result.workspace)
          }
        } catch (err) {
          setLocalErr(String((err && err.message) || err))
        } finally {
          setPickingWorkspace(false)
        }
      }

      const voiceModelChoices = (Array.isArray(models) ? models : [])
        .filter((m) => m && m.provider && m.model)
        .map((m) => ({
          provider: String(m.provider),
          model: String(m.model),
          name: String(m.name || m.model),
        }))
      if (currentVoiceModel && !voiceModelChoices.some((m) => JSON.stringify([m.provider, m.model]) === currentVoiceModel)) {
        voiceModelChoices.unshift({
          provider: settings.voiceModel.provider,
          model: settings.voiceModel.model,
          name: settings.voiceModel.model + '（当前已配置）',
        })
      }

      const commandBoard = h(
        'section',
        { className: 'xiaoai-command-board' + (voiceRulesOpen ? ' is-expanded' : '') },
        h('div', { className: 'xiaoai-command-title' }, '语音规范'),
        h('div', { className: 'xiaoai-settings-hint' }, '唤醒词、其它语音口令和语音提示词都在这里设置；当前只显示唤醒词，点「展开其他项」查看全部。示例会随着当前口令更新。'),
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveWakeWord },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-wake-word-input' }, '唤醒词'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h('input', {
              id: 'xiaoai-wake-word-input',
              className: 'xiaoai-workspace-input',
              type: 'text',
              value: wakeDraft,
              disabled: savingWakeWord || savingWorkspace || pickingWorkspace,
              autoComplete: 'off',
              spellCheck: false,
              maxLength: 32,
              placeholder: '例如：思考',
              'aria-label': '语音唤醒词（文本以它开头才会送入对话）',
              onChange: (e) => setWakeDraft(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingWakeWord || savingWorkspace || pickingWorkspace || !wakeDraft.trim(),
            }, savingWakeWord ? '保存中…' : '保存'),
          ),
        ),
        h('div', { className: 'xiaoai-wake-example' }, '唤醒示例：对小爱说「小爱同学，' + (settings.wakeWord || '思考') + ' 今天有什么安排」'),
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveStopWord },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-stop-word-input' }, '终止播报词'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h('input', {
              id: 'xiaoai-stop-word-input',
              className: 'xiaoai-workspace-input',
              type: 'text',
              value: stopDraft,
              disabled: savingStopWord || savingWorkspace || pickingWorkspace,
              autoComplete: 'off',
              spellCheck: false,
              maxLength: 32,
              placeholder: '例如：停止任务播报',
              title: '唤醒后说这个词，可停止当前任务后续的语音播报',
              'aria-label': '语音终止播报词（唤醒后说它，停止当前任务后续播报）',
              onChange: (e) => setStopDraft(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingStopWord || savingWorkspace || pickingWorkspace || !stopDraft.trim(),
            }, savingStopWord ? '保存中…' : '保存'),
          ),
        ),
        h('div', { className: 'xiaoai-wake-example' }, '终止播报示例：对小爱说「小爱同学，' + (settings.wakeWord || '思考') + ' ' + (settings.stopWord || '停止任务播报') + '」'),
        h('div', { className: 'xiaoai-settings-hint' }, '功能：任务播报中说出这句，会立即停掉当前声音，并取消这个任务后续的进度播报和最终结果播报；不会取消任务本身，也不影响其它排队语音。'),
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveStopTaskWord },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-stop-task-word-input' }, '停止任务词'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h('input', {
              id: 'xiaoai-stop-task-word-input',
              className: 'xiaoai-workspace-input',
              type: 'text',
              value: stopTaskDraft,
              disabled: savingStopTaskWord || savingWorkspace || pickingWorkspace,
              autoComplete: 'off',
              spellCheck: false,
              maxLength: 32,
              placeholder: '例如：停止任务',
              title: '唤醒后说这个词，可取消当前正在执行的 DSH 任务',
              'aria-label': '停止任务词（唤醒后说它，取消当前任务本身）',
              onChange: (e) => setStopTaskDraft(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingStopTaskWord || savingWorkspace || pickingWorkspace || !stopTaskDraft.trim(),
            }, savingStopTaskWord ? '保存中…' : '保存'),
          ),
        ),
        h('div', { className: 'xiaoai-wake-example' }, '停止任务示例：对小爱说「小爱同学，' + (settings.wakeWord || '思考') + ' ' + (settings.stopTaskWord || '停止任务') + '」'),
        h('div', { className: 'xiaoai-settings-hint' }, '功能：取消当前正在执行的任务、停止当前播报并回复「已停止当前任务。」；不会删除会话，也不影响其它排队语音。'),
        h('div', { className: 'xiaoai-wake-example' }, '新开对话示例：对小爱说「小爱同学，' + (settings.wakeWord || '思考') + ' 开个新对话」'),
        h('div', { className: 'xiaoai-settings-hint' }, '功能：语音意图识别到明确要求新开对话、重置/清空上下文或归档当前对话时，归档这台音箱的旧对话并立即新建一个空对话；只是换话题不会触发，其它音箱不受影响。'),
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveConfirmWords },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-confirm-words-input' }, '确认词（多个用逗号分隔）'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h('input', {
              id: 'xiaoai-confirm-words-input',
              className: 'xiaoai-workspace-input',
              type: 'text',
              value: confirmDraft,
              disabled: savingConfirmWords || savingWorkspace || pickingWorkspace,
              autoComplete: 'off',
              spellCheck: false,
              maxLength: 200,
              placeholder: '例如：确定，确认，好的',
              title: '需要二次确认时，直接回答这些词就表示确定',
              'aria-label': '二次确认时表示确定的语音词，多个用逗号分隔',
              onChange: (e) => setConfirmDraft(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingConfirmWords || savingWorkspace || pickingWorkspace || !confirmDraft.trim(),
            }, savingConfirmWords ? '保存中…' : '保存'),
          ),
        ),
        h('div', { className: 'xiaoai-wake-example' }, '确认示例：听到确认问题后，直接说「' + ((settings.confirmWords && settings.confirmWords[0]) || '确定') + '」即可，不用再说唤醒词。'),
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveCancelWords },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-cancel-words-input' }, '取消词（多个用逗号分隔）'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h('input', {
              id: 'xiaoai-cancel-words-input',
              className: 'xiaoai-workspace-input',
              type: 'text',
              value: cancelDraft,
              disabled: savingCancelWords || savingWorkspace || pickingWorkspace,
              autoComplete: 'off',
              spellCheck: false,
              maxLength: 200,
              placeholder: '例如：取消，不用了',
              title: '需要二次确认时，直接回答这些词就表示取消',
              'aria-label': '二次确认时表示取消的语音词，多个用逗号分隔',
              onChange: (e) => setCancelDraft(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingCancelWords || savingWorkspace || pickingWorkspace || !cancelDraft.trim(),
            }, savingCancelWords ? '保存中…' : '保存'),
          ),
        ),
        h('div', { className: 'xiaoai-wake-example' }, '取消示例：听到确认问题后，直接说「' + ((settings.cancelWords && settings.cancelWords[0]) || '取消') + '」即可，不用再说唤醒词。'),
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveVoicePrompt },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-voice-prompt-input' }, '语音提示词'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h('textarea', {
              id: 'xiaoai-voice-prompt-input',
              className: 'xiaoai-workspace-input xiaoai-voice-prompt-input',
              rows: 3,
              value: promptDraft,
              disabled: savingVoicePrompt,
              spellCheck: false,
              placeholder: '可选：给语音助手的补充要求，例如回答简短、先给结论。',
              'aria-label': '语音工作会话的补充系统提示词',
              onChange: (e) => setPromptDraft(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingVoicePrompt,
            }, savingVoicePrompt ? '保存中…' : '保存'),
          ),
          h('div', { className: 'xiaoai-settings-hint' }, '只用于语音工作会话；留空保存即清除。'),
        ),
        h('div', { className: 'xiaoai-settings-hint' }, '只有在等待二次确认时，确认词和取消词才可以不带唤醒词直接回答；普通指令仍按唤醒词入口处理。目前把音量调到/调高到 70% 及以上会先进入确认（关闭设备、切换开关、切换信号源仍直接执行）；听到确认问题后直接说确认词或取消词即可了，不用再说唤醒词。'),
        h('button', {
          type: 'button',
          className: 'xiaoai-collapse-toggle xiaoai-command-more-toggle',
          'aria-expanded': voiceRulesOpen,
          onClick: function () { setVoiceRulesOpen(function (open) { return !open }) },
        }, voiceRulesOpen ? '收起其他项' : '展开其他项', h('span', { className: 'xiaoai-collapse-arrow', 'aria-hidden': 'true' }, voiceRulesOpen ? '▾' : '▸')),
      )

      return h(
        'div',
        { className: 'xiaoai-voice-settings' },
        commandBoard,
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveTaskTimeout },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-task-timeout-input' }, '任务播报时限（分钟）'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h('input', {
              id: 'xiaoai-task-timeout-input',
              className: 'xiaoai-workspace-input',
              type: 'number',
              min: 1,
              max: 1440,
              step: 1,
              inputMode: 'numeric',
              value: timeoutDraft,
              disabled: savingTaskTimeout || savingWorkspace || pickingWorkspace,
              autoComplete: 'off',
              placeholder: '10',
              title: '任务进行超过这个分钟数后，不再播报进度和结果，只语音提醒一次',
              'aria-label': '任务播报时限（分钟，1–1440）',
              onChange: (e) => setTimeoutDraft(e.target.value),
            }),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingTaskTimeout || savingWorkspace || pickingWorkspace || !timeoutDraft.trim(),
            }, savingTaskTimeout ? '保存中…' : '保存'),
          ),
        ),
        h('div', { className: 'xiaoai-settings-hint' }, '任务运行超过这个时长后，不再播报进度和最终结果，只语音提醒一次，请到会话查看。'),
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveVoiceModel },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-voice-model-input' }, '语音模型'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h(
              'select',
              {
                id: 'xiaoai-voice-model-input',
                className: 'xiaoai-workspace-input',
                value: modelDraft,
                disabled: savingVoiceModel,
                'aria-label': '语音独立模型（用于意图分类、摘要和语音工作会话）',
                onChange: (e) => setModelDraft(e.target.value),
              },
              h('option', { value: '' }, '跟随当前默认模型'),
              voiceModelChoices.map(function (choice) {
                return h('option', {
                  key: choice.provider + '\u0000' + choice.model,
                  value: JSON.stringify([choice.provider, choice.model]),
                }, choice.name + ' · ' + choice.provider)
              }),
            ),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingVoiceModel,
            }, savingVoiceModel ? '保存中…' : '保存'),
          ),
          h('div', { className: 'xiaoai-settings-hint' }, '独立模型用于语音意图分类、口播摘要和语音工作会话；留空跟随当前默认模型。'),
        ),
        h(
          'form',
          { className: 'xiaoai-workspace-form', onSubmit: saveWorkspace },
          h('label', { className: 'xiaoai-settings-label', htmlFor: 'xiaoai-workspace-input' }, '共享工作区'),
          h(
            'div',
            { className: 'xiaoai-workspace-row' },
            h('input', {
              id: 'xiaoai-workspace-input',
              className: 'xiaoai-workspace-input',
              type: 'text',
              value: draft,
              disabled: savingWorkspace || pickingWorkspace || savingWakeWord,
              autoComplete: 'off',
              spellCheck: false,
              placeholder: '需要配置：请填写或选择共享工作区',
              'aria-label': '所有小爱音箱共享的 DSH 工作区路径',
              onChange: (e) => setDraft(e.target.value),
            }),
            h('button', {
              type: 'button',
              className: 'xiaoai-btn xiaoai-workspace-pick',
              disabled: savingWorkspace || pickingWorkspace || savingWakeWord,
              onClick: pickWorkspace,
            }, pickingWorkspace ? '选择中…' : '选择文件夹…'),
            h('button', {
              type: 'submit',
              className: 'xiaoai-btn xiaoai-workspace-save',
              disabled: savingWorkspace || pickingWorkspace || savingWakeWord || !draft.trim(),
            }, savingWorkspace ? '保存中…' : '保存'),
          ),
        ),
        !currentWorkspace ? h('div', { className: 'xiaoai-settings-hint' }, '尚未配置共享工作区：语音工作请求需要先配置；设备直控不受影响。') : null,
        localErr ? h('div', { className: 'xiaoai-settings-error', role: 'alert' }, localErr) : null,
      )
    }

    function Panel() {
      const [state, setState] = useState(null)
      const [err, setErr] = useState('')
      const [busyMap, setBusyMap] = useState({})
      const [toast, setToast] = useState('')
      const [loggingOut, setLoggingOut] = useState(false)
      const [refreshing, setRefreshing] = useState(false)
      const [refreshingIds, setRefreshingIds] = useState({})
      const [draggingCard, setDraggingCard] = useState(null)
      const [dropTarget, setDropTarget] = useState(null)
      const [draggingTab, setDraggingTab] = useState(null)
      const [dropTab, setDropTab] = useState(null)
      const [roomTab, setRoomTab] = useState('all')
      const [loginOpen, setLoginOpen] = useState(false)
      const [icons, setIcons] = useState({})
      const [settingsOpen, setSettingsOpen] = useState(true)
      const [devicesOpen, setDevicesOpen] = useState(true)
      const seq = useRef(0)
      const uiSaveSeq = useRef(0)
      const volumeQueues = useRef({})
      const toastTimer = useRef(0)

      const load = useCallback(async function () {
        const mine = ++seq.current
        try {
          const data = await fetchState()
          if (mine === seq.current) {
            setState(data)
            setErr('')
          }
        } catch (e) {
          if (mine === seq.current) setErr(String((e && e.message) || e))
        }
      }, [])

      useEffect(function () {
        let alive = true
        load()
        const timer = setInterval(function () {
          if (alive && document.visibilityState !== 'hidden') load()
        }, POLL_MS)
        return function () {
          alive = false
          clearInterval(timer)
        }
      }, [load])

      useEffect(function () {
        let alive = true
        fetchIcons().then(function (map) {
          if (alive) setIcons(map)
        }).catch(function () { /* 保留内联兜底图标 */ })
        return function () { alive = false }
      }, [])

      useEffect(function () {
        return function () {
          if (toastTimer.current) clearTimeout(toastTimer.current)
        }
      }, [])

      const flash = useCallback(function (text) {
        setToast(text)
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(function () { setToast('') }, 2600)
      }, [])

      const layoutAccountId = (state && state.account && state.account.id) || ''

      useEffect(function () {
        const ui = state && state.layout && state.layout.ui
        if (!layoutAccountId || !ui) return
        setSettingsOpen(ui.settingsOpen !== false)
        setDevicesOpen(ui.devicesOpen !== false)
        setRoomTab(typeof ui.roomTab === 'string' && ui.roomTab ? ui.roomTab : 'all')
      }, [
        layoutAccountId,
        state && state.layout && state.layout.ui && state.layout.ui.settingsOpen,
        state && state.layout && state.layout.ui && state.layout.ui.devicesOpen,
        state && state.layout && state.layout.ui && state.layout.ui.roomTab,
      ])

      const saveLayoutUi = useCallback(async function (patch) {
        if (!layoutAccountId) return
        const stamp = ++uiSaveSeq.current
        seq.current += 1
        setState(function (prev) {
          if (!prev) return prev
          const prevUi = (prev.layout && prev.layout.ui) || { settingsOpen: true, devicesOpen: true, roomTab: 'all' }
          return { ...prev, layout: { ...(prev.layout || {}), ui: { ...prevUi, ...patch } } }
        })
        try {
          const data = await requestLayout({ ui: patch })
          if (stamp === uiSaveSeq.current && data.state) {
            seq.current += 1
            setState(data.state)
            setErr('')
          }
        } catch (e) {
          if (stamp === uiSaveSeq.current && e && e.state) {
            seq.current += 1
            setState(e.state)
          }
          flash('界面配置保存失败')
        }
      }, [flash, layoutAccountId])

      function toggleSettingsOpen() {
        const next = !settingsOpen
        setSettingsOpen(next)
        void saveLayoutUi({ settingsOpen: next })
      }

      function toggleDevicesOpen() {
        const next = !devicesOpen
        setDevicesOpen(next)
        void saveLayoutUi({ devicesOpen: next })
      }

      function selectRoomTab(key) {
        setRoomTab(key)
        void saveLayoutUi({ roomTab: key })
      }

      const refreshSpeakers = useCallback(async function (force, notify) {
        setRefreshing(true)
        try {
          const data = await requestSpeakerRefresh(force)
          if (data.state) {
            seq.current += 1
            setState(data.state)
            setErr('')
          }
          if (notify) flash('设备状态已刷新')
          return true
        } catch (e) {
          if (e && e.state) setState(e.state)
          setErr(String((e && e.message) || e))
          return false
        } finally {
          setRefreshing(false)
        }
      }, [flash])

      useEffect(function () {
        // 进入界面只统一查询一次；之后不再常驻轮询设备状态。
        refreshSpeakers(false, false)
      }, [refreshSpeakers])

      const refreshDevice = useCallback(async function (id) {
        setRefreshingIds(function (prev) { return { ...prev, [id]: true } })
        try {
          const data = await requestDeviceRefresh(id)
          if (data.state) {
            seq.current += 1
            setState(data.state)
            setErr('')
          }
          if (data.message) flash(data.message)
          return true
        } catch (e) {
          if (e && e.state) setState(e.state)
          setErr(String((e && e.message) || e))
          return false
        } finally {
          setRefreshingIds(function (prev) {
            if (!prev[id]) return prev
            const next = { ...prev }
            delete next[id]
            return next
          })
        }
      }, [flash])

      const saveVoiceWorkspace = useCallback(async function (workspace) {
        const data = await requestVoiceSettings({ workspace })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('共享工作区已保存')
      }, [flash])

      const saveVoiceWakeWord = useCallback(async function (wakeWord) {
        const data = await requestVoiceSettings({ wakeWord })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('唤醒词已保存')
      }, [flash])

      const saveVoiceStopWord = useCallback(async function (stopWord) {
        const data = await requestVoiceSettings({ stopWord })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('终止播报词已保存')
      }, [flash])

      const saveVoiceStopTaskWord = useCallback(async function (stopTaskWord) {
        const data = await requestVoiceSettings({ stopTaskWord })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('停止任务词已保存')
      }, [flash])

      const saveVoiceConfirmWords = useCallback(async function (confirmWords) {
        const data = await requestVoiceSettings({ confirmWords })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('确认词已保存')
      }, [flash])

      const saveVoiceCancelWords = useCallback(async function (cancelWords) {
        const data = await requestVoiceSettings({ cancelWords })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('取消词已保存')
      }, [flash])

      const saveVoiceTaskTimeout = useCallback(async function (taskBroadcastTimeoutMinutes) {
        const data = await requestVoiceSettings({ taskBroadcastTimeoutMinutes })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('任务播报时限已保存')
      }, [flash])

      const saveVoiceModel = useCallback(async function (voiceModel) {
        const data = await requestVoiceSettings({ voiceModel })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('语音模型已保存')
      }, [flash])

      const saveVoicePrompt = useCallback(async function (voicePrompt) {
        const data = await requestVoiceSettings({ voicePrompt })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash('语音提示词已保存')
      }, [flash])

      const setVoiceSpeaker = useCallback(async function (speakerKey, enabled) {
        const data = await requestVoiceSettings({ speakerKey, enabled: !!enabled })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash((enabled ? '已允许' : '已禁止') + '该音箱接入 DeepSeek')
      }, [flash])

      const setVoiceSpeakerTts = useCallback(async function (speakerKey, enabled) {
        const data = await requestVoiceSettings({ speakerKey, ttsEnabled: !!enabled })
        if (data.state) {
          seq.current += 1
          setState(data.state)
          setErr('')
        }
        flash((enabled ? '已开启' : '已关闭') + '该音箱 DeepSeek 语音播报')
      }, [flash])

      function cardDragStart(e, device) {
        const target = e.target
        if (target && typeof target.closest === 'function' && target.closest('button,a,select,input,textarea')) {
          e.preventDefault()
          return
        }
        setDraggingCard({ id: device.id })
        setDropTarget(null)
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move'
          try { e.dataTransfer.setData('text/plain', device.id) } catch {}
        }
      }

      function cardDragOver(e, device) {
        if (!draggingCard || draggingCard.id === device.id) return
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
        const rect = e.currentTarget.getBoundingClientRect()
        const pos = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
        setDropTarget(function (prev) {
          return prev && prev.id === device.id && prev.pos === pos ? prev : { id: device.id, pos }
        })
      }

      function cardDragLeave(e, device) {
        if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return
        setDropTarget(function (prev) { return prev && prev.id === device.id ? null : prev })
      }

      function cardDragEnd() {
        setDraggingCard(null)
        setDropTarget(null)
      }

      async function cardDrop(e, targetDevice) {
        e.preventDefault()
        const dataId = e.dataTransfer ? e.dataTransfer.getData('text/plain') : ''
        const draggedId = draggingCard && draggingCard.id ? draggingCard.id : dataId
        setDraggingCard(null)
        setDropTarget(null)
        if (!draggedId || draggedId === targetDevice.id) return
        const snap = state && state.devices
        if (!snap) return
        const all = snap.devices || []
        const dragged = all.find((d) => d.id === draggedId)
        const target = all.find((d) => d.id === targetDevice.id)
        if (!dragged || !target) return
        const known = new Set(all.map((d) => d.id))
        const order = []
        for (const id of (state.layout && state.layout.order) || []) {
          if (known.has(id) && !order.includes(id)) order.push(id)
        }
        for (const d of all) if (!order.includes(d.id)) order.push(d.id)
        const from = order.indexOf(draggedId)
        if (from >= 0) order.splice(from, 1)
        const at = order.indexOf(targetDevice.id)
        if (at < 0) return
        const rect = e.currentTarget.getBoundingClientRect()
        const pos = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
        order.splice(pos === 'after' ? at + 1 : at, 0, draggedId)
        try {
          const data = await requestLayout(order)
          if (data.state) {
            seq.current += 1
            setState(data.state)
            setErr('')
          }
          flash('卡片布局已保存')
        } catch (err) {
          if (err && err.state) setState(err.state)
          setErr(String((err && err.message) || err))
        }
      }

      function tabDragStart(e, key) {
        setDraggingTab(key)
        setDropTab(null)
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move'
          try { e.dataTransfer.setData('application/x-xiaoai-tab', key) } catch {}
        }
      }

      function tabDragOver(e, key) {
        if (!draggingTab || draggingTab === key) return
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
        const rect = e.currentTarget.getBoundingClientRect()
        const pos = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
        setDropTab(function (prev) {
          return prev && prev.key === key && prev.pos === pos ? prev : { key, pos }
        })
      }

      function tabDragLeave(e, key) {
        if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget)) return
        setDropTab(function (prev) { return prev && prev.key === key ? null : prev })
      }

      function tabDragEnd() {
        setDraggingTab(null)
        setDropTab(null)
      }

      async function tabDrop(e, targetKey) {
        e.preventDefault()
        const dtKey = e.dataTransfer ? e.dataTransfer.getData('application/x-xiaoai-tab') : ''
        const draggedKey = draggingTab || dtKey
        const rect = e.currentTarget.getBoundingClientRect()
        const pos = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
        setDraggingTab(null)
        setDropTab(null)
        if (!draggedKey || draggedKey === targetKey) return
        const keys = orderedRoomTabs.map((tab) => tab.key)
        const from = keys.indexOf(draggedKey)
        if (from < 0) return
        keys.splice(from, 1)
        const at = keys.indexOf(targetKey)
        if (at < 0) return
        keys.splice(pos === 'after' ? at + 1 : at, 0, draggedKey)
        try {
          const data = await requestLayout({ tabs: keys })
          if (data.state) {
            seq.current += 1
            setState(data.state)
            setErr('')
          }
          flash('标签布局已保存')
        } catch (err) {
          if (err && err.state) setState(err.state)
          setErr(String((err && err.message) || err))
        }
      }

      const act = useCallback(async function (id, action) {
        setBusyMap(function (prev) { return { ...prev, [id]: true } })
        try {
          const data = await sendAction(id, action)
          if (data.state) {
            seq.current += 1
            setState(data.state)
            setErr('')
          }
          const label = data.device && data.device.lastAction ? data.device.lastAction.label : '已执行'
          if (data.device) flash((data.device.name || '设备') + '：' + label)
        } catch (e) {
          if (e && e.state) setState(e.state)
          setErr(String((e && e.message) || e))
        } finally {
          setBusyMap(function (prev) {
            if (!prev[id]) return prev
            const next = { ...prev }
            delete next[id]
            return next
          })
        }
      }, [flash])

      const changeKind = useCallback(async function (id, kind) {
        setBusyMap(function (prev) { return { ...prev, [id]: true } })
        try {
          const data = await sendKind(id, kind)
          if (data.state) {
            seq.current += 1
            setState(data.state)
            setErr('')
          }
          const label = data.device && data.device.lastAction ? data.device.lastAction.label : '已更新'
          if (data.device) flash((data.device.name || '设备') + '：' + label)
        } catch (e) {
          if (e && e.state) setState(e.state)
          setErr(String((e && e.message) || e))
        } finally {
          setBusyMap(function (prev) {
            if (!prev[id]) return prev
            const next = { ...prev }
            delete next[id]
            return next
          })
        }
      }, [flash])

      const updateLogin = useCallback(function (login) {
        if (!login) return
        setState(function (prev) { return prev ? { ...prev, login } : prev })
      }, [])

      const updateLoginQr = useCallback(function (loginQr) {
        if (!loginQr) return
        setState(function (prev) { return prev ? { ...prev, loginQr } : prev })
      }, [])

      const startLogin = useCallback(async function (username, password) {
        try {
          const data = await postLogin('/login/start', { username, password })
          updateLogin(data.login)
          setErr('')
          return data.login
        } catch (e) {
          if (e && e.login) updateLogin(e.login)
          if (e && e.loginQr) updateLoginQr(e.loginQr)
          throw e
        }
      }, [updateLogin, updateLoginQr])

      const startQrLogin = useCallback(async function () {
        try {
          const data = await postLogin('/login/qr/start', {})
          updateLoginQr(data.loginQr)
          setErr('')
          return data.loginQr
        } catch (e) {
          if (e && e.login) updateLogin(e.login)
          if (e && e.loginQr) updateLoginQr(e.loginQr)
          throw e
        }
      }, [updateLogin, updateLoginQr])

      const setSpeakerVolume = useCallback(function (id, volume) {
        return new Promise(function (resolve) {
          let q = volumeQueues.current[id]
          if (!q) {
            q = { running: false, pending: null }
            volumeQueues.current[id] = q
          }
          // 同一台音箱最多只保留一个正在发送的请求；拖动期间新值覆盖尚未发送的旧值。
          if (q.pending && q.pending.resolve) q.pending.resolve(true)
          q.pending = { volume, resolve }
          if (q.running) return
          q.running = true
          ;(async function drain() {
            while (q.pending) {
              const job = q.pending
              q.pending = null
              let ok = true
              try {
                const data = await sendAction(id, 'set_volume', { volume: job.volume })
                if (!q.pending && data.state) {
                  seq.current += 1
                  setState(data.state)
                  setErr('')
                }
              } catch (e) {
                ok = false
                if (!q.pending) {
                  if (e && e.state) setState(e.state)
                  setErr(String((e && e.message) || e))
                  load().catch(function () {})
                }
              }
              // 如果发送期间又拖到新值，这次结果已被覆盖，不把旧请求的失败显示成错误。
              job.resolve(q.pending ? true : ok)
            }
            q.running = false
            if (volumeQueues.current[id] === q) delete volumeQueues.current[id]
          })()
        })
      }, [load])

      const submitLoginOtp = useCallback(async function (code) {
        try {
          const data = await postLogin('/login/otp', { code })
          updateLogin(data.login)
          return data.login
        } catch (e) {
          if (e && e.login) updateLogin(e.login)
          throw e
        }
      }, [updateLogin])

      const cancelLogin = useCallback(async function () {
        const data = await postLogin('/login/cancel', {})
        updateLogin(data.login)
        updateLoginQr(data.loginQr)
        return data.login
      }, [updateLogin, updateLoginQr])

      const closeLoginDialog = useCallback(function () {
        setLoginOpen(false)
        cancelLogin().catch(function () { /* 取消失败时放弃弹窗，不影响主面板 */ })
      }, [cancelLogin])

      const logout = useCallback(async function () {
        if (typeof window.confirm === 'function' && !window.confirm('退出登录并清除本机保存的小米凭据、设备与房间信息？')) return
        setLoggingOut(true)
        try {
          const data = await postLogin('/login/logout', {})
          if (data.state) {
            seq.current += 1
            setState(data.state)
          }
          setErr('')
          setToast('')
        } catch (e) {
          setErr(String((e && e.message) || e))
        } finally {
          setLoggingOut(false)
        }
      }, [])

      const input = state && state.input
      const tokenPresent = !!(input && input.tokenPresent)
      useEffect(function () {
        if (tokenPresent) setLoginOpen(false)
      }, [tokenPresent])
      const info = phaseInfo(input)
      const accountName = state && state.account && typeof state.account.username === 'string'
        ? state.account.username.trim()
        : ''
      const loginStatusLabel = info.label === '已登录' && accountName ? accountName + '已登录' : info.label
      const speakers = (input && input.speakers) || []
      const voiceSettings = (state && state.voiceSettings) || {
        workspace: (state && state.speakerSessions && state.speakerSessions.workspace) || '',
        wakeWord: (state && state.speakerSessions && state.speakerSessions.trigger) || '思考',
        stopWord: '停止任务播报',
        stopTaskWord: '停止任务',
        confirmWords: ['确定', '确认', '好的', '可以', '是', '好', '对'],
        cancelWords: ['取消', '不', '不用了', '算了', '不要', '否'],
        taskBroadcastTimeoutMinutes: 10,
        voiceModel: null,
        voicePrompt: '',
        speakers: {},
        defaultEnabled: true,
        ttsSpeakers: {},
        defaultTtsEnabled: false,
      }
      const devices = (state && state.devices && state.devices.devices) || []
      const rooms = (state && state.devices && state.devices.rooms) || []
      const inventoryLoaded = !!(state && state.devices && state.devices.inventoryLoaded)
      const limits = (state && state.devices && state.devices.limits) || undefined
      const inputSpeakers = speakers.filter(function (speaker) { return speaker && speaker.key })
      const configurableSpeakers = (function () {
        // 有当前账号设备清单时以其为准；MiNA 列表只用来补 speakerKey / 硬件型号。
        if (!inventoryLoaded || !devices.length) {
          return inputSpeakers.map(function (speaker) {
            return { key: speaker.key, deviceId: String(speaker.miotDID || ''), name: speaker.name || '小爱音箱', hardware: speaker.hardware || '' }
          })
        }
        const matched = []
        const used = new Set()
        devices.forEach(function (device) {
          if (device.kind !== 'speaker') return
          const did = String(device.id || '')
          let source = inputSpeakers.find(function (speaker) {
            return !used.has(speaker.key) && speaker.miotDID && String(speaker.miotDID) === did
          })
          if (!source) {
            source = inputSpeakers.find(function (speaker) {
              if (used.has(speaker.key)) return false
              const sameName = speaker.name && device.name && speaker.name === device.name
              const hardware = String(speaker.hardware || '').toLowerCase()
              const model = String(device.model || '').toLowerCase()
              const sameHardware = !!hardware && (model === hardware || model.endsWith('.' + hardware) || model.endsWith(hardware))
              return sameName && (!hardware || sameHardware)
            })
          }
          if (!source) {
            source = inputSpeakers.find(function (speaker) {
              if (used.has(speaker.key)) return false
              const hardware = String(speaker.hardware || '').toLowerCase()
              const model = String(device.model || '').toLowerCase()
              return !!hardware && (model === hardware || model.endsWith('.' + hardware) || model.endsWith(hardware))
            })
          }
          if (!source) return
          used.add(source.key)
          matched.push({
            key: source.key,
            deviceId: did,
            name: device.name || source.name || '小爱音箱',
            hardware: source.hardware || '',
          })
        })
        return matched
      })()
      const speakerControlByDevice = new Map()
      for (const speaker of configurableSpeakers) {
        if (speaker.deviceId) speakerControlByDevice.set(String(speaker.deviceId), speaker)
      }
      const needsLogin = !!input && (input.phase === 'unconfigured' || input.loginRequired)
      // xiaomiio（全屋设备）不做自动续期：过期时 Host 会置位，面板直接要求重新扫码登录。
      const xiaomiioReauthRequired = !!(state && state.xiaomiioAuth && state.xiaomiioAuth.reauthRequired)
      const roomDisplayName = function (room) {
        return room && room.name === '未分配' ? '未分类' : ((room && room.name) || '未分类')
      }
      const roomKeyOf = function (room) {
        return 'room:' + String((room && (room.roomId || room.name)) || '未分配')
      }
      const roomTabLookup = new Map()
      roomTabLookup.set('all', { key: 'all', label: '所有设备', count: devices.length })
      for (const room of rooms) {
        roomTabLookup.set(roomKeyOf(room), {
          key: roomKeyOf(room),
          label: roomDisplayName(room),
          count: (room.devices && room.devices.length) || 0,
        })
      }
      const orderedRoomTabs = []
      const seenRoomTabs = new Set()
      for (const key of ((state && state.layout && state.layout.tabs) || [])) {
        if (roomTabLookup.has(key) && !seenRoomTabs.has(key)) {
          seenRoomTabs.add(key)
          orderedRoomTabs.push(roomTabLookup.get(key))
        }
      }
      for (const [key, tab] of roomTabLookup) {
        if (!seenRoomTabs.has(key)) {
          seenRoomTabs.add(key)
          orderedRoomTabs.push(tab)
        }
      }
      const activeRoomTab = roomTab === 'all' || rooms.some(function (room) { return roomKeyOf(room) === roomTab })
        ? roomTab
        : 'all'
      const visibleRooms = activeRoomTab === 'all'
        ? rooms
        : rooms.filter(function (room) { return roomKeyOf(room) === activeRoomTab })
      const renderDeviceCard = function (device) {
        let deepseekControl = null
        if (device.kind === 'speaker') {
          const speaker = speakerControlByDevice.get(String(device.id || ''))
          if (speaker && speaker.key) {
            const key = speaker.key
            const inputSaved = voiceSettings.speakers && typeof voiceSettings.speakers[key] === 'boolean'
              ? voiceSettings.speakers[key]
              : !(voiceSettings.defaultEnabled === false)
            const outputSaved = voiceSettings.ttsSpeakers && typeof voiceSettings.ttsSpeakers[key] === 'boolean'
              ? voiceSettings.ttsSpeakers[key]
              : voiceSettings.defaultTtsEnabled === true
            deepseekControl = {
              key,
              inputEnabled: inputSaved !== false,
              outputEnabled: outputSaved === true,
              onToggleInput: () => setVoiceSpeaker(key, inputSaved === false),
              onToggleOutput: () => setVoiceSpeakerTts(key, outputSaved !== true),
            }
          }
        }
        return h(DeviceCard, {
          key: device.id,
          device,
          limits,
          icons,
          busy: !!busyMap[device.id],
          refreshing: !!refreshingIds[device.id],
          onRefresh: refreshDevice,
          onAction: act,
          onSetVolume: setSpeakerVolume,
          deepseekControl,
          onKind: changeKind,
          draggingCard: !!(draggingCard && draggingCard.id === device.id),
          dropPos: dropTarget && dropTarget.id === device.id ? dropTarget.pos : null,
          onCardDragStart: cardDragStart,
          onCardDragEnd: cardDragEnd,
          onCardDragOver: cardDragOver,
          onCardDragLeave: cardDragLeave,
          onCardDrop: cardDrop,
        })
      }

      return h(
        'div',
        { className: 'xiaoai-page', 'data-xiaoai-page': '' },
        h(
          'div',
          { className: 'xiaoai-page-inner' },
          h(
            'header',
            { className: 'xiaoai-page-head' },
            h(
              'div',
              null,
              h('div', { className: 'xiaoai-eyebrow' }, 'Xiaoai hub'),
              h('h1', { className: 'xiaoai-page-title' }, '小爱中枢'),
            ),
            h(
              'div',
              { className: 'xiaoai-page-state' },
              h(
                'div',
                { className: 'xiaoai-page-state-actions' },
                h(
                  'span',
                  { className: 'xiaoai-status-pill', title: loginStatusLabel },
                  h('span', { className: 'xiaoai-dot tone-' + info.tone }),
                  h('span', { className: 'xiaoai-status-text' }, loginStatusLabel),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'xiaoai-icon-btn',
                    title: '重新查询设备状态',
                    'aria-label': '重新查询设备状态',
                    disabled: refreshing,
                    onClick: () => refreshSpeakers(true, true),
                  },
                  h(RefreshIcon, { spinning: refreshing }),
                ),
                (!tokenPresent || needsLogin || xiaomiioReauthRequired)
                  ? h('button', {
                      type: 'button',
                      className: 'xiaoai-btn xiaoai-btn-primary xiaoai-login-open-btn',
                      onClick: () => setLoginOpen(true),
                    }, xiaomiioReauthRequired
                      ? '重新扫码登录'
                      : (needsLogin && input && input.phase === 'error' ? '重新登录' : '登录'))
                  : null,
                input && input.tokenPresent && !needsLogin && !xiaomiioReauthRequired
                  ? h('button', {
                      type: 'button',
                      className: 'xiaoai-btn xiaoai-logout-btn',
                      onClick: logout,
                      disabled: loggingOut,
                      title: '清除本机保存的小米登录凭据与设备缓存',
                    }, loggingOut ? '退出中…' : '退出登录')
                  : null,
              ),
              h('span', { className: 'xiaoai-page-state-sub' }, input && input.lastSuccessAt ? '上次同步 ' + fmtTime(input.lastSuccessAt) : '尚未同步'),
            ),
          ),
          err
            ? h(
                'div',
                { className: 'xiaoai-error xiaoai-error-banner', role: 'alert' },
                err,
                ' ',
                h('button', { type: 'button', className: 'xiaoai-retry', onClick: load, title: '重新读取状态' }, '刷新状态'),
              )
            : null,
          xiaomiioReauthRequired
            ? h(
                'div',
                { className: 'xiaoai-error xiaoai-error-banner', role: 'alert' },
                '全屋设备授权已过期，请重新扫码登录（空调、电视和音箱状态查询需要重新授权）。',
                ' ',
                h('button', { type: 'button', className: 'xiaoai-retry', onClick: () => setLoginOpen(true) }, '重新扫码登录'),
              )
            : null,
          !state && !err ? h('div', { className: 'xiaoai-panel xiaoai-loading' }, '正在读取小爱中枢状态…') : null,
          state
            ? h(
                React.Fragment,
                null,
                h(
                  'section',
                  { className: 'xiaoai-panel' + (settingsOpen ? '' : ' xiaoai-collapsed') },
                  h(
                    'div',
                    {
                      className: 'xiaoai-panel-head xiaoai-collapsible',
                      role: 'button',
                      tabIndex: 0,
                      'aria-expanded': settingsOpen,
                      title: settingsOpen ? '点击收起配置' : '点击展开配置',
                      onClick: toggleSettingsOpen,
                      onKeyDown: (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          toggleSettingsOpen()
                        }
                      },
                    },
                    h('h2', { className: 'xiaoai-panel-title' }, '音响智能'),
                    h('span', { className: 'xiaoai-collapse-toggle' }, settingsOpen ? '收起' : '展开', h('span', { className: 'xiaoai-collapse-arrow', 'aria-hidden': 'true' }, '▾')),
                  ),
                  input && input.error && !needsLogin
                    ? h('div', { className: 'xiaoai-error', role: 'status' }, input.error)
                    : null,
                  h(VoiceSettingsBox, {
                    settings: voiceSettings,
                    models: (state && state.voiceModels) || [],
                    onSaveWorkspace: saveVoiceWorkspace,
                    onSaveWakeWord: saveVoiceWakeWord,
                    onSaveStopWord: saveVoiceStopWord,
                    onSaveStopTaskWord: saveVoiceStopTaskWord,
                    onSaveConfirmWords: saveVoiceConfirmWords,
                    onSaveCancelWords: saveVoiceCancelWords,
                    onSaveTaskTimeout: saveVoiceTaskTimeout,
                    onSaveVoiceModel: saveVoiceModel,
                    onSaveVoicePrompt: saveVoicePrompt,
                  }),
                ),
                h(
                  'section',
                  { className: 'xiaoai-panel' + (devicesOpen ? '' : ' xiaoai-collapsed') },
                  h(
                    'div',
                    {
                      className: 'xiaoai-panel-head xiaoai-collapsible',
                      role: 'button',
                      tabIndex: 0,
                      'aria-expanded': devicesOpen,
                      title: devicesOpen ? '点击收起设备' : '点击展开设备',
                      onClick: toggleDevicesOpen,
                      onKeyDown: (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          toggleDevicesOpen()
                        }
                      },
                    },
                    h(
                      'div',
                      null,
                      h('h2', { className: 'xiaoai-panel-title' }, '设备'),
                    ),
                    h(
                      'div',
                      { className: 'xiaoai-panel-meta' },
                      h('span', null, devices.length + ' 台'),
                      h('span', { className: 'xiaoai-collapse-toggle' }, devicesOpen ? '收起' : '展开', h('span', { className: 'xiaoai-collapse-arrow', 'aria-hidden': 'true' }, '▾')),
                    ),
                  ),
                  inventoryLoaded && rooms.length
                    ? h(
                        React.Fragment,
                        null,
                        h(
                          'div',
                          { className: 'xiaoai-room-tabs', role: 'tablist', 'aria-label': '按房间查看设备' },
                          orderedRoomTabs.map(function (tab) {
                            const key = tab.key
                            const active = activeRoomTab === key
                            const cls = 'xiaoai-room-tab' +
                              (active ? ' is-active' : '') +
                              (draggingTab === key ? ' is-dragging' : '') +
                              (dropTab && dropTab.key === key ? ' is-drop-' + dropTab.pos : '')
                            return h(
                              'button',
                              {
                                key: key,
                                type: 'button',
                                role: 'tab',
                                draggable: true,
                                title: tab.label + ' · 拖动可调整标签顺序',
                                className: cls,
                                'aria-selected': active,
                                onClick: function () { if (!draggingTab) selectRoomTab(key) },
                                onDragStart: function (e) { tabDragStart(e, key) },
                                onDragOver: function (e) { tabDragOver(e, key) },
                                onDragLeave: function (e) { tabDragLeave(e, key) },
                                onDragEnd: tabDragEnd,
                                onDrop: function (e) { tabDrop(e, key) },
                              },
                              tab.label,
                              h('span', { className: 'xiaoai-room-tab-count' }, String(tab.count)),
                            )
                          }),
                        ),
                        activeRoomTab === 'all'
                          ? h(
                              'div',
                              { className: 'xiaoai-device-grid' },
                              devices.map(renderDeviceCard),
                            )
                          : visibleRooms.map(function (room) {
                              return h(
                                'div',
                                { className: 'xiaoai-device-grid', key: roomKeyOf(room) },
                                ((room.devices && room.devices) || []).map(renderDeviceCard),
                              )
                            }),
                      )
                    : h('div', { className: 'xiaoai-empty' }, needsLogin ? '登录小米账号后会自动获取设备与房间。' : '还没有设备清单，请稍后刷新或重新登录。'),
                ),
                toast ? h('div', { className: 'xiaoai-toast', role: 'status' }, toast) : null,
                loginOpen
                  ? h(LoginDialog, {
                      expired: (input && input.phase === 'error') || xiaomiioReauthRequired,
                      login: state.login,
                      loginQr: state.loginQr,
                      onStart: startLogin,
                      onOtp: submitLoginOtp,
                      onQrStart: startQrLogin,
                      onCancel: cancelLogin,
                      onRefresh: load,
                      onClose: closeLoginDialog,
                    })
                  : null,
              )
            : null,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-xiaoai-hub')
        style.textContent = CSS
        document.head.appendChild(style)
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () { style.remove() }
          }, 'dsh-xiaoai-hub: 样式')
        }
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('sidebar.panellist', function () {
          return slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 12, label: '小爱中枢' },
            SidebarIcon,
          )
        })
        slots.inject('main', function () {
          return slots.register(
            { name: 'main', key: PANEL_ID },
            Panel,
          )
        })
      },
    }
  },
})
