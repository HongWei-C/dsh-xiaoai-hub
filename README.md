# 小爱中枢 · dsh-xiaoai-hub

把小米小爱音箱接入 DeepSeek Harness（DSH）的插件：对小爱说唤醒词，就能把这句话交给独立的 DSH 会话处理、把回复读出来，并在侧栏面板里集中控制米家设备。

> 非小米官方项目。依赖小米云的非公开接口，接口或风控变化可能导致部分功能失效。

## 功能

- **语音进入 DSH 会话**：只有以唤醒词（默认「思考」）开头的识别文本才进入对话；每台音箱各自维护 session，重启后可恢复。
- **语音新开对话**：明确说「开个新对话」「把当前对话归档」「清空上下文」这类话时，意图路由会识别为 `new_session`：把这台音箱正在用的旧会话在 DSH 里归档，并立即新建一个空会话；其它音箱不受影响。只是换个话题聊、或让你写一段「新对话」的开场白，不会触发。
- **语音播报**：可按音箱开启 AI 回复朗读；支持长回复摘要、长任务进度播报、停止任务和音量 ≥ 70% 二次确认。
- **设备面板**：按小米家房间展示设备并支持拖动排序。原生小爱音箱可调音量/静音，红外空调和电视可真实下发；其它设备仅展示或回退本地状态。
- **AI 工具**：注册 `xiaoai_ac`、`xiaoai_tv`、`xiaoai_speaker`，agent 可以查询和控制设备。**每次 AI 工具调用（包括 list/status）前都先过局域网安全门**：至少一台账号下的小爱音箱必须在本机同网段、可 ping 通、ARP MAC 与云端一致；不通过就返回错误，不执行任何控制或查询。
- **账号登录**：面板内支持小米扫码登录或账号密码登录，密码不落盘。
- **重启后保持登录**：token 等凭据保存在 DSH credentials 服务的 grant 记录 `dafeiyu-xiaoai/mi-token` 里，跨 DSH 重启保留；插件在 `inject` 里声明了 `credentials`，冷启动会等凭据服务就绪后才 `apply`，不会因启动顺序误判未登录（正常不用每次重启重新扫码；只有令牌过期或凭据被清除时才需要重登）。
- **令牌自动续期（语音输入用的 `micoapi`）**：serviceToken 过期导致 MiNA 返回 HTTP 401 时，Host 用登录时保存的 `passToken` 自动换新 `micoapi` 令牌并立即重试，不需要重新扫码；只有 `passToken` 本身失效才提示重新登录。续期有时会被小米 STS 瞬时 401 拒绝，轮询会继续重试直到成功。状态记在 `work/token-refresh.json`（时间、次数、错误文字和脱敏步骤，不含令牌）。**全屋设备用的 `xiaomiio` 令牌不做自动续期**（2026-12-28 主人决定：一次授权能用很久，过期就直接重新扫码登录）：MiIO 返回 401/403 时，面板横幅直接提示「全屋设备授权已过期，请重新扫码登录」，页头按钮变成「重新扫码登录」；扫码登录保存新凭据后自动恢复。

## 依赖

目前这是 **DSH 直接加载的源码插件**：没有构建步骤，也没有 `dist` 等生成产物，`index.js` / `client.js` 就是入口，不需要 `npm install`。发给别人后，对方需要准备：

| 依赖 | 要求 | 用途 |
|---|---|---|
| DeepSeek Harness | 带 Web UI；当前在 `0.3.0-rc.3` 上验证 | Host/Client 运行时，以及 `webServer`、`credentials`、`tools`、`llm`、`agents` 等内置服务；无需另装其它 DSH 插件 |
| Node.js | 使用 DSH 自带运行时（测试用 v24.14.0） | Host 与测试；源码只依赖 Node 内置模块，页面用的 React 由 DSH 提供 |
| Python | Python 3 + `aiohttp` + `yarl`（测试用 3.12.14 / aiohttp 3.14.5 / yarl 1.25.1） | 小米扫码与账号密码登录；`python -m pip install -r requirements.txt` |
| 系统命令 | `ping`、`arp` | 语音与设备控制的局域网安检 |
| 小米账号和设备 | 支持的小爱音箱及米家设备 | 云接口登录、读取语音输入、控制设备 |
| 模型 | DSH 中至少有一个可用的 LLM | 语音意图分类、长回复口播摘要和语音对话 |
| 网络 | 能通过 HTTPS 访问小米云（`account.xiaomi.com`、`api.io.mi.com`、`api2.mina.mi.com` 等） | 登录、设备清单、输入轮询、控制与播报 |

**Python 环境**：仓库不再写死任何作者机器路径。登录脚本按下面顺序自动找解释器，优先选已装 `aiohttp`、`yarl` 的那个：

1. 配置项 `pythonPath` 或环境变量 `XIAOAI_PYTHON`
2. 环境变量 `PYTHON` / `PYTHON3`，以及 `VIRTUAL_ENV` / `CONDA_PREFIX` 对应的虚拟环境
3. `PATH` 里的 `python3` / `python`（Windows 最后再试 `py -3`）

**不会**扫描当前目录、插件目录或上级目录里的 `.venv`/`venv`/`env`，避免误选无关项目的环境；想用项目自己的虚拟环境，请显式设置 `XIAOAI_PYTHON` 或配置 `pythonPath`。

需要显式指定时（例如自己另有虚拟环境）：

```powershell
# Windows PowerShell
$env:XIAOAI_PYTHON = 'C:\Python312\python.exe'
# Linux / macOS
export XIAOAI_PYTHON=/path/to/python3
```

`vendor/miservice`（MiService 3.0.1，已做本地兼容补丁）已经随仓库附带，不需要单独 pip 安装；图标依赖见 [LICENSE-MDI.txt](icons/LICENSE-MDI.txt)。

## 快速开始

准备：可运行的 DSH（带 Web UI）；一台支持的米家小爱音箱；一个带 `aiohttp` 的 Python 3 环境（自动发现；也可用 `pythonPath` 配置或 `XIAOAI_PYTHON` 指定）。

1. 把仓库放到 DSH 工作区的 `plugin/dsh-xiaoai-hub/`，在 DSH 的插件管理中启用（或添加该本地目录）。
2. 侧栏出现「小爱中枢」后打开面板，点击「登录」，**扫码登录**小米账号（也可以切换账号密码登录）。
3. **先配置共享工作区**：在「音响智能」面板的「共享工作区」填写路径或点「选择文件夹…」并保存。默认**没有**工作区，不会再自动使用插件所在目录；未配置时语音工作请求会提示先配置，设备直控仍可用。
4. 登录后可以看到账号下的音箱、家电和房间。对已接入的音箱说：
    > 小爱同学，思考 今天有什么安排

   只有以当前唤醒词开头的文本会被插件接管，其它语音仍由小爱原生处理。
   想重新开始聊时可以说：**「小爱同学，思考 开个新对话」**（或「把当前对话归档，重新开始」）；旧对话会进入 DSH 的归档会话，下一句进入新的空对话。归档不是删除，可在 DSH 里取消归档找回旧对话。
5. 在音箱卡片底部打开「输出」开关，AI 的回复才会由这台音箱播报（默认关闭）。
6. 在「语音规范」和「设备」区域可以修改唤醒词、共享工作区、每台音箱的输入/输出开关、任务播报时限等。

## 配置

插件默认配置在 `cordis.patch.yml`：**共享工作区默认未配置，需要先设置，不再默认使用插件所在目录**；未配置时面板的共享工作区显示「需要配置」，语音工作请求会提示先配置（设备直控仍可用）。闲置 30 分钟回收语音会话（只卸下内存里的 live agent，保留映射与磁盘对话；有进行中/排队任务的音箱不会被回收）；单音箱队列上限 20 条。需要覆盖时在 profile 的配置里写：

```yaml
- id: dsh-xiaoai-hub
  config:
    workspace: 'D:\my-workspace'   # 推荐显式配置：所有音箱的语音会话共用；支持绝对/相对路径或 ~；不配则需在面板里填写
    pythonPath: 'C:\Python312\python.exe'  # 可选：登录脚本的 Python；不填则自动发现
    sessionIdleTimeout: 1800000    # 可选：空闲回收阈值（毫秒）
    maxQueue: 20                   # 可选：单音箱待处理语音上限
```

运行数据默认放在插件仓库内的 `work/`（已加入 `.gitignore`），由插件启动时自动创建；可用 `XIAOAI_HOME` 改到别处。常用环境变量：`XIAOAI_HOME`（运行数据目录，默认 `<插件目录>/work`）、`XIAOAI_PYTHON`（覆盖登录脚本自动发现的 Python）、`XIAOAI_TOKEN_PATH`（临时 token 文件位置，默认 `work/mi.token`，清单也写在 token 同级）。

## 常见问题

- **登录提示「未找到可用的 Python 解释器」**：`PATH` 里可能只有 Windows 的应用商店占位（`WindowsApps\python.exe`，0 字节、退出码 9009），或者找到的 Python 没装依赖。请用真实 Python 3 执行 `python -m pip install -r requirements.txt`，并把 `XIAOAI_PYTHON` / 配置项 `pythonPath` 指向它；修改 PATH 或环境变量后需要重启 DSH。
- **语音工作请求提示先配置共享工作区**：到「音响智能」面板的「共享工作区」填写或选择目录保存；默认不会使用插件所在目录。设备直控不受此限制。
- **提示「局域网安全门未通过」**：本机必须和至少一台账号下的小爱音箱在同一局域网，且本机 `ping` 可达、ARP MAC 与云端一致；跨网络或没有本地可达音箱时，语音控制、面板控制与 `xiaoai_*` 工具都会被拒绝。
- **终端脚本登录了但面板还显示未登录 / 拖动卡片提示「尚未登录小米账号」**：卡片布局按小米账号保存，没读到登录凭据时 `POST /layout` 会返回这个错误。运行中的插件每 1.5 秒会检查终端登录脚本留下的 `work/mi.token` 并自动接管，稍等 1~2 秒即可恢复，不用重启 DSH；登录按钮统一在页头右上角。
- **语音突然不进 DSH / 面板报「小米云请求失败：MiNA 设备列表 HTTP 401」**：小米 `micoapi` serviceToken 过期。插件会用 `passToken` 自动续期并重试；轮询期间可能先看到「小米服务令牌续期 HTTP 401」，等小米 STS 恢复后会自动续上并恢复正常。若提示重新扫码登录，说明 `passToken` 也失效了，在面板点「登录」重新扫码即可。`work/token-refresh.json` 里有最近一次续期的结果和脱敏步骤。
- **空调/电视控制或音箱状态查询报「全屋设备授权已过期，请在小爱中枢面板重新扫码登录」**：全屋设备用的 `xiaomiio` 授权过期了，插件不会自动续期。面板此时会显示同样的横幅和「重新扫码登录」按钮，页头按钮也变成「重新扫码登录」；点开用米家 App 扫码确认即可重新授权（同时换新 `micoapi` 和 `xiaomiio`），设备不会丢。
- **播报断句怪 / 多念一个「来源」**：已修复 `toSpeechText` 的口播清理——去掉中文与数字间 Markdown 残留空格（读成「2028年」「6月23日」），来源/引用类链接标签不朗读，换行和列表项转为句读，长文本截断落在句末标点。

## 安全与边界

- token 保存在 DSH credentials 服务中；账号密码不写入文件、日志或状态快照。
- 带唤醒词的事件必须通过局域网安检：音箱 IP 与本机同网段、可 ping 通、ARP MAC 与云端一致，否则丢弃。跨公网的语音控制不会触发。**所有设备控制入口都受同一局域网安全门保护**：包括普通 DSH 会话的 `xiaoai_*` 设备工具、面板的 `/devices/action`、语音设备直控最终调用的 `actDevice()`。判据是账号下至少一台小爱音箱在本机同网段、可 ping 通、ARP MAC 与云端一致（作为本机位于家庭局域网的依据，5 秒缓存）；`actDevice()` 在查设备/执行任何 action 前先检查，不通过返回「局域网安全门未通过…」且不改状态；工具层在 list/status 也先检查。遥控端/另一台网络上的设备就算用了同账号，也没有本机局域网内可达的小爱音箱可作为通过依据，因此会被拒绝。语音输入输出开关、唤醒词等语音专用配置不影响这条工具/面板通道，但不再绕过局域网门。
- 语音播报默认关闭，需要逐台开启。插件不保存历史录音，只处理小米 ASR 后的识别文本。
- `vendor/miservice/` 及其设备控制依赖上游非公开接口，存在随时失效的风险。
- 更细的行为、接口列表和已知限制见 [docs/DESIGN.md](docs/DESIGN.md)。

## 兼容性

为了不让已有安装重新登录或丢数据，以下内部标识保留旧名：credentials 键 `dafeiyu-xiaoai/mi-token`、HTTP 路由前缀 `/api/xiaoai-home`。升级旧版时，把旧默认运行目录 `products/tmp/xiaoai-home` 里的数据迁移到插件仓库的 `work/`；`XIAOAI_HOME` 仍可指回任意目录。

## 开发

主要文件：`index.js`（Host 入口）、`client.js`（面板）、`lib/`（语音会话、设备控制、登录等）、`bin/`（小米登录脚本）、`test/`（Node 内置测试）。

```powershell
$tests = (Get-ChildItem -LiteralPath .\test -Filter '*.test.mjs').FullName
node --test $tests
```

登录会话相关测试改用 `test/fake-child-process.js` 的进程内假子进程，验证密码/验证码的 JSON-lines 协议、扫码状态机和错误提示归类，不再启动真实 Python，因此在受限沙箱里也能完整运行。真实登录仍需 Python（依赖与查找顺序见上）；登录失败的提示归类在 Host 的 `lib/login-errors.js`，Python 仅经本机管道回传原始失败信息，Host 只把固定提示写进状态快照。

测试临时目录统一创建在插件仓库的 `work/tmp/` 下（已 gitignore，不再写系统 TEMP）；Python 登录子进程设置 `PYTHONDONTWRITEBYTECODE=1` 且脚本禁止写 `.pyc`，不会在 `bin/`、`vendor/` 留下 `__pycache__`。

## 许可

MIT，见 [LICENSE](LICENSE)。`vendor/miservice/` 与 `icons/` 中的第三方内容见各自目录的许可文件。
