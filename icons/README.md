# 小爱中枢 icon 仓库

所有图标素材统一放这个目录，不再把图标散落在插件根目录或业务代码里。

## 目录

```
icons/
├─ plugin.svg              DSH 插件管理页展示的插件图标（package.json 的 ./icon 指向它）
├─ mdi-map.json            设备类型 → MDI 图标名映射
├─ device-models.json       具体设备型号 → MDI 图标名映射
├─ LICENSE-MDI.txt         Pictogrammers / Material Design Icons 许可
└─ devices/
   ├─ ac.svg               mdi:air-conditioner
   ├─ tv.svg               mdi:television
   ├─ speaker.svg          mdi:speaker
   ├─ other.svg            mdi:help-circle-outline
   ├─ remote.svg           mdi:remote（备用）
   └─ models/              具体型号图标，文件名 = 小米云 model
      ├─ miir.aircondition.ir02.svg     mdi:air-conditioner
      ├─ miir.tv.ir01.svg               mdi:television
      ├─ xiaomi.wifispeaker.lx06.svg    mdi:speaker
      ├─ xiaomi.wifispeaker.l05c.svg    mdi:speaker
      ├─ chuangmi.camera.051a01.svg     mdi:cctv
      ├─ zimi.mosq.v2.svg               mdi:bug
      ├─ mijia.watch.n62.svg            mdi:watch
      ├─ xiaomi.magic_touch.yb01.svg    mdi:vibrate
      └─ mphone.phone.online.svg        mdi:cellphone
```

## 以后加具体型号图标

- 约定放 `icons/devices/models/<model>.svg`，文件名直接用小米云 `device_list` 的 `model`。内置了一组常见型号图标：
  - `miir.aircondition.ir02.svg`
  - `miir.tv.ir01.svg`
  - `xiaomi.wifispeaker.lx06.svg`
  - `xiaomi.wifispeaker.l05c.svg`
- 匹配顺序：`models/<model>.svg` 型号图标 → `devices/<kind>.svg` 类型兜底 → 界面内联图标。
- MDI 图标已下载到 `devices/*.svg`（`fill="currentColor"`，跟随主题变色）；同名文件会被 Host 读取并通过 `/api/xiaoai-home/icons` 发给客户端。
- 具体型号建议用 SVG，能跟随主题变色。
- 不要把官方 App 的图标资源直接拷进来分发；自绘或确认可再分发许可的才放这里。

当前界面图标：Host 读取 `icons/devices/models/<model>.svg` 和 `icons/devices/<kind>.svg`（当前都为开源 MDI 映射）→ 客户端渲染；文件缺失时回退 client.js 内联线描。插件管理页图标用 `plugin.svg`。
