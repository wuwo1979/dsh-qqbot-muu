<div align="center">

<img src="assets/icon.png" width="110" alt="小蓝">

# dsh-qqbot-muu

**一只跑在你自己机器上的 QQ 桌宠助手——独立完整插件，零第三方插件依赖。**

把 QQ 助手养成能长期养的「小蓝」：记得住人、分得清群、会说话配表情、
能自己写口播视频、有一套主人说了算的 B 站运营流程。
记忆、语气、出片、运营全部本地跑：**本地 SQLite + 本地小模型 + 你自己的云 Key**。

[![npm](https://img.shields.io/npm/v/dsh-qqbot-muu)](https://www.npmjs.com/package/dsh-qqbot-muu)
[![CI](https://github.com/wuwo1979/dsh-qqbot-muu/actions/workflows/ci.yml/badge.svg)](https://github.com/wuwo1979/dsh-qqbot-muu/actions/workflows/ci.yml)
[![LICENSE](https://img.shields.io/badge/license-MITNC--1.0-blue)](LICENSE)
![node](https://img.shields.io/badge/node-%E2%89%A522.5-blue)

`Node ≥ 22.5` · [MITNC-1.0](LICENSE) · `DSH 桌面端插件` · `独立插件 dsh-qqbot-muu`

</div>

---

## 小规格云服务器

插件在启动日志中输出 `[resource]`。可用 CPU 不超过 2 核或有效内存不超过 2.5 GiB 时，默认同时处理 1 个入站准备任务、1 个附件下载任务和 1 个模型回合。多个机器人共享当前进程的额度。Linux 同时考虑容器 CPU 和内存限额。

模型回合在宿主确认结束后释放名额。跨会话排队，同会话继续合并。小规格实例最多等待 32 个入站准备任务；聚合窗口满载时延后重试，直达请求超限会返回 `QQBOT_BUSY`，符合既有补答规则的文本登记待补答。队列有容量上限，不能保证超载时保留每个附件或完整刷屏历史。

默认自动估算，其他环境可在启动 DSH 前设置 `QQBOT_TURN_CONCURRENCY=1` 到 `16`，重启生效。2 核 2 GB 建议保留自动档或 1，并使用远程模型。每个独立宿主进程都有自己的额度。此配置不会限制其他程序的内存或 CPU。

浮窗设置「⑱ 低配服务器保护」提供并发保护、卡死自愈两个开关，默认都开。保存后查看进程实际状态。多账号共用进程时只要有账号开启就保留对应保护。关闭并发保护会放开同时运行的回合，建议小服务器保持开启。运维可用 `QQBOT_SELF_HEAL=0` 或 `QQBOT_RESOURCE_GUARD=0` 强制关闭对应功能。

自愈每 5 秒检测一次。进程内存或事件循环告急时先暂缓派发，持续异常再尝试取消回合。独立 Node 宿主支持外部守护，心跳失联约 120 秒后再次探测，确认无响应才尝试重启宿主；30 分钟内最多 3 次。正常退出、手动关闭插件均不重拉。进程退出和整机故障仍需服务管理器和云监控处理。桌面、嵌入式宿主只做软救援。

Linux 上已由 systemd 管理的服务，先配置 `Restart=on-failure` 和 `RestartSec=10s`，再给服务添加 `Environment=QQBOT_GUARD_MODE=supervised`。此时检测到硬卡死后由管理器重拉，避免启动两份。未配置上述模式时，带 systemd 或 PM2 标识的进程默认不启动外部守护。可用 `QQBOT_GUARD_EXTERNAL=0` 单独禁用。首次安装或升级本版应完整重启一次宿主。

## 当前状态（2026-12-14）

这是一个**长期养成的本地 QQ 助手**，不是功能列表堆出来的 Demo。当前已经能跑通：QQ 群/私聊接入、本地模型代答、长期记忆、本地视觉识图、表情包自动打标与检索、桌宠（含皮肤/公网链接）、B 站运营和主人审核的视频流水线。

这次整理的重点不是继续加模块，而是把已有能力收敛：

- **本地算力**：简单消息优先本地答，复杂任务交云端；图片识图、表情打标全部走本机视觉模型。
- **可验证**：`npm run doctor` 会检查所有 profile 的安装副本版本；日志会写明本地/云端各自为什么接/不接。
- **桌宠**：已扩充 `white-suit`、`aurora`、`royal`、`peach` 四套配色与 `studio` 背景，后续继续补真实立绘和状态。
- **文档**：先读 [项目审查与整理-2026-12-14](docs/项目审查与整理-2026-12-14.md)，再按 [文档目录](docs/README.md) 找专项说明。

> 已知边界：本地功能需要本机有 Ollama/Strata 或兼容端点；没有模型时会自动回落云端，日志会明确写出原因。面试/直播各有独立入口和 smoke，不要把「插件已装」等同于「所有外部服务已就绪」。

## ⚡ 30 秒速览

- **要什么**：DSH 桌面端 + Node ≥ 22.5 + QQ 机器人凭据（[q.qq.com](https://q.qq.com) 扫码绑定或拿 AppID/Secret）
- **一条命令**：`dsh plugin add github:wuwo1979/dsh-qqbot-muu#main`，然后重启 DSH 桌面端
- **怎么算装好**：设置页绑上账号 → 群里 @ 它一句 → 有回复
- **卡住了**：先看 [新手常见问题](#-新手常见问题)；没有你的情况，把面板里的启动日志贴到 issue

## 这是什么

一个**跑在你自己电脑上**的 QQ 助手插件。它不训练模型、不上传你的数据，
只把「记忆、说话、出片、运营」四件事拼成一条能跑的流水线。
它**不是**托管服务、不是 SaaS，也不需要你的账号密码——只有本机 Cookie 和本机数据库。

| | |
|---|---|
| 🧠 **记得住人** | 两层记忆 + 类海马体检索，A 群的坏情绪不带去 B 群 |
| 💬 **说人话** | 人格与世界书注入，语气被日常一点点养出来 |
| 🖼 **会用表情包** | 本地视觉模型打标，情绪到位自己发一张 |
| 🐋 **桌宠** | 四形态住在你桌面上：小蓝三套形象 + 原生大肥鱼，可开成公网链接给指定的人看 |
| 🎬 **会出片** | 文案→分镜→出图质检→配音→字幕→成片，主人说「通过」才发 |
| 📢 **会运营** | B 站扫码登录、发动态、AI 写评论草稿、数据留档 |
| 🔒 **数据主权** | 一切落在本机；导出/彻底删除都有接口，还有审计日志 |

## 功能一览

### 🧠 记忆与认知
个人层（印象卡、熟识度）跨群统一，群层按会话物理隔离；统一记忆库基于 `node:sqlite`（WAL + FTS5）。
检索是五路融合（向量 + 关键词 + 实体 + 图谱随机游走 + 回溯意图），能顺着「甲→乙→丙」捞到字面完全没命中的旧事；
三元组带时序失效——改口了旧事实也只是标记，可追溯；人格护栏给信念变化设步长上限，几句话撬不动对一个人的整体判断。

<details>
<summary>🧠 记忆系统全部能力（点开看细节）</summary>

| 能力 | 说明 |
| --- | --- |
| 类海马体检索 | 五路 RRF 融合 + 模式分离（MMR 去重）+ 模式补全（时间邻近扩散 + 归纳补全） |
| 时序失效 | 单值关系出新值时旧事实标 `superseded` 而非删除，可回答"现在"也可追溯"什么时候改的口" |
| 回放巩固 | 按显著度挑种子 → 余弦聚类 → 抽成归纳片段写回，原文可溯源 |
| 人格护栏 | 信念层步长上限 + 锚点限幅，`driftReport` 给 0~100 稳定度 |
| 历史记录导入 | QQ 导出的 `.txt`/JSON，**入库前脱敏**（手机号/身份证/邮箱/银行卡/QQ 号先打码再进库） |
| 人物归一 | QQ 号做主键、昵称只作别名；同昵称不同号不合并（宁可不认出，不串号） |
| 历史印象卡 | 切片→摘要→高维卡，本地模型跑，自动限流 |
| 旧识注入 | 只给当事人、只在关心级会话；块里只有统计结论，**绝不跨群转述原话** |
| 降级召回 | 向量模型离线时不拿余弦当门槛，无关提问返回空，不塞噪声 |
| 库自愈 | schema 带版本号每次校验；`mem-maintain.mjs` 体检/备份/补索引一条命令 |
| 数据主权 | `exportScope` 全量导出、`purgeScope` 彻底删除、`_audit.jsonl` 审计留痕 |

</details>

### 💬 说话与分发
人格与世界书是唯一事实源；本地小模型代答（单脑仲裁，不会"本地答一半云端答一半"）；
TTS 分段合成 + 句间呼吸 + ffmpeg 人声后处理，全篇语速平稳不"逐句朗诵"；
7 局纯本地小游戏零 token，另外 3 局会临时叫醒本地模型、收摊即还显存。

<details>
<summary>💬 语音 / 模型调度细节（点开看）</summary>

| 项 | 说明 |
| --- | --- |
| TTS 引擎 | edge（默认在线）/ GPT-SoVITS（聊天首选）/ Breeze / IndexTTS-2.5（视频配音）；本地适配层零第三方依赖 |
| 显存策略 | 聊天/向量化全 `keep_alive:0`，用完就走；闲置 60s 看门狗整体卸载；游戏用 pin 借住 12 分钟 |
| 表情包 | 本地视觉模型打标 + 情绪词表 + 三路检索 + 危险标签黑名单 + 频率限制；没有合适的不硬发 |
| 聊天记录来源 | 本地消息台账补齐最近记录；机器人离线期间的消息 QQ 接口拉不到，可用官方导出 `.txt` 导入 |
| 浮窗 UI | 浅/深色主题、记忆页卡片化、拖拽把手记住尺寸、特别关心一键加星 |

</details>

### 🐋 桌宠（四形态）
四个形态住在桌面上：**原版少女 / 女仆装立绘 / Q 版 de 娘** 三个自绘形象，加上 dsh-pet 原生的 **MuU 大肥鱼**（16 个动作全套：写代码、三球抛接、女仆舞……）。
浮窗一键切换、动作按钮直接让她挥手/开心/说话/被拎起；「⏻ 开关」整体显隐。
还能发布成**限制人数的公网链接**：访问码登录 + 单席位 + 可重置踢人 + 防爆破限速，
网页端同样能切形态、发整活动作、按住拎起——桌面桌宠同步做出动作；
本机不开任何入站端口（本机连接器主动外连云端代答），dsh token 全程不出你的电脑。

<details>
<summary>🐋 公网桌宠的安全设计（点开看）</summary>

- 访问码恒时比较；每 IP 10 分钟错 5 次拉黑 15 分钟
- 单席位互斥（默认 1 人），会话 HMAC 签名 cookie + 空闲 30 分钟自动退席
- 全局限速 120 请求/分钟/IP、请求体上限、路径双白名单、安全响应头全套
- 管理：`node pet-gate/agent.mjs status / reset-seat / new-key`（重置席位、换访问码）
- 详见 `pet-gate/README.md`

</details>

### 🎬 视频创作
文案 → 分镜（节拍编排）→ 出图质检（拉普拉斯/色彩度/dHash 打分，不过关自动重画）→
配音 → 字幕 → 拼片 → 草稿。文字动效逐帧渲染 11 种风格，画面与配音时长天然对齐；
支持 1080×1920 竖屏；**成片永远是草稿，主人说「通过」才投稿**。

### 📢 运营
B 站扫码登录（Cookie 只落本机）、分享卡片、发/删动态、AI 写评论草稿（最小输入集，不塞整篇分镜）、
发布台账可核对；所有平台写操作统一限速节奏（随机 45s~4min 间隔 + 每日上限 + 风控自动冷却）。
抖音只做登录态与成片准备——网页端签名硬算等于自报高危机器人，所以不做自动投稿，代码里写的是真话。

---

## 🚀 快速开始（初次下载看这里）

> **⏱ 只想要一条命令？** 装好 [DSH 桌面端](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)和 Node.js ≥ 22.5，然后 PowerShell 里执行：
>
> ```powershell
> dsh plugin add github:wuwo1979/dsh-qqbot-muu#main
> ```
>
> 重启 DSH 桌面端 → 浮窗出现「🧠 记忆 / 🐋 桌宠」页签 = 装好了，不用再看下面。
> 下面的分步教程是给想搞懂每一步的人准备的；卡住了直接跳 [新手常见问题](#-新手常见问题)。

### 0. 前置条件

- **Node.js ≥ 22.5**（用到内置 `node:sqlite`）
- **DSH 桌面端**（[下载地址](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)）
- **QQ 机器人凭据**：在 [QQ 开放平台](https://q.qq.com) 创建机器人拿到 `QQBOT_APPID` / `QQBOT_SECRET`（设置成环境变量或写进 bot 数据根的配置）
- 可选增强（缺了会自动降级，不会带病跑）：Python + Pillow（视频文字动效）、ffmpeg（音效与拼片）、Ollama（本地代答/打标/向量）

### 1. 安装插件（三选一）

```powershell
# 方式一 · GitHub 直装（推荐）
dsh plugin add github:wuwo1979/dsh-qqbot-muu#main

# 方式二 · GitHub 发布包（离线/内网）
npm i -g https://github.com/wuwo1979/dsh-qqbot-muu/archive/refs/heads/main.tar.gz
dsh-qqbot-muu-install --data-root "D:\你的bot数据目录"

# 方式三 · npm
npm i -g dsh-qqbot-muu
dsh-qqbot-muu-install --data-root "D:\你的bot数据目录"
```

### 2. 首次配置（装完自检会指出缺什么）

> 方式二/三需要跑下面这条；方式一如果装完没看到新页签，也用它补一次（把路径换成你的数据根）。

```powershell
# 把能力文件铺进 bot 数据根（配置里指向作者机器的绝对路径会自动改写到你的数据根）
dsh-qqbot-muu-install --data-root "D:\你的bot数据目录"

# 可选：本地模型（表情打标 / 向量检索）
ollama pull qwen2.5vl:3b
ollama pull nomic-embed-text    # 缺了自动退回关键词检索
```

装完这些会自动生成在 `<数据根>/.qqbot-extensions/`，**不用自己找文件**：

- `memory-config.json` —— `dataRoot` 已经填成你的数据根，别乱改
- `local-llm-config.json` —— 没装 Ollama 就保持 `enabled: false`，聊天全走你的云端 Key
- `bili-ops-config.json` —— `ownerOpenids` 为空 = 一切 B 站写操作默认拒绝，要发东西再填

本机没有出图环境会自动关掉出图并写明原因，不会带病静默失败。

### 3. 验证装好了

1. 重启 DSH 桌面端（服务端路由要重启才生效），浮窗里按 `Ctrl+F5`
2. 浮窗出现「🧠 记忆 / 🔗 账号管理 / 🐋 桌宠」等页签 = 插件已挂载
3. 群里 @ 她说句话，浮窗「聊天」页能看到消息 = 链路通了

### 🆘 新手常见问题

| 症状 | 处理 |
|---|---|
| 重启后浮窗没有新页签 | 浮窗里按 `Ctrl+F5` 强刷；再不行确认插件目录名是 `dsh-qqbot-muu` |
| `dsh` 命令找不到 | dsh CLI 由 DSH 桌面端提供；先装桌面端并重开终端，或用上面的方式二/三 |
| 提示 `node:sqlite` 不可用 | Node 版本低于 22.5，去 nodejs.org 升级 LTS |
| 安装时提示数据目录 | `--data-root` 是你给 bot 的空文件夹，填一个新建目录即可 |

### 4. 常用入口

| 想做什么 | 去哪里 |
| --- | --- |
| 调记忆 / 群分级 / 特别关心 | 浮窗「🧠 记忆」页 |
| 换语音引擎 / 查模型状态 | 浮窗「⚙ 设置」页 |
| 让她做动作 / 换桌宠形态 | 浮窗「🐋 桌宠」页（或右键桌宠） |
| B 站登录 / 发动态 / 回评论 | 浮窗「🔗 账号管理」→「B 站管理」 |
| 出第一条视频 | 群里让主人下指令，或看 [发布检查清单](docs/RELEASE_CHECKLIST.md)（本机另有 `docs/视频链路.md`） |
| 体检记忆库 | `node qqbot-mod/scripts/mem-maintain.mjs --data-root <数据目录> --fix` |

<details>
<summary>⚙️ 配置速查（点开看）</summary>

| 文件 | 作用 |
| --- | --- |
| `dshqqbot/.qqbot-extensions/memory-config.json` | 记忆库数据根（install.mjs 自动改写标记位） |
| `dshqqbot/.qqbot-extensions/local-llm-config.json` | 本地模型与显存驻留策略 |
| `dshqqbot/.qqbot-extensions/draw-config.json` | 本地 SD 出图（不用可关） |
| `dshqqbot/.qqbot-extensions/bili-ops-config.json` | B 站运营（干净模板 `bili-ops-config.example.json` 随包发布） |
| `dshqqbot/.qqbot-extensions/voice-config.json` | 语音引擎选择 |

群分级：浮窗「记忆」页 →「群等级」即时生效；按**名字**加特别关心（QQ 机器人接口不给群号/QQ 号，按名字认人最稳）。

</details>

<details>
<summary>🛠️ 从源码跑 / 升级后补丁被冲掉（点开看）</summary>

```powershell
# 一把跑完全部自检（51 个套件）
node qqbot-mod/scripts/run-all-tests.mjs

# 插件自动升级生成新 generation 后，把定制装回（三路合并，只在真冲突时报警）
node qqbot-mod/patches/live-overlay/install.mjs --check
node qqbot-mod/patches/live-overlay/install.mjs --apply
```

本包已自带完整底盘（`dist/` + `client/`），正常情况下不需要补丁步骤；
overlay 体系保留作为备份与迁移工具。

</details>

## 🔒 访问控制（默认只认特别关心）

**装完默认只回应你的特别关心**：`c2cMode` / `groupMode` 默认 `care` ——
私聊只回应「特别关心的人」（`group-tiers.json` 的 `priorityPeople`），
群聊只响应「特别关心群」（`priority`）。名单和人格体系**同源**：
浮窗/命令里把谁设成特别关心，谁就能聊，改完即时生效（5s 内），不用碰配置。
（早期版本默认全开，v0.1.5 起改为安全默认。）

四档可选（配置 `access` 段）：

| 模式 | 行为 | 适合 |
|---|---|---|
| `care`（默认） | 只认特别关心的人/群 + 白名单 | 有固定圈子的私人实例 |
| `allowlist` | 只回白名单内的会话 | 名单自己维护时 |
| `open` | 任何人可用 | 完全公开的 bot |
| `disabled` | 完全关闭该通道 | 只要桌宠不要聊天 |

```yaml
access:
  c2cMode: care
  c2cAllow: ['额外放行的用户openid']   # 叠加在特别关心之上；"*" = 全部放行
  groupMode: care
  groupAllow: ['额外放行的群openid']
```

> 不知道 openid？让对方在群里 @ 她一句或私聊发一句，然后 `harness.log` 搜 `not in allowlist`，括号里就是；
> care/allowlist 名单为空时启动日志会打醒目提示（不会静默）。
> 拒绝时日志会打醒目提示（不会静默）。

### 默认谁都不会被回（空名单 = 全拒）

**这是刻意的安全默认，不是 bug。** 装完 `care` 模式下两份名单都是空的，
所以**私聊和群聊默认谁都不理**（只记录、不回复）——先把人加进去，她才会开口。

三个入口，任选一个（改完 5 秒内生效，不用重启）：

1. **浮窗「🧠 记忆」页 → 特别关心**：按**名字**加人/加群（最省事，不用 id）。
2. **配置 `access` 段填 openid**（要精确控制时用）：
   ```yaml
   access:
     c2cMode: care                 # care = 只认特别关心 + 下面两个白名单
     c2cAllow: ['对方的 openid']    # 私聊额外放行；"*" = 全放行
     groupMode: care
     groupAllow: ['群的 openid']    # 群聊额外放行
   ```
3. **临时全开**：把 `c2cMode` / `groupMode` 改成 `open`（任何人可用，公开 bot 才建议）。

**自己的 openid 在哪看**：对方发一条消息后，`harness.log` 里那条入站记录会带完整 openid；
浮窗「任务管理」新建任务时也要求填同一串完整 openid（不是尾号）。

### 出图 / 媒体隐私（只给特别关心的人看）

人给命令（聊天里说「画一张…」或 `/画 描述`）→ 它出图 → 能发出来，但**涉及隐私的图只给主人和
「特别关心的人」（`priorityPeople`）看**：

- 私密图（prompt 命中 `draw-config.json` 的 `privacy.keywords`，或显式 `privacy:"private"`）
  **只私聊发给请求者本人，绝不发到群里**；普通用户要私密图会被直接拒绝（不画、不发）。
- 私密图落 `<dataRoot>/.qqbot/private/`，任务记录也走私密目录；工具结果不回传私密图本地路径。
- 第二道闸门在宿主所有出站媒体的唯一咽喉 `sender.sendMedia`：就算绕过 draw 工具用
  `[MEDIA]` / `qq_send` 硬发 `.qqbot/private/**`，只要目标不是主人/特别关心的人的私聊，一律发不出去。
- 默认关键词与配置示例在 `draw-config.json` 的 `privacy` 段（不写即用默认）；自测
  `node scripts/selftest-draw-privacy.mjs`。

## 🚀 新装即用（v0.1.7 · 只缺省才写入的默认值）

下载插件后**不用手工调**：启动时做一次"补丁式迁移"，只往**空位**里补默认值。

| 配置项 | 默认 | 作用 |
|---|---|---|
| `runtime.inboundDedupeTtlSec` | `120` | 按 messageId 落盘去重——断线重连/重启后同一句话不再回两遍（`0` 关闭） |
| `runtime.outboundDedupeWindowMs` | `3000` | 同会话同段正文窗口内只发一次（挡"改写 + 原文"连发两遍） |
| `runtime.extHookTimeoutMs` | `4000` | 出站扩展链预算；超时按原文发出，不再"发一半 + 整条重发" |
| `runtime.disableStreamingWithExt` | `true` | 装了出站扩展就关流式（否则分句/卡片/转发拿不到完整正文） |
| `runtime.permissionPreset` | `''`（不设） | 新会话默认权限档，例如 `workspace-write`；填了才应用 |

三条纪律：

- **只补缺省**：你改过的键一律不动（空串也算你选的）；第二次启动全部 skipped。
- **留痕可查**：补了什么记在 `{dataRoot}/.qqbot/firstrun.json`。
- **首装播种**：扩展目录空了会从包内补齐——只补缺失文件、绝不覆盖你的改动，并把作者机绝对路径换成你自己的数据根。下载包的用户不用再手动跑 `install.mjs`。

> 为什么需要：宿主默认档常常是只读/需审批，新用户第一次聊天就"工具用不了、像变笨"；
> 开了远程审批又没人答，一次工具调用会挂两分钟（"卡住"）。这些属于**插件该给的默认值**，不该让用户去猜。

## 🎤 面试 / 答题（在聊天里直接练）

| 命令 | 作用 |
|---|---|
| `/面试` | 开一场模拟面试（开场白 + 规则） |
| `/面试开始`、`/下一题` | 出题 / 下一题 |
| `/答 你的回答` | 作答（含追问） |
| `/面试点评` | 看进度与评分 |
| `/面试结束` | 收摊 |
| `/答题` | 抽一道问答题；`/答题 你的回答` 判对错；`/答题 换` 换一题 |

- 面试记录只落本机 `secrets/interview/sessions/<sid>/`，**不进群历史、不进模型上下文**；
  保留策略见 `secrets/interview/config.json` 的 `privacy` / `retention`（默认 14 天后归档）。
- `/答题` 是判定式练习（关键词命中判定，零模型），**不落盘**，答完就散。

## 🧭 部署与端口（一张表）

| 服务 | 端口 | 启动 |
| --- | --- | --- |
| DSH Desktop（宿主 / 浮窗） | 43129 | 正常启动 |
| 微信桥 `wechat-bridge` | 4311 | `wechat-bridge\start-bridge.bat`（需 `X-Bridge-Token`） |
| 平板 WCX（微信） | 3001 | `adb forward tcp:3001 tcp:3001`，重启后要重建 |
| 小天才桥 `xtc-bridge` | 4332 | `xtc-bridge\start-4332.bat`（沙箱外双击） |
| TTS 适配层 | 9881（GSV 9880 / Breeze 7860） | `python skills/local-tts/adapter/server.py --port 9881 --manage ...` |
| Ollama（向量 / 视觉） | 11434 | 系统自启 |

记忆库统一在 `dshqqbot/.qqbot/memory.db`，作用域按 `c2c:<openid>` / `group:<群 id>` / `__global__` 分；
微信侧当前写的是 `wechat:<convId>`（独立 scope，尚未归一）。

完整版（启动顺序、每条链路当前能做什么、故障对照表）见本地文档 `docs/部署与链路-2026-11-13.md`（`docs/` 不入库）。

## 🔒 隐私

**仓库与 npm 包里不包含**：真实 openid / 群号 / 聊天记录 / B 站与抖音 Cookie / API Key /
`memory.db` / 运营产物 / 表情包图库 / 模型缓存 / 日志。

三层防线：

1. **白名单式 `.gitignore`**：`*` 起手再 `!` 放行——默认全禁止，只有源码、补丁、脚本、脱敏截图能进仓库；`/secrets/`、`/docs/`（本地文档）、运行时数据、`pet-gate/secrets.json` 全部挡在门外
2. **`.npmignore` 同口径**：运行时状态、台账 `*.jsonl`、本机配置不进包；发布前 `node scripts/check-pack-privacy.mjs` 自动把关（Cookie/令牌/真名/非 ASCII 文件名），CI 每次推送再查一遍
3. **导入即脱敏**：历史聊天导入时，手机号/身份证/邮箱/银行卡在**入库前**打码，不是事后补救；`--dry-run` 可先看筛选结果

包内文件名一律纯 ASCII（Windows `npm pack` 对非 ASCII 文件名会乱码丢文件，实测踩过）。

<details>
<summary>🔑 密钥与敏感文件都放在哪（点开看）</summary>

| 内容 | 位置 | 入库？ |
| --- | --- | --- |
| WSL 密码、npm token、私人素材与存档 | `secrets/` | ❌ |
| B 站 / 抖音 Cookie | `{dataRoot}/*-cookie.json` | ❌ |
| DeepSeek Key | 环境变量或 `{dataRoot}/bili-ops-secret.json` | ❌ |
| B 站运营配置（含主人 openid） | `{dataRoot}`，仓库只有 example 模板 | ❌ |
| 桌宠公网网关密钥/席位 | `pet-gate/secrets.json` / `seats.json` | ❌ |
| 真实人格 / 世界书 | `qqbot-mod/persona/character.json`（仓库只有 example） | ❌ |
| 审计日志 | `{dataRoot}/.qqbot/memory/_audit.jsonl`（谁导出/删了什么） | 本地留痕 |

</details>

## 目录

```text
dshqqbot/.qqbot-extensions/   扩展本体（inbound / outbound / hooks / tools / lib）
dist/ client/                 插件底盘（自持，QQ 通道 / 浮窗 / 设置面板）
entry.js cordis.patch.yml     DSH 插件入口与 bundle 声明
qqbot-mod/persona/            人格与世界书 example（真实档案只在本地）
qqbot-mod/patches/            补丁与三路合并安装器（overlay）
qqbot-mod/scripts/            自检脚本（run-all-tests 一把跑 51 个套件）
skills/video-frame-render/    逐帧视频渲染（Pillow 画帧 + Remotion/ffmpeg）
skills/local-tts/             本地 TTS 适配层（GPT-SoVITS / Breeze / IndexTTS → OpenAI 形状）
skills/voice-sing/            唱歌换声（Demucs 拆轨 → RVC → 混音）
skills/office-deliver/        数据 → 报告/表格/PPT 三件套
pet-gate/                     桌宠公网网关（访问码 + 单席位 + 防爆破；密钥不入库）
scripts/check-pack-privacy.mjs  npm 包隐私自检（发布/CI 用）
assets/                       README 截图（脱敏）与图标
submission/                   插件市场提交条目
```

## 市场收录

- 已收录于 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)（DSH 桌面端内置插件市场的数据源）
- 条目：`submission/wuwo1979__dsh-qqbot-muu.yml`（本地预检：`node scripts/check-submission.mjs`）
- **更新机制**：市场不会自动跟随本仓库发版。每发一个新 Release，需要向上游仓库提 PR，把条目里的 `tarball:` 指到新版本——已随 v0.1.4 完成
- **发版守门**：每次发版前跑 `npm run release:check:strict`（`npm publish` 会自动跑），查打包内容、token/私钥/真实账号、入口语法、profile 依赖、默认人设；清单见 `docs/RELEASE_CHECKLIST.md`
- **v0.1.7**：修小模型抢 CPU、小天才重复发、`/bot-restart`；发布包已剔除全部个人数据与硬编码账号；启动时自检 profile 依赖，避免升级后进安全模式（见 `CHANGELOG.md`）

## 致谢与许可

- 底盘血统来自 `@zaofan/dsh-qqbot`（1.10.39），本包在其基础上深度改造并**已完全独立**（无运行时依赖），与原作者无隶属关系，感谢上游的开源工作
- [MITNC-1.0](LICENSE) © wuwo1979。第三方依赖及独立子项目保留各自许可。
