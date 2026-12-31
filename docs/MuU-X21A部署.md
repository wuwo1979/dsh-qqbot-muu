# MuU 电脑与 vivo X21A 部署步骤与历史记录

> **文档分工（2026-12-29 整理）**
> - 现行要求、验收状态、日常操作与摄像头调用：[手机备用主机方案与摄像头调用](手机备用主机方案与摄像头调用.md)（唯一现行）。
> - 本文：新设备部署 / 隔离试配 / 交接步骤，以及 2026-12-29 当天的实机排查与修复记录。
> - 长期设计规范（部分尚未实现）：[独立 DSH 主副机与手机全双工](独立DSH主副机与手机全双工.md)、[单组主副协同方案](主机与手机协同方案.md)、[部署与恢复手册](主副协同部署与恢复手册.md)。
> - 文中“未安装 Termux”“重启后不会自动拉起”等是当日上午 ADB shell 阶段的当时状态；下午已迁到 Termux 私有目录并接入 Termux:Boot 开机自启，以现行文档为准。

## 一、新设备部署步骤

以下只供新建环境参考，已配对并迁入 Termux 的电脑和 X21A 请跳过，直接看文末“继续使用当前测试环境”。

在项目根执行 `node scripts/deploy-x21a.mjs check`。脚本只接受一台经 USB 授权的 vivo X21A，二次核对型号后才会执行设备操作。找不到时检查数据线、USB 调试和授权提示，运行 `adb devices -l`，不要把其他设备当作副机。

电脑用 Node 24 和 OpenSSL。采用此路线时手机需要能运行 Node 24、内置 node:sqlite、tar 和 openssl 的 Termux 环境，并允许读取下载目录。先在手机测试 `node -e "require('node:sqlite')"`。若不可用，停止接班测试。手机同步包仅含配对程序和 ws，完整 DSH、模型和机器人授权须在本机独立配置。

电脑的本机身份目录为 `secrets/muu-pc`。新电脑才运行 `node scripts/dsh-pair-setup.mjs identity secrets/muu-pc pc`，已有身份不要重建。执行以下命令把程序包、电脑公钥证书送到手机，并建立 USB 反向转发。

```powershell
node scripts/deploy-x21a.mjs push
node scripts/deploy-x21a.mjs usb
openssl x509 -in secrets/muu-pc/node.pem -noout -fingerprint -sha256
```

在手机上将下方 ARCHIVE 替换为 push 打印的实际文件名，核对 SHA-256 后解压到 Termux 私有目录。私钥和数据库始终保留在各端私有目录。

```sh
sha256sum /sdcard/Download/ARCHIVE
mkdir -p ~/muu-sync ~/muu-data
cd ~/muu-sync
tar -xzf /sdcard/Download/ARCHIVE
node scripts/dsh-pair-setup.mjs identity ~/muu-phone x21a
cp ~/muu-phone/node.pem /sdcard/Download/muu-phone.pem
```

电脑用 `adb -s USB序列号 pull /sdcard/Download/muu-phone.pem secrets/muu-phone.pem` 取回手机公钥证书。分别在两台设备上核对另一端屏幕显示的指纹。不能只信下载目录里的文件。两端的证书默认有效期 365 天。

## 二、隔离试配

先使用模拟账号标识 mock 和空数据根。不要对现有业务目录执行试配。配对程序会新建 `.dsh-pair-required`，让新版网关在缺少配对配置时拒绝独立启动。下面的 PHONE_FP 和 PC_FP 分别替换为对端显示的完整 SHA-256 指纹。

电脑端

```powershell
New-Item -ItemType Directory -Path secrets/muu-test-data
node scripts/dsh-pair-setup.mjs pair secrets/muu-pc secrets/muu-phone.pem PHONE_FP muu pc mock secrets/muu-test-data
node scripts/dsh-pair.mjs serve secrets/muu-pc/pair.json
```

手机端

```sh
cd ~/muu-sync
node scripts/dsh-pair-setup.mjs pair ~/muu-phone /sdcard/Download/muu-pc.pem PC_FP muu pc mock ~/muu-data
node scripts/dsh-pair.mjs serve ~/muu-phone/pair.json
```

用另一个终端分别运行以下命令。CONFIG 换成本端 pair.json 的路径。USB 拔掉再插入后重新执行 usb。默认服务只听 127.0.0.1，手机主动连接，拔线期间记录在本端保留。无线试验需使用新身份，在电脑生成身份时额外指定本套私网 IPv4，电脑配置 bind，手机配置 endpoint 为该地址的 wss://私网地址:18443/pair。限制防火墙来源，不要开放公网调试端口。

```sh
node scripts/dsh-pair.mjs status CONFIG
echo test | node scripts/dsh-pair.mjs append CONFIG note
node scripts/dsh-pair.mjs read CONFIG pc 0
node scripts/dsh-pair.mjs read CONFIG x21a 0
```

paired 表示至少完成过一次相互识别。判断当前是否同步需核对两端的 local 与对端 received 相等，本端 ack 追上 local。read 每次读 16 条，最后一个参数为上次读到的序号。日志按来源连续入库，冲突、跨部署、旧代次、回退确认和越权交接被拒绝。重放只写日志。不要向 append 输入敏感数据。单事件上限 8 KiB，历史长期保留，需监控磁盘。

## 三、业务启用与交接

1. 真正启用前，在独立目录重新生成双方身份并用同一实际 AppID 和各自真实数据目录配对。先停止全部旧网关及可能自动拉起它们的守护程序，确认在途任务、未知回执、审批和历史已核对。禁止使用旧副本、克隆目录或回滚后的授权库启动。
2. 每端只运行一个 DSH 实例，显式设置 dataRoot 和环境变量 QQBOT_PAIR_CONFIG 为本端 pair.json 绝对路径。完成首次连接后仅 owner 可启动新版 QQ 网关。进程持有本机 SQLite 写锁，热重载期间也保留。其他外部工具和老版本不受这个锁约束。
3. 切换时仅停止当前发信端的 DSH，保留两端同步服务。确认双方追平，在旧端执行 `node scripts/dsh-pair.mjs handoff CONFIG --confirmed-stopped`。旧端提交后立即失去启动权。核对双方 owner 和 epoch 一致后才启动新端 DSH。切回时反向执行。断线不会自动授权，旧端突然损坏且不能提交交接时，须先在平台可靠撤权并人工恢复，不能靠删锁或重置数据库接班。
4. 撤销配对先停止两端 DSH 和同步服务，关闭转发，隔离旧配置和证书。新设备使用新身份，重新双端确认。丢失设备还要单独撤销平台账号权限。勿将旧配对库覆盖到现用实例。

默认只同步 QQ 消息方向、时间、散列会话和消息标识。可在发送端配置 historySessions 数组，逐项填写 `c2c:会话ID` 或 `group:会话ID`，重启后额外记录选定会话的最多 200 字摘要。敏感关键词过滤不能覆盖所有秘密，隐私会话不要开启。记录供只读核对，不能替代 DSH 数据库。人格、全量记忆、附件、审批和任务恢复、断电独立接班、锁屏保活、移动镜头及持续负载还需分别验收。当前不要把手机作为无人值守生产备机。

## 四、继续使用当前测试环境

```powershell
node scripts/deploy-x21a.mjs check
node scripts/x21a-usb.mjs status
node scripts/x21a-usb.mjs serve
```

用 `node scripts/x21a-drill.mjs` 重做整轮模拟交接，日志会继续增长。用 `node scripts/x21a-usb.mjs probe` 检查备用端拒绝登录。USB 掉线时检查本次创建的子进程，不能按进程名批量终止。

## 五、历史记录（2026-12-29）

### 5.1 初始实机验收（上午，ADB shell 阶段）

电脑和 vivo X21A 已通过 USB 反向转发完成双向 TLS 配对。手机为 Android 9、API 28、ARM64，未安装 Termux。测试使用 ADB shell 独立目录 `/data/local/tmp/muu-pair-v1`（已于当日下午清理），Node 24.24.0、SQLite 3.55.0、OpenSSL 4.1.1。电脑身份与测试库分别在 `secrets/muu-pc` 和 `secrets/x21a-deploy/pc-test-data`。此目录可能被系统清理，调试授权方可读，禁止放真实授权。

| 检查 | 结果 |
| --- | --- |
| 真机双向事件 | 两端各写 20 条，各收到对端 20 条，两端各有 40 条 |
| 主动断开同步连接后补传 | 双方各追加 1 条，重连后追平。该测试没有拔 USB 线 |
| 模拟交接 | 电脑持锁时拒绝交接，释放后转给手机再交回。两端 owner 均为 pc，epoch 为 2，local、received、ack 均为 22，含两次交接事件 |
| 资源 | 首轮演练约 4.8 秒，手机同步进程结束前 RSS 约 60 MiB，非峰值 |
| DSH 与 QQ | 手机 DSH 0.1.5-rc.1 CLI 与默认 Web 配置可加载。独立导入 QQ 插件成功，备用端在登录前拒绝启动。未接真实账号 |
| Web | 根因是默认 profile 的 `patchReload: live` 触发 HMR，而手机启动命令没有 `--expose-internals`，打印启动链接后进程崩溃、页面 404。`x21a-web-check.mjs` 与 `x21a-service.mjs` 启动前把手机测试 profile 改为 `startup`，HTTP 200、取得会话、HTML 与主脚本校验通过，约 10.7 秒，启动峰值采样约 348 MiB，稳态约 361 MiB |

电脑现有 DSH 继续独立运行。星星只复用步骤，另建身份、账号、目录和服务，不能复制 MuU 的配置或证书。

### 5.2 手机独立 DSH Web 服务（初始阶段）

`scripts/x21a-service.mjs` 当时推送到 `/data/local/tmp/muu-pair-v1/scripts/x21a-service.mjs`，由 `setsid nohup` 在手机后台运行，监听 0.0.0.0:18446（mTLS，本机回环 DSH Web 18343）。当时 `node scripts/x21a.mjs status` 返回 `phase:ready`、`check` 返回 `verified:true`；手机锁屏 15 秒后仍可访问；`adb kill-server` 后服务仍正常。

该阶段为空测试 profile，未接入真实 QQ 账号与业务数据库；手机重启后不会自动拉起。随后完成 Termux:Boot 自启和真实数据暂存，网关仍禁用，见现行文档。

### 5.3 手机 Web 启动优化

V8 性能记录最后 5,000 个样本中 4,286 个调用栈包含 buildCombo，主要开销是插件逐个注册时反复拼接脚本和生成源码映射。仅对手机测试副本的 DSH 0.1.5-rc.1 应用 `scripts/x21a-web-optimize.mjs`，将陆续到达的注册合并到 150 ms 窗口，单插件资源按需生成，保留原始版本与 URL。优化后曾采样到约 131 MiB RSS 和 HTTP 404；404 实际来自 HMR 缺少 `--expose-internals` 导致的启动崩溃，已通过 profile 的 `patchReload: startup` 解决，不能仅凭低 RSS 判断页面可用。测试须通过该实例自己的正式浏览器入口获得会话，并验证 HTML 和主脚本，不在日志中输出启动链接。可用 `node scripts/x21a-usb.mjs web-restore` 回退，`node scripts/x21a-usb.mjs web-optimize` 重新应用。未修改电脑 DSH 依赖。

运行库由 `scripts/x21a-runtime.py` 获取 Termux ARM64 官方软件包，核对 HTTPS 下载的 InRelease 中的索引摘要与各包 SHA-256，未独立验证发布签名。仅在测试目录使用 LD_LIBRARY_PATH 指向 arm64 子目录，不能导出到系统环境。系统 curl 需要原系统库。DSH 探测包由 `scripts/x21a-dsh-stage.py` 从本机 npm 安装的代码和插件构造，空补丁、无账号，Windows 原生模块不适用于手机。

### 5.4 USB 掉线与资源管理器弹窗修复（下午）

现象：连接 X21A 后资源管理器反复弹出手机窗口，长时间 `x21a-usb.mjs serve` 的 adb shell 与 `adb reverse tcp:18443` 会被周期性打断。

原因：

- 微信桥每 30 秒调用 `adb-broker` 的 `/ensure`。平板长期离线时，旧 broker 每轮执行 `start-server`、裸 `adb reconnect` 和 `reconnect offline`，并每 60 秒 `kill-server` 重建全局 adb server；同一 adb server 上的 X21A adb shell 和反向转发随之断开。
- 当前用户对 vivo X21A（WPD/MTP）的自动播放处理项是 `MSWPDShellNamespaceHandler`（打开设备以查看文件）；USB 连接被反复重置时就会反复弹出资源管理器 X21A 窗口。

处理：

- `scripts/adb-broker.mjs`：移除会踢掉全部设备的裸 `adb reconnect`；只对 offline 目标按 60 秒冷却执行 `reconnect offline`；`unauthorized` 不反复重置；adb server 重建冷却改为 5 分钟，且存在任意在线设备时禁止重建；目标离线时不反复执行 forward/reverse。
- `wechat-bridge/server.mjs`：broker 返回 `deviceOnline:false` 时跳过重复的 adb 兜底命令（30 秒轮询仍保留，但不再不断敲 adb）。
- Windows 自动播放：将 KnownDevices 中 vivo X21A 的 `UserChosenExecuteHandlers` 默认处理改为 `MSTakeNoAction`（不执行操作），连接时不再自动打开资源管理器。
- `scripts/x21a-usb.mjs`、`scripts/deploy-x21a.mjs`：区分未检测到设备、`unauthorized`、`offline` 并给出对应处理提示。

结果：无 X21A 接入时连续调用 `/ensure` 返回 `deviceOnline:false`，`lastRebuildAt` 保持 0；adb server PID 跨多轮轮询不变。换线重连后 `deploy-x21a.mjs check` 通过、`x21a-usb.mjs status` 两端 paired、设备跨 30 秒轮询在线、资源管理器窗口数 0。`node scripts/x21a-drill.mjs` 通过（两端从 22 同步到 42，断线追平到 44，交接 epoch 2→4，耗时 4934 ms，手机同步进程 RSS 约 48 MiB）；`node scripts/x21a-usb.mjs probe` 通过。

### 5.5 弹窗与连接中断的补充修复

复查发现两处遗留问题：

- **弹窗仍会复发**：vivo X21A 的两台 WPD 容器在 `EventHandlersDefaultSelection` 下仍是 `MSWPDShellNamespaceHandler`，之前只改了 `UserChosenExecuteHandlers`。两处不一致时，手机重插线、切换 USB 模式或重新枚举后 Windows 仍会打开资源管理器窗口；另外每次重新枚举可能生成新的容器 GUID。
- **USB 一抖动同步就整体退出**：`x21a-usb.mjs serve` 只启动一次 `adb reverse` 和手机端同步进程；USB 掉线或 adb server 重建后脚本随即结束，需人工重跑。

处理：

- 新增 `scripts/x21a-autoplay-guard.ps1`（仅 HKCU，无需管理员）：枚举 `KnownDevices` 中标签为 `vivo X21A` 或接口含 `VID_2D95` 的容器，把 `EventHandlersDefaultSelection` 和 `UserChosenExecuteHandlers` 两处的默认处理都写为 `MSTakeNoAction`，并尝试写入 `Policies\Explorer\NoAutoplayfornonVolume=1`（写不进时只记录 `denied`）。脚本幂等，可加 `-Check`。
- `x21a-usb.mjs` 与 `x21a.mjs` 每次运行都会先调用该守护脚本。
- `x21a-usb.mjs serve` 改为常驻循环：每 3 秒检查设备，设备未授权/offline/未连接时给出原因并等待；设备在线时确保 `adb reverse tcp:18443` 存在，拉起手机端 `dsh-pair.mjs serve`，进程退出后自动重拉，只有 Ctrl+C 才停止。`status` 增加 `reverse` 字段。

结果：两台 X21A 容器的两处默认值均为 `MSTakeNoAction`，脚本第二次运行 `changed=0`；模拟 `adb kill-server` 与手机端 `kill` 同步进程后均自动恢复并追平；期间多次枚举窗口未出现资源管理器窗口。策略项在受限会话中被拒绝写入（`denied`），需在普通窗口手动运行一次脚本确认。

### 5.6 手机端迁移到 Termux（下午，汇总）

已完成并验证：Termux 0.118.3 + Termux:Boot 0.8.1 + Termux:API 0.53.0 + termux-api 0.60.1 客户端；运行栈迁至 Termux 私有目录 `~/muu`（223 MB，重建 501 个符号链接）；vivo 自启动白名单开启后 `adb reboot` 由开机广播自动拉起；`x21a-service.mjs` 适配 Termux 身份（`/open` 用 `am start`，拍照走 `termux-camera-photo`）。原 `/data/local/tmp/muu-pair-v1` 与 `/sdcard/Download` 过渡副本已清理。详见[手机备用主机方案与摄像头调用](手机备用主机方案与摄像头调用.md)。

## 六、已验证范围

`node scripts/selftest-dsh-pair.mjs` 使用临时证书、模拟 AppID 和两个 SQLite 库。每端写入 20 条，双端各有 40 条唯一记录。覆盖乱序拒绝、重复投递、断线离线追加、恢复追平、拒绝错误指纹和代次、进程锁、双向交接及实际消息台账的脱敏回执。可追加解包目录参数验证手机包。实机测试需另记 Android、网络、锁屏、温升、断线恢复时间和 24 小时内存峰值。

已部署独立模型，正式 QQ 网关已从暂停的电脑切换到 X21A。当前验收、交接条件与未完成项见[现行文档第五节](手机备用主机方案与摄像头调用.md)。
