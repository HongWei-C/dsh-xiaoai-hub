# 小爱中枢 · dsh-xiaoai-hub

把小米小爱音箱接入 DeepSeek Harness（DSH）的插件：对小爱说唤醒词，就能把这句话交给独立的 DSH 会话处理、把回复读出来，并在侧栏面板里集中控制米家设备。

> 非小米官方项目。依赖小米云的非公开接口，接口或风控变化可能导致部分功能失效。

## 功能

- **语音进入 DSH 会话**：只有以唤醒词（默认「思考」）开头的识别文本才进入对话；每台音箱各自维护 session，重启后可恢复。
- **语音播报**：可按音箱开启 AI 回复朗读；支持长回复摘要、长任务进度播报、停止任务和音量 ≥ 70% 二次确认。
- **设备面板**：按小米家房间展示设备并支持拖动排序。原生小爱音箱可调音量/静音，红外空调和电视可真实下发；其它设备仅展示或回退本地状态。
- **AI 工具**：注册 `xiaoai_ac`、`xiaoai_tv`、`xiaoai_speaker`，agent 可以查询和控制设备。
- **账号登录**：面板内支持小米扫码登录或账号密码登录，密码不落盘。

## 快速开始

准备：可运行的 DSH（带 Web UI）；一台支持的米家小爱音箱；一个带 `aiohttp` 的 Python 环境（默认取 `D:\ai\venv\Scripts\python.exe`，可用 `XIAOAI_PYTHON` 指定）。

1. 把仓库放到 DSH 工作区的 `plugin/dsh-xiaoai-hub/`，在 DSH 的插件管理中启用（或添加该本地目录）。
2. 侧栏出现「小爱中枢」后打开面板，点击「登录」，**扫码登录**小米账号（也可以切换账号密码登录）。
3. 登录后可以看到账号下的音箱、家电和房间。对已接入的音箱说：
   > 小爱同学，思考 今天有什么安排

   只有以当前唤醒词开头的文本会被插件接管，其它语音仍由小爱原生处理。
4. 在音箱卡片底部打开「输出」开关，AI 的回复才会由这台音箱播报（默认关闭）。
5. 在「语音规范」和「设备」区域可以修改唤醒词、共享工作区、每台音箱的输入/输出开关、任务播报时限等。

## 配置

插件默认配置在 `cordis.patch.yml`：不指定 `workspace` 时使用插件所在的 DSH 工作区；闲置 30 分钟回收语音会话；单音箱队列上限 20 条。需要覆盖时在 profile 的配置里写：

```yaml
- id: dsh-xiaoai-hub
  config:
    workspace: 'D:\my-workspace'   # 可选：所有音箱的语音会话共用；支持绝对/相对路径或 ~
    sessionIdleTimeout: 1800000    # 可选：空闲回收阈值（毫秒）
    maxQueue: 20                   # 可选：单音箱待处理语音上限
```

常用环境变量：`XIAOAI_HOME`（运行数据目录，默认 `products/tmp/xiaoai-home`）、`XIAOAI_PYTHON`（登录脚本使用的 Python）、`XIAOAI_TOKEN_PATH`（临时 token 文件位置）。

## 安全与边界

- token 保存在 DSH credentials 服务中；账号密码不写入文件、日志或状态快照。
- 带唤醒词的事件必须通过局域网安检：音箱 IP 与本机同网段、可 ping 通、ARP MAC 与云端一致，否则丢弃。跨公网的语音控制不会触发。
- 语音播报默认关闭，需要逐台开启。插件不保存历史录音，只处理小米 ASR 后的识别文本。
- `vendor/miservice/` 及其设备控制依赖上游非公开接口，存在随时失效的风险。
- 更细的行为、接口列表和已知限制见 [docs/DESIGN.md](docs/DESIGN.md)。

## 兼容性

为了不让已有安装重新登录或丢数据，以下内部标识保留旧名：credentials 键 `dafeiyu-xiaoai/mi-token`、运行目录 `products/tmp/xiaoai-home`、HTTP 路由前缀 `/api/xiaoai-home`。

## 开发

主要文件：`index.js`（Host 入口）、`client.js`（面板）、`lib/`（语音会话、设备控制、登录等）、`bin/`（小米登录脚本）、`test/`（Node 内置测试）。

```powershell
$tests = (Get-ChildItem -LiteralPath .\test -Filter '*.test.mjs').FullName
node --test $tests
```

登录相关测试会启动 Python 子进程，默认用 `XIAOAI_PYTHON` 指定的解释器；未设置时使用 `D:\ai\venv\Scripts\python.exe`。

## 许可

MIT，见 [LICENSE](LICENSE)。`vendor/miservice/` 与 `icons/` 中的第三方内容见各自目录的许可文件。
