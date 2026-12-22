# 发版与更新检查清单（v0.1.9 起一条命令）

> 目的：每次发版，**本地先跑完跟 CI 完全一样的那套检查**，全绿再推；推、打 tag、发 Release、发 npm、同步市场条目都在同一条命令里完成。
> 不需要你手动跑 CI、不需要点 GitHub Actions、也不需要每次去选 git 账号。

## 0. 记这一条就够了

```bash
npm run ci        # 只体检：语法 / 市场条目 / 包隐私 / 发版闸门（strict），全绿才继续
npm run release   # 一条龙：体检 → 提交 → 推 main → tag/Release → npm → 市场条目
```

- `npm run ci` 就是 `.github/workflows/ci.yml` 的四步 + 发版闸门，**本地跑不过就不会推**，不会再出现「推上去等 GitHub 报红」。
- `npm run release` 用 REST API 推提交（`github.com:443` 被墙也能用），令牌优先取 `GH_TOKEN` 环境变量，其次读已存的 git 凭据（`credential.https://github.com.helper = manager` 已固定，不会再弹「选择凭据助手」）。
- 幂等：版本已发过就跳过 npm；tag/Release 已存在就跳过；市场条目只在新版本号时才更新。
- 想先看它要做什么：`node scripts/release-all.mjs --dry-run`。

## 0.1 出问题时的分工

| 现象 | 处理 |
|---|---|
| `npm run ci` 红 | 按它点名的那一项修，别推 |
| 令牌读不到 | `set GH_TOKEN=ghp_…` 再跑（脚本不会再弹窗） |
| npm 提示版本已存在 | 说明这次只改了文档/脚本：要么升版本号，要么不发（同版本 npm 不允许覆盖） |

> 目的：每次发新版本前，机器先替你查一遍——**别人装得上、升级不会进安全模式、你的本地隐私不跟着包走**。
> 一条命令：`npm run release:check:strict`（`npm publish` 会自动先跑它，不通过直接发不出去）。

---

## 1. 一键闸门做了什么

> 2026-11-29 起所有「流程」收在 `scripts/flows.mjs`（`npm run flow -- list` 看全量）：
>
> ```bash
> node scripts/flows.mjs doctor                  # 兼容性自检：注册表非空 / 仓库根有 .models / 模块 id 唯一 / 三份代码语法 / 安装副本注册表 / 产出目录 / 存储分区表
> node scripts/flows.mjs version patch           # 版本号 + CHANGELOG 一起改（漏一处就是"版本没变但代码变了"）
> node scripts/flows.mjs sync                    # = sync-plugin-copies（含 config/*.json 注册表 + 仓库根指针）
> node scripts/flows.mjs security                # 安全 / 隐私审计（发布流程第 1 步，release-all 也会自动跑）
> node scripts/flows.mjs storage stats           # 过程性文件占用（截图/OCR/转码/TTS 临时文件）
> node scripts/flows.mjs clean --dry-run         # 按 TTL 清理过期过程文件（先演练，去掉 --dry-run 才真删）
> node scripts/flows.mjs pet --count 2           # 桌宠皮肤候选：img2img 保角色 → 纯色背景抠成透明
> ```
>
> **安全/隐私已进流程**：`scripts/security-check.mjs` 检查①源码明文凭证 ②git 是否跟踪凭证文件
> ③.gitignore 覆盖 ④命令注入面（shell 拼接） ⑤面板路由是否绕过同源闸门 ⑥临时目录是否登记在
> `config/storage.json`；报告写 `out/reports/security-<日期>.json`，`release-all` 第 1 步会跑，
> 任何 hard 失败直接拦住发版。
>
> **为什么要有 doctor**：模型面板"一个模型都没有"的真实原因是副本里的 `config/models.registry.json` 被一次空扫描写成 `models: []`，
> 而 `sync-plugin-copies` 当时没同步这一份。doctor 会把这两件事都点名，避免下次再靠猜。

`scripts/release-check.mjs`（`--strict` 为发布模式）会检查四类东西：

| 类别 | 检查内容 | 不通过会怎样 |
|---|---|---|
| 打包内容 | `npm pack --dry-run` 的清单里不能有 `data/`、`.state/`、`*.bak*`、`*.lnk`、`*.db`、`.ndjson`、`tmp/`、`logs/`、`secrets/`、cookie / token / 私聊库 / 微信密钥脚本 | 直接 fail |
| 包内文本 | 扫描所有文本文件：`sk-` / `ghp_` / `AWS Key` / 私钥 / `_authToken` / 长 Bearer；再从本机 `.qqbot/private-people.json` 读真实账号与姓名，命中即 fail | 直接 fail |
| 兼容性 | 必需文件齐全；入口语法 `node --check`；本机**所有** profile 是否出现 `file:`/`link:` 绝对盘符依赖（会让 DSH 进安全模式）。运行中的 profile 命中 → fail；仅未启用的 profile 有残留 → 警告。报告里没有「扫了 N 个 profile」而是「未执行」时，**等于没查**，不能放行 | fail / 警告 |
| 新用户可用性 | `live/persona.mjs` 必须自带默认名字、种族、性格兜底——没有 `character.json` 的机器也要有个有情绪、有世界观的小蓝 | 直接 fail |

额外**警告项**（不拦发布，但每次都会列出来）：代码里写死的本机绝对路径（目前 65 个文件，正在逐步改成从 `import.meta.url` 推）。

> 2026-12-22 复核补充：
> - `config/**` 里**不进包**的本机私产：`portrait-cards.json`（家人长相卡）、`local-python.json`（作者机解释器候选）、
>   `models.registry.json`（`model-registry.py` 扫本机 `.models` 生成的缓存）；`.qqbot-extensions/` 下在用的
>   `voice/local-llm/memory/live/share/alive-config.json` 也不进包，公开默认值在对应 `*.example.json`，
>   运行配置只带 `draw-config.json`。要改这条规则请同时改 `package.json files` 的负向模式（根 `.npmignore`
>   挡不住 `files` 显式包含项，实测过）并跑 `scripts/selftest-pack-contents.mjs`。
> - `scripts/check-pack-privacy.mjs` 必须先读到 `secrets/privacy-blocklist.json`（真实账号/姓名）；读不到会
>   **fail-closed**。遇到 EPERM 是 ACL 问题，按提示修权限后复跑，**不要删文件或关检查**。
> - 发布前还要确认「干净 clone 能否打包」：本仓库 `.gitignore` 是白名单式，`services/**`、`config/` 默认配置、
>   `.npmignore` 与大量 selftest 需显式 `git add -f`；否则本地能 pack、CI/新 clone 缺件。

## 2. 发布流程

```bash
# 0) 改完代码；版本号与 CHANGELOG 用同一条命令改（2026-11-29 起）
node scripts/flows.mjs version patch        # 自动 +1 并在 CHANGELOG 顶部插入本节模板
node scripts/flows.mjs doctor               # 兼容性自检，全绿再往下
node scripts/release-check.mjs --strict     # 或者 npm run release:check:strict
node scripts/flows.mjs sync                 # = sync-plugin-copies（含 config/modules.json、models.registry.json）

# 1) 打包（可选，闸门里已经 dry-run 过一遍）
npm pack

# 2) 发布（会自动再过一次 strict 闸门）
npm login                                   # 或把 token 放进 secrets/npm-token.txt
node scripts/publish-npm.mjs                # 或 npm publish --access public
```

发布后核对：

```bash
npm view dsh-qqbot-muu version              # 应该等于新版本号
npm view dsh-qqbot-muu dist.tarball         # 拿到 tarball 地址
```

## 3. 老用户升级为什么不会再进安全模式

2026-11-13 那次事故的根因是 **profile 的 `package.json` 里写了 `file:F:/qqbot` 这种绝对盘符**：
pnpm 会把它当相对路径拼成 `<profile>\F:\qqbot`，scandir 失败 → 整次 install 失败 → 市场基线立不起来 → 安全模式。
现在有三道保险：

1. **依赖写法**：用 `scripts/dsh-profile-links.mjs` 把依赖改成 `file:./local-plugins/<包名>`（相对路径 + junction）。
2. **启动自检**：`dist/gateway/bootstrap.js` 启动时检测绝对盘符依赖，命中就写日志 + 落标记 `.qqbot/profile-fix-needed.json`，并在日志里给出修复命令。
3. **发布闸门**：`release-check.mjs --strict` 在**运行中的** profile 还有绝对盘符依赖时直接 fail，不让你带着这个雷发版。2026-12-20 修：这道闸门以前硬编码只看 `profiles\web`（运行中的通常是 `desktop`），读不到就静默跳过；而且判据只认 `file:`。现在扫全部 profile，`link:` 与 `devDependencies` 一起管。

**闸门自己的判据也有测试了**（以前是零覆盖，正是 `link:` 漏检能藏这么久的原因）：
`node scripts\selftest-profile-links.mjs`（15 项）、`node scripts\selftest-release-profile-paths.mjs`（11 项）都已进 `flows.mjs selftest`。

另一个坑（跨包相对 import）：插件被 pnpm 复制到 `.pnpm/<包名>/node_modules/<包名>` 后，`import '../qqbot-mod/x.mjs'` 会 `ERR_MODULE_NOT_FOUND`。现在三个插件都用 `pickRepoRoot()`（环境变量 → 入口文件上一级 → 工作目录）解析仓库根，装在哪都能找到。

## 4. 隐私红线（发布包里永远不该有的东西）

- 运行时数据：`dshqqbot/.qqbot/`（记忆库、私聊库、cookie、名单）、`dshqqbot/.qqbot-extensions/data/`、`.state/`；
- 凭据：`secrets/`、`*token*`、`*cookie*`、`.env`、`wx4-key*.ps1`；
- 本机身份：真实 openid / wxid / watchId / 姓名（发布包只保留「家长 / 家人 / 小朋友」这类称呼）；
- 私聊归档：`private-chat.db`、`*.ndjson` 导出、媒体索引。

私聊相关的代码能力保留（别人也能用），只是**名单从本地文件读**：
`QQBOT_PRIVATE_PEERS` 环境变量，或 `{数据根}/.qqbot/private-people.json`。发布包里既没有名单也没有数据。

## 5. 新用户装完是什么样（情感与世界观的兜底）

- 人设：`live/persona.mjs` 内置 `小蓝 / 深海鲸鱼娘 / 迷糊、心软、爱玩`，没有 `character.json` 也能跑；
- 语气与边界：`client/qqbot-settings.js` 的默认群提示词 + `dist/config.js` 的默认配置；
- 记忆与发言：`memory-config.json` 缺失时代码里有 `DEFAULTS`，不需要手写配置；
- 配置样例：`bili-ops-config.example.json` 这类 `*.example.json` 会进包，真实配置不会。

## 6. 已知未清的技术债

- 绝对路径已在 0.1.8 清完（运行期一律按「环境变量 → 模块位置 → cwd」推导）；还剩少量注释/示例里提到旧路径，不影响运行。
- 微信 4.0 本地库是 SQLCipher 加密，正文导出仍缺密钥；媒体文件（`msg/attach`）可直接归档。
