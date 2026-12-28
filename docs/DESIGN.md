# 小爱中枢 · 详细设计说明

> 这份文档面向维护者，记录逐项行为、接口和边界。快速上手请看仓库的 [README](../README.md)。

DSH 插件：小爱音箱输入进入各自独立的 DSH 对话 session，同时在「小爱中枢」面板查看输入流和控制设备卡片。

> 仓库与插件包名现为 `dsh-xiaoai-hub`。为了不破坏已有登录状态，DSH credentials 键沿用旧名 `dafeiyu-xiaoai/mi-token`，本地 HTTP 路由前缀仍是 `/api/xiaoai-home`。运行数据默认改到插件仓库内的 `work/`（已 gitignore）；旧版 `products/tmp/xiaoai-home` 数据需一次性迁移到 `work/`。

## 现在做了什么

- **音响智能（已实现，需登录）**
  - 在 Host 进程里轮询小米云的对话记录，拿到的是小米 ASR 之后的 `query` 文本，不接触音频。
  - 首次成功看到某台音箱时只记当前游标，不会把启动前的历史语音当新输入。
  - 支持你手上的 LX01、L05C、LX06；也会过滤出账号下其它已知小爱型号。
  - 最近 30 条输入只放内存，在主面板展示最近 6 条；上方可看到已发现的小爱音箱。
  - 不是所有识别文本都会送进对话：只有 trim 后以**当前唤醒词（默认「思考」，可在「音响智能」面板修改）**开头且后面还有内容的文本才触发，即「唤醒词xxxx」；`xxxx` 不能为空（默认唤醒词下支持 `思考帮我查天气`、`思考 帮我查天气`、`思考：帮我查天气` 等写法；唤醒词不在开头如「请思考…」不触发）。送入对话的是去掉唤醒词及紧随分隔空白/冒号后的 `xxxx`；其他识别文本只留在最近输入列表（详见下面的「语音接入 DSH 对话」）。
- **语音接入 DSH 对话（`lib/speaker-session-bridge.js`）**
  - 每台音箱一个独立 session，sessionKey 是稳定但不暴露原始 deviceId 的 `speakerKey`（deviceId 的 SHA-256 前 16 位）；`speakerKey → sessionId` 存 `speaker-sessions.json`，sessionId 用 `session-<uuid>`，插件重启后恢复同一个对话。
  - **工作区分组**：仅给 `meta.cwd` 不会让直接 `agents.create` 出来的 session 进入侧栏工作区。bridge 创建/恢复 session 后通过 `workspaceRegistry.resolveByPath(workspace)`（找不到则 `workspaceRegistry.create(workspace)`）拿到 Workspace，再 `workspace.attachSession(sessionId)` 挂进分组；启动时 `reconcileWorkspace()` 会把 `speaker-sessions.json` 中已存在但还挂在「未分组」的同工作区旧语音 session 补挂到当前工作区。
  - **所有音箱共用同一个工作区，可在「音响智能」面板里直接配置**：可手写路径后点「保存」，也可点「选择文件夹…」弹出 Windows 系统文件夹选择窗口（Host 通过 DSH `directoryPicker` 的 native 能力 `/voice/pick-workspace`，选完自动保存；取消不改变设置）。保存后立即 `POST /voice/settings {workspace}` 生效并持久化到 `voice-settings.json`（覆盖插件默认 `config.workspace`/`cwd`；**未配置时没有默认目录，面板显示「需要配置」，语音工作请求提示先配置，设备直控仍可用**）。创建 session 时把该绝对路径写入 `meta.cwd`；工作区改变会卸下旧 live 会话，下次输入为新对话使用新工作区，旧对话保留在原工作区不自动删除。
  - 新事件在 `XiaomiInputService.onEvent` 里交给 bridge；**不带唤醒词的文本不由插件接入或代答，仍由小爱音箱原生控制/原生语音处理**。带唤醒词的文本先检查该音箱的「允许/禁止接入 DeepSeek」独立开关（默认允许，`POST /voice/settings {speakerKey,enabled}`，持久化到 `voice-settings.json`），禁止的音箱直接丢弃新输入/待处理队列并卸下 live 会话；仍允许的音箱再用 `parseThinkingTrigger(text, wakeWord)` 过滤：只有开头为当前唤醒词（`voiceSettings.wakeWord`，默认「思考」，面板 `POST /voice/settings {wakeWord}` 可改并持久化）且还有内容的文本才排队并去掉该唤醒词前缀（以及紧随其后的空白/冒号/逗号等分隔）。同一音箱串行（`followup` 后 `whenIdle` 才放下一条），不同音箱各自独立互不阻塞。排队后的每条正文先交给**语音意图路由**做一次结构化分类（`lib/voice-intent.js`，通过 DSH `llm.stream` 调当前默认 DeepSeek 模型，一次性请求、不写 session 日志）：`route=device` 时只允许当前已接入设备对应的白名单写动作（开关、温度、风档、模式、音量、静音、信号源等），插件通过现有 `actDevice` 直接执行，不创建/进入 DSH 工作会话，结果可用时直接播报；设备未接入、目标不明确等 `route=reply` 只回一句提示（播报关闭时按工作类处理）；其它 `route=work` 才把原正文以 `role:'user'` 的 UserMessage 进入正常 DSH session，由该音箱的默认 agent/模型处理。分类请求超时、不可用或输出非法时安全退回 `route=work`，不会丢语音；设备动作编号、设备 id、温度和音量参数都经白名单/范围校验，模型不能执行编造的 action。查询设备状态/设备清单走 `route=work`，由 DSH 的设备工具处理。分类请求会带上完整连续文本和**发声音箱所在房间**（由 speakerKey→MiNA/设备清单映射）；一段话可以返回并按顺序执行多个动作。用户省略房间时按当前房间选设备，当前房间只有唯一同类设备时即使模型标错也会被纠正到当前房间；明确说出别的房间时才允许控制别处。`route=new_session`（明确要求新开/重开对话、清空/重置上下文、归档当前对话）由 bridge 归档旧 session 并立即新建空 session，见下面的「语音新开对话」；分类输出非法或不认识的路由仍退回 `work`。
  - **语音播报**：`speakerKey` 经 `inputService` 的 MiNA 音箱清单映射到原生小爱设备，再用 MiNA `mibrain text_to_speech` 让**发起这条语音的那台音箱**朗读。每次真正发 `text_to_speech` 之前，先读一次 `player_get_play_status`：只有 `status=1`（且不在本服务刚发出的 DeepSeek TTS 预计播放窗口内，避免把上一条排队输出误判成原生回复）才尝试打断原生输出——先调用一次 `mibrain / stop_tts`；该型号返回不支持（实测 LX06 code101/code900）时只兜底调用一次 `mediaplayer / player_play_operation stop`（已实测原生 TTS 的 status 会从 1→0）。**成功打断原生的这一条播报会在正文前加「智能介入。」；没有可打断的原生输出不加，已在播放的本服务上一条排队输出被停掉也不加。每个播报请求最多这两次顺序兜底，不设轮询、不设定时器反复打断。**随后马上发 DeepSeek 的 `text_to_speech`。工作类回复在 `whenIdle` 后取本轮新增的 `assistant/message` 最后一个文本块、去掉 Markdown/代码块；**清理后超过 120 字会调用一次默认模型做口播摘要**（保留结论、关键数字和待确认事项，1–3 句、最多 120 个汉字，不照读原文），摘要失败才用本地截断兜底。**结果播报硬上限 200 字（含「智能介入」前缀和截断提示语）；过程播报硬上限 50 字（含前缀）；`SpeakerService.speak` 会按总上限再次截断。**设备直控则朗读设备名+动作结果（例如「客厅空调，目标温度 26°C」）；失败只记 `lastSpeakError`/`speakErrors`，不影响设备动作。**长任务进度**：工作类 turn 开始后先等 20 秒（`progressIntervalMs`）播第一次，之后间隔按 `progressBackoffFactor=1.5` 渐进拉长（20→30→45→67.5→101.25→151.875 秒……），每次播报「任务进行中，已用时约 N 秒……」（有工具调用时附已执行步数），不阻塞任务；`whenIdle` / 停止命令 / 时限到达时清计时器。**播报时限 `taskBroadcastTimeoutMinutes` 默认 10 分钟，可在「音响智能」面板「任务播报时限（分钟）」输入+保存（1–1440 整数分钟，持久化到 voice-settings.json）。** 到时限只语音提醒一次（「任务已超过 N 分钟，后续不再播报，请到会话查看。」，按过程播报 50 字上限），并取消当前任务后续的进度和最终结果播报；不取消任务本身。**语音停止命令**：唤醒词后正文为当前终止播报词（`voiceSettings.stopWord`，默认「停止任务播报」，可在面板输入+保存并持久化；尾部标点忽略）时在 `enqueue` 直接拦截，不进入队列、不走意图分类；它只取消当前这一任务的后续进度/最终播报，并立即停止正在播放的声音，不取消 DSH 任务、不删除队列里的其它语音任务。每台音箱有独立「DeepSeek 语音播报」输出开关（`POST /voice/settings {speakerKey,ttsEnabled}` 持久化；默认关闭，关闭后仍可直控设备，只是不出声）。**这个开关只控制插件通过 MiNA 主动播报的 DeepSeek 输出语音，不改音量/静音，不拦截音箱自己原生处理语音产生的原生回复。**
  - 新对话创建时若 `sessionTitle` 服务可用，把标题固定为「小爱语音 · 音箱名」，方便在 DSH 侧栏里找。
  - **定时闲置清理**：参考 QQ 机器人 `IdleEvictor`，每 60 秒扫一次；超过 `sessionIdleTimeout`（默认 30 分钟，**最低也会保持 30 分钟**，更短的配置会被提升到 1800000ms；0 仍表示不自动清理）没有活动的 live 会话才会被 `cancel` + `dispose` 卸下；`speaker-sessions.json` 的映射与磁盘上的对话保留，下一条语音会 resume 同一 session。正在处理语音、队列里还有待处理消息或正在创建/恢复 session 的音箱不算闲置，`sweep` 会跳过，避免长任务运行超过 30 分钟被中途 `cancel`/`dispose`；任务结束并闲置超过阈值后才回收。插件热卸载时也会取消/dispose 所有 live 会话。
  - **语音新开对话（`route=new_session`）**：意图提示词只有四种路由 `device`/`reply`/`new_session`/`work`。只有用户明确要求开启新对话/新聊天、重新开始一段对话、清空/重置/忘掉当前上下文或归档当前对话时，模型才返回 `{"route":"new_session"}`；只是讨论「新对话」、写对话开场白、普通换话题仍是 `work`。bridge 收到 `new_session` 后：先调 `workspaceRegistry.archiveSession(旧sessionId, {stopActivity:true})` 写入 DSH 的持久归档集合（不是删除，可从归档找回；同时取消 pin），再卸下旧 live agent、清掉这台音箱的 `speaker-sessions.json` 映射，并立即用当前工作区创建一个空的 `小爱语音 · 音箱名` 新 session；新开语音本身不写进任何会话。归档失败时保留旧对话原样、不新建；旧 session 已不存在（`WorkspaceUnknownSessionError`）时按缺失处理，清掉旧映射后仍可新建。播报关闭时仍会执行归档/新建，只是不朗读确认语。该口令和普通语音一样按音箱队列串行处理，不会抢断正在跑的上一条任务。
- 「音响智能」面板的文本设置只保留唤醒词+唤醒示例、终止播报词（默认「停止任务播报」）输入保存、共享工作区；**每台音响的 DeepSeek 输入/输出开关已迁到该音响的设备卡片上**（卡片底部 `DeepSeek` 小标题下分两行：第一行「输入 · 语音接入AI分析」+ 独立开关，第二行「输出 · AI分析结果播报」+ 独立开关）。只给有对应 `speakerKey` 的 `kind==='speaker'` 卡片显示，其它设备类型不显示。原来的副标题、登录状态行、最近输入卡片列表等不再在该面板显示（最近输入仍保留在 `GET /state` 的 `input.recent` 供调试）。配置项标题（「唤醒词」「终止播报词」「共享工作区」）用 13px 加粗字体，配置内容保持正常字号；每个配置项标题上方有 border-top 明显分隔线。唤醒示例的文案随当前唤醒词实时变化。**音箱列表以当前账号设备清单（`devices[]` 中 `kind==='speaker'` 的设备）为准**，用 MiNA 小爱列表的 `miotDID`/名称/硬件型号匹配出稳定 `speakerKey` 并绑定到对应卡片，不是写死的列表；未加载设备清单时才退回 MiNA 账号列表。`GET /state` 的 `voiceSettings` 给出工作区、默认开关、每音箱覆盖值；`speakerSessions` 提供 live/持久 session、queued、delivered/created/resumed/evicted/dropped/blocked/ignored、lastError 等诊断字段。
- **设备清单（真实小米云数据 + 房间分组）**
  - 登录后由 `xiaomi-devices.json` / `xiaomi-rooms.json` 提供账号下设备与小米家的房间。设备面板顶部是类似主标题的房间标签行：**所有设备、各房间、未分类（原「未分配」）**，每个标签带设备数；默认「所有设备」，这时所有卡片按账号布局顺序排成**一个扁平的网格，不再显示房间标题/房间分组**；点击具体房间标签则只显示该房间的卡片，也不再显示原来的房间标题（标签本身已带房间名和台数）。未分配房间在标签显示为「未分类」。
  - 每张设备卡右上角都有「设备类型」下拉：**空调 / 电视 / 音响 / 未分类**，手动改的类别存到本地 `devices.json`，以后按 did 保留。
  - 自动猜测：`miir.aircondition.*` → 空调，`miir.tv.*` → 电视，`xiaomi.wifispeaker.*` → 音响，其他先「未分类」。
  - 重新登录脚本更新清单文件后，下一次 2 秒状态轮询会自动读到新设备/房间，不用重启插件。
- **设备卡片（分类型控制层）**
  - 空调：卡片按主人设计重排（见下一条），原生 `miir.aircondition.ir02` 已接真实小米云红外下发；电视：原生米家红外 `miir.tv.ir01` 已接真实小米云红外动作（电源/音量±/静音/信号源切换）；音响已接真实小米 MIoT/MiNA。
  - **空调卡片布局**：设备名/图标/标签信息区置顶，下方控制区用 `flex:1` 填补剩余卡片高度。设备信息下方是 220×160px 椭圆控制盘：**四个按钮本身各占椭圆的 1/4**（`clip-path:path(...)` 四段 90° 扇形，外缘为椭圆弧），上扇区「温度＋」、下扇区「温度－」、左扇区「风力−」、右扇区「风力＋」；中心 62px 小圆显示温度，温度下面用 4 根信号强度柱（类似 5G 信号图标，逐档点亮）显示风力，两者只在本地记录为开启时显示。椭圆盘**下方居中**是合并的电源按钮（本地关闭时显示「开 启」发 `power_on`→turn-on(aiid=6)，开启时显示「关 闭」发 `power_off`→turn-off(aiid=5)，始终不用切换命令），按钮宽高/字号与「制热模式」等模式按钮一致。温度写绝对目标 `ir-temperature`(siid=2 piid=2)，风力走 fan-speed-down(aiid=1)/fan-speed-up(aiid=2)。底排「自动模式 / 制热模式 / 制冷模式」写 `ir-mode`(siid=2 piid=1) 0/1/3；初始默认自动模式（旧缓存里未主动发过模式命令的 cool 也会迁移成 auto）。所有按钮都有 `:active` 按压缩放+变暗反馈。真实下发走小米云；`miir.aircondition.ir02` 的 `ir-mode`/`ir-temperature` 是 write-only（getProps 返回 -704030013），不能回读真实运行状态，state 是最后一次成功下发后的本地记录（无凭据或非原生机型回退本地）。
  - **风力显示**：中心温度下方改为 4 根信号强度柱图标（类似 5G 信号，当前档位为 `fanLevel` 1–4 对应点亮 1–4 格，tooltip 仍写「风力 N档」）；`fan_speed_up` / `fan_speed_down` 在 1–4 档内增减并同步显示，到边界时按钮禁用。每次发送 `power_on`（即使本地记录已是开启）都把 `fanLevel` 重置为最小 1 档。红外控制器没有可读风速属性，这是按操作维护的本地档位记录。
  - **电视卡片布局**：形如空调的椭圆按键页。设备信息下方控制区左上角是图标式电源开关（按本地记录显示开/关状态，点击分别下发 `power_on`→turn-on(aiid=5) / `power_off`→turn-off(aiid=6)）；其右侧是「信号源」按钮（发 `input_source_switch`→input-source-switch(aiid=9)，只能循环切换不能指定具体接口）；工具条右侧保留图标式静音按钮（mute aiid=7 / unmute aiid=8）。下方椭圆盘只保留左扇区「音量−」(aiid=3) 和右扇区「音量＋」(aiid=4)，上/下扇区为空没有按钮；椭圆中心显示音量数值，静音时下方显示「静音」。所有图标/扇区按钮保留按压反馈。
  - **音响音量查询改为按需**：不再常驻轮询设备状态。面板挂载时统一调用一次 `POST /speakers/refresh`（`force:false`）查所有原生小爱音箱；右上角新增小刷新图标，点击走 `force:true` 重新查询并采用设备实际读数。AI 工具 `xiaoai_speaker list/status` 也只在这时按需拉一次，不恢复常驻轮询。
  - **卡片内单设备刷新**：空调卡片和原生音响卡片的右上角徽章区各有一个小的刷新图标。音响单设备刷新走 `/devices/refresh` → 只强制查询这一台音箱的音量；空调刷新走小米云设备清单只更新「在线/离线」位。只读探测确认 `miir.aircondition.ir02` 的 `ir-mode` / `ir-temperature` 是 write-only（getProps 返回 -704030013），所以红外空调的运行状态（开关/目标温度）不能回读，刷新不会伪造这些值。AI 工具 `xiaoai_ac refresh` / `xiaoai_speaker refresh` 也走同一个单设备刷新入口。
- **卡片与标签栏拖动排序**：卡片顶部的设备信息区（设备名/图标及空白处，不含刷新按钮等交互控件）可按住拖动；指针落在目标卡片左/右半边决定插到前/后，松手后 `POST /layout` 保存。在「所有设备」扁平网格里可以跨原房间拖动（只改卡片顺序，不改小米家的房间归属），在具体房间标签内则只重排该房间。房间标签栏（含「所有设备」、各房间、未分类）本身也可按住标签左右拖动，标签有透明度/左右插入线反馈，松手后同样 `POST /layout`（body 的 `tabs` 数组）保存。设备顺序 `order` 与标签顺序 `tabs` 都按小米账号 `userId` 存进运行目录的 `device-layouts.json`，后续 `snapshot` 返回并在界面恢复；新设备/缺失 id/新房间标签自动补到末尾，再次进入页面仍恢复。**同一个账号条目还保存 `ui`：`settingsOpen`（配置区是否展开）、`devicesOpen`（设备区是否展开）、`roomTab`（设备卡片当前默认所在房间标签，如 `all` 或 `room:<房间id/名>`）。** 点击折叠或切换房间时通过 `POST /layout {ui:{...}}` 保存；`GET /state` 的 `layout.ui` 返回并在该账号进页面时恢复，切账号各自独立。`/layout` 会校验 `roomTab` 必须在当前账号房间标签里。
  - **音响写入**：拖动条只更新本地数字，**松手（或键盘抬起）才发送一次** `set_volume`；读取用 MIoT v2 `prop/get` 的 `speaker.volume`，写入用 MiNA `player_set_volume`（`media=app_ios`）。MiNA 接受后先乐观显示目标值并标 `statePending`；之后等待初始 5 秒，再每 3 秒查询一次，最多 30 秒窗口，只有 MIoT 读数真正等于目标值才清 pending；期间旧读数不覆盖显示值、不弹错误。30 秒窗口结束仍 pending 就停止自动查询，之后由刷新图标/再次操作确认。实测 LX06 音量范围 6–100，L05C 5–100。手动改类的非原生设备仍用本地状态。
  - **静音 / 取消静音**：MIoT `speaker.mute` 在实机上恒为 true、写入不生效；写音量 0 也会被音箱固件夹到下限。改走小爱官方文本指令 `execute-text-directive`（`silent=true`）分别发「关闭声音 / 打开声音」：LX06 用 `siid=5 aiid=5`，L05C 用 `siid=5 aiid=4`。静音状态没有可回读属性，由插件本地记标记。
  - **查询防串扰**：同一台音响的下发串行排队；每台设备有版本号，操作开始/结束时抬版本，正在飞行中的旧查询结果回来会被丢弃；客户端同一台设备最多保留一个在途音量请求。30 秒确认窗口内的旧读数不覆盖 pending 目标。
  - 小米接口没有单独的「有线音量」属性；有线连接的 AUX 音源音量不在小爱接口里（主人确认不处理）。
  - 原生空调/电视/音响已真实下发；未登录、非原生型号或本地演练仍回退本地状态；离线设备按钮禁用。
  - 设备状态只有「在线 / 离线」：在线徽章为半透明绿底黑字，离线为半透明灰底白字。
  - 未分类（暂不支持操作）的设备会在在线/离线状态旁额外显示「不支持」徽章：半透明橙底黑字。
  - 红外控制的设备（`miir.*` 型号或 `ir.` 开头的 did）会在状态旁显示「红外」标签；红外目前只用于**空调、电视**两类。卡片内不再写状态提醒。原生空调/电视已真实下发但 write-only 不能回读，显示的是最后一次成功下发后的状态；音响音量来自 MIoT 查询。
  - 未分类设备可以先用下拉改成三类之一，才出现对应的本地操作。
  - 设备卡片统一为固定 368px 高、等宽网格；卡片内只在设备状态旁显示「红外」标签，不写状态说明文字。
  - 每个设备类型单独一个文件：`lib/device-types/ac.js`（空调）、`tv.js`、`speaker.js`（音响）、`other.js`（未分类）。每类自己实现初始状态、范围限制与 `execute(state, action, args)` 控制接口；`lib/demo-devices.js` 只做清单、分组和分发。
  - 以后接真实设备时替换各类型模块里的 `execute()` 下发部分即可，UI 和 AI 工具共用同一个入口。
- **AI 可调用的控制工具**
  - Host 自动注册三个 DSH Agent 工具：`xiaoai_ac`、`xiaoai_tv`、`xiaoai_speaker`，分别对应空调/电视/音响。
  - 每个工具支持 `list`（查设备和 did）、`status`，以及该类型自己的动作；单台设备可用名称或 did 指定，只有一台时 `device` 可省略。
  - 需要参数的接口：空调 `set_temperature`（`temperature` 16–30），电视/音响 `set_volume`（`volume` 0–100）。
- 工具和网页卡片走同一个控制入口：原生空调走真实 MIoT 动作/属性下发，原生小爱音箱走真实 MIoT 读取 + MiNA 写入 + 文本指令静音（返回 `localOnly: false`）；原生电视（`miir.tv.ir01`）走真实红外动作 `mi.action(did, 2, aiid, [])`，返回 `localOnly: false`；未登录或非原生型号仍回退本地状态。
  - 每个类型的 `ai.reference` 都有参考调用；Host 会把参考命令拼进对应 DSH 工具描述。
- **DSH 侧栏入口 + 主面板**
  - 注册了 `sidebar.panellist`（图标 + 标签「小爱中枢」，id=`xiaoai`）和 `main`（key=`xiaoai`）：点侧栏入口，中央主面板切换到小爱中枢，和 QQ 机器人同一套导航方式。
- 主面板用音响智能状态、最近识别文本、设备卡片。约 1.2 秒自动刷新一次；不占浮层。
  - 全部样式用 `--dsw-alias-*` 主题 token。

明确不做：免唤醒连续对话、主人声纹。还没做：自然插话打断（边说边停；目前是唤醒词终止播报词/停止任务指令）、其它设备类型的接入。音量调到/调高到 70% 及以上需要二次确认，但确认时不用唤醒词，直接回答确认/取消词即可；关闭设备、切换开关、切换信号源仍经显式语音动作白名单校验后直接执行。设备执行层只覆盖账号下已接入的原生音响、空调和电视；其它设备仍未接，红外空调/电视状态不能回读。语音意图路由、长文本摘要、渐进进度播报、停止播报/停止任务、独立语音模型/提示词和 MiNA 逐音箱播报已接入（见下）。

## 首次使用：登录小米账号

**首选：点页头右上角的「登录」打开弹窗，可选扫码或账号密码。** 未登录或登录失效时只在页头右上角显示「登录」/「重新登录」按钮，「音响智能」区域不再重复放登录按钮；点击后弹出模态登录框，默认是「扫码登录」，也可切到「账号密码登录」。

### 方式一：扫码登录（默认）

1. 弹窗自动向 `account.xiaomi.com/longPolling/loginUrl` 申请二维码并显示；用手机**米家 App 扫一扫**并确认登录。二维码只保存在 Host 内存状态，完成/取消/过期立即清掉，不写日志。
2. Host 启动 `bin/xiaoai_qr_login.py` 子进程，长轮询 `lp` 等扫码结果；成功后用小米账号 `passToken` 分别换 `micoapi`（小爱云端输入）和 `xiaomiio`（全屋设备）的 `serviceToken`，再写与密码登录同格式的临时 token、`xiaomi-devices.json`、`xiaomi-rooms.json`。
3. `POST /api/xiaoai-home/login/qr/start` 生成/重新生成二维码；`loginQr` 状态（`starting` → `waiting` → `working` → `saving` → `done` / `error`）在 `GET /state` 里轮询。等待扫码时按二维码 `expiresAt` 显示「二维码将在 N 秒后失效」倒计时（≤10 秒转红提醒）；倒计时归零即把二维码区域盖成「已失效，点击刷新」，后台已发 `qr_expired` 时同样显示失效遮罩。失效/失败后，点击二维码区域会先取消旧扫码（若还在）再调用 `/login/qr/start` 生成新二维码，不必只找下方按钮；下方「重新生成二维码」也仍可用。关闭弹窗、切到密码登录或调用 `/login/cancel` 会取消扫码子进程。
4. 扫码登录不知道用户输入的账号名，token 的 `username` 记为 `小米账号<userId>`；密码登录仍保存登录表单输入的账号名。

### 方式二：账号密码登录

1. 切到「账号密码登录」标签，输入小米账号（手机号 / 邮箱 / 小米 ID）和密码，点「登录」。与扫码登录互斥，已有扫码在进行时需先等它完成或取消。
2. Host 把凭据通过 stdin 交给 `bin/xiaoai_login_stdio.py` 子进程（内置 MiService 3.0.1 + 登录 Python 环境里的 aiohttp；Python 解析优先 `config.pythonPath` / `XIAOAI_PYTHON`，否则自动找当前环境，见 README；账号密码**不放进命令行参数、不写文件、不进日志、不进状态快照**）。登录失败的归类在 Host 的 `lib/login-errors.js`：Python 只在失败时经本机 stdout 管道回传 `code:"login_failed_raw"`、原始失败文本和 `otpRequested`，Host 据此生成固定提示，只把提示放进状态；只有 `otpRequested` 且错误确为验证码错误才提示验证码，密码错误 `70016` 一律归为账号密码失败，原始异常不进快照也不写日志。
3. 如果小米要求短信或邮箱验证码，表单会切成验证码输入；输入后继续。支持取消和超时（5 分钟）。若小米要求 captcha 或手机确认界面，可能失败，重试或改用终端备用方式。
4. 登录成功后会同时申请 `micoapi` 和 `xiaomiio`，并写 `xiaomi-devices.json`、`xiaomi-rooms.json`。
5. 两种登录的 token 都会被存进 **DSH credentials 服务**的记录 `dafeiyu-xiaoai/mi-token`（历史键名，为兼容已有登录数据而保留；`grant` 类型），临时 `mi.token` 随即删除。
6. **重启后保持登录（credentials 依赖）**：插件导出 `inject = ['webServer', 'credentials']`，由 Cordis 等 credentials 本地提供方激活后才调用 `apply`；不要在插件入口用 `ctx.get('credentials')` 的一次性结果（冷启动时服务可能尚未激活，会得到 `undefined` 并一直当成未登录）。`apply` 拿到的 credentials 服务负责跨重启读写同一条 grant 记录；如果没有这个依赖，每次冷启动都会误显示未登录，用户被迫重新扫码。
7. **micoapi serviceToken 自动续期**：登录拿到的 `micoapi` serviceToken 是短效令牌（约一天），过期后 MiNA 返回 HTTP 401。输入轮询遇到 401/403 时，`XiaomiTokenManager` 用 credentials 里的 `passToken` 按 MiService 的 `serviceLogin → security token service` 流程换新 `micoapi`（内存里手动跟随重定向并收集 `Set-Cookie`），经 `credentials.modifyRecord` 写回后立刻重试一次；并发调用共享同一次续期。小米 STS 有时会瞬时 401/5xx，这种情况不判成登录失效，轮询会继续重试，直到成功或 `passToken` 失效。续期状态写 `work/token-refresh.json`（时间、次数、错误文字和脱敏步骤，不含令牌）。`passToken` 失效（serviceLogin code≠0）时抛 `XIAOMI_RELOGIN_REQUIRED`，输入状态标 `tokenProblem`，面板提示重新扫码登录。HTTP 401/403 归为 `XIAOMI_AUTH`。**设备控制用的 `xiaomiio` 不自动续期**（主人 2026-12-28 决定：一次授权能用很久，过期直接重新扫码登录）：`MiioClient` 收到 HTTP 401/403 或业务 `code=401/403` 时抛 `XIAOMI_RELOGIN_REQUIRED`（固定提示「全屋设备授权已过期，请在小爱中枢面板重新扫码登录」），并通过 `onAuthError` 回调让 Host 置 `xiaomiioAuth.reauthRequired=true`（状态快照 `/state` 带 `xiaomiioAuth.at`）；面板显示授权过期横幅，页头和横幅都提供「重新扫码登录」。重新扫码成功保存新凭据或退出登录时清掉；任意 Miio 请求成功也清掉。空调/电视工具和音箱状态查询把同一句提示带回给调用方。

**安全说明**：密码方式下，密码只在本机 DSH Host 与登录子进程的内存里经过一次；浏览器提交后表单即清空密码。若浏览器提示保存密码，建议选「不保存」。登录子进程的 stdout 只回传状态，stderr 原始内容不转发。DSH credentials 里的 token 不会展示到界面或日志。登录成功会保存登录时输入的账号名（仅用于页头显示「用户名已登录」），不保存密码；较早的旧 token 没有这个字段，需重新登录一次才会显示用户名。终端登录脚本也写同样的 `username` 字段。扫码方式不经过密码输入，二维码/登录 URL 仅在 Host→本机浏览器状态里短期存在，完成后清掉；仍属于小米非公开账号接口，可能受接口变更/风控/过期影响。

**退出登录**：已登录时页面右上角有「退出登录」按钮。确认后会删除 credentials 里的 `dafeiyu-xiaoai/mi-token`（历史键名不变）、清掉 `xiaomi-devices.json` / `xiaomi-rooms.json` / 本地设备类别与状态、清空最近输入与会话游标；页面回到「登录」按钮，不再显示原设备信息，点按钮再打开登录弹窗。重新登录才会重新拉取设备、房间并生成缓存。

**终端备用方式**（仍保留）：

```powershell
python ./plugin/dsh-xiaoai-hub/bin/xiaoai_login.py
```

- 终端脚本用 getpass 隐藏密码输入；成功后写 `work/mi.token` 和设备/房间清单。运行中的插件每 1.5 秒检查这个文件，写完（mtime 超过 0.8 秒没动）就自动迁进 DSH credentials 并删除明文文件（面板自己的登录流程在完成时直接接管，watcher 会让开）；如果插件没运行，文件会先留在那里，下次启动/重载时接管。续期写回前会再读一眼 credentials，若期间已经重新登录换了令牌，不会用旧续期结果覆盖。
- token / 凭据**不要外传、不要贴进聊天**。清掉 `work/` 里的设备清单不会丢凭据；在 DSH 里删除该 credential 记录或 token 失效才需要重新登录。
- `micoapi` serviceToken 过期会自动续期；只有 `passToken` 也失效时页面才显示「重新登录」按钮，点击打开弹窗重新选择扫码或密码登录。

运行数据默认放在插件仓库内的 `work/`（已 gitignore，启动时自动创建），也可以用环境变量 `XIAOAI_HOME` 改到别处；用 `XIAOAI_TOKEN_PATH` 单独改 token 文件位置。当前会话若使用别的路径，登录时 `--token` 要填同一个。

## 语音对话配置（每音箱独立 session，共用工作区）

插件行默认配置见 `cordis.patch.yml`；在 profile 的 `cordis.patch.yml` 里对 `dsh-xiaoai-hub` 覆盖 `config` 即可改：

```yaml
- id: dsh-xiaoai-hub
  config:
    # 未配置时没有默认目录，面板需要配置；所有小爱对话共用，支持绝对路径、相对路径或 ~
    workspace: 'D:\my-workspace'
    sessionIdleTimeout: 1800000                 # 闲置清理阈值(ms)：默认 30 分钟，且低于 30 分钟会被提升到 30 分钟；0=不自动清理
    sessionSweepIntervalMs: 60000               # 清理扫描周期(ms)，默认 60 秒
    maxQueue: 20                                # 单音箱待处理语音上限
    # 可选：preset: ''，不填用 DSH 宿主默认 agent 组合
```

会话映射文件是运行目录下的 `speaker-sessions.json`（只存 speakerKey、sessionId、音箱名/型号、workspace、时间；不含原始 deviceId、账号密码或 token）。每台音箱的对话还在 DSH 正常会话存储中，不在这个映射文件里。

面板保存的配置在运行目录 `voice-settings.json`：`workspace` 当前共享工作区、`wakeWord` 当前唤醒词（默认「思考」，可设 1–32 字符，不能为空）、`stopWord` 当前终止播报词（默认「停止任务播报」，可设 1–32 字符，不能为空）、`taskBroadcastTimeoutMinutes` 任务播报时限（默认 10，可设 1–1440 的整数分钟）、`speakers:<speakerKey>.enabled` 每音箱接入开关、`speakers:<speakerKey>.ttsEnabled` 每音箱 DeepSeek 语音播报开关（默认 false，开启后才会朗读插件输出）；面板保存的值优先于 `cordis.patch.yml` 的默认 `workspace`。切工作区即时生效；禁止某台音箱会立即清掉它的待处理语音并卸下当前 live 对话，重新允许后下一条「唤醒词…」会恢复原 session。音响智能面板的文本设置只保留唤醒配置（唤醒词输入+保存，紧贴其下的唤醒示例随唤醒词设置实时更新，例如对小爱说「小爱同学，思考 今天有什么安排」）、终止播报词输入+保存（默认「停止任务播报」；其下显示当前唤醒词+终止播报词的动态终止播报示例，并说明会立即停掉当前声音、取消当前任务后续进度和最终结果、不取消任务本身、不影响其它排队语音）、任务播报时限（分钟）输入+保存（默认10，1–1440；其下说明超过时限不再播进度和结果、只语音提醒一次请到会话查看）、共享工作区输入+系统文件夹选择；每台音响的输入/输出开关在各自设备卡片底部（输入=语音接入AI分析，输出=AI分析结果播报），不显示最近输入/状态副标题等其他信息。

### 语音安全与高级配置（2026-12-19 新增）

- **局域网安检（语音入口强制）**：带当前唤醒词的事件在进入 `speakerSessions.enqueue` 前，先用 Host `LanGuard` 查小米设备清单里的该音箱 `localip`：①它必须属于本机某个非回环 IPv4 网卡的同一网段；②本机对它 `ping` 必须可达；③`arp` 解析出的 MAC 必须与云端该音箱 `mac` 一致。任意一项不通过（包括无 token、无 localip、ping/arp 失败或 MAC 不一致）都直接丢弃，不进入队列、不走意图分类、不触发终止播报词/停止词/设备控制；`snapshot.lanGuard` 和 `speakerSessions.lanBlocked` 留诊断。设备清单缓存 30 秒，失败会强制刷新重试一次。**因此非同局域网音箱不能远程触发语音控制**；不带唤醒词的原生语音不受此门影响。
- **更严格白名单；音量达到 70% 才二次确认**：`lib/voice-intent.js` 使用显式 `VOICE_ACTION_ALLOWLIST`（ac / tv / speaker）而不是设备类型的全部动作，设备以后新增动作不会自动进入语音路由；id/action/args 仍由分类器输出后逐项校验。`requiresVoiceConfirmation(action)`：`set_volume.args.volume >= 70`，或 `volume_up` 按当前设备状态+5估算的 `targetVolume >= 70`（解析时写进动作的辅助字段，不参与执行）才需要确认；`power_off`、`power_toggle`、`input_source_switch`、音量 69% 及以下都直接执行。需要确认时第一次不执行，播报类似「需要确认：把客厅音箱音量调到 90%。直接回答「确定」或「取消」即可，不用唤醒词。」；确认后执行原语音校验过的完整动作组，取消只回「已取消。」。
- **语音规范板块**：面板把「唤醒词 / 终止播报词 / 停止任务词 / 确认词 / 取消词」连同「语音提示词」收进一个名为「语音规范」的独立板块（有标题、浅色底、圆角边框），每项都有输入+保存和随当前配置实时更新的示例/功能说明。**默认只显示唤醒词，右下角有与页面「收起/展开」同款胶囊按钮「展开其他项」**，点按钮才展开其余口令（终止播报词/停止任务词/确认词/取消词）和语音提示词，再点底部右下角的「收起其他项」折叠。确认词、取消词下面分别有「确认示例：…直接说「确定」…」和「取消示例：…直接说「取消」…」两条独立示例。`voice-settings.json` 新增 `stopTaskWord`（默认「停止任务」，1–32 字符）、`confirmWords`（默认「确定，确认，好的，可以，是，好，对」，最多20个）、`cancelWords`（默认「取消，不，不用了，算了，不要，否」）；`POST /voice/settings` 支持这三个字段，多词用逗号分隔（数组也接受），保存时去重。停止任务词和终止播报词不能相同，确认词与取消词不能有交集。
- **二次确认 / 免唤醒回答（音量达到 70% 时实际使用）**：`SpeakerSessionBridge.requestConfirmation(key,item,{prompt,onConfirm,onCancel})` 是高音量确认入口：发问后记录该音箱的 pending；此时该音箱下一句**不用唤醒词**的原始识别文本，只要等于配置的确认词或取消词，就直接执行对应回调（`confirmationsRequested/Confirmed/Cancelled`、`pendingConfirmations` 可诊断）。否则的免唤醒杂音不消耗 pending；新的唤醒词指令会清掉 pending 再正常处理；`停止任务词`也会取消 pending 并回「已取消待确认操作。」；pending 默认20秒，过期回答提示「确认已过期，请重新下达指令。」。确认/取消词在「语音口令」板块可配置；带唤醒词的确认也仍能匹配。Host 的局域网门也会覆盖待确认时的免唤醒回答。
- **停止任务本身**：唤醒词后正文精确等于当前 `stopTaskWord`（默认「停止任务」，面板可改）时在 `enqueue` 直接拦截，不进分类器/队列：把当前该音箱 active task 标记取消、清进度计时器、调 `agent.cancel({kind:'user'})` 取消当前 DSH turn，停止正在播放的语音并播报「已停止当前任务。」；当前回复的最终结果不再播报，但不删除 session、不取消其它排队语音。统计字段 `taskStops`。注意：这和可配置的终止播报词「停止任务播报」不同——后者只停当前任务后续播报，不取消任务本身。
- **独立语音模型/提示词配置**：`voice-settings.json` 新增 `voiceModel`（`{provider,model}` 或 `null`，默认 `null` 跟随当前默认模型）与 `voicePrompt`（最多 4000 字符，默认空）。面板新增「语音模型」下拉（选项来自 DSH `llm.listProviders()` / `listModels()`，`snapshot.voiceModels`，缓存60秒；留空=跟随默认）；「语音提示词」文本框在「语音规范」板块的展开区里。配置模型同时用于语音意图分类、长回复口播摘要，以及新/恢复的语音工作 agent；每次工作输入前还通过 `agent.model.select({provider,model})` 应用当前语音模型（留空时不覆盖会话已有模型）。提示词用 `agentCtx.systemPrompt.section({name:'xiaoai:voice-prompt',order:10250,interpolate:false,text:动态读取})` 注册为仅该语音 agent 作用域的系统段，只用于语音工作会话；保存后下一次提示词组装即读取最新配置。`POST /voice/settings` 可传 `voiceModel`（对象或 `null`）和 `voicePrompt`（空字符串清除）。
- **页面折叠**：音响智能页的页面标题区和「设备」标题区都可点击（也支持 Enter/空格）切换收起/展开，右侧胶囊只显示「收起/展开」和箭头；默认展开。折叠只隐藏该区块，不影响状态轮询、设备控制或语音功能。**配置区/设备区的展开状态和设备卡片当前默认所在房间都按小米账号存入 `device-layouts.json` 的 `ui` 字段**（`settingsOpen` / `devicesOpen` / `roomTab`），切账号各自恢复，刷新/重进页面不会回到默认「所有设备」或默认展开态。

## 数据与边界

- 输入 polling 用的是 xiaogpt / MiService 同款的非官方小米云端接口；小米改接口或风控时可能失效。
- 会读到小爱对话记录里所有的识别文本并保留在内存 recent 列表；只有 trim 后以当前唤醒词（默认「思考」）开头且后面有内容、并且该音箱的接入开关为「允许」的文本，才会进入语音意图路由（设备直控 / 工作会话 / 查询等）。**不带唤醒词的设备指令不进插件链路**，仍由小爱音箱原生处理并原生回复，插件的播报开关不会影响它。没有主人声纹过滤，所以任何已允许、并且通过局域网安检（同网段 + ICMP 可达 + ARP MAC 与云端一致）的音箱说出当前唤醒词+内容都会触发；唤醒词、每音箱接入开关和局域网安检就是当前的门控。插件语音播报只发给说这句话的原生小爱音箱，且还要该音箱的 `ttsEnabled` 为 true；读到的回复文本不落 `speaker-sessions.json`，只用于当次 MiNA 播报，不改音箱音量/静音。
- 真机执行层：原生空调已接真实米家红外下发（动作/只写属性），原生电视已接真实米家红外动作（`lib/tv-service.js`，siid=2：turn-on 5 / turn-off 6 / volume-down 3 / volume-up 4 / mute-on 7 / mute-off 8 / input-source-switch 9），原生音响已接真实控制（MIoT 读 / MiNA 写 / 文本指令静音）。红外空调/电视不能回读真实设备状态；电视 `input_source_switch` 无参数只能循环切换信号源，不能指定具体接口；空调/电视开关必须分开发 power_on / power_off，不再发 toggle。
- 小米云请求只在 Host（Node）或本机 Python 子进程里发起，不依赖浏览器跨域。

## 文件

- `index.js`：Host 插件入口，注册 `/api/xiaoai-home/*` 与输入轮询生命周期。
- `client.js`：Client 侧栏入口（`sidebar.panellist`）与主面板（`main`）。
- `lib/xiaomi-input.js`：小米云设备/对话记录轮询、去重、InputEvent 规范化；遇到鉴权失败调用 `renewToken` 续期后立即重试一次；`passToken` 失效才把 `loginRequired` 置真。
- `lib/xiaomi-token.js`：用 `passToken` 调小米账号 serviceLogin + security token service 续 `micoapi` serviceToken 的 Node 端流程（不依赖 Python），以及 `XiaomiTokenManager`（并发合并、写回 credentials、脱敏状态文件）。
- `lib/speaker-session-bridge.js`：每音箱独立 session 映射/恢复、共享工作区、串行队列、闲置回收。
- `lib/voice-settings.js`：面板保存的共享工作区与每音箱「允许/禁止接入 DeepSeek」开关（`voice-settings.json`）。
- `lib/demo-devices.js`：设备清单、房间分组、类别覆盖、持久化与按类型分发。
- `lib/device-types/{ac,tv,speaker,other,index}.js`：每种设备类型独立的初始状态、范围限制与控制接口 `execute()`。
- `lib/device-tools.js`：把三类控制接口注册成 DSH Agent 工具。
- `lib/miio-client.js`、`lib/mina-client.js`、`lib/speaker-service.js`：原生小爱音箱的 MIoT 属性读取 / 文本指令、MiNA 音量写入、按需查询和设置后 30 秒确认窗口（5 秒后每 3 秒重试）。
- `lib/speaker-service.js` 的 `speak()` / `lib/mina-client.js` 的 `textToSpeech()`：通过 MiNA `mibrain / text_to_speech` 让指定原生小爱音箱朗读文本。
- `lib/voice-intent.js`：把语音正文交给 DSH 默认模型做一次性 JSON 意图分类（设备写动作 / 不支持提示 / 工作类），设备 id/action/参数全部白名单校验；`lib/speech-text.js`：取本轮最后 assistant 文本并整理成适合朗读的文本（去 Markdown/代码、限长）；清理后去掉中文与数字/英文之间残留的半角空格（避免 TTS 乱停顿），来源/引用类链接标签不朗读，换行/列表项转为句读，超长截断优先落在句末标点；`lib/voice-summary.js`：长回复用独立配置模型压成口播摘要（超120字才调用，失败回退本地截断）；`lib/lan-guard.js`：语音入口局域网安检（本机网段 + ping + ARP MAC 对云端），失败直接拒绝唤醒词事件。
- `lib/ac-service.js`：`miir.aircondition.ir02` 的红外真实下发：turn-on/off 动作、fan-speed ± 动作、`ir-temperature` / `ir-mode` 属性写；云端接受后仅更新本地最后下发状态。
- `lib/tv-service.js`：`miir.tv.ir01` 的红外真实下发：电源/音量/静音/信号源循环切换，无回读，本地仅记最后状态。
- `icons/`：图标素材统一目录（`plugin.svg` 为插件图标；`devices/{ac,tv,speaker,other}.svg` 为类型兜底图标；`devices/models/<model>.svg` 为具体型号图标，已内置 9 个型号的 MDI 映射，见 `device-models.json`；许可 `LICENSE-MDI.txt`）。Host 通过 `/api/xiaoai-home/icons` 提供给客户端，客户端按「型号图标 → 类型兜底 → 内联线描」顺序取图。约定见 `icons/README.md`。
- `bin/xiaoai_login.py`：小米账号登录，写 token、`xiaomi-devices.json`、`xiaomi-rooms.json` 并打印发现的小爱音箱与设备候选。
- `bin/xiaoai_qr_login.py`：扫码登录子进程：申请小米二维码、长轮询扫码结果、用 passToken 换 `micoapi` / `xiaomiio` token、同步设备/房间清单；不保存密码、不打印 token。
- `lib/login-session.js` / `lib/qr-login-session.js`：密码+OTP 登录会话、扫码登录会话（Python 子进程 JSON-lines 生命周期）。
- `lib/qr-login-session.js`：扫码状态机与二维码 dataURL 的短期内存状态（`POST /login/qr/start`、`/login/cancel`、`GET /state` 的 `loginQr`）。
- `vendor/miservice/`：MiService 3.0.1（MIT，见同目录 LICENSE）。
  - 本地补丁：`UA_MIIO` 换成新版 9.6.603 客户端标识，旧标识调 `/home/device_list` 会返回 `-127 client withdraw`。
- `test/`：Node 内置测试，不访问真实小米云。

## 接口（本地同源）

- `GET /api/xiaoai-home/state`：脱敏状态（输入阶段、音箱名/型号、最近输入、按房间分组的设备、层状态）。
- `state.xiaomiioAuth`：`{ reauthRequired, at }`。全屋设备 `xiaomiio` 授权过期（MiIO 返回 401/403）时 `reauthRequired=true`、`at` 为首次发现时间；重新扫码登录成功或退出登录后恢复 `false/null`。不参与 micoapi 的自动续期。
- `POST /api/xiaoai-home/voice/settings`，body `{ "workspace": "<路径>" }` 保存共享工作区（即时生效）或 `{ "wakeWord": "<唤醒词>" }` 保存语音唤醒词（1–32 字符，默认「思考」）或 `{ "stopWord": "<终止播报词>" }` 保存终止播报词（1–32 字符，默认「停止任务播报」）或 `{ "stopTaskWord": "<停止任务词>" }` 保存取消当前 DSH 任务的词（1–32 字符，默认「停止任务」）或 `{ "confirmWords": ["确定", "好的"], "cancelWords": ["取消", "不要"] }` 保存通用二次确认的确认/取消词（数组或逗号分隔字符串，各最多 20 个，不能互相重叠）或 `{ "taskBroadcastTimeoutMinutes": 10 }` 保存任务播报时限（1–1440 整数分钟，默认 10）或 `{ "voiceModel": { "provider": "<provider>", "model": "<model>" } }` 保存独立语音模型（传 `null` 清除、跟随默认）或 `{ "voicePrompt": "<提示词>" }` 保存语音工作会话提示词（空字符串清除）或 `{ "speakerKey": "<16位哈希>", "enabled": true|false }` 保存单音箱接入开关或 `{ "speakerKey": "<16位哈希>", "ttsEnabled": true|false }` 保存单音箱语音播报开关；返回最新状态。
- `POST /api/xiaoai-home/voice/pick-workspace`：调用 DSH `directoryPicker` 的 native `pick(signal)` 打开宿主系统的文件夹选择窗口；返回 `{ok:true, workspace:"绝对路径"}` 或用户取消时 `workspace:null`，环境不支持 native 选择时返回 400，面板退回到手写输入。
- `POST /api/xiaoai-home/devices/action`，body `{ "id": "<设备 did>", "action": "power_toggle" }`；带参数的 set 动作用 `{ "action": "set_temperature", "args": { "temperature": 26 } }`（UI 的加减/开关走无参动作）。
- 空调 action：`power_on`、`power_off`、`temperature_up`、`temperature_down`、`set_temperature`、`fan_speed_down`、`fan_speed_up`、`mode_auto`、`mode_heat`、`mode_cool`、`refresh`（`power_toggle` 仅保留给本地回退测试，不再对外推荐）
- 电视 action：`power_on`、`power_off`、`power_toggle`、`volume_up`、`volume_down`、`set_volume`、`mute`、`unmute`、`mute_toggle`、`input_source_switch`
  - 音响 action：`volume_up`、`volume_down`、`set_volume`、`mute`、`unmute`、`mute_toggle`
- `POST /api/xiaoai-home/devices/kind`，body `{ "id": "<设备 did>", "kind": "ac" | "tv" | "speaker" | "other" }`：手动改设备类型。
- `POST /api/xiaoai-home/speakers/refresh`，body `{ "force": false }`（进入界面，统一查询一次；有 pending 的音响只接受与目标一致的读数）/ `{ "force": true }`（刷新图标，重新查询所有并可覆盖 pending）；返回最新脱敏状态。
- `POST /api/xiaoai-home/devices/refresh`，body `{ "id": "<设备 did>" }`：单设备刷新。原生音响只强制查询这一台的真实音量；红外空调只刷新账号设备清单里的在线位（运行状态不可回读）；其它类型返回不支持。
- `POST /api/xiaoai-home/layout`，body `{ "order": ["did1", "did2", "..."], "tabs": ["room:<roomId/name>", "all", "..."] }`：`order` 和 `tabs` 可分别或同时提交；只接受当前已知设备 id / 合法标签 key（`all` 或 `room:<roomId/name>`），自动去重并补全缺失项；保存当前账号的卡片与标签栏自定义顺序并返回最新状态。
- `POST /api/xiaoai-home/input/poll`：调试用，立即催一次输入轮询。

## 测试

在插件目录下用任意现代 Node（内置 `node:test`）运行：

```powershell
$tests = (Get-ChildItem -LiteralPath .\test -Filter '*.test.mjs').FullName
node --test $tests
```

登录相关测试会启动 Python 子进程，可用环境变量 `XIAOAI_PYTHON` 指定 Python；未指定时使用与插件相同的自动发现结果（优先有 aiohttp/yarl 的环境），不写死机器路径。

## 许可

本项目以 [MIT](./LICENSE) 许可发布。`vendor/miservice/` 和 `icons/` 中的第三方代码与素材另见各自目录的许可文件。
