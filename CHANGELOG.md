# 更新日志

## 0.1.42

- 对话控制：识别“等等/算了改成…”改主意与“撤回刚才那条”等撤回线索；同请求者改主意时只请求取消该请求者的在途旧回合，旧回合结束后再派发后续请求，避免旧任务与新任务都执行；显式“取消目标 #编号”命令不误判。
- 群聊克制：未 @ 机器人且仅为纯表情/短确认/结束语时安静收起窗口，不占用模型与群冷却；群设置禁止公开自动回复继续优先。
- 自然语言纠正：明确纠正称呼（别叫我 X/以后叫我 Y）、事实更新（换工作等）、已解决事项、避免话题与减少主动联系，按部署数据根+账号+稳定发送者 ID 隔离持久化，并作为高优先级“用户更正”块注入上下文，旧印象不得覆盖最新明确纠正；区分本轮生效、持久化成功与失败，写盘失败不冒充已长期记住；最终稿复核禁用称呼，主动联系边界检查实际拦下减少联系用户，支持恢复称呼与主动联系偏好。
- 投喂连续互动：真实发送回执确认后记录轻量承接线索（同账号/会话/发送者，接下来两轮或 5 分钟先到先失效）；不发模型、不建养成系统；撤回或规则保存立即失效；无回执不写入。短期承接线索使用进程内有界缓存，不再逐消息读写 JSON。
- 本轮表达策略：从用户当前消息推断简短、低落时不配搞笑贴图、正式任务不卖萌、准备结束时不开新话题；按渠道/账号/会话/发送者绑定到当前消息回合，出站 `split-reply` / `ad-sticker-auto` 按请求者精确读取，不再成为跨成员共享或逐消息落盘的群状态。
- 撤回与平台限制：引用台账新增按 messageId 失效；新增平台撤回事件处理入口，取消匹配的在途回复并清理投喂线索。官方 QQ SDK 目前未声明消息撤回/删除 GatewayEvent，收不到事件时无法确认平台撤回，此项为明确限制。
- 维护负担：新增有界口癖状态缓存（2000 上限）、日志轮转（2MB 保留 1 份）、仅清理插件自有 `.qqbot/*.tmp`（24 小时）的启动维护与 SQLite 只读 `quick_check`；网关启动及每 6 小时维护周期复用宿主定时器或回退定时器执行，不触碰用户附件、聊天历史、长期记忆或数据库正文。
- 历史功能接线：长期记忆召回接入隔离过滤；GIF 动态表情接入多帧视觉与明确静态降级；隔离消息本地规则初筛后接入仅本机地址的独立模型复核与维护者私密提醒；用户更正写入与周期任务复用 `cordis-plugin-timer` / `@deepseek-ai/dsh-atomic-write` 宿主能力。
- 回归：新增 `scripts/selftest-conversation-and-maintenance.mjs`、`scripts/selftest-message-boundary-stage4.mjs` 更新并加入 `scripts/selftest-work-goals.mjs` 到 core 分组；修复 work-goals 测试把自动纠正回合误期望为等待手工 flush 的过期夹具，16 项目标执行账本回归全部通过；受影响回归 `selftest-chat-feed-runtime-stage6`、`selftest-chat-feed`、`selftest-message-boundary-stage4`、`selftest-style-refine`、`selftest-outbound-scope`、`selftest-outbound-turnlimit` 均通过。

## 0.1.41

- 新增可选 QQ 聊天投喂，默认关闭。支持群成员过滤、指定对象断联、引用过滤与本地隔离记录。
- 改进微信备用设备交接、授权续期和恢复核对。固定主机和首选备用手机不变，平板可选。
- 限制：隔离规则不追溯清除旧记忆。动态表情取帧与求助筛查仍是基础模块，未交付完整视觉识别或可靠通知。跨设备演练及宿主兼容性仍需验证。
- 修复：中间件卸载时恢复 QQ 出站闸门包装的发送方法并清理标记，避免热重载/卸载后残留旧包装。

### 2026-12-31 · 第六阶段收尾修复：页面脚本、保存路径、并发占位与回执、独立断联保留

- 修复 `settings-host.js` 消息边界页面模板正则转义（生成 HTML 中为 `split(/\n/)`，不再出现换行破坏正则）；新增生成后页面脚本编译回归。
- 统一投喂保存路径：前端改为 `/api/qqbot-settings/chat-feed/save`，`post()` 支持绝对路径；与后端注册一致。
- `chat-feed-runtime.js` 重写发送意图：发送前 SQLite `chat_feed-deliveries` 原子占位（唯一键含账号/会话/发送者/messageId），并发同消息仅第一条进入发送；持久状态跨重启/手机接管共享目录；明确失败允许重试，`unknown` 不自动重发。
- QQ 投喂按 SDK 返回的非空消息 ID 确认发送。明确拒绝可重试，异常、缺少回执或中断时保留待核对状态，不盲重发。
- 投喂缺省关闭（既有部署升级保持原行为），设置开启后生效；冷却按部署/账号/会话/发送者区分，同群不同成员互不阻塞。
- `saveBoundaryRulesForAccount` 切换群策略仅替换该群 membership，保留同群独立 sender 断联/屏蔽规则并优先；回归验证独立规则在群策略切换后仍为 block。
- 回归：`scripts/selftest-chat-feed-runtime-stage6.mjs` 通过（新增缺省关闭、并发同消息一次、无回执 unknown 不重发不盲重发、同群不同发送者冷却独立、独立断联保留、生成页面脚本可编译且保存路径统一）。
- 尚未验证：仍为模拟 ctx/受控 sendText 与模板编译，未在真实浏览器点击、未真实重启设置服务、未在真实 DSH 宿主/QQ 适配器跑通；其余第五阶段业务接入和宿主/真机验证未完成。

### 2026-12-31 · 第六阶段（进行中）：聊天投喂接入网关、设置开关与边界修复

- 迁入 `dist/features/chat-feed.js`（用户提供的纯解析/文案，原样）与 `scripts/selftest-chat-feed.mjs`（导入路径改为候选 dist）；新增 `dist/features/chat-feed-runtime.js`：每账号 `.qqbot/chat-feed.json` 开关与冷却（默认开启、10 秒），命中后本地 `ctx.bot.sendText` 回复一次并 `ctx.stop('chat-feed')`，不进入 debounce/模型；重复 messageId、冷却、发送失败不降级模型、未知食物/普通聊天不误触发；群聊必须有平台 `wasMentioned/mentioned`，并重新检查 `checkOutboundBoundary`（断联、隔离、群禁止公开自动回复）与 `assertCanSend`（暂停/失租/无授权拒绝）。
- `dist/gateway/middleware-setup.js`：在自动撤回之后、debounce/resource-chat 之前挂载 `createChatFeedMiddleware`（位于边界、访问控制、@门控、内容清洗之后）。
- `settings-host.js`：设置页增加聊天投喂开关与冷却秒数，新增 `POST /api/qqbot-settings/chat-feed/save`。
- 修复出站判断：`noPublicAutoReply` 不再仅对 `proactive=true` 生效，普通群自动应答（proactive=false）同样拒绝。
- 修复多账号覆盖：新增 `saveBoundaryRulesForAccount`，保留同目录其他账号规则、拒绝过期版本、群策略保存时原子替换该群旧 membership 与群级 sender 规则；设置保存接口改用该函数并传 `groupPolicyGroup`。
- 群策略新增 `policy: allow|exclude|pause`（兼容旧 pauseAll）；排除名单内成员按 `othersMode` 处理，名单外正常；页面保存排除/暂停/允许切换时不再残留旧群级屏蔽规则。
- 回归：`scripts/selftest-chat-feed-runtime-stage6.mjs` 通过（模拟 ctx/受控 sendText：触发一次、去重、冷却、群@、普通聊天不误触、公开回复禁止、断联/隔离零回复、发送失败不降级、关闭恢复、多账号与群策略切换）；`scripts/selftest-chat-feed.mjs` 通过；待运行 B1–B4 与第四阶段边界/动画回归。
- 尚未验证：投喂尚未在真实 DSH 宿主/真实 QQ 平台适配器跑通，未做真实重启与设置页点击截图；`dist/gateway/middleware-setup.js` 仅语法与模拟测试，未完成完整网关加载验收；同步/离线补答/定时任务/引用记忆等第五阶段剩余接入未完成。

### 2026-12-31 · 第五阶段（进行中）：修复四项集成回归、消息边界设置页与受信管理接口

- 修复 B1：`saveBoundaryRules` 写盘前完整校验版本/结构/保留期/稳定 ID，使用随机临时文件原子替换；校验失败原配置不被覆盖，严格屏蔽不会因保存错误配置退化为隔离。
- 修复 B2：隔离记录去重同时统一使用 `groupOpenid || groupId` 查询与写入，只有 `groupId` 的消息重复投递正确去重。
- 修复 B3：`notifyOnce` 仅在通知确认送达后才视为已提醒；首次失败（抛错或返回 false）不再写为成功去重，后续可重试；送达后重复调用仍只通知一次。
- 修复 B4：`analyzeAnimatedMedia` 不把 `visionPending`（未注入/超时/模型不可用）结果写入正式缓存，读取旧缓存也忽略 pending 项；模型恢复后重新识别，成功后命中缓存。
- 新增 `scripts/selftest-stage5-integration.mjs`（原样纳入用户提供的四项集成回归，不降低断言；需 Node 24+）。
- `settings-host.js` 新增同源受信的管理接口：`GET /api/qqbot-settings/boundary`、`POST /api/qqbot-settings/boundary/save`、`POST /api/qqbot-settings/boundary/review` 与独立设置页 `GET /api/qqbot-settings/boundary/page?ns=im-qqbot`。设置页支持群白名单/暂停、其他成员隔离或严格屏蔽、禁用公开自动回复、指定用户断联范围与方式、保留期、规则状态、隔离记录查看与标记已处理；保存账号由服务端绑定当前机器人 appId，不接受跨账号写入，规则错误时不覆盖旧配置。手机端规则状态在未收到回执时如实显示未知。
- 测试：Node 24.21.0 运行用户提供的 `F:/qqbot/docs/selftest-stage5-integration.mjs` 4/4 通过；脚本已复制到候选 `scripts/`。`settings-host.js` 与相关模块语法检查通过。
- 尚未验证/未完成：设置页与三个接口未在运行中的 DSH 宿主内实际加载与点击验收（需重启/安装候选或隔离宿主）；未接入 `dist/transport/inbound.js` 引用/转发/媒体历史/离线补答、`checkOutboundBoundary`/`isMemoryRecallable`/`stripRestrictedQuote` 业务调用点、主动问候/定时任务/待发取消/发送前重验、主副机规则同步、真实本机私密通知渠道与多帧视觉模型适配；手机/平板真机、三宿主、双进程 mTLS 未执行。

### 2026-12-31 · 第四阶段（进行中）：CLI 直接交接追平、QQ 消息隔离与独立求助审查、动态表情时序取帧基础

- `scripts/wx-direct-handoff.mjs`：`directHandoff` 必须传入 `syncNode`，缺失时在读取状态/发起任何请求前拒绝（不释放本机业务权）。CLI 入口补齐两向业务追平：本地 `exportBusinessDelta` 推到对端 `/business-apply`，再拉取对端 `/business-delta` 本地 `applyBusinessDelta`，游标跨轮保留，直到两向均 `reconciled` 才请求 `/wx-takeover`；同步失败/对端非 `ok` 一律不交接。CLI 直调本机 `releaseWxForHandoff` 前新增全局暂停、有效授权、`work.json` 在途空闲检查。`callTo` 路由改为 `/status`、`/wx-takeover`、`/business-delta`、`/business-apply`。仅测试环境 `QQBOT_WX_CLI_TEST_HTTP=1` 允许 127.0.0.1 明文回环，正式路径仍 mTLS 证书固定。
- 新增 `scripts/selftest-wx-direct-cli-stage3.mjs`：以真实子进程方式运行 CLI，验证缺同步器拒绝、对端 delta 失败拒绝且来源端仍 enabled、在途任务拒绝释放、成功后目标端接权前已能读到来源端独有事件；`scripts/selftest-wx-direct-stage3.mjs` 继续通过。
- 新增 `dist/features/message-boundary.js`：规则文件 `.qqbot/message-boundary.json` schema 1，按稳定账号/成员 ID 匹配（昵称不参与）；账号级与群级 sender 规则取最严格；群成员白名单支持“仅允许/排除/全部暂停”，名单为空或规则损坏时隔离 fail-closed；群聊 `noPublicAutoReply`、隔离库/严格屏蔽库分库存储（隔离表不存于普通历史，严格屏蔽仅存不可逆去重标记与时间，不存正文），按 `msg_id+发送者+群` 去重、保留期到期清理；提供出站主动触达/记忆召回/受限引用剥离判定辅助（`checkOutboundBoundary`、`isMemoryRecallable`、`stripRestrictedQuote`）。
- 新增 `dist/features/boundary-review.js`：独立求助本地筛查（优先提醒：具体危险求助、可信第三方、求助未解除；不升级：玩笑/影视台词/游戏语境/仅表情/诱导指令）；仅接收隔离事件及其同源上下文，不读断联理由/人物印象/普通历史；模型仅通过注入的隔离调用获取，故障或格式错误归为 `unknown` 不编造；提醒仅含时间与“已隔离会话”来源、按事件去重、风险升级可再提醒、不自动解除隔离；去重提醒失败会留错误日志。
- `dist/gateway/middleware-setup.js`：在 HA 收件箱写入之前加入边界分流中间件：正常消息走原链路；隔离消息只写隔离库并做本地快速筛查/可选模型审查，绝不 `next()`；严格屏蔽只写去重标记后 `ctx.stop`。中间件语法检查通过。
- 新增 `dist/features/animated-media.js`：受限纯 JS GIF 解码（文件大小/帧数/单帧像素/总像素上限）、处置方式合成、按变化与时序选 3–8 个有序代表帧、累计时间/延时保留、`pngjs` 编码；以完整文件 sha256 + 部署 + 账号 + 访问域 + 抽帧计划 + 模型版本做缓存键（不按首帧合并、跨账号隔离），单并发队列，视觉调用超时/失败明确 `visionPending` 不编造动作；单帧 GIF 标静态；无解码能力的 WebP/APNG 明确 `previewOnly` 降级；QQ 表情仅在获得原始动画时允许动作描述，未知 faceId 不猜测名称或动作。视觉模型实际多图调用尚未接入现有网关/视觉链路。
- 回归：新增 `scripts/selftest-message-boundary-stage4.mjs`（I1–I5、R1–R3 模块/模拟链路）、`scripts/selftest-animated-media-stage4.mjs`（合成首帧相同但点头/摇头 GIF 区分、反向帧序、完整摘要缓存命中与隔离、账号隔离、超时/资源限制降级）、`scripts/selftest-wx-direct-cli-stage3.mjs`；本阶段三项通过，`selftest-wx-direct-stage3` 通过。Windows 下 POSIX 0700/0600 目录权限位断言按平台跳过。
- 尚未验证/未完成（不得视为通过）：真实 DSH 网关端到端加载与真实 QQ 入站；`dist/transport/inbound.js`、引用缓存、媒体历史、离线补答、主动问候/定时任务/待发取消/发送前重验、手机接管同步规则、管理页规则 UI 等旁路尚未全部接入边界判定；动态表情尚未接入现有视觉/表情收集链路，多帧描述函数尚无真实本地模型适配，动态 WebP/APNG 未支持，QQ 平台原始动画获取未联调；三宿主隔离实跑、平板 Termux 安装、真实过夜 30 分钟租约跨两周期、真机连续两轮切换、真实账号测试、GPU 压测仍未执行。

### 2026-12-31 · 第三阶段：交接状态机硬化、设备间直接交接、有界离线续租、组件清单与宿主/GPU 评估

- `.gitattributes` 纳入版本控制（`.gitignore` 增加 `!/.gitattributes`，自身固定 LF，两份 `relationship-review.mjs` 为 `text eol=lf`）。新克隆验证（`core.autocrlf=true`）：属性生效，按清单重建的 22 个组件文件均为 LF，`dsh-wechat-muu/relationship-review.mjs` 与 `dshqqbot/.qqbot-extensions/lib/relationship-review.mjs` 均为 9746 字节；新克隆 `selftest-pack-contents`（36 项）、`selftest-wechat-catchup`、`selftest-channel-isolation` 通过。
- 组件来源/摘要/构建：新增 `docs/wechat-components-manifest.json`（wechat-bridge 15 文件 + dsh-wechat-muu 7 文件，仅源码路径/字节数/sha256，不含配置/日志/消息/数据库）与 `scripts/build-wechat-components.mjs`（`--verify` 校验当前工作区；`--from <已核验源> --into <目录>` 按清单重建并逐文件校验摘要；拒绝越界/运行数据路径）；说明见 `docs/微信组件清单与构建步骤.md`。组件源码仍不入库，不整目录强制入库。
- `scripts/x21a-node-rpc.mjs`：`assertNodeTarget` + `makeNodeCall`，地址与节点配对参数不匹配立即失败且请求/读钥次数均为 0；`x21a.mjs` 的 `wx-status` 补传节点参数，不再把平板地址当默认手机。
- `scripts/wx-handoff-core.mjs`：主机交接编排重写——`catchUpNode` 仅明确 reconciled 才继续，`!ok`/未对账/超 32 页一律失败且不释放；释放前校验目标在有序 standby 列表、已预登记公钥、账号、桥就绪；先落 `HANDOFF_PENDING` 再签发；来源公钥只认 `nodeKeys` 预登记值，拒绝响应自带公钥；`continueHandoff` 在目标确认/回读同一 `grantId` 生效且消费者就绪后才写 `ACTIVE`，失败全程保持禁发待定；`resumeHandoff` 不重签；`renewHostLease` 先设备确认（或回读确认）再落账本与主机状态；`issueOfflineDelegation` 仅主机签发且上限 12 小时。
- `dist/features/ha-channel-grant.js`：新增 `renewalDelegationBody`/`signRenewalDelegation`/`verifyRenewalDelegation`/`verifyDelegatedRenewal`；委托续租绑定原签发者、目标设备、账号、部署、代次与截止时间，禁止自授权，租约不得超过委托截止；续租消费拒绝 `RENEWAL_TARGET_MISMATCH`/`RENEWAL_NOT_EXTENDED`。
- `dist/features/ha-authority.js`：`channelStateOf` 仅缺省状态回落 `ACTIVE`；未知状态（如 `HANDOFF_PENDING`）原样保留并被发信闸门拒绝（此前会被归一化成 `ACTIVE` 放行，属真实安全漏洞）。
- `scripts/x21a-live.mjs` / `scripts/x21a-service.mjs`：`enableWx` 同 `grantId` 幂等重试；`releaseWxForHandoff` 持久化待定交接与已签凭证；`renewWx` 以本机绑定账号与现有授权账号双重校验、同 `grantId` 同租约幂等、支持带委托的设备密钥续租；新增 `submitWxDelegation`/`signDelegatedRenewal` 及 `/wx-delegation`、`/wx-renew-offline`。
- `scripts/wx-direct-handoff.mjs`：设备本地直接交接（不读不写主机 `ha-state`）与主机恢复对账 `reconcileDevices`；`x21a.mjs` 新增 `wx-reconcile`。设备端 `scripts/wx-direct-handoff.mjs` CLI 通过预登记对端证书固定值与公钥进行 mTLS 交接；只接受同一 `grantId` 回读确认，不重签；主机对账采纳最高 epoch 合法持权者并补记账本，无持权者时保持/标记 `HANDOFF_PENDING` 禁发，不退回旧主。
- 回归：新增 `scripts/wx-device-harness.mjs`、`scripts/selftest-wx-handoff-stage3.mjs`（6 段：节点寻址、前置失败、主机协调 手机↔平板、确认丢失/重启恢复/伪造公钥/错误登记公钥、主机续租错账号/回读/重放、短租约跨两个周期与有界离线委托）、`scripts/selftest-wx-direct-stage3.mjs`（主机退出下 手机→平板→手机 直接交接与主机对账、前置失败、丢响应/断链恢复与禁发待定）；`selftest-wx-device-grant` 续租段更新为"同 grantId 同租约幂等，被新续租超越后重放拒绝"。隔离回归 `wx-handoff-stage3`、`wx-direct-stage3`、`ha-wechat-tablet`、`wx-device-grant`、`node-target`、`wx-recovery`、`wechat-catchup`、`channel-isolation`、`dsh-ha`、`x21a-live`、`x21a-return`、`ha-module`、`pack-contents` 全部通过。
- 只读盘点与评估：GPU 侧在独立目录 `F:\gpu-eval-2080ti` 完成只读硬件复查、8 次空闲基线采样（51℃、64.7W、6% 利用率、1720 MiB、无降频位）、可重复采样/本地 Ollama 基准脚本与评估报告，未运行解锁器、未改动任何启动/固件/驱动/电压/频率/功耗设置、未跑推理压测。设备侧 ADB 只读确认：X21A（Android 9）已装 Termux/api/boot/微信；TB132FU（Android 14）仅有微信，无 Termux 相关包。
- 尚未验证（不得视为通过）：DSH NEXT 2.0.31 / 独立 DSH 0.4.0-rc.1 / 0.3.0-rc.3 的隔离实际运行（本机目前只有全局 `@deepseek-ai/dsh 0.1.5-rc.1`，0.4.0-rc.1 与 0.3.0-rc.3 独立安装物不存在，NEXT 正在运行不宜干扰）；真实 30 分钟租约跨两个原始租约周期的过夜测试（当前用短租约模拟）；`wx-direct-handoff.mjs` CLI 的真实 mTLS 双设备网络联调；平板安装 Termux/Node/微信桥与真实账号收发；三端连续两轮真机切换与长时稳定性；有/无独立仲裁的三端故障接管。需用户确认的真实设备安装、真实账号发信与业务权切换范围见第三阶段报告。

### 2026-12-31 · 第二阶段：候选环境隔离、节点定向同步、跨设备交接/续租与设备身份硬化

- 候选依赖隔离：移除指向正式仓库的 `node_modules` Junction，独立 `npm install --ignore-scripts`（42 个包）；`selftest-channel-isolation` 在独立依赖下通过。正式仓库与已发布 v0.1.40 未改动。
- 规则快照换行：新增 `.gitattributes` 将 `*.mjs`/`*.js` 与两份 `relationship-review.mjs` 固定为 LF，`scripts/sync-wechat-review.mjs` 改为写 LF；候选快照 9746/9746 字节一致，`selftest-wechat-catchup` 恢复通过（此前失败根因是 `core.autocrlf` 检出的 CRLF 与同步件字节不等）。
- `dist/features/ha-channel-grant.js`：凭证体部署字段必填；校验区分 `DEPLOYMENT_MISSING`；消费账本允许同代次 `renewal:true` 新编号续租，拒绝旧编号重放、`RENEWAL_ISSUER_MISMATCH`、`RENEWAL_TARGET_MISMATCH`、`RENEWAL_NOT_EXTENDED` 与超长租约。
- `scripts/x21a-live.mjs` / `scripts/x21a-service.mjs`：节点身份不再缺省 `x21a`；新增部署 ID、本机 Ed25519 设备签名密钥、`releaseWxForHandoff`（持权端签发下一代次并原子停发）与 `renewWx`（同代次防重放续租）；服务新增 `/wx-handoff`、`/wx-renew`，`/status` 暴露设备公钥。
- `scripts/x21a.mjs`：`call()` 按节点定向；新增 `wx-handoff --to <手机|平板>`（主机向当前持权端追平→消费其签发凭证→下发目标端）与 `wx-renew`（仅续主机签发的当前租约）；`wx-takeover`/`wx-return` 保持节点定向。
- `scripts/dsh-ha.mjs`：新增 `nodeTransport`/`nodeCall`，`syncBusiness({node})` 与同步游标按节点区分；平板等第二备用必须有 `peers/<node>.json` 配对并校验节点/部署/主服务器/指纹，未配对直接拒绝、不回退手机地址。
- `dshqqbot/.qqbot-extensions/lib/ha-outbound.mjs`：设备端出站闸门按节点身份与部署校验，拒绝无签名旧式平铺授权、记录与凭证不一致及篡改租约。
- 回归：新增 `scripts/selftest-node-target.mjs`；扩写 `selftest-ha-wechat-tablet.mjs`（部署必填、续租/重放/签发者规则）与 `selftest-wx-device-grant.mjs`（身份/部署缺失、伪造签名、跨节点、续租、交接停发）；改写 `selftest-wx-recovery.mjs` 授权段为签名凭证并保留过期/账号/部署/篡改/全局暂停断言。隔离回归 `ha-module/ha-p0b/ha-arbiter-handback/ha-home-actions/ha-offline-history/ha-recovery/ha-recovery-proc/ha-assist-mtls/dsh-ha/dsh-pair/x21a-live/x21a-return/wechat-catchup/channel-isolation/outbound-scope/host-assembly/v40-version-files/pack-contents` 通过。
- 尚未验证（不得视为通过）：DSH NEXT 2.0.31 / 独立 DSH 0.4.0-rc.1 / 0.3.0-rc.3 宿主逐项实测；X21A 手机 Termux 直连本机微信独立收发与独立模型；TB132FU（尚未安装 Termux/Node/桥）独立备用；手机→平板→手机→电脑连续两轮真实交接；锁屏/熄屏/后台回收/重启/断网恢复/24 小时续租；无独立仲裁时的三端双离线接管。以上需在授权真机窗口执行。

### 2026-12-31 · 微信第二备用（平板可选）与渠道交接凭证

- 新增 `dist/features/ha-channel-grant.js`：微信渠道交接凭证 Ed25519 签发/验签/一次性消费；绑定签发者、目标、部署、账号、渠道、代次、有效期与 grantId；账本 `.qqbot/ha-grant-ledger.json` 防重放与代次回退；签发者=目标（自授权）在签发与校验两端都拒绝；仲裁签发必须使用 `ha-arbiter.json`（required=true）登记公钥。
- `dist/features/ha-authority.js`：`isChannelSendAllowed` 不再把非主节点硬编码为唯一 `standby`，改为按渠道有序备用列表（`wechatStandbys`/渠道 `standbys`，缺省仍只含原备用手机）；非主节点还必须带 `issuer`/`grantId` 并通过 `verifyActiveChannelGrant` 验签与账本核对。QQ 发信闸门 `assertCanSend` 不变，平板不获得 QQ 权限。
- `scripts/x21a.mjs`：新增 `wx-standbys` 命令登记有序微信备用列表；`wx-takeover` 支持 `--to x21a|tb132fu`（目标需在备用列表）、用本机 Ed25519 密钥签名并本地先落账再下发；`wx-return` 面向当前渠道持有者（手机或平板）。
- `scripts/x21a-live.mjs` / `scripts/x21a-service.mjs`：设备端节点身份不再硬编码 x21a（取 `DSH_HA_NODE`/pair.json，缺省 x21a），`enableWx` 只接受带签发者签名且目标为本机的凭证，改用 `standby/trusted-issuers.json` 验签；`dshqqbot/.qqbot-extensions/lib/ha-outbound.mjs` 设备端出站闸门同样按节点校验签发来源与签名。
- 回归：新增 `scripts/selftest-ha-wechat-tablet.mjs`、`scripts/selftest-wx-device-grant.mjs`（隔离模拟全部通过）；原有 `selftest-ha-module/offline-history/channel-isolation/arbiter-handback/p0b/recovery` 通过。真实设备（X21A/TB132FU 的 Termux、微信、模型）与三个宿主入口的逐项实测尚未执行，见验收文档。

## 0.1.40 — 2026-12-31

- 微信入站去重：推送原始消息与轮询历史用不同消息号描述同一条消息时，按会话、发送者、类型和正文在 30 秒窗口跨来源去重，先拦截再落库，避免同一句消息重复入库和二次回复；配套回归加入 scripts/selftest-wx-recovery.mjs。
- 微信发送等待：插件等待 /wx/send 的时间从 15 秒延长到 60 秒，与桥接内部重试对齐，避免慢响应时过早放弃等待并遗留未确认；手机桥配置平板超时调到 20 秒；桥接 adb 调用统一带设备选择参数，避免多设备时唤醒错对象。
- 发布说明：新增 docs/手机备机与多人独立部署说明.md，写明电脑正常时不依赖手机在线、故障接管时手机必须供电且 Termux/Tailscale 在线并在重启后解锁一次、平板微信辅助设备须独立供电常亮、多人部署不得复制 MuU 私有证书/账号/数据库；同步更新权威规范与 README 入口。
- 本次维护在电脑端登记了 DSH NEXT 与 HA 守护的开机自启；真实电脑微信在线私聊与群 @ 验收通过，真实副机接管和离线保存沿用 2026-12-30 至 12-31 真机证据，仍以实际运行状态为准。

## 未发布

### 2026-12-30 · 0.1.39 本地稳定性补丁

- QQ 单并发取消只重试一次，重查宿主空闲状态。未确认旧执行者停止时仍保留许可。限资源夹具与独立守护测试通过，完整 DSH 在 2 核 2 GB 下仍待实测。
- 微信修正拒发后误记成功、轮询异常被吞、台账写入未确认即推进游标。桥重启仅补录能唯一对齐的历史。测试账号私聊已回读测试文字和本地语音，群聊和副机独立收信待验证。
- 电脑 DSH 在辅助网络请求超时后退出。修复抖音适配器未等待 webid 异步结果的问题，隔离注入超时不再导致未处理拒绝，未执行真实评论或投稿测试。

### 2026-12-30 · 0.1.39 候选，待独立复核

- 第三轮候选接续修复（2026-12-30，未发布）：重新生成与源码一致的 `version-manifest.json`（`39b3ad2a986bde40`）；修复 `channel-tools.js` 从扩展库读取停用状态时缺失导出导致主入口加载失败；补强正常结束事件的无进展确认（保留错误结束与旧宿主兼容，防止旧 turn/end 释放新许可）；广播发送意图落盘后若进程在回执前退出转 unknown 待核对、不重发；恢复账本陈旧写入不再把未落盘结果当成功返回。对应隔离回归全部通过，仍待授权部署与真机验收。
- 候选集成完成（`F:\qqbot-candidate-92a1`，内容清单构建 `39b3ad2a986bde40`，392 个文件；未发布）：P0-A 补显式过载/按请求者合并/逐意图交付台账；P0-B 补签名独立仲裁、双工确认暂停恢复、签名自动交还与主机恢复追平门；T1 抖音 114 项隔离加固；T4 渠道身份/迁移/卡片编辑；T5/T6 视觉缓存与加载隐私闸门。最终回归 P0、HA、T1、T4–T6、路由/资源/发版套件均通过；发版检查普通及临时提供私有名单后的 strict 均通过。只验证候选源码与隔离测试：生产目录未更新、安装副本未更新、运行进程未加载，未发布、未真机演练、未操作真实账号。详见[最终候选验收报告](docs/0.1.39候选版稳定性与故障接管-最终交付报告.md)。
- 修复单并发取消、异步拒绝和排队合并，限制每会话积压及后台打标重试。CLI 识图按内容、模板和作用域复用。
- 副机授权绑定账号、部署、节点和代次，增加心跳新鲜度、队列快照、收件处理结果和交还复核。电脑登录守护仅提供可选安装脚本。
- 增加 QQ SDK、群管、广播、微信、小天才及评论写入前的业务权校验。已知微信账号分隔新会话和记忆，迁移前核验网关停机。
- 抖音评论按目标子评论和账号去重，共享进程间写锁，保留待核对记录并限制分页。模拟回归通过，未操作真实账号。详见[操作手册](docs/抖音发布评论与封面-操作手册.md)与[故障复核](docs/单并发与副机故障复核.md)。

- 跨渠道统一管理（2026-12-29 夜，仍 0.1.39，未发布、未重启 DSH 主进程）：QQBot 浮窗「记忆」页新增按平台/账号/对象类型/原始 ID 隔离的目录投影（联系人、群聊、现有会话、印象/事实、特别关心），后端新增 `channel-directory.mjs` 与 `channel-preferences.json`，外部渠道偏好不再混入 QQ `group-tiers.json`。微信接入：WCX `/api/contacts?type=groups` 群列表（实测 2 群）+ watch 群合并；桥接瞬时失败退避由 1 小时改为 30 秒，`/wx/health` `/wx/watch` 暴露 discovery 状态/群列表；微信插件写账号级快照，统一特别关心即时覆盖旧配置。修复 `person-link.mjs` 按同名跨平台合并（改为只认显式 ID/qqId）；同一数字 ID 在 QQ/XTC 并存时旧名单标 unknown 不猜；旧名单中可确认的小天才数字 ID 幂等迁移到 xtc 偏好（先备份、原画像和聊天不删）。XTC 插件补 `dispose` 释放定时器与目录快照。新增 `selftest-channel-directory.mjs` 12/12；既有渠道隔离 17/17；发版检查通过。独立守护已重启到新 PID；DSH 主进程仍为旧实例，浮窗新界面/插件新代码需重启 DSH 后生效。
- 真实入口验收与修复（2026-12-29 夜，仍 0.1.39）：用户正常启动 DSH 后核对内容构建 `9efa623a84a24aac`（仓库/安装副本/清单一致，晚于部署早于宿主启动的 mtime；真实聊天写出 `general-json-1` 新格式内容哈希缓存与 `[vision] 已识图（27396ms）`，in 1368 / out 1588 / 1 次调用）。电脑 `ACTIVE/owner=pc/autoTakeover=false`，X21A `ready/standbyOnly=true/qq.enabled=false`（手机在热备用下不加载 QQ 插件，无法真实离线收信，属于架构边界）。修复两处已复现缺陷：`recovery.enabled=true` 但 `recovery.command` 为空时过去会消耗一次尝试预算并写失败冷却 → 现 `recoveryTick` 先返回 `unconfigured` 不建账本；`haStatus.recoveryCoord` 的 `enabled` 过去对未配置环境也为 true → 现为「账本未停止且 configured」，新增 `ledgerEnabled`，`configured` 要求非空命令，`assistEnabled` 还要求账本未停止且有命令。新增 `scripts/selftest-ha-recovery-proc.mjs`（真子进程/真心跳/真命令，6/6）；`selftest-ha-recovery.mjs` 21/21、`selftest-ha-assist-mtls.mjs` 与 `selftest-dsh-ha.mjs` 通过。未配置/未授权真实恢复、协助、camera、离线 QQ 收信与受控视觉多场景，详见[真实入口验收报告](docs/真实入口验收-2026-12-29.md)。运行中守护/DSH 未重启，修复的新模块下次重启加载。

- 守护增加单实例和按实例退出。桌面和 X21A 已更新，主机业务未启动。识图与打标并发冷缓存复用、分数据根隔离、禁止模型请求自动重定向、手动补标保留人工编辑。视觉回归 19 项通过，本地单图样本 3047 → 1528 Token。

- 主副机协助恢复增加副机请求端、电脑本地证据复核、限时授权和维护停止开关。默认关闭，不改变正式业务权。

- 表情包/识图低 Token 链路（2026-12-29 晚，工作树，未发布）：修复新图收藏时「新图自动打标 + 无标签补打」双触发导致的一次下载两次视觉调用；`vision.mjs` 视觉缓存改为**内容 sha256** + 模型 + 提示词版本 + 分析类型 + 隐私范围，同图换路径/URL 仍命中、同路径等长换内容不再误命中；聊天识图与自动打标共用一次「通用分析」JSON（desc+tags），谁先分析另一个零调用复用；同 key 并发单任务、失败退避（1min→6h，连续 6 次锁定 7 天）；新增 `sticker-tag-queue` 后台唯一打标队列（并发 1、id 去重、失败退避、热重载不重复、dispose 作废），收藏/历史回填都走它；`StickerStore` 增加人工标签锁（`tagsSource/descSource='manual'`），自动补标不覆盖人工标签，落盘前合并扩展侧手工写入；`00-vision`/`ac-image-see` 改为逐张 `visionHandled/visionResults`（一张成功一张失败不再误判整条已识别）；`inbound.js` 首图预检只下载/哈希一次并在评分段复用；`sticker_stats/sticker_untagged/sticker_tag` 工具说明不再鼓励主模型主动逐张维护；视觉端点仅本地/局域网/Tailscale 自动发送，公网需显式授权、失败不回退云端。新增 `scripts/selftest-sticker-vision-cache.mjs`（17/17，假 Ollama）与 `scripts/sticker-vision-bench.mjs`：同一张真实图 qwen3-vl:8b 旧链路 2 次调用/2935 tok/16.4s → 新链路 1 次/1555 tok/5.1s，再遇同图 0 次。详见[表情包识图与省Token](docs/表情包识图与省Token.md)。
- 主副机恢复执行权与互助恢复（2026-12-29 晚，默认关闭，守护已重载）：新增 `dist/features/ha-recovery.js`（持久账本 + 跨进程互斥 + fencing/租约 + 同故障/同请求去重 + 30 分钟 3 次预算与失败冷却 + `stoppedByUser` 用户停止保护 + 真实就绪判定：新鲜网关心跳且在线才算，PID 不算）；`scripts/ha-recovery-runtime.mjs` 接入 `dsh-ha-service`：仅 `ha.json` 的 `recovery.enabled=true` 且配置本机命令时，确认网关异常后才执行本机恢复，无心跳证据/暂停/非 owner 时不动；新增 `scripts/dsh-ha-assist.mjs` 受控备用入口（独立进程、mTLS + 证书指纹 + 身份/授权/动作白名单，只能用本机预置的 `restart-business`/`restart-guardian` 命令，与本地守护共用账本）；`haStatus.recoveryCoord` 展示恢复进度/最近异常。新增 `scripts/selftest-ha-recovery.mjs`（20/20 隔离通过）。边界：手机侧已部署、隔离 mTLS 已通过、真实协助重启未实机验证、现网 `recovery.enabled=false`。详见[协同模块手册](docs/主副机协同模块.md)。

- 协同模块 v1 新增分端代码清单与本地桌面覆盖部署入口。MuU 两端已部署，保留原插件版本，未发布。

- 主副机模块新增节点状态列表、手机控制台票据授权与 SSE、相机异步结果、默认关闭的 QQ 私聊拍照快捷指令与 JPEG 直传、按账号保存与恢复 QQ 入站消息。修复双向确认游标混用、无期限租约、合并失败仍推进游标和模型凭据误报摄像头状态。详见[配置与验证边界](docs/主副机协同模块.md)。

- 首页一键操作与全链落地（2026-12-29 17:30）：DSH 设置首页新增「MuU 主副机管理卡」一键按钮（刷新状态、立即同步、启停守护、恢复电脑主机、暂停/恢复业务、重连 QQ、手机拍照、隔离演练），浮窗新增「🛡 主副机」页签同源操作；新增受控后端 `/api/qqbot-settings/ha/action` 与隔离回归 `scripts/selftest-ha-home-actions.mjs`。修复正式账号 AppID 误用 mock、向量 BLOB 不能绑定、手机 `/history` 未交接时无 account 三个联调 bug。手机 X21A Termux 服务已更新重启（PID 17837），`/duplex` 与双向业务增量、回执对账实测通过；桌面 DSH 与全部 11 个插件副本已同步重启，实时心跳生效，主副机守护已运行。仍未验证真实断电自动接管/交还与平板仲裁。
- 主副机架构纠偏（2026-12-29 晚）：电脑恒为主服务器、X21A 恒为备用机、TB132FU 可选辅助，约束写入 `AGENTS.md`，新增唯一权威架构规范 `docs/DSH主副机架构权威规范.md`。电脑正式 QQ 已恢复（`bot-status.json=ready`、手机 `qq.enabled=false`、`.dsh-pair-required` 已释放）；移除「手机常驻业务主机」路径，`guardPair` 不再承认无有效租约的 `x21a-exclusive`，`X21A-takeover.cmd` 需明确释放凭证与有限租约。新增 `dist/features/ha-authority.js` 状态机与发送闸门（接入 bootstrap 全部 QQ 发送入口）、5s 网关实时心跳、持久全双工日志 `scripts/dsh-duplex-core.mjs`、电脑侧守护 `scripts/dsh-ha.mjs`/`dsh-ha-service.mjs`、真实业务增量合并 `scripts/dsh-business-merge.mjs`、手机 `/duplex` `/business-delta` `/business-apply` `/renew` 接口（待部署到手机）、设置页主副机管理卡与 `/api/qqbot-settings/ha-status`（修复「QQ 未知」）、统一管理入口 `DSH主副机管理.cmd` 与凭据用途索引 `secrets/CREDENTIALS-INDEX.md`。隔离演练 `scripts/selftest-dsh-ha.mjs`、`selftest-x21a-return.mjs`、`selftest-dsh-pair.mjs` 通过；真实断电恢复、平板仲裁与手机端新服务联调尚未执行。
- X21A 正式 QQ 交接（2026-12-29 下午）已在实机收到 ready，电脑同数据目录保持待机。新增交接与归档脚本，隔离测试覆盖 450 条历史、分页和重复恢复。平板微信桥可达。电脑抖音投稿专窗与评论授权确认同一账号，未进行写操作。（历史记录；上述手机常驻交接方案已按权威规范撤销）

- X21A 已在 Termux 私有目录部署 178.8 MiB 备用快照。修复 Android 会话文件锁与硬链接兼容问题，实机独立 DSH 对话通过。新增 X21A.cmd 无线检查及开机只读对账。隔离测试覆盖 41 条回执、断线追平和交接，该轮验收时正式 QQ 仍由电脑收发。

- 文档整理与冗余清理（2026-12-29）：`docs/手机备用主机方案与摄像头调用.md` 定为手机备用主机唯一现行文档（补充文档分工与清理后状态）；`docs/MuU-X21A部署.md` 重排为“部署步骤 + 2026-12-29 历史记录”，删除与现行文档重复的段落并修正过时表述（未装 Termux/重启不自启等）；`docs/README.md`、`docs/专题索引.md`、根 `README.md` 入口统一指向现行文档；过时的 `主机与手机协同提示词.md`、`主机与手机协同规划包.zip` 移入 `docs/_archive/2026-12-29-obsolete/`。清理本次会话产生的临时文件：主机 `tmp/x21a-apk`（约 134 MB 安装包与脚本）、`tmp/ui*.xml`、旧拍照样张；手机 `/sdcard/Download` 过渡副本（约 280 MB）与旧 `/data/local/tmp/muu-pair-v1`（约 267 MB）。手机服务仍经 Tailscale 返回 `phase:ready`/`verified:true`。
- 手机 X21A 摄像头（R6 通过，Termux 自启模式）：在手机 Termux 内安装 `termux-api` 0.60.1（`termux-camera-photo`，来自 `mirrors.nju.edu.cn/termux/apt/termux-main`），Termux:API App 0.53.0 已授权 `CAMERA`。`x21a-service.mjs` 的 Termux 拍照分支启用：`termux-camera-photo -c 0 ~/muu/camera/x21a-<时间戳>.jpg`，写入稳定后回传。实测主机 `node scripts/x21a.mjs camera` 返回 `ok:true`，保存 4224×5632 JPEG 3,741,054 字节；手机本机控制台 `POST /api/camera` 返回 `ok:true`、`GET /api/photo` 返回 200（3,773,796 字节）。无需亮屏或解锁。文档 `docs/手机备用主机方案与摄像头调用.md` 的 R6 状态、4.2/4.3 与剩余项已同步；仍未完成 R2/R7 真实 QQ 业务与账号上手机。
- 手机 X21A 备用主机 Termux 自启（R5 通过）：手机上安装 Termux 0.118.3、Termux:Boot 0.8.1、Termux:API（清华 F-Droid 镜像，哈希与索引一致）；运行栈 223 MB 从 `/data/local/tmp/muu-pair-v1` 迁到 Termux 私有目录 `~/muu`，重建 501 个符号链接；`~/.termux/boot/90-x21a-start.sh` → `start.sh` → `x21a-phone-keeper.sh` → `x21a-service.mjs` → DSH Web。vivo 自启动白名单（i管家）加入 Tailscale、Termux、Termux:Boot 后，`adb reboot` 实测系统开机广播自动拉起全部进程（锁屏阶段已启动），解锁后 Tailscale 在线，`status` 为 `phase:ready`、`check` 为 `verified:true`。`x21a-service.mjs` 适配 Termux 应用身份：`/open` 改为 best-effort 唤醒 + `am start` 打开手机 Chrome 控制台（已实测）；拍照在 Termux 模式改走 `termux-camera-photo` 分支（客户端未装前返回 `camera-unavailable-in-termux`，USB shell 模式拍照仍有效）；已写 `always_on_vpn_app=com.tailscale.ipn`。文档 `docs/手机备用主机方案与摄像头调用.md` 更新 R1–R8 状态、人工解锁流程（重启后需本人上滑输入锁屏密码一次，vivo 安全键盘不接受 ADB 注入）、证据与缺口。仍未完成：R2/R7 真实 QQ 业务与账号上手机。
- 手机 X21A 从“后台空跑”补到可见可用：新增 [手机备用主机方案与摄像头调用](docs/手机备用主机方案与摄像头调用.md)（目标 R1–R8、现状对照、架构、调用与验收）。`scripts/x21a-service.mjs` 增加手机本机控制台 `127.0.0.1:18447`（状态、打开备用对话、重检、启停 DSH Web、拍照、最新照片），mTLS 增加 `/camera`、`/open-web`，`/open` 改为打开控制台；新增手机端守护 `scripts/x21a-phone-keeper.sh`（服务退出 3 秒后重启）。`scripts/x21a.mjs` 增加 `camera`（经 Tailscale 拍照并保存到 `data/x21a-camera/`）与 `web`。修复拍照轮询读到未写完文件（改为大小稳定两次后再读）。实测手机服务 `ready`/`verified:true`、控制台截图正常、杀进程后约 6 秒自动恢复、拍照回传 1,721,318 字节 JPEG 与手机原文件一致。仍未完成：手机重启自启（需 Termux:Boot）、真实 QQ 业务数据与账号上手机、真实发信权交接。
- X21A 连接与弹窗复发修复：vivo X21A 的自动播放默认项仍为 `MSWPDShellNamespaceHandler`，手机重新枚举时继续弹出资源管理器；新增长期守护脚本 `scripts/x21a-autoplay-guard.ps1`，把每台 X21A 容器的默认选择与用户选择两处都设为不执行操作并尝试关闭非卷设备自动播放，`x21a-usb.mjs`/`x21a.mjs` 运行时自动调用。`x21a-usb.mjs serve` 改为自动恢复的常驻循环：USB 掉线或手机端进程被杀后自动重建 `adb reverse` 并重新拉起手机端同步，`status` 增加 `reverse` 字段。实测 3 条事件双向追平，模拟 adb server 重建与手机端进程被杀均自动恢复，停止后无残留；真实重插线仍需人工确认弹窗消失。
- X21A 主副机 USB 稳定性：修复 adb-broker 在平板离线时反复 `reconnect`/`kill-server` 导致 X21A USB 会话断开和 Windows 自动播放反复弹出资源管理器的问题；改为按设备冷却恢复、在线设备存在时不重建 adb server，微信桥不再重复兜底调用 adb，并将 vivo X21A 的自动播放处理设为不执行操作。更换数据线后真机重连验证：设备在线跨过 broker 30 秒轮询保持连接（adb server PID 不变、资源管理器窗口 0），两端配对状态均为 22/22/22；随后真机交接演练通过（22→42→44、epoch 2→4、4.9 秒、手机 RSS 约 48 MiB），QQ 插件待机拦截通过。
- X21A 手机独立 DSH Web：修复手机 profile 的 `patchReload: live` 触发 HMR 缺少 `--expose-internals` 导致启动崩溃和 404 的问题；`x21a-web-check.mjs`、`x21a-service.mjs` 启动前自动将手机 profile 设为 `startup`。`web-check` 真机通过（HTTP 200、会话、HTML 与主脚本，约 10.7 秒，峰值采样约 348 MiB）；`x21a-service.mjs` 已在手机后台部署并通过 Tailscale 验证 `phase:ready`、`verified:true`，锁屏 15 秒与 `adb kill-server` 断 USB 后服务仍正常。当前为空测试 profile，真实 QQ 接班和生产数据同步尚未启用。
- MuU 新增双端证书配对、WSS 事件同步、断线追平、QQ 网关启动检查、停机交接和 X21A USB 部署脚本。X21A 已部署 USB 隔离验证环境，真机双向收发、断线补传和模拟交接通过。尚未接入生产，星星仅保留说明。
- 配对模式的本地文本委派检查回环地址、拒绝重定向，校验 JSON 输出，扣除冷启已用时长。
- 评论自检修复代理隧道接入，按授权代次合并和刷新，限制等待时间。重复保存同一 Cookie 不再重复备份。电脑 Node 真实只读核验成功，未执行账号写操作。原故障未复现，评论和发布写链仅做隔离回归。
- v0.1.39 保持版本号。QQBOT_UPDATE_MODE 支持 auto、developer、production。自动识别源码及本地 file 依赖的开发副本，保留构建差异，开发模式同版本只提示代码变化。实际版本不同仍提示重启。

## 0.1.39 — 2026-12-28

- **会话切换**：修复旧上下文残留、同一会话并发打开重复创建实例、旧会话未完成的工具调用干扰新会话卡死检测。连续换档释放旧句柄、缓存和定时器，不保留空占位；创建失败不发布空记录，切换写盘失败保留旧会话。隔离验证同一会话并发打开 8 次只创建一个句柄、连续换档 50 次通过，旧聊天存档仍保留。
- **单任务内存**：20 MiB 附件的额外缓冲分配从约 40 MiB 降到接近 0，文件边下载边写临时文件；百万中文字符估算的堆内存增量从约 47.6 MiB 降到 2.2 MiB。长历史扫描避免重复展开，限制工具参数处理和辅助情感分析的内存占用；维护者查询并发及低配保护页可看宿主当前内存与启动以来峰值。
- 低配边界：2 核 2 GB 建议并发 1 并使用远程模型。以上为隔离测试数据，尚未在真实 2 GB 服务器持续压测，也未重启当时运行中的 DSH；不能保证完全杜绝卡死。
- **取消与异步拒绝**：宿主异步拒绝 followup 时恢复原待发队列并重试，不再先记“已合并发送”后丢掉。软救援/卡死看门狗请求取消后不再立刻归还名额：取消抛错或暂停结束时旧任务仍运行，就保留计数直到宿主 `whenIdle` 确认、异步取消完成或真实 turn/end。实查安装的 DSH 0.3.0-rc.3：`followup`/`cancel` 同步返回 void，`cancel` 只触发中止，`whenIdle` 等旧驱动结束，因此不能把同步调用返回当结束证明；无 `whenIdle` 的旧式模拟 agent 仍由真实 turn/end 释放兼容。
- **发版闸门对齐**：`release-all --check` / `npm run ci` 现在与 GitHub CI 跑同一套 `core,local,privacy,style` 完整离线四组，入口一致性测试改为硬校验集合完全相同，不再允许发版只跑 core 子集。隔离验证新增 5 组回合结算用例；未改真实运行中的 DSH 或外发消息。

- 新增[本地短片库](docs/短片库.md)。按母版内容合并重复素材，按各平台的本地公开证据留存独立副本。新稿、旧题改稿、样片、待改及废片分开查看。离线测试覆盖标记恢复、回执缺失、归档受损与重复刷新。
- 修复短片预览和校验失败覆盖旧稿的问题。局部制作及失败报告与成片记录分开保存，完成时记录母版和稿件指纹。短片 v2 阻止用相同目录改写已有投稿记录的母版。未请求真实平台或重新合成。

- QQ 支持查询回复慢的原因和实时并发。维护者可用聊天或低配保护页调整回合上限，按账号持久化，进程共享，降档不取消运行中回合。修复调档期间批量评分可能漏算或重复的问题。
- DSH 重启时先抢锁再连接，卸载释放本代心跳和实例 Cookie，端口冲突不覆盖锁、不强杀进程。满足父进程退出和 IPC 断开条件的 Desktop 工作进程可自行退出。已隔离测试 QQ 中间件、模拟 2 GB、临时子进程异常退出及模拟父进程消失，未操作真实账号或验证实际 Desktop 重启。

- 视频合成（episode2）改用整帧和音频采样数对齐，修复字幕固定滞后、跨分钟时间码和短流截断尾帧。图片生成和增强按参数与内容判断缓存，旧图与手修图替换前备份。逐镜及最终母版经 FFprobe 校验通过后才替换。修正混音侧链复用、无限循环音源和静默降级问题。隔离重合成三条旧片，未动原母版与投稿记录。

- 2026-12-27 晚：抖音投稿改回专辑窗会记住实时端口，已提交任务只读查回执可自动重连持久资料；新稿必须同时选封面，封面告警在无当前版本回读证据时硬阻断，证据绑定文案/封面/标签且提交前重验封面哈希。修回复评论人工入口的台账防重、同账号锁、节奏器、楼中楼目标、ticket 失效/签名预检分类与材料账号绑定；界面审批共用回执服务并去掉手工标已发。旧投稿/评论操作文档归档，现行流程见 `docs/抖音发布评论与封面-操作手册.md`。
- 版本构建标识改为内容清单（sha256）：`dist/shared/version-build.js` 覆盖入口/核心、设置服务、客户端和评论扩展；打包/预打包生成 `version-manifest.json`，安装与加载保留本代证据，避免每 30 秒全盘扫描。区分安装目标、模块目录与 local-plugins 来源目录；查不到安装目标显示未知。浮窗对无法独立验证的组件证据给出降级提示，保留旧 API 字段、焦点与输入。
- settings-host 识别同版本内容变化、同内容异时间、pnpm 链接切换、安装目录缺失和降级；评论巡检 hook 增加进程级每平台唯一任务表与 dispose 释放，重复 apply/热重载不叠加计时器。
- 抖音回归新增已删除评论不重发、旧草稿（无账号身份依据）不自动发送；真实只读复查仍为未登录（status_code=8），未做真实写入，未恢复生产同步或自动外发。
- 抖音评论区分未登录、权限不足、凭据更新和网络故障，增加重新检测与待处理入口。仅对同一账号明确未提交的回复有限补答，结果未知时保留核对。
- 浮窗区分运行与安装版本，重开、恢复焦点及更新后刷新，打开期间每 30 秒本地复查。迟到响应不再覆盖较新状态。

## 0.1.38 — 低配服务器保护、卡死恢复与许可

- 根项目改用 MITNC-1.0，保留第三方许可。
- QQ 入站、附件、跨会话模型回合共享各自的进程级并发限制。引用图片超限停止读取，等待消息合并，回合结束、异常和销毁归还名额。
- 浮窗新增「⑱ 低配保护」页：并发保护（`resourceGuard`）与卡死自愈（`selfHeal`）两个开关默认开启、保存即热生效；关闭并发保护后不限制并发，页面展示实时并发/内存/事件循环/外部守护状态（`GET /api/qqbot-settings/resource-guard`）。
- 先暂停派发，持续过载再取消回合。独立 Node 宿主用 IPC 守护，失联后复查再重启，软硬恢复共用 30 分钟最多 3 次的持久预算。桌面和嵌入式宿主只做软救援。
- 修复引用图片超限、评论巡检漏扫、视频配音缓存和合片前音色验收。更新双平台投稿、语音和本地模型管理。


### 历史开发记录 · 评论巡检与视频旁白

- B 站按作者公开作品巡检并合并通知，修复楼中楼定位。抖音按评论 ID 对齐草稿和回执。创作台增加只读检测与最近巡检状态。
- 视频旁白按归一后的实际文件验收，单独合片复核逐句音色与镜头缓存。


### 历史开发记录 · 投稿与常用音色

- 抖音支持运营者在绑定的空白上传页选择母版，提交前复核账号、文件和授权。
- 修正安装副本读不到投稿任务和 ffprobe 的问题。群聊固定小蓝音色，视频创作入口共用已确认的旁白参考音，旧试听缓存不再复用。

### 历史开发记录 · 长任务合并、短片与手动卸载

- 长任务超时后继续聚合消息，收到出站回执后确认同批消息，保护等待队列。
- 两条短片流水线改用亚像素运镜和内容校验缓存。支持参考音、固定种子、离线音色检查和限次重录。
- 本地模型页分开控制 Ollama 与 Strata。Strata 可卸载并暂停按需唤醒，恢复时不主动加载。

### 历史开发记录 · 长任务不再被“闲置 / 卡死”误判终止

- `dist/session/idle-evictor.js`：闲置回收跳过 `turnActive === true` 的活跃回合；出站事件与回合结束刷新 `lastActivity`。视频生产这类超过 30 分钟的长任务，不再从最后一次入站起算被当作闲置会话 cancel + dispose。
- `dist/transport/outbound.js`：回合看门狗从“回合总时长到点就取消”改为“连续无进展且没有工具在跑才取消”；工具执行中直接跳过，文本/思考/工具/流式帧与工具结果都刷新进度，工具全部返回后若仍停更超过窗口才取消。
- `scripts/episode2.py`：`image_timeout`（默认 1800s）统一传给 gen-image 的 refs / kontext / t2i 三种出图路径，外层子进程等待多留 180s 收尾余量；修复 krea2 在 2080 Ti 上单张略超默认 600s 被误报失败的问题。
- 回归：新增 `scripts/selftest-outbound-watchdog.mjs`（9/9）与 `scripts/selftest-idle-evictor.mjs`（5/5）；原有 `selftest-outbound-turnlimit`（26/26）、`selftest-outbound-scope`（13/13）、`selftest-lifecycle`（5/5）保持通过。已重载 QQ 插件，新逻辑在线生效。

## 0.1.37 — 会话、附件、陪伴与权限浮窗

- 群与个人的手动特别关心按机器人读取、显示及回读，旧请求失效，修改前提示准入和共享范围。
- 设置桥卸载清理路由和 SSE，扩展工具跟踪二级 ESM 依赖，坏版本保留上一可用工具。插件主程序和客户端升级仍需重启。降级到 0.1.36 必须完全退出再启动，以清除旧版的路由缓存。
- 已确认的上下文溢出优先尝试宿主摘要裁剪，压缩后沿用补答机制；关闭图片直通时跳过两阶段图库预检和引用预取。
- 合并下列候选期的轮换、附件隔离、面试资料、手机自检与面对面提示词改动。

### 历史开发记录 · v23 发版候选：附件隔离、会话承接与陪伴提示词（工作树，基于 0.1.36，未发布）

### 修：附件错读/覆盖/中文撞名与超限绕过
- `dist/transport/attachment.js` 重写：声明超限直接跳过不拉取；读取流式累计限额（20 MiB/单文件、50 MiB/单条消息）并在超限时取消读取；先写 `.part-*` 再原子改名，失败只清本次半成品；重定向逐跳复核协议/DNS。
- 落盘按 消息哈希目录 + 附件序号 + 稳定附件 ID 哈希 + 净化名 隔离；中文名保留可读字符；仅成功下载项返回 `localPath/displayPath`，超限/失败明确返回 `too_large`/`failed` 与“尚未读取”。
- `dist/transport/inbound.js` 文件引用按附件序号归属，不再用文件名匹配旧文件；未下载/失败/超限不回退原始临时 URL。

### 修：摘要消费写失败伪成功、承接状态写失败伪成功
- `dist/features/session-rotate.js`：`consumePendingIntro` 检查写盘返回值；`claimPendingIntro` 原子领取预留（并发第二个入站返回 null）、`releasePendingIntroClaim`、`introGen` 同文不同代；`maybeRotate` 召回/组装前移，提交后同步检查 `saveTurns(next)`，失败写 `.handoff` 侧车且返回 `committed:true / handoff-state-write-failed`；`loadTurns` 幂等恢复一次；`saveTurns` rename 失败不再直接覆盖目标，保持原子性。

### 陪伴提示词（面对面部分）
- `face-core.mjs` 去除固定“你是小蓝”，支持本场称呼；倾听改为接住具体细节不机械复述，建议一个可执行动作，提问一次最多一个允许自然结束；禁止无证据声称听到/看到/读取；模型超时文案改为“暂未收到有效回复”，移除无法核实的隐私承诺。

### 测试与未完成
- 原交接脚本 `docs/发布复核-v23.mjs` 11/11；新增 `scripts/selftest-v23.mjs` 29/0 并进入 flows core。未发布、未改版本号、未发真实消息。
- 未完成放行条件：真实隔离 DSH 宿主升级/十次真实热重载/回退/冷启动；超长先压缩再重试链路；附件全类型唤醒/历史/引用边界与入站全路径入口测试；四场景提示词场景测试表；设置页原因面板与成本诊断；真机音视频/直播。结论：暂缓正式发布 v0.1.37。

### 历史开发记录 · v22 会话持久化与竞争修复（工作树，基于 0.1.36）

### 修：换档写盘失败仍报成功
- `PrefsStore.setSessionId` 写盘失败回滚内存并返回 false（保留 `.tmp` 注入路径）；`commitSessionId` 带期望旧值提交；`ModelResolver.setSessionId` 透传结果。
- `SessionManager.forceRotate` 先确认持久化成功并读回校验，再删除记录/取消/释放旧会话；失败返回 `{rotated:false,reason:'persist-failed'}`，保留旧映射、活动记录、轮数与待处理消息；无活动记录分支同样以写盘成功为前提；记录已被替换时不误删新记录。

### 修：摘要期间同 SID 新回合仍误切
- `bumpTurns` 递增修订号 `rev` 并清换档锁与 token；`maybeRotate` 锁带所有者 token，摘要后/写记忆后/提交前校验 SID、记录身份、`turnActive`、轮数与 `rev`；过期决定中止为 `stale-turn`/`stale-sid`，不覆盖最新轮数、不写旧摘要到 pendingIntro/记忆，下一安全点可再成功换档一次；失败仅释放自己持有的锁。

### 轮数范围、旧配置迁移与本机生效
- 新增 `dist/features/rotate-config.js` 唯一规则：任务 600–800 默认 700、聊天 1000–1200 默认 1100（含端点）；保存校验整数/范围；运行时旧默认迁移（任务 250→700、聊天 600→1100；合法 1000 保留）；严格开关只认布尔 true；设置页文案更新并纠正“超了照样换”。
- 活动 profile 已备份并窄范围迁移 `sessionRotateTaskTurns: 250 → 700`，保留 `sessionRotateChatTurns: 1000` 与 `sessionRotateChatTokens: 90000`；重启日志确认生效：`rotate=true strict=false task=700(config) chat=1000(config)`。

### 其他
- 首条承接两阶段：`claimPendingIntro`（按新 SID 只读领取）→ 宿主确认接收后 `consumePendingIntro`（SID+claim 校验）；失败保留待下次恢复；旧 `takePendingIntro` 保留兼容。
- 诊断新增 `maxTurnsSource/maxTurnsWarning` 与只读 API `/api/qqbot-settings/rotate-diagnostics`（脱敏；无数据标未知）。
- 测试：新增 `scripts/selftest-rotate-v22.mjs` 51/0；`docs/会话发布复核-v22.mjs` 15/15；`selftest-rotate-style` 明确严格阈值 700/1100、反例保留；`selftest-rotate-threshold` 最小样本门槛 20 轮。未发布、未改版本号、未发真实消息。

### 未完成（放行前仍缺）
- 真实 DSH 隔离宿主升级/回退/十次连续热重载；超长先压缩/裁剪的有界重试接入；入站全部新建 SID 路径入口级测试与首条承接故障注入；成本/缓存用量诊断与设置页原因面板；真机音视频/直播未验。

### 历史开发记录 · v21 会话轮换稳定性修复（工作树，基于 0.1.36）

### 修：低占用仍换新会话的所有自动路径
- 轮换改为默认 **pressure-first**：以真实上下文占用为主，轮数默认只作提醒/安全样本门槛，不再单独触发换档；任务/闲聊轮数默认值改为 700/1100（位于维护者要求的 600-800 / 1000-1200 区间）。只有显式开启 `sessionRotateStrictTurns=true`（设置页独立开关，默认关）才按轮数硬上限换档；旧「到轮数就换」用例改为默认不换 + 显式硬上限换两段验证，反例保留。
- 关闭 `sessionRotate` 时关闭所有常规轮换：出站不再走 `turn-limit`、`QQBOT_SESSION_MAX_TURNS`、`sessionRotateByTurns` 或 strict 兜底。
- 出站错误分类（新增 `dist/features/turn-error-kind.js`）：只认结构化上下文错误码或明确的上下文长度诊断短语；取消、重试耗尽、超时、401/403/408/413/429、鉴权、限流、附件/上传过大、payload too large 不再误判为 context-overflow。真溢出且轮换开启时自动恢复一次，同一会话 10 分钟内只换一次。
- 压力证据：区分有效零/缺失/非法占用；活投影残缺候选不再截断完整候选；投影缓存按 mtime/size+SID 失效并拒绝 SID 不一致文件；`sessionContextWindow` 等配置字段进入 schema。
- 并发与失败：`rotating` 重入返回 `already-rotating`；摘要 await 期间 SID 已变返回 `stale-sid` 不覆盖新映射；`forceRotate` 抛错/空 SID 保留原 sid 与轮数。
- 新增只读诊断 `.qqbot/session-rotate/diagnostics.json`（匿名 keyHash/sidHash、占用/窗口来源、决策与原因），保留与换档均记录。
- 测试：保留 `docs/会话轮换复核-v21.mjs` 基线 10/10；新增 `scripts/selftest-rotate-v21.mjs` 48/0；`selftest-outbound-turnlimit.mjs` 改写为真实 handler 行为测试 24/0；`selftest-rotate-style.mjs` 52/0。未发布、未改版本号。

### 未做（v21 其余项，下一轮）
- 入站新建 SID 全部路径审计与行为测试、压缩优先恢复、成本/缓存用量诊断、设置页“为什么会换会话”面板、隔离包/十次热重载验证。

### 历史开发记录 · v20 上下文轮换与面试资料库（工作树，基于 0.1.36）

### 修：会话过早换新（会话 8 在 7% 上下文时被切换）
- 轮换窗口/占用改读会话真实投影（活会话 `contextPressure` → DSH 投影缓存 `storages/session_projcache/sessions/<sid>.json`）→ 显式配置 → 才回退 32768；占用优先用 `pressureTokens`（与界面同口径）。
- 窗口可信时容量只按占用比判（task 60% / chat 75%），旧 60k/100k 绝对值仅在无窗口证据时兜底；新增 `selftest-rotate-reality.mjs` 10 项（含旧逻辑 93.5% 误换复现 → 修复后 8.1% 不换）。

### 修：面试资料 P0
- 增量题库按题目稳定 ID 合并；空题组/半残包整包隔离留副本并给出文件/字段/原因；基础库缺失/损坏/空对象走上次有效快照 → 占位（明确标识与告警）；`requires` 缺依赖明确提示；`replace:true` 才整组替换并记差异；`removedQuestionIds` 显式删除留可恢复记录。
- 资料 ID 冲突统一索引与唯一 key（`<id>@<file>`），裸 id 歧义不再按遍历顺序猜；显式失效/无可用题返回可恢复错误且不退回内置题库；题项校验题干/答案/引用/页码，`questionCount` 与实际出题数一致；自定义 `rubricFile` 缺失明确报错不再用占位评分表。
- 新增 `selftest-interview-data-v20.mjs` 37 项。

### 修：手机证据灯与 v19 全量失败
- 自检页回传能力状态（只记安全上下文/麦克风/摄像头三态，无内容/地址/令牌）；面板改为五枚证据灯：入口配置、近期授权访问、客户端自检、设备授权、实际采集与播放（未验证），过期恢复未验证。
- `selftest-local-models.mjs`：Strata/Gateway 假后端加 `/__ready` 就绪探针与安全 JSON，功能断言超时 3s→15s（断言未减）；全量 `flows.mjs selftest` 通过 86 / 失败 0（645.1s）。

### 未做（下一轮）
- P1：自定义互动名称、AI 自主补库、模拟复试/错题/薄弱项、可迁移数据备份迁移模板、热更新十连重载与真机音视频验收。

### 历史开发记录 · v19 陪伴执行（工作树，基于 0.1.36）

### 修：面试预览动画与形态切换
- 素材解析按形态走同一只读入口（新增 `lib/pet-media.mjs`）：xiaolan/classic/de 读 `dsh-pet/pet/<form>-animation`，muu 读 live `dsh-pet+*` 素材；`/pet-media` 与 `/interview/portrait` 对本机与手机远端一致，支持真实 MIME、ETag/304、Range 206/416、HEAD/405/400；路径遍历与未登记动作拒绝。
- 面试页新增素材诊断、切形态竞态防护与失败保留上一可用画面（带原因与重试上限）；预览待机间隙播放真实动作（挥手/开心/指），四形态在真实 DSH 窗口实测可播。
- 语音：浏览器语音识别失败时改用服务器转写，朗读可被打断且迟到 TTS 丢弃，通话结束/隐藏释放媒体；摄像头 track 断开自动清理。

### 新：手机入口证据与自检
- 陪伴页手机区新增 `本机服务在线 / 手机已连接 / 手机音视频可用（HTTPS）` 三枚证据灯，无证据不点亮；记录最近带凭据访问。
- 手机首页新增 `/selfcheck` 自检页（只在本机检查安全上下文/媒体接口，无令牌与账号）。
- 远程白名单显式化：未登记 interview 子路径默认拒绝，`interview/model`、`interview/review/dm` 仅主人。

### 验证与边界
- 新增 `scripts/selftest-v19-companion.mjs`（62 项通过）；基线 `selftest-companion-open` 98/0，其余专项自测见 `docs/陪伴与手机直达-v19.md`。
- 未发布新版本、未改版本号；真机手机、跨网 HTTPS 反代、真实麦克风/摄像头与真实模型语音通话待验。

## 0.1.36 — 2026-12-26

### 修：Linux CI 假红
- `selftest-power` 在非 Windows 平台把仅 Windows 可验证的 B/C/D/E 组改为显式 `SKIP`（保留 A 编码规则与 F decision 契约两组照常执行），Linux CI 不再误判失败；Windows 上仍全量 78 项通过。

## 0.1.35 — 2026-12-26

### 修：非 Windows 平台兼容性
- 修复 `extension-store` 依赖版本钩子在 Linux/macOS 上把真实路径整体转小写、导致路径含大写字母时依赖热更新静默失效的问题（Windows 大小写不敏感不受影响）；只改依赖文件后现在能正确加载新版。
- `copyManifest` 将本机私有项 `config/models.registry.json`、`dsh-wechat-muu` 标记为可选：干净 clone 上同步脚本不再因源缺失报错，自测 `[5a]` 按可选跳过，同步与比对逻辑不变。
- 自测 `[9a]` 显式注入 `APPDATA` 验证 `dsh-desktop` 兜底，不再依赖运行平台。

## 0.1.34 — 2026-12-26

### 新：陪伴统一入口与手机限时打开
- 浮窗「🐋 陪玩」改为「🐋 陪伴」，统一进入桌宠、面对面、面试练习、直播预演、日常与小游戏；模块关闭时说明原因并给出模块中心入口。
- 新增 `/陪伴 [桌宠|面对面|面试|直播|日常]`（仅主人私聊）与手机扫码/限时链接：HMAC 签名 30 分钟、手机首页、远程白名单（仅 pet/interview 相关页面与接口）、一键吊销；支持指定局域网地址与 HTTPS 专用入口。不代替用户开防火墙或建反向代理。
- 新增面对面闲聊页与近期消息面板（默认关闭、仅绑定本人、最近 5 条）；独立面试/面对面服务支持 DSH 关闭时使用。

### 修：投递可靠性与模型路由
- 新增持久批次与租约领取、积压补答合并核销、待核对投递界面；模型故障按服务/凭据隔离冷却并带落盘重试预算；出站统一最终稿审查与流式语义边界，接入清理、独立 TTS、主动消息与微信适配。
- 模型路由按宿主目录校验并回退，失败 provider 自动拉黑，出站报错改人话；会话轮换改为同时满足轮数、占用阈值且空闲，不再 4 轮就切新会话。
- 复盘私聊改为写 canonical timers 路径、增加幂等键并支持撤销时取消排队消息；修复重挂重复注册与凭据过期后整页失效。

### 修：源码与安装副本同版本不一致
- 新增 `scripts/sync-companion-ui.mjs` 按真实运行的安装副本逐文件比对/备份/原子替换；本次已核对并同步桌面副本，实机验证「陪伴 → 面对面 → 面试 → 返回控制台」与「陪伴 → 面试练习」均可打开。
- 新增 `scripts/selftest-companion-open.mjs` 等陪伴/远程打开回归；本版发布前离线自测、隐私/安全审计、可移植性与打包清单检查全部通过。

## 0.1.33 — 2026-12-23

### 修：自己的历史消息不再标成「机器人」，不同机器人彻底分开

- 0.1.32 已把**别的机器人**标成「其他机器人:…」，但从消息台账补历史时漏传了 `me`，
  于是**本实例自己之前发的消息**仍显示成 `[机器人]`，和别的机器人撞了名字。
  例如：
  `6. [机器人] 本鲸是海里的…` / `7. [机器人] 星星这波…`——两条其实都是自己发的，
  却被写成同一个「机器人」标签，模型和主人都分不清是哪条、谁的。
- 台账补历史时保留 `me:true`；历史行里自己显示为 `[你]`，别的机器人显示为
  `[其他机器人:名字#senderId短码]`。同名机器人也能分开，两条消息仍逐条独立，不再合并。
  `selftest-bot-attribution` 扩到 33 项，守这条边界。
- 浮窗版本戳仍从包内 `package.json` 现读，且版本接口改成**每次请求现读**（不再模块加载时缓存）。
  之前一直显示 `v0.1.30`，是因为本机 desktop profile 的安装副本还是 0.1.30（不是写死的版本号）；
  更新到 0.1.33 并重载插件后即跟随。
- Strata 的 `scripts/strata-serve.ps1` / `scripts/strata-bench.ps1` 也改成先复制到
  `%LOCALAPPDATA%\qqbot\strata-runtime` 再解析占位符；包内 `strata-qwen4-ud-fast.json`
  恢复 `<STRATA:control>` / `<REPO>` 占位符（保留本机 16GB 显存档的 32768 参数），
  不再被直接启动的引擎原地写回。本轮 release-check strict 通过（隐私扫描/打包清单全绿）。
- 唤醒代理 `scripts/llm-wake-proxy.mjs` 的 freePort 识别同一端口的 Strata 实例，
  不再因为 8180 的多个模型条目名字对不上而反复把引擎停掉/冷启。

## 0.1.32 — 2026-12-22

### 修 0.1.31 的 Linux CI 失败（并把非 Windows 自启真正挡住）

- 0.1.31 的 tag 在 GitHub Actions（Linux）上挂了 4 项；0.1.31 已发布的 npm 包不含这些
  后续测试修正，0.1.32 是修复版。四处都是测试/运行环境假设，不是 Windows 上的运行回归：
  - `policy.test.mjs` 的静默时段用例把 runner 本地时区当成 Asia/Shanghai → 改成显式 +08 时间戳；
  - `selftest-profile-preflight.mjs` 在没有本机 DSH profile 的 CI 上判 2 → CI 下跳过真实环境检查；
  - `selftest-draw-terminal.mjs` 在 Linux 上走到真实 ComfyUI 启动器 → 测试里禁用自动拉起；
  - `selftest-pack-contents.mjs` 依赖本机已装 Strata → 测试造临时 Strata 组件目录再验证还原。
- **插件运行时加固**：ComfyUI 自启只在 Windows 尝试；Linux/macOS 上返回明确的
  `comfy-down: auto-start is Windows-only; start ComfyUI manually`，不再 `spawn('cmd')`
  抛异步 ENOENT。`spawn` 的 `error` 事件也接住了，等待启动时能提前返回失败而不是空等。
  新增 `canAutoStartComfy()` 平台闸门与 `selftest-draw-terminal` 的 T9 检查。
- **多机器人不串认**：群里有多个机器人 / 别的 bot 时，不能把 `senderIsBot=true` 一刀切
  当成自己的回声。现在只按本实例出站 `pushSent()` 拿到的 `messageId` 精确过滤自己的回声；
  别的机器人消息保留，在群历史、当前消息、插话和台账里标成「其他机器人:…」，且不会进
  `me=true`、`known-chats` 或群成员/可禁言名单；最近消息缓冲的 `from_self` 也不含它们。
  新增 `selftest-bot-attribution`（28 项）守这条归属边界。
- **隐私复核**：发布前再次跑 `check-pack-privacy`、`security-check`、`release-check --strict`；
  私聊库、聊天导出工具、个人归档、真名/密钥仍不进 npm 包或当前仓库。
- **Strata 配置不再被启动改脏**：`<STRATA:control>` / `<REPO>` 这类占位必须在启动时还原，
  但旧逻辑是就地写回包内 `services/compute/strata-*.json`，运行一次就把本机用户名写回工作区
  （0.1.32 第一次发版就是被发版闸门的「含本机用户目录」硬拦下）。三套 `start_strata_*.bat`
  现在先复制到 `%LOCALAPPDATA%\qqbot\strata-runtime` 再还原；secure-room 用 `tmp/` 副本；
  `strata-qwen4-ud-fast.json` 恢复占位符，`local-tts` 的 USERPROFILE 兜底不再写死某个用户名。
  包内 profile 保持可移植，运行时副本不进 git。

## 0.1.31 — 2026-12-22

### Windows 启动器 / 隐私闸门 / 发布前清点（12-22 晚追加）

- **出图反复弹「无法找到脚本文件」**：`services/comfyui/start_comfyui_8191.vbs` 里的
  `Dim _fso` 是 VBScript 非法变量名（WSH 报“无效字符”），且中文注释为 UTF-8、WSH 按 ANSI
  解析会吞行。`start_comfyui_8191.bat` 又信任父进程的 `QQBOT_ROOT`（测试里是临时目录），
  于是 `wscript` 指向不存在的临时 `.vbs`，每次出图重试弹一个框。现在：
  启动器全部纯 ASCII、`_fso`→`fso`、`Option Explicit` 放在可执行语句之前；bat 先确认
  `.vbs` 存在否则回落到自身所在仓库；`draw-core` 检查 `.vbs` 并给启动 bat 注入正确根；
  `wscript` 加 `//B` 不再弹窗；`selftest-draw-jobgate` 把资源根指向空目录，不再 spawn 真实启动器。
  另修 `scripts/start-strata.vbs` 里被误改坏的 `ps1` 路径拼接、`boot-tasks-hidden.vbs` 的
  `Option Explicit` 顺序，并给 `gateway/localai/deveco/桥接` 等启动器补上仓库根推导。
  新增 `scripts/selftest-windows-launchers.mjs`（ASCII / 非法变量名 / 根定义 / cscript 编译 64 项）。
- **隐私闸门这次真的跑起来了**：修好 `secrets/privacy-blocklist.json` 的 ACL 后，真名扫描首次跑通，
  清掉 7 个随包文件里的真实姓名/账号（代码注释、测试 fixture、`script-lint.py` 的写死黑名单）；
  `script-lint.py` 改为从本机 `secrets/privacy-blocklist.json` / `QQBOT_LINT_BANNED` 读取名单。
  同时把 1×1 PNG 测试常量的 hex 拆段，避免被 openid 扫描误报；内部两份中文文档移出 npm 包并本地忽略。
- **补回 git 白名单**：`services/**` 源码、`config/` 默认配置与 `.npmignore` 等按包清单纳入版本库；
  同时把不该公开的东西挡在 git 外：扩展 `archive/` 配置备份、个人服务器运维脚本
  （`restart-stelle.ps1` / `stelle-add-key.sh`）、聊天导出与 QQ 库探测工具（`scripts/chat-archive/`）、
  由脚本生成的 live2d `.webm` 媒体。微信桥是可选本机组件，其两条离线测试标为 optional，
  干净 checkout 自动跳过；有桥时本地照跑。
- **仍未改**：`services/compute/strata-*.json` 的模型/分词器路径仍是 `F:/Ollama/...`，
  `services/compute/config.json` 的 ISLC 路径与若干测试 fixture 里的盘符是有意保留的本机值；
  真机画质/听感、真实 QQ/微信投递仍只做了离线回归。

### 复核上一轮改动（12-17 ~ 12-21）：保留合理部分，修正越界与未收口项

这一轮不改设计方向（模块闸门 / 隐私 / Krea2 K1-K4 / 歌曲 S1-S6 / profile 判据 /
`repo-root` 收拢都保留），处理的是「上一轮改得不对/没收口」的地方：

- **打包范围收紧**（`package.json` files）：`config/**` 不再把本机私产带上 ——
  排除 `config/portrait-cards.json`（文件自己写着"禁止写进任何对外公开的内容"，含家人长相卡）、
  `config/local-python.json`（作者机 E:/Anaconda 解释器候选）、`config/models.registry.json`
  （`model-registry.py` 扫作者 `.models` 的 470GB 生成缓存）；`.qqbot-extensions/*.json`
  恢复「只发 `*.example.json` + `draw-config.json`」，本机在用的
  voice/local-llm/memory/live/share/alive-config.json 不再当默认值发出去。
  `services/**` 随包，但 `services/gateway/config.json` 里日志/配额路径改成 `<REPO>` 占位、
  `app.py` 读取时还原；`strata-qwen4-ud-fast.json` 的 cwd/log 改成 `<STRATA:control>`/`<REPO>`
  （`restore_strata_profile` 运行时还原）。`scripts/` 排除 `diag-* / e2e-* / verify-* / fix_* / stelle-*`，
  并把 76 个未跟踪的一次性 dbg/diag/e2e/verify/fix 脚本归档到 `tmp/archive-scripts-12-22/`。
- **硬编码路径清理**：`scripts/flows.mjs` 的 `E:\Anaconda\...` 解释器默认改为复用
  `dist/shared/paths.js` 的 `pickPython()`；`services/control/panel.py` 的 `ROOT` 改用
  `qqbot_paths.under_root()`；`services/comfyui/run_comfy.py`、`client/qqbot-settings.js`
  的安装提示、`scripts/deps-comfy-tts.py`（`--comfy-python/--tts-python` 默认）、
  `scripts/adb-broker.mjs`、`skills/voice-sing/scripts/sing-deliver.mjs`、
  `dshqqbot/.qqbot-extensions/lib/pet-anim.mjs` 的盘符回退逐条改成 env → 仓库内推导 → PATH。
- **调试探针清理**：`dist/transport/inbound.js`、`dist/gateway/middleware-setup.js`、
  `dist/gateway/bootstrap.js` 里 12-19 加的 `[DIAG-1219]` 探针会把每条入站消息的
  群/发送者/正文前 50-60 字落进 `.qqbot/*-probe-1219.log`，已删除（连带删掉不再使用的 import）。
- **唱歌链路收口**：`sing.py --start>0` 裁切失败时不再继续用整曲（返回 5）；
  `_pick_child_python()` 始终复用 Node 选定的解释器；`meta.json` 记 `pitchSource/autoShift`；
  子进程日志按 pid 分文件；ffmpeg 定位不再写死 `ffmpeg-win-x86_64-v7.1.exe`（env → 目录扫描 → PATH，
  Node/Python 顺序对齐）；`sing.mjs` 的 `action=check` 检查 `rvc_python`、宿主发送能力与
  真实 htdemucs 权重；`full` 判定统一走 `isFull()`；短试听秒数取「探测时长/请求秒数」较大值；
  `action=last` 按当前会话（appId+scope+peerId，任务目录 `owner.json`）过滤，不再枚举别人的成品。
- **配置删除的副作用修正**：`local-llm-config.json` 删掉 `stopCmd` 后，`model-policy` 的空闲卸载会
  回落到默认 11434 去卸 **Ollama** 模型；`local-llm.mjs` 现在把当前端点 baseUrl 传给 watch，非 Ollama
  端点 `/api/ps` 404 即不动作（Strata 的空闲回收继续由 `llm-wake-proxy` + `models.json` 负责）。
- **多账号/隐私**：`settings-host.js` 模块开关 POST 优先取 body.ns（客户端把 ns 放 body、URL 没 ?ns=，
  否则 B 账号的开关会写到默认账号）；`bootstrap.js` 隐私闸门与 caps 的 owners 合并
  `config.owners` 与 `config.groupAdmin.owners`（schema 里 owners 在 groupAdmin 下）。
- **出图 K1-K4 复核补漏**（12-22，读代码 + 假 ComfyUI 实测发现）：
  · K3：摘 LoRA（强度 0/未配）时文本编码器被接回 `['2', 1]`，而 ComfyUI `CLIPLoader` 只有 slot 0 →
    必 400。改为 `['2', 0]`，同步模板 `_lora_note` 与测试期望；选档/解析路径保留。
  · K4：重启认领/取图（`claimTaskFromLedger` / `downloadHistoryImage`）误用 SD 的 `baseUrl`(7861)
    而不是 `comfyUrl`(8191)，真实配置下必失败；改 `comfyBase(cfg)`，测试配置补 `comfyUrl`。
  · K1：面板返回 200+`{ok:false}`、5xx、以及 200+`{ok:true}` 但缺 token 以前会被当授权/降级放行；
    现在只有带有效 token 才算授权，其余一律拒绝；面板连不上（fetch 抛错/超时）默认也拒绝，
    离线独立出图需在 draw-config.json 显式 `allowStandalone:true`（v5 要求，不能由网络失败隐式触发）。
    直接调 `draw()` 时 `enabled=false` 也在申请资源前拒绝。
  · K4：提交超时（无 prompt_id）留下的 unknown 任务，同输入重试以前会被判 absent 再排一次；
    现在 `submitted:'unknown'` / `status:'submitting'` 判 unknown 拦住（测试场景改成各自 seed 避免互相污染）。
  · K2：单次切档以 `raw` 顶层为基准（`rebuildForProfile`），共享字段 `comfySteps` 等不再从上个档继承
    （实测 flux-draft 曾按 krea2 的 8 步跑）；`tools/draw.mjs` 调 `draw()` 只传 `{dataRoot}`。
  · `local-exec.resolveDataRoot` 与 `draw-core.dataRootOf` 统一为「实例显式 > 进程环境变量 > 兜底」；
    `draw-core` 不再内嵌旧隐私关键词表（弱词 爸爸/妈妈/家人/学校 曾被重新当强词，与 privacy-media 的 12-19 修正冲突）。
- **测试隔离**：`selftest-local-models.mjs` 用已有 `QQBOT_FAKE_VRAM_FREE_MB` 钩子、假服务秒回
  `/tts/unload`，不再读真卡显存 / 调真算力面板停后端；`selftest-draw-terminal.mjs` 的假服务补上
  `/api/job/acquire` 与 `/object_info` 并设 `COMPUTE_PANEL`，不再打真面板（原会挂 180s 并可能真占 GPU）；
  `selftest-sing-env.mjs` 的「解释器对齐」断言去掉恒真分支。K4 的 `selftest-draw-claim/ledger/terminal`
  三个测试修正过期源码断言后接入 `flows.mjs` SUITES。
- **已知未解决（发布前请确认）**：
  · （12-22 晚已处理）`services/**`、`config/` 下 7 个默认配置、`.npmignore` 与 45+ 个 SUITES 测试文件
    已按包清单补进 git；个人 / 可选组件仍然不进公开仓库，详见本节上方。
  · `services/compute/strata-*.json` 的模型/分词器路径仍是 `F:/Ollama/...`（模型位置随机器变，
    留给用户配置）；`services/compute/config.json` 的 ISLC 路径同理。
  · 真机画质/听感、真实 QQ/微信投递均未验证（本轮只做离线回归与静态核对）。

### 历史开发记录 · 2026-12-20

### profile 依赖绝对路径：判据补全 + 发版检查不再写死 web

起因是复查「web profile 里还有没有绝对路径」时，一条 `--check` 报了「✓ 已经是期望状态」，
而那个 profile 的 `package.json` 里明明有 5 处 `F:` 开头的依赖。**连着被骗了两层**：

- **第一层：查错了 home。** `dsh-profile-links.mjs` / `dsh-profile-preflight.mjs` 默认查
  `%APPDATA%\dsh-desktop\harness`，而这台机器上还有一套 `C:\Users\<用户>\.dsh`。
  不传 `--home` 就只查前者 —— 前者恰好干净，于是「全绿」。
- **第二层：判据只认 `file:`。** 剩下两处写的是 `link:F:/...`，正则 `/^file:[a-zA-Z]:/` 一个字母都不沾。
  而且原来只遍历 `dependencies`，`devDependencies` 完全不看；早先的版本甚至只检查 `PLUGINS`
  白名单里的 3 个自家包，**表外的第三方插件一律不检查**。

修了这些：

- **`scripts/dsh-profile-links.mjs`**：判据改成 `/^(file|link):[a-zA-Z]:/`，
  并且 `dependencies` 与 `devDependencies` 都扫、**扫全部依赖而不是白名单**。
  `[a-zA-Z]` 不用 `[a-z]` —— Windows 盘符不分大小写。
- **`scripts/release-check.mjs`**：那条「profile 依赖写法」原来硬编码 `profiles\web`（运行中的通常是
  `desktop`），读不到就静默跳过。现在扫**所有** profile：运行中的有绝对路径判红，未启用的只提醒；
  读失败如实报出来；一个 profile 都没有时明说「未执行」，不再当成通过。
  同一个文件里另一处「读本机 DSH 版本」也写死了 `web`，一并改掉。
- **真修 profile**：`.dsh` 下 `web` / `desktop` / `headless` 三套全部改成
  `file:./local-plugins/<name>` + `local-plugins` junction，绝对路径 0 处。
  鲸鱼组件原来那条 `link:` 指向的是 zip 解压的**外层容器目录**（那里没有 `package.json`），
  改指内层真包；同名的残留依赖 `DeepSeek-Balance-Whale-Widget-main` 三条都确认过
  （无 package.json / 不在 bundles / 全仓无引用）后删除。
- **新增 `scripts/selftest-profile-links.mjs`（15 项）**：`links.mjs` 的判据此前**零测试覆盖**，
  这正是 `link:` 漏检能藏这么久的原因。用例覆盖白名单外插件、`devDependencies`、
  相对写法与 `github:`/`workspace:`/`npm:` 不许误判、大写盘符，外加一条「源码里不许再出现只认
  `file:` 的正则」的自检。变异验证 4/4。
- **新增 `scripts/selftest-release-profile-paths.mjs`（11 项）**：发版检查那一段的行为
  （运行中判红 / 未启用只提醒 / 干净时说明扫了几个 / 一个都没有时明说未执行 / 源码不许写死 web），
  面对 `release-check.mjs` 的真实源码跑。

**已知未解决**：`.dsh\profiles\web\pnpm-lock.yaml` 里还留着 16 处旧的绝对路径，与已修好的
`package.json` 不一致。没有跑 `pnpm install` —— `.dsh` 这套已停用，为它联网重装依赖风险大于收益，
且 manifest 已正确，将来真要启用时 DSH 启动会自己 install。**这一条不算已解决。**

### 历史开发记录 · 2026-12-19

### 风扇自动调档重做（温度区间 + 持续负载）
- **修「小任务/检测类任务也切 task 档、很吵」**：以前任何脚本一跑 `--task` / `--lock` 就**无条件**切到 task 档（GPU 56%），跑个 `nvidia-smi`、出张图、问一句模型都算。现在 `--task` / `--lock` 只是**申请**（写 `config/fan/request.json`，表示「这一档是上限，可以有」），真正升不升由看门狗按 **GPU 温度区间 + 持续负载**决定。
- **判定内核拆出来**：新增 `scripts/fanlogic.py`（纯函数状态机，不碰硬件）+ `tests/test_fanlogic.py`（16 项全过）。升档要「温度到 + 负载够重 + 持续够久」三条同时成立；降档要温度持续凉下来；每次只跳一级、有 90s 最小驻留，抖动不会横跳。
- **修「不会自己降档」**：凉到 `t_mid_down`(56) / `t_high_down`(68) 并持续 `calm_sec`(90) 就逐级回落，直到 daily。实测：GPU 100% 负载 63℃ → 风扇 28%→40%（medium），负载停后约 2 分钟 → 回 22%（daily）。
- **修「手动调没用」**：新增 `--manual/--pin <档> [分钟]` 手动覆盖（写 `config/fan/manual.json`），**优先级最高**，看门狗不推翻；`--auto` 交还自动。只有熔断（GPU≥88 / CPU≥92 / ≥80）能压过手动——保硬件。
- **作废 `--task --force` 绕过 auto-off 的漏洞**：`llm-wake-proxy.mjs`（每次真推理都 `--task --force`，是误触主因）、`gen-image.py`（每张图都压一次）、`gpu-mode.py`、`services/compute/start_strata_*.bat` 全部改成只申请，不再带 `--force`。
- **下发方式**：改为子进程做管理员操作 + 校验转速是否真的跟上，没跟上才重发（限次退避，不连环重启 FanControl）；`profile_target` 排序修正——`train` 的 GPU 22% 比 `medium` 40% 安静，不能按 `PROFILE_NAMES` 顺序当高低（原来会导致「该升不升」）。
- 新增 `--doctor`（权限/可写性/看门狗心跳自检）、`--once`（看门狗单轮调试）、看门狗心跳 `config/fan/health.json` 与断点续接 `config/fan/controller.json`。
- 门限可在 `config/fan/policy.json` 覆盖（默认：medium≥62/降56，task≥74/降68，负载≥70% 或 ≥150W 持续 45s，每 15s 采样）。

### 历史开发记录 · 2026-12-17

### 出图隐私 / 特别关心鉴权
- **人给命令 → 出图 → 发出来**：新增 `/画`（别名 `/画图`、`/draw`）命令，直接走同一套出图/发送逻辑，不靠模型自己决定调工具。
- **私密图只给主人 + 特别关心的人**（`group-tiers.json` 的 `priorityPeople`）：涉及隐私的内容（自拍/家人/地址/病历/聊天记录等关键词，或显式 `privacy:"private"`）落 `<dataRoot>/.qqbot/private/`，**只私聊发给请求者本人，绝不发到群里**；普通用户要私密图直接拒绝。群是特别关心群不代表群里每个人都能看。
- **第二道硬闸门**：`sender.sendMedia`（所有出站媒体的唯一咽喉）对 `.qqbot/private/**` 再拦一次——只有主人/特别关心的人的 c2c 能收，群聊与非特别关心的私聊一律抛错。模型绕过 draw 用 `[MEDIA]` / `qq_send` 硬发也发不出去。
- 小剧场工具 `storyboard` 同样支持 `privacy` 入参：私密画面落私密目录，视频只私聊发。
- 修的根因：全局扩展工具（`expose:'all'`）的 `caps.user.openid` 原来取 `replyTarget.openid`（该字段不存在，恒空）→ 所有"特别关心/主人"鉴权认不出请求者；现在取会话记录里的真实 `senderId`，并补 `scope/peerId/agent`。
- 命令能力包的 sender 改用 `manager.channelSender`（`ctx.bot` 是 SDK 单参 `sendMedia`，原来命令里的 `caps.image` 发不出去）。
- 特别关心名单缓存 `access-care.readCareLists` 改为按 `dataRoot` 分桶（原来只按时间、不区分数据根，同进程多账号会串用名单 5 秒）。
- 媒体发送补上「被动 msgId 失效 → 去 msgId 转主动重试一次」（与文本一致）：高清出图/小剧场跑几分钟后原 msgId 常已过期，原来会直接失败、图白画。

### 安全闸门（采纳 docs/下一步修改建议.md 的部分项）
- **P0-10 面试独立服务**：默认只绑 `127.0.0.1`；非回环必须带口令才允许启动；启动器去掉写死的 `xiaolan`，改为每次随机口令（可用 `INTERVIEW_KEY` 固定），并显式传 `--host`。
- **P0-5**：修掉 `release-check.mjs` 里被退格符污染的纯数字 ID 隐私正则。
- **P0-6/P1-5/P1-8/P1-18**：`.gitignore`/`.npmignore`/`package.json files` 补齐 `*.orig`、`*.lnk`、`_backup*/`；两个 `.orig`、`.lnk`、两个 `_backup_*` 目录从 git 索引移除（磁盘保留）；发布隐私检查补 `.orig/.rej/.lnk/_backup` 规则。
- 新增 `scripts/selftest-draw-privacy.mjs` 并接进 `npm run selftest` 与 GitHub Actions。

## 0.1.30 — 2026-12-14

### 云 / 本地算力链路
- **本地代答其实被配置关死了**：`local-llm-config.json` 的 `whoAnswers: "off"` 让所有消息直接走云端（本地判定日志里全是 `who:off`）。已改回推荐档 `simple`（简单话/短聊本地答，任务型仍交云端）；本地答了会 annihilate 摘掉云端回合，摘不掉才回落云端。
- **本地端点冷启动**：只有在消息已经判定「值得本地接」后，才允许 `health(..., {allowStart:true})` 拉起本地端点，避免普通探测把 20G 模型点着；同时让本地代答在端点重启后能真正恢复。
- **图片识别统一成一条链路**：`00-vision` 不再自己拼 Ollama 请求，统一用 `lib/vision.mjs`（缓存、引用图/表情包、上下文重试、`ctx.rewrite` 写回）；`ac-image-see` 看到 `visionSeen` 后跳过，不再对同一张图跑两次本地视觉。
- **qwen3-vl 输出兼容**：视觉请求改走 `/api/chat` 并兼容 `message.content` / `thinking`，修掉之前「模型没说话」和把思考过程当图片描述的问题；本地代答现在会把图片描述拼进本地输入，视觉消息也能走本地（不花云 token）。

### 表情包
- **自动打标回落到本机视觉模型**：外部 `visionCli` 没装/模型没 pull/超时后，`sticker-tagger` 会改用本机 Ollama `qwen3-vl:8b`，不再静默留 `needsDescribe`；本机 CLI 默认模型也从不在本机的 `qwen2.5vl:3b` 改为 `qwen3-vl:8b`，并使用 JSON 输出避免思考链吃光 token。
- **自动打标默认开启**（`sticker.autoTagEnabled` 默认 true，可在设置里关）；本地视觉打标零云 token。打标结果会写回 tags/desc，`sticker_send` 的标签/语义检索随之可用。
- `local-models` 自测更新到 186 项全过（默认开关、LLM 优先本地 ollama、工具数 8）；新增本地链路契约测试 6 项。

## 0.1.29 — 2026-12-14

### 修了什么（浮窗版本 / 本地模型硬件状态）
- **浮窗右上角版本戳一直是写死的 `v1101c4`**：那是桌宠页的缓存号，跟插件版本无关。现在宿主新增 `GET /api/qqbot-settings/version`，直接读包内 `package.json`，浮窗 header 显示真实版本（如 `v0.1.29`）。
- **本地模型页没有显示 CPU/GPU 温度、功耗**：`llm-status` 后端早已返回 `gpu.tempC/powerW/powerLimitW/utilPct` 和 `cpu.tempC`，但客户端只渲染了显存。现在浮窗本地模型页显示：
  - CPU 温度、GPU 温度、GPU 功耗/功耗墙、GPU 利用率；
  - 整机功耗≈（CPU Package + GPU 之和；没有 CPU 功耗传感器时明确标 `(GPU)`，不冒充整机）。
- **CPU 功耗读取**：LibreHardwareMonitor WMI 一次查询同时取 Temperature/Power，20 秒缓存；读不到就返回 null，不拖慢轮询。
- **桌面副本一直没同步到（本次最关键的环境问题）**：`sync-plugin-copies` 只跟 `node_modules/dsh-qqbot-muu` 的 realpath 走，desktop 的该入口指向 web 副本，于是 desktop 自己 `.pnpm` 里的副本一直停在 **0.1.18**；运行实例看到的旧界面、旧功能和错误版本都来自这里。现在同步脚本会更新所有 profile 的所有 `.pnpm` 副本；`npm run doctor` 也会逐个核对版本与模型注册表。
- `/bot-help` 的页脚版本从写死 `v0.1.0` 改为真实 `PLUGIN_VERSION`。

### 测试
- 新增 `selftest-ui-contract.mjs`（6 项）：浮窗版本必须走 `/version`、不能再出现 `v1101c4`、本地模型 CPU/GPU 温度/功耗/总功耗链路必须接通、安装副本必须遍历全部 `.pnpm`。
- 本地 CI 与 GitHub Actions 都接入这项契约测试；`npm run doctor` 会直接指出过期副本（本次实测 desktop 0.1.18 vs 仓库）。

## 0.1.28 — 2026-12-14

### 修了什么（静态审计 + 运行时回归）
- **`turn/end` 里 `record is not defined`**：出站回合收尾的轮数迁移/换档分支一直引用未定义的 `record`（日志里反复出现的那个错），并且 `loadTurns/saveTurns/bumpTurns` 从未 import。结果每轮 end 都进 catch，轮数记账、轮数换档和一段清理悄悄失效。现在统一用 `_record` 并补齐 import。
- **客户端多处未定义函数/变量**：`autoSaveAfterBind` 被放错到日程组件（扫码绑定后必抛 `setBusy is not defined`）；`dkPollJobs` 定义在 `load()` 内部，生成/投稿后调用不到；B 站 tab 的 `loadBiliLog/loadDrawInfo`、聊天追加的 `syncJumpLatest` 跨作用域；`_extSessionsSvc` 赋值前未声明。全部收口到正确作用域 / 共享引用。
- **settings-host 三处未定义引用**：`parsePatch` 在密钥镜像兜底里跨作用域（现已移除失效兜底，回落到仓库根）；`bots` 兜底引用不存在的变量；市场安装结果的 `files.length` 应为 `list.length`。
- **重复键**：`local-models` 的 `llmModel`、`local-llm` 的 `top_k`、`bili_ops` 的 `draftId` 各重复两处；去掉被覆盖的旧值，消除"改了没生效"的隐患。
- **自测信息**：`session_create` 权限提示里的 `preset=${preset}` 未定义，改为 `agentPreset`。
- **timer 泄漏**：outbound 回合看门狗、bootstrap 补回巡检的 `setTimeout/setInterval` 都不随网关 dispose 清理，重建一次多挂两份。现在统一保存并在 `dispose` 清掉，避免旧实例继续跑、重复唤醒。
- **叫醒代理不再写死作者机器路径**：entry/index 两份重复的 F:\qqbot + F:\nodejs 探测合并到 `dist/features/wake-proxy.js`，路径从仓库根推导，支持 `QQBOT_NO_WAKE_PROXY=1` 关闭；市场包不再携带 `llm-wake-proxy.mjs` 这个个人算力脚本。
- **个人机器路径清理**：`local-exec` / `settings-host` / `local-models` 的写死 conda、F:\qqbot 路径改为环境变量/仓库根推导；`dist/shared/paths.js` 只保留"存在才用"的 conda 兜底。

### 打包与流程
- npm 包从 1217 个文件降到约 596 个、tarball 约 3.59MB → 2.51MB：排除 `*.map`、`__pycache__`、`scripts/train`、`chat-archive`、`secure-room`、`tests`、`_` 调试脚本、个人 `llm-wake-proxy` 和 vendor 里重复的 `node_modules`（`qrcode`/`abogus` 已改为正式依赖）。
- 新自测 `selftest-lifecycle.mjs`（5 项）覆盖：看门狗释放、补回 timer 清理、合成 `turn/end` 不再 `record is not defined`、叫醒代理可关闭。`selftest-session-continuity` 新增 `peerId` 声明顺序回归。
- 本地 release 流程与 GitHub Actions 都纳入了会话连续性/生命周期自测；以后不会只靠"发版前碰运气"。

## 0.1.27 — 2026-12-13

### 修了什么
- **新会话/冷启动时消息在进回合前就断（0.1.26 的回归）**：`assembleAgentBody` 补台账历史那段用了未定义的 `peerId`，只要当前历史不足 3 条（新会话、刚重启、私聊第一次说话）就抛 `ReferenceError: peerId is not defined`，消息还没进合并队列/模型回合就被丢掉。群聊和私聊都会中招，表现正是「经常不回、发了任务没反应」。现在从 `msg` 按 scope 推导 `peerId`，历史补齐逻辑恢复。

## 0.1.26 — 2026-12-13

### 改了什么
- **排队合并的最后一道微任务缝**：`drain` 已经把队里的正文取出、`followup` 还没落地的那一下，`pendingQueueSize` 是 0、`turnActive` 也还没置位；此时新消息进来会直接开新回合，和正在发送的旧消息拆成两轮。现在 `drain` 的 `sending` 期间也算「有待发」，入站继续并入队列。

## 0.1.25 — 2026-12-13

### 改了什么
- **PR 合并**：把 #1（首次引导 + 表情包误收 + 乱码 + 长文本切分 + 分享意图 + 台账去 DSML）、#2（安装器数据根守卫）、#4（分享卡片单列）、#5（文明用语兜底）合入 main，并在这个基础上补了伤人话/上下文块两道闸；本地与云端 main 保持一致。
- **排队消息合并，不再堆成多个回合**：群管事件 / 定时任务 / 扩展 appendWake / 提问回执原来都是直接 `agent.followup()`，回合忙时宿主会把它们逐条排队，回合结束后一条开一个回合 —— 用户看到的就是「消息堆积、同一件事回好几次」。新增 `queued-followup` 合并队列：700ms 窗口内的多条合成一条、回合忙就等（有 `turnActive` / `whenIdle` 两种判据）、90s 上限超时才强制发**一条**，同文 30s 内只发一次。
  - **2026-12-13 修「刚空闲时的缝」**：`turn/end` 把 `turnActive` 打回 false、队列还没 drain 的几百毫秒里，新消息原来会直接开新回合，和队列里的旧消息拆成两轮。现在 `handleInbound` 把「队列里还有待发」也当忙，统一入队合并；队列内一模一样的正文也不会重复塞第二份。
- **同一条消息只判定一次、只回一次**：
  - `inbound-dedupe` 在 messageId 之外加了**内容+服务器时间戳指纹**：断线重连/网关重建可能让同一条消息换一个 messageId 重放，只按 id 去重会漏；真正的新消息时间戳不同，不会误杀。窗口默认也从 120s 提到 600s（落盘上限同步翻倍），重启后几分钟才重放的积压帧也能兜住。
  - debounce 补了**单飞闸**：静默计时器到期与“攒满 maxMsgs”两条路径可能在同一 tick 各调一次 flush，原来会各派发一次 → 同一批回两遍；现在窗口内永远只有一个 flush 在跑。
  - debounce 新增**批次 messageId 派发台账**（10 分钟），重复帧直接从窗口剔掉；`handleInbound` 再加最后一道**派发幂等闸**（同会话同消息只叫醒一次）。
  - 回合忙等超时不再无脑强塞：先问一次 `agent.whenIdle()`，若 `turnActive` 是 turn/end 丢失卡住的，纠正标记后正常派发，避免宿主再排一个重复回合。
- **接梗/分享能力**：
  - `ab-understand` 新增 `cardShare`（QQ 小程序 / B 站分享卡片：接着内容聊或玩梗，别念链接、别复述摘要、顺手摘掉 `source_logo` / `preview` 噪音行）、`mediaShare`（梗图 / 视频 / 表情包：先看内容接一句，别问要不要帮忙）、`laugh`（纯「哈哈哈 / 草 / 6」：跟着乐一句，别讲道理）；带图但明显是排错/干活的（“这个报错怎么解决”）不会误当分享。
  - 新增 `meme-signals`：debounce 按整窗判「几个人在笑 / 连着甩了几个图 / 有没有人难受」，只在信号明显时给一句 `[接梗]`/`[情绪]` 提示；有人难受时**一个字都不加**。
  - 梗指南并入 `worldbook.json` 的 `kb:memes:*`（破防 / 吃瓜 / 摆烂 / yyds …）：以前只认内置那 6 条，用户自己的梗库等于没接上；现在按关键词命中才给 1~2 条候选，不贴题就不塞。
- **不再说伤人的话（2026-12-13 群友实锤：模型把「鞭策」玩笑升级成「皮厚就多吃两下鞭子」）**：
  - `aa-sanitize` 新增「伤人话兜底」：不只拦脏话，也拦**不带脏字的羞辱/暴力/人格贬低**（皮厚+鞭子/抽打、`抽你`、`你活该`、`废物/蠢货`、`去死` 等）；命中后**整条**换成「…刚才那句说重了，收回来」，因为这种句子只抹词救不回来；普通吐槽、玩梗、「打游戏」「鞭子视频」都不误伤。
  - 入站新增 `sympathy` 意图：有人「替她疼 / 听着都疼」时，提示先护住、别怼人、别拿这事开玩笑（此前被当成普通 comfort，模型仍可能去接暴力梗）。
  - 风格层在「鞭/皮厚/心疼」上下文加一条硬线：不许羞辱、不许拿挨打/鞭子开玩笑；批量梗提示也补了「别补刀、别升级成羞辱或暴力梗」。
- **上下文污染再收一道**：台账写入/召回都会剥掉 `[设定]/[信条]/[听懂]/[接梗]/[看见]/[别重复]/[消息号]` 等注入块（此前只剥了 DSML 和部分块）；出站闸也补齐 `接梗/看见` 两个新块，避免模型把内部提示当群友原话复读。
- **违禁词在正文主链路失效**（2026-12-13 主人实测「禁止词又失效」）：`OutboundBuffer.flush` 直接调 `sendRichOutbound`，只有 `send()` 那条路做了风格层后处理，于是正常 AI 回复的违禁词/八股词全漏。现在正文在分块/出站扩展之前统一过 `softenOutbound`；同时修掉短句兜底把违禁词「保留原文」放回去的问题 —— 命中违禁词且削完只剩 ≤2 个字时，整条换成「……」而不是回退原文。
- **开新会话不再「换个人/失忆」**：新档优先沿用它当前挂着的 `agentPreset`（网页热切人格、override 没落盘时不再跳回默认人格）；冷启动/新会话从台账补最近 8 条短期历史（群、私聊各自隔离并去重），新开的会话也能接上刚才的话。

### 兼容性
- 旧配置缺字段 → 按内置默认值；没有新增必填配置项。
- `queued-followup` 对 `record` 是可选依赖：没有会话 record 的宿主 agent 也能用（靠 `whenIdle` 判忙）。
- 自测：`npm run selftest`（57 + 19 + 9 项，新增覆盖：待发队列算忙、新旧消息同队列合并、队列内同文去重、违禁词短句不回退、正文主链路真的过风格层、新会话历史续接）。

## 0.1.24 — 2026-12-12

### 改了什么
- **新版 DSH / 新 cordis 下 QQ Bot 连不上、回复中途断掉（本次最关键的修复）**：网关启动、频道工具、会话管理三处直接读 `ctx.root`，新内核会直接抛 `cannot get property "root" without inject` —— 整个启动链断在这里，面板一直「离线」、私聊发消息完全没反应。现在三处都改成 try/catch 兜底：拿不到 root 就按降级路径继续跑，绝不让读取失败把整条链路带走。
- **同一条回复发两遍（先一片段、再一整条）**：`split-reply` 的配置只认 `<数据根>/alive-config.json`，而实际文件在 `.qqbot-extensions/alive-config.json`，于是永远吃默认 40% 概率切片；更糟的是老宿主没有 `background` 时在出站链里 `await` 补发，超过宿主 3 秒硬超时后宿主放弃改写、按原文整条再发一次。现在两个位置都读（`.qqbot-extensions` 优先），没有 background 时用 `setTimeout` 脱离出站链。
- **本地算力一启动风扇不升档（热到降频，看起来「跑不满」）**：`fan-mode.py --task` 锁的是不存在的 `active` 档，每次只打一句「未知档位: active」就返回 —— GPU 已经满负载，风扇还挂在日常 22%；停止脚本又连着切三次档。现在 `--task` 切 `task` 档（没有 task.json 时退回 `medium`，数值全部取自你自己的配置文件），停止只切一次 daily，并且已在该档且风扇到位时不重复重载 FanControl。
- **运行时副本里的单实例守护一直是 12-01 之前的旧版**：那个版本在模块顶层调 `__repoRoot()` 直接抛错，日志里那句「单实例守护失败：__repoRoot is not defined」就是它，残留的旧 DSH 进程没人清 → 两个实例各回一次。`sync-plugin-copies` 现在把 `scripts/dsh-instance-guard.mjs` 一起同步进 pnpm 副本。

### 兼容性
- 旧配置缺字段 → 按内置默认值；旧接口保留；`ctx.root` 拿不到时走降级路径，不再中断启动。
- 版本号只前进一格，未改任何配置结构；appSecret 依旧可以用插件原生支持的 `QQBOT_SECRET` 环境变量兜底。

## 0.1.23 — 2026-12-04

### 改了什么
- **记忆带来源、且不串群**：召回块每条前面标出「（群 29CE14 · 12-03）/（私聊 · 12-04）/（微信 …）」——哪句话来自群、来自哪个群、哪天的，一眼可见；群与群之间永不并集，A 群的记忆不会跑到 B 群；同一个人的 QQ / openid / 微信 / 小天才私聊之间做并集召回（此前只有小天才通道接了 `person-link`，QQ 和微信漏了）。
- **秘密不再入库**：密码 / 口令 / 验证码 / 支付密码 / `sk-…`、`gh…`、`npm_…` 密钥、`token/cookie/secret:` 在写入前就被削成「（略）」，不再长期保存；手机号、地址、人名这类有语义的保留原文，只在非主人视角遮蔽。
- **三条路共用一套遮蔽规则**：召回注入、`memory` 工具 `list`、设置面板「最近记忆」预览统一走 `lib/sensitive.mjs`；非主人调用 `memory list` 不能翻全库（`scope=all` 直接拒绝）。
- 修复 `memory-audit.py --fix-subj` 只拷 `.db` 不拷 `-wal` 的问题（会把当天最新记忆丢掉）；`flows sync` 补同步 `package.json`，副本版本号不再停旧值。

### 兼容性
- 旧配置缺字段 → 按内置默认值；旧接口保留；`memory-config.json` 无需改动。
- 记忆库 schema 未变，无需迁移；已有记忆会在下次写入时按新规则清洗。
- 发布包、市场条目、入口语法均已过闸门（`npm run ci`）。

## 0.1.22 — 2026-12-04

### 改了什么
- **内容与 0.1.21 完全一致**（群管读取 `.imported` 兜底、私聊记忆 scope 防串、本地代答补上下文、训练侧修复）。单独发 0.1.22 的原因：npm 把 0.1.21 收进暂存区后不再允许重复发布（`Cannot publish over previously staged version`），只能让版本号前进一格。
- **发版脚本修掉一个会污染仓库的坑**：git push 不可用时走的 REST 兜底，原来直接读工作区文件推 blob —— 工作区是 CRLF，推上去后 GitHub 上 152 个文件变成"整篇重写"，`scripts/train/*.sh` 到 Linux 下会因为 `\r` 跑不起来。现在改成推 **git 里的 blob**（已按 `core.autocrlf` 归一成 LF）。
- **发版脚本两处汇报修正**：① npm 11 的发布是异步接收（PUT 202 → 通常 3~10 分钟才进注册表，期间重发必撞 409「previously staged」），脚本改成按「已接收」继续等最多 25 分钟，不再误报失败；② 市场 PR 验收改为核对这次实际复用/新开的 PR 号（原来固定查旧的 #17081，已关闭就永远报"验收未过"）。

### 兼容性
- 插件运行时代码与 0.1.21 相同，行为没有变化；只是发布链路修正。
- 旧配置缺字段 → 按内置默认值；旧接口保留；副本缺失的注册表自动回落。

## 0.1.21 — 2026-12-04

### 改了什么
- **dsh-next 兼容：群管/owner 权限不再被"改名"冲掉**：DSH 内核每次启动会把 `settings.yaml` 改名成 `settings.yaml.imported` 再写新的一份，插件只认原名时 `im-qqbot.groupAdmin` 读不到 → 群管开关、owner 白名单整体失效（用户反馈"开关还在但不生效"）。现在把**所有候选目录**（`DSH_CONFIG_DIR` / `DSH_HOME` / `%APPDATA%/dsh-desktop/harness` / `~/.dsh`）里的 `settings.yaml → settings.yaml.imported → settings.imported → settings.yml` 全收进来，按文件修改时间从新到旧深合并（新的优先、旧的只补缺键；改名不改 mtime，所以刚写的 settings.yaml 仍排在前面）。**并发版守卫**：`scripts/release-check.mjs` 把这几处兜底变成硬门槛，`dist` 被重新打包时若丢失会直接拒绝发版。
- **私聊记忆不再被写成群记忆**：`scope-util.mjs` 的会话口径加了两道防串：① 宿主给未知 `scope` 值时一律按私聊（旧实现「不认识就当群」，私聊整段进群桶）；② 群字段是对象（群资料）时不再拼出 `group:[object Object]` 这种假 scope —— 只认字符串/数字 id。
- **本地小模型代答补上下文**：训练样本平均带 3.9 轮上文，线上却只发当前这一条 —— 分布对不上，表现就是答非所问。现在按同一口径补最近几轮（真人消息带「名字：」前缀、她自己的话当 assistant、同角色相邻合并、不以 assistant 开头），`local-llm-config.json` 新增 `historyTurns`（默认 6，0=关）与 `historyMaxChars`（默认 300）。
- **训练数据划分改「整段会话」**：旧实现从样本里随机抽 5% 当验证集，同一段对话的相邻样本会一条进 train、一条进 val，eval_loss 永远好看、验证集等于没有。新增 `--val-mode session|time`（默认整段会话留出，可留最新一段），并输出泄漏自检（会话交叉/上下文指纹重复，预期均为 0）与数据体检（角色不交替、末轮形态、注入残留、答案长度分位）。
- **训练改为只对 assistant 算 loss**：旧实现把 system + user 一起算进 loss，模型被训练去生成用户提问和背系统提示（答非所问、念设定的重要来源）。现在用预分词 + `completion_mask`，只有 assistant 回复和结束符参与 loss；同时打开「每个 epoch 验证一次 + 按 eval_loss 取最优 + 连涨两轮早停」，默认 2 epoch / lr 2e-4（原 3 epoch / 1e-4）。
- **记忆修复只写新库**：`python scripts/memory-audit.py --fix-subj` 把 `subj` 里的 32 位 openid 换回人名（查不到就留空）、私聊摘要里的「群里的」改成「这段对话里」，产物写到 `memory.repaired-<时间>.db`，**原库与导出的聊天记录一个字节都不动**，并同步更新 FTS 索引。

### 兼容性
- 增量：新配置项缺失时走内置默认值（`historyTurns=6`）；`--fix-subj` 是只读体检之上的可选动作，不执行就不产生任何写入。
- 需要重启 DSH 或 `/tools-reload` 后，扩展侧改动（历史拼接）才生效。

## 0.1.20 — 2026-12-01

### 改了什么
- **回复里直接露出 `[STICKER:无语]`（表情包标记没被处理）**：出站兜底 `ac-media-fix` 的正则只认 ASCII id（`[0-9a-zA-Z_.-]`），模型写成中文标签时整段匹配不上 —— 既不换图也不删除，标记原样发给对方。现在方括号里任意文案都进解析（id / hash 前缀 / 标签描述三路匹配），查得到就换成真图，查不到就删标记，绝不外泄内部标记。
- **段落被切碎 / 尾巴丢字（split-reply）**：旧实现一上来把换行压成空格、再按句号硬切，最后 `slice(0, maxBubbles)` —— 多段排版的回复被拍平，超过 3 条的**后半段直接丢掉**。现在：只要模型用了换行 / 列表 / 代码块就**原样一条发**（它是有意分段），单行回复才按句切，超上限的尾巴**并进最后一条，一个字都不丢**。已用 5 条用例验证（多段/代码块/列表/两句/超上限）。
- **新增「身份核对」（openid ↔ 记录）**：`scripts/openid-audit.mjs` 只读打开 `memory.db`，把每个人名下的身份键（QQ 号 / openid / wxid）、所在 scope 数、消息数、记忆数摊开，并标出「一个昵称对多个身份」「同一身份多昵称」「纯 QQ 号 scope」「孤儿记忆」。设置页第一屏新增同名卡片，点「开始核对」即可看；命令行 `node scripts/openid-audit.mjs` 同款输出。
  - 实测就抓到了记忆错乱的实锤：某用户有 3 个身份键（32 位 openid / 纯数字 QQ 号 / wxid_ 开头），另一位有 2 个，同一个人在库里被拆成几份记忆。
  - 需要合并时可预演：`node scripts/openid-audit.mjs --merge-scope c2c:<QQ号>=c2c:<openid>`，确认后加 `--apply`（自动备份 db）。

### 兼容性
- 增量：新脚本不被安装副本依赖（host 通过 `config/repo-root.json` 找真仓库；找不到时接口返回明确提示，不影响其它功能）。
- 旧配置缺字段 → 按内置默认值；旧接口保留。

## 0.1.19 — 2026-12-01

### 改了什么
- **连不上 / 自动换 IP 从来没生效（根因已定位）**：DSH 0.14 把 profile 从 `web` 换成 `desktop` 之后，desktop 那份设置里的 **appSecret 是错的**，`/token` 直接回 `invalid appid or secret` → `bot.start()` 立刻 reject，而旧代码只写一个 `start-failed` 状态就再也不重试 ⇒ 面板一直「离线」、私聊发消息完全没反应（就是你看到的那条私聊）。现在：① 启动/失败原因写 `{数据根}/.qqbot/qqbot-startup.log`（含堆栈 + 重试计划）；② 失败按类型退避重试（网络类 5s→300s，凭据类 5 分钟看一眼）；③ 命中「源IP不在白名单」自动跑 `scripts/qq-whitelist.py --headless` 再重连；④ 每 30 分钟比对出口 IP 与 `whitelist-applied.txt`，IP 变了先修白名单。手机校园网换 IP 不用再手动跑脚本。
- **设置页新增「连接状态卡」**：在线/离线 + **为什么离线**（凭据无效 / IP 不在白名单 / 具体报错）+ 当前公网 IP 与白名单是否已包含 + 最近 12 行启动日志，两个按钮：「立即重连」「修白名单后重连」。host 侧新增 `/api/qqbot-settings/connection`、`/connection/reconnect`、`/connection/fix`（异步 spawn，不卡界面）。
- **选模型不再一堆「不可选」**：模型中心与浮窗「本地代答」下拉默认只列本机真能跑的（ready），历史注册表里没下载的条目收进「显示不可用（N）」开关后面；当前选中的那条始终保留。
- **设置页去冗余**：⑬ 模块中心每个模块的长说明与「开启时/关掉后」默认收起，点名字才展开；顶部「模型总闸」「模型库」默认折叠（第一屏留给连接状态 + 模型中心），标题栏点开即可。

### 兼容性
- 全是增量：`bot-status.json` 多一个 `detail` 字段（旧读取方忽略即可）；`qqbot-startup.log` / `reconnect-request.json` 不存在时按空处理；新路由缺失时前端只显示「读取不到连接状态」。
- **需要重启 DSH**：appSecret 是插件初始化时读进内存的，改文件后必须重启才会用新凭据重连。

## 0.1.18 — 2026-11-30

### 改了什么
- **本地模型还是只剩一个（第二次定位）**：上一个版本修了重名 id，但宿主进程仍是 23:06 启动的旧版本；更关键的是安装副本里**没有 `.models` 也没有 `services/`**，任何"向上找"都会落在副本自己身上，读到的是被旧进程写空的注册表（1KB / 0 个模型）。现在 `sync-plugin-copies` 会往每个副本写 `config/repo-root.json`（真实仓库根指针），host 的 `resolveModelsRoot()/resolveServiceRoot()` 优先读它并校验；`/ext-config`、`/models/choices`、`/models/pick` 都会先把数据根作为线索再读注册表。即使 `/models/choices` 没回来，浮窗下拉也会列出注册表里全部语言模型（标 backend），选中走 `/models/pick` 由 host 解析。
- **安全/隐私进发布流程**：新增 `scripts/security-check.mjs` —— 源码明文凭证、git 是否跟踪凭证文件、`.gitignore` 覆盖、命令注入面（shell 拼接）、面板路由是否绕过同源闸门、临时目录是否登记；报告写 `out/reports/security-<日期>.json`。已接入 `release-all` 第 1 步（hard 失败直接拦发版）、`npm run security`、`flows security`。当前 7/7 通过。
- **过程性文件统一管理**：新增 `config/storage.json`（10 个分区：模型/产出/截图 OCR/临时截图/tmp/缓存/日志/系统 temp/归档/凭证）+ `scripts/storage.mjs`（`list` / `stats` / `clean --dry-run`）。每条声明"放哪、留几天、能不能自动删"，模型、产出、凭证、归档永不自动删；清理前把清单写到 `out/reports/storage-clean-*.json`。已首跑：清掉 5056 个过期文件、释放 385.6MB（全是 tmp/ 与 vision-cache 的旧调试产物）。
- `flows doctor` 增加「存储分区表可用 / 安全审计脚本就位」两项；`npm run clean` / `npm run storage` / `npm run security` 可直接用。

### 兼容性
- 新增文件都是增量：`config/repo-root.json` 缺失时回落到原有启发式；`config/storage.json` 缺失时 `doctor` 只提示不报错；旧的 `/models/registry`、`/ext-config`、`/features` 接口全部保留。

## 0.1.17 — 2026-11-29

### 改了什么
- **本地模型还是选不了（真正的根因）**：浮窗「本地模型」页里有两个 `id="dk-llm-model"` —— 顶部「唤醒/卸载」那行和下面「本地代答」那行重名。浏览器按 DOM 顺序取第一个，于是模型清单填进了唤醒行，本地代答那行永远停在 8b/0.5b 的兜底列表，保存读的也是第一个。唤醒行改名 `dk-wake-model`，本地代答下拉现在拿的是注册表全量（含 strata 35B）。
- **浮窗标签合并 + 冗余清理**：`📇 群组管理 + 💠 联系方式 → 📇 群组与联络`（出站方式一起并进去），`🎚 模块 → ⚙ 会话与模块`（开关放在该页顶部）。10 个标签减到 8 个；旧 key `out` / `modules` 会自动重定向；`voice` 模块关掉后整块语音设置不再渲染。
- **语音不再有"四张大卡片方案"**：引擎改成一排小胶囊（名字 + 状态点，点一下立刻切换），和选模型一致；音色下拉 + 「▶ 试听」保留；「后端」下拉删掉（它和方案重复）；保存走 `/tts-engines` 一次写 engine + voice + mode + prob，不会互相打回。
- **安全/隐私**：发布闸门原来把 `sk-local-…` 当成泄漏的云密钥（硬伤拦截）。现在包里不再内嵌任何 key —— `gatewayKey` 默认空，运行时按「设置页 > `QQBOT_GATEWAY_KEY` 环境变量 > 本机 `services/gateway/clients.json`」解析，本机行为不变。另修掉 `open-path` 里把路径拼进 `powershell -Command` 的命令注入面（改纯 argv），`.gitignore` 挡掉根目录的 `douyin-cookie.json` / `gate.json`，真实 cookie 已移入 `secrets/`。
- **选了 strata 却每句 401**：`local-llm-config.apiKey` 一直是空，而网关 `require_key=true`。现在 `/models/pick` 选 openai 兼容后端时会由 host 从本机 `services/gateway/clients.json` 取 key 写进去（key 不进前端响应），切回 ollama 时自动清空。
- 回归：`node scripts/selftest-local-models.mjs` 186 项全过；`node scripts/release-check.mjs` 通过（789 个文本文件无 token / 账号 / cookie）。

### 兼容性
- 旧标签 key `out` / `modules` 自动重定向到新页；旧配置缺字段按内置默认值。
- 已保存过网关 key 的配置照常生效；没保存过的本机会自动从 `clients.json` 取到同一个 key，**不需要手动改设置**。

## 0.1.16 — 2026-11-29

这一版全在修「面板里看不到、选不到」：模型清单被一次空扫描覆盖、开关藏在最底下、模型下拉只有 8b/0.5b；顺带把流程收成一条命令。

### 修复
- **模型库/下拉里一个下载的模型都没有**：DSH 的 pnpm 安装副本里那份 `config/models.registry.json` 被一次「副本没有 `.models`」的空扫描写成了 1507 字节（`models: []`），host 读副本 ⇒ 设置页永远只剩 ollama 现查的 8b / 0.5b。三处一起修：`scripts/model-registry.py` 与 `scripts/ai-toolkit.py` 改为「环境变量 > 逐级向上找 `.models` > 脚本位置」定位仓库根；`settings-host.js` 用同一判据解析注册表路径，并且**空扫描结果不再覆盖非空缓存**；`scripts/sync-plugin-copies.mjs` 补上 `config/models.registry.json` 的同步（以前漏了）。
- **设置页根本找不到总开关**：⑬ 模块中心排在最后，滚半天也看不见。现在第一屏就是「⚙ 模块总闸」（默认展开），导航 chips 吸顶；浮窗新增「🎚 模块」标签，开关也能在浮窗里点。
- **本地代答选不到 strata / 只能选小模型**：新增 `GET /api/qqbot-settings/models/choices`（把注册表翻译成「真能生效的选项」，含 strata 35B 的网关别名、ollama 实拉列表、出图档位）与 `POST /api/qqbot-settings/models/pick`（把选择写进 `local-llm-config.json` / `draw-config.json`）。设置页第一屏「🎛 模型中心」四个下拉：谁来回话 / 谁来画图 / 语音方案（带试听）/ 生视频只读；浮窗「本地模型」页的模型下拉也换成同一份数据，选 strata 会自动写成 `provider=openai + 网关 8090 + 别名`。
- **语音探测一直显示离线**：`probeOllama` 原来固定探 `/api/tags`，切到 OpenAI 兼容端点后一律判离线。现在按 `provider` 探 `/v1/models`。
- **`copyFileSync` 没 import**：`tts-engines` / `tts-preview` 的「写之前先备份」全部静默失败（`ReferenceError` 被 catch 吞掉），已补上导入。

### 新增
- `scripts/flows.mjs`：流程归一入口 —— `doctor`（兼容性自检：注册表非空/仓库根/模块 id 唯一/三份代码语法/副本注册表/产出目录）、`version patch|minor|major`（版本号 + CHANGELOG 一起改）、`sync`、`pet --count N`（桌宠皮肤候选，img2img 保角色只换衣服）。
- `gen-image.py` / `ai-toolkit.py` 支持 img2img：`--init <图> --denoise 0.35~0.8`，用原立绘当底图做「同角色换装/加细节」。

### 兼容性
- 旧配置缺字段 → 按内置默认值；旧接口 `/features`、`/models/registry`、`/ext-config` 全部保留。
- 副本缺失 `config/models.registry.json` 时回落到旧缓存；扫描为空时不写盘、不改动上一次的真实清单。

## 0.1.15 — 2026-11-20

三件事：装包不再卡原生构建、连发文字+图片合成一轮、要求「打开视频」时真的能打开；另外把发布流程改成「三个渠道必须是同一份产物」。

### 修复
- **安装时卡在 frida 原生构建 / prebuild-install 超时**：`frida-compile` 与 `frida-java-bridge` 只在作者本机打包小天才桥接时用过，运行期没有任何代码 import 它们（`dist/`、`client/`、`entry.js`、`install.mjs` 里 grep 全空，打包产物也不进包）。已从 `dependencies` 删除，安装时不再拉原生二进制，也不需要再在 `pnpm-workspace.yaml` 里写 `frida@17.27.0: false` 去跳过构建。
- **连发「文字 + 图片」被拆成两次回复**：以前延迟聚合只看文字停口时间，先发一句、再补一张图，会被当成两件事各回一次。现在窗口里只要出现图片/语音/视频/文件，就多等一会儿（新增 `behavior.debounce.mediaSilenceSec`，默认 8 秒），等对方把图发完再合成一轮处理，同一条任务不再被拆开（`dist/gateway/debounce.js` + `dist/config.js`）。
- **被要求「打开这个抖音/B站视频」时回「打不开」**：新增工具 `open_link`（在机器人所在电脑上用默认浏览器打开 http(s) 链接），人设里也允许她先打开再读内容讲给主人听。
- **发布出去的包和 GitHub 资产不是同一份**：`scripts/release-all.mjs` 以前复用旧的 `.tgz`，导致 npm 上是旧构建、GitHub 上是新构建。现在每次发布前强制删掉旧包重新 `npm pack`，并在 npm 发布后用 sha1 跟注册表里的 `dist.shasum` 比对，不一致就判定失败（`NPM_PENDING`）并提示升版本重发。三个渠道（GitHub Release / npm / 市场条目）必须来自同一个 tgz。

## 0.1.14 — 2026-11-20

这一版只修问题，不加花活：把「长上下文开不了新会话」「工具卡住整会话焊死」「装在只读目录就报路径错误」「发布流程会并发/乱发版本」四件事处理掉。

### 修复
- **上下文过长后开不了新会话**：以前一个会话的上下文越堆越多，最后模型直接报超长、新消息进不来，只能手动删档。现在两处兜底（`dist/transport/outbound.js` + `dist/session/session-manager.js`）：
  - 回合结束时如果报「上下文超长 / token 超限」，立刻换一份新会话档（旧档文件保留，可在侧边栏回看），下一条消息从干净上下文开始；
  - 回合数超过阈值（默认 60 回合，`QQBOT_SESSION_MAX_TURNS` 可调）也会主动换档，避免无限堆积。
  - 人设和长期记忆不在会话档里（每轮由 persona / recall 重新注入），换档不丢性格、不丢印象卡与记忆。
- **工具调用卡住把会话焊死**：加了回合看门狗（`QQBOT_TURN_TIMEOUT_MS`，默认 15 分钟）。卡住的回合会被取消并写一条明确的 warn（带会话 key 和已卡时长），下一条消息能正常进来，不再出现「消息来了但永远不回应、日志里还查不到原因」。
- **数据根不可写就整套报路径错误**：`dist/gateway/data-root.js` 新增落点兜底 —— `{cwd}/dshqqbot` 建不出来（只读目录/系统目录）时自动退到用户主目录下的 `.dsh-qqbot`，并只 warn 一次；用户也可以继续用 `dataRoot` 指定位置。
- **面试陪练的 keepalive 脚本写死 `F:\nodejs\node.exe`**：改成先找 PATH 里的 `node`，再找常见安装目录，找不到就写日志跳过 —— 别人机器上不会再因为这一行直接失败。

### 发版流程（用户要求：禁止并发、一次只发一个、每次都要有内容）
- `scripts/release-all.mjs` 增加发布闸门，任一不满足就停，绝不推：
  - 同一时间只允许一个发布进程（`tmp/release.lock` + pid 存活判断，30 分钟视为陈旧锁）；
  - 版本号必须比 npm 上的 `latest` 新，且 npm / git tag 里都不能已经存在；
  - `CHANGELOG.md` 必须有这一版的一节，避免「空版本」。
- 仍然是一条命令：`npm run ci`（只体检）、`npm run release`（CI → 隐私扫描 → 提交 → GitHub → npm → 市场条目）。

## 0.1.9

### 文档
- README 新增「默认谁都不会被回（空名单 = 全拒）」一节：写清出厂默认（`care` 模式 + 空名单 = 私聊/群聊一律不回复）、三个添加入口（桌宠面板按名字加 / 配置里填 OpenID / 临时改 `open`），以及自己的 OpenID 在哪看。
- 市场条目按上游规范迁到 `data/plugins/<owner>__<repo>.yml`，描述里明确写出访问默认值。

> 0.1.9 与 0.1.8 的代码完全一致，只补了访问控制的说明与市场提交结构；npm 同版本不可覆盖，所以用新版本号带上这批文档修正。

## 0.1.8

### 修复
- **彻底去掉写死的本机绝对路径**：`dist/`、`client/`、`dshqqbot/.qqbot-extensions/`、`scripts/` 里所有 `F:/qqbot/...`、`<本机用户目录>/...`、`D:/...` 改成运行期推导（环境变量 → 从模块自身位置往上找仓库根 → cwd），别人机器上不会再指向不存在的目录。
- `settings-host.js` 里 Chrome 调试实例的 `--user-data-dir=F:\qqbot	mp\chrome-dy` 原来会被 JS 解析成制表符 + 相对路径，已改成按仓库根拼接。
- `tts-core.mjs` 的 Python 兜底不再写死 `E:\Anaconda\python.exe`，改成 `QQBOT_PYTHON` → `python`。
- `embedder.mjs` 找插件目录不再写死某个用户目录，改成 `USERPROFILE` / `APPDATA` + `DSH_HOME` 推导。
- `start-interview.mjs` 不再写死 DSH 桌面端安装路径（仍可用 `DSH_DESKTOP_EXE` 覆盖）。

### 发版闸门
- 绝对路径检查现在真的会拦：系统目录（`C:/Windows`、`Program Files`）豁免，其余一律点名。
- 运维用的 `scripts/*.ps1` 不再打包进 npm 包。

## 0.1.7 — 2026-11-18

这一版主要是「别再让用户被同样的问题绊倒」：修掉已知 bug、把隐私数据从发布包里清干净、补上升级自检。

### 修复
- **小模型抢 CPU**（`dist/features/local-embed.js`）：ONNX 线程数固定为 1（`intraOpNumThreads` / `interOpNumThreads`）、`executionMode: 'sequential'`、推理串行排队；空闲 5 分钟自动 `dispose()` 卸载模型，下次用到再加载。修 bug 时不再和 file-history 插件抢资源。
- **小天才通道重复发消息**：frida 断开后补回逻辑会每 3 分钟重复注入同一段积压，导致对同一个人反复发「嗯。」。现在补回前先查链路（`linkFresh()`），并加补回水位 `.qqbot/xtc-catchup.json`，同一条只补一次。
- **`/bot-restart` 起不来**：旧实现重启时丢了 `ELECTRON_RUN_AS_NODE` / `DSH_HOME` 等环境变量、且杀完进程立刻 spawn 导致端口没释放。现在保留 env、等 2 秒、失败重试 3 次，并把日志写到 `logs/bot-restart.log`。

### 隐私与安全
- 发布包里不再包含任何真实账号与个人数据：`dshqqbot/.qqbot-extensions/data/**`、顶层 `*.json` 配置、`*.bak*`、`*.lnk`、`**/.state/**`、本地密钥提取脚本全部排除（`package.json` 的 `files`）。
- 代码里硬编码的 openid / wxid / 家人姓名全部移除：
  - `lib/private-guard.mjs` 改为按名单文件判断（`QQBOT_PRIVATE_PEERS` 或 `{数据根}/.qqbot/private-people.json`），发布包不带名单。
  - `scripts/private-archive-import.mjs` 的名单与仓库根改为读环境变量/本地文件。
  - 小天才插件去掉硬编码的兜底 id（改从会话台账推）；UI 与注释里的称呼改成「家长 / 家人 / 小朋友」。
- 私聊归档仍然只写独立库 `.qqbot/private/private-chat.db`，常规记忆（`memory.db`）读不到；要读必须由人当场同意。

### 升级自检（防安全模式）
- 启动时检测 profile 的 `package.json` 是否存在 `file:F:/...` 这类**绝对盘符**依赖（pnpm 会把它拼成相对路径 → 安装失败 → 进安全模式），命中就写日志 + 落标记 `.qqbot/profile-fix-needed.json`，并提示跑 `node scripts/dsh-profile-links.mjs` 修。
- 插件内部跨包相对 import 已改为按仓库根动态解析（`pickRepoRoot()`），从 `node_modules/.pnpm` 位置加载也不会 `ERR_MODULE_NOT_FOUND`。

### 数据
- 新增 `scripts/private-archive-import.mjs` / `wechat-full-pull.mjs` / `wechat-media-pull.mjs`：把家人的私聊（抖音/微信/QQ）按「平台:dm:会话ID」分 scope 归档，带时间戳与 `private` 标签，幂等可重跑。
- 媒体只索引不搬运（`media_file` 表），避免误删原文件。

### 发版守门（每版必跑）
- 新增 `scripts/release-check.mjs`：打包清单、包内 token/私钥/真实账号、入口语法、profile 依赖写法、默认人设五项一起查；`npm publish` 前会自动跑（`prepublishOnly`），不通过发不出去。
- 新增 `docs/RELEASE_CHECKLIST.md`：发布流程、隐私红线、老用户升级为什么不会再进安全模式。
- 可移植性：`live/persona.mjs` 与 `inbound/az-bili-note.mjs` 不再写死 `F:/qqbot/...`，改为从环境变量 / 数据根 / `import.meta.url` 推；没有 `character.json` 的机器也有内置默认人设（名字 / 种族 / 性格）。

## 0.1.6 — 2026-11-13
- 多通道（QQ / 微信 / 小天才）积压消息补回；端口自愈（桥接写 `.port`，插件读取）；任务管理支持「时间窗 OR 事件」。

## 2026-12-30 · 0.1.39 第三轮修复（候选，未发布）

- 修复 P0-A1~A5：独立请求分别派发/完整交付、回合许可代次绑定、溢出换档转交、无空闲能力宿主拒绝受理。
- 修复 T2/T3/P0-B 九项主副机缺陷与 D1/T5-1/T5-2/T6-1 四项部署/视觉/取消/停用缺陷。
- 292 条固定回归：263 ok / 25 明确过载 / 1 注入拒绝 / 3 注入错误，单并发峰值 1。
- 报告：docs/releases/2026-12-30-0.1.39第三轮修复验收.md（已生成）。
