# 发布检查清单

本页适用于候选包验收。具体发布动作需要维护者授权。提交、安装生产副本、发送真实消息和发布包分别确认范围。

## 1. 确定候选

- [ ] 核对 `git status --short`、候选提交 SHA、包号、市场清单与 CHANGELOG。检查新增文件是否真正纳入 Git，清除发布工作区中的私人脚本、日志和凭据时应使用干净检出，保留原工作区。
- [ ] 使用干净的候选工作区。现有 `scripts/release-all.mjs` 存在自动 `git add -A` 和推送分支，不能在混合工作区直接执行。确认业务改动、版本和构建产物一致。
- [ ] 先验证上一版用户升级，以及全新安装。隔离账号与数据根，禁用真实外发；验证加载、回滚、版本显示和存量配置。保留上一版包与受影响配置的备份。

- [ ] 在候选工作区确定最终版本和运行文件后运行 `node scripts/build-version-manifest.mjs`。该步骤写清单，应在冻结候选提交之前完成。检查换行规则和文件内容。正式验证时不可先重写清单把差异抹去。

## 2. 本地与远端各自验证

```sh
node --input-type=module -e "import {verifyShippedManifest as verify} from './dist/shared/version-build.js'; const v=verify('.'); if(!v.ok) throw Error(v.reason)"
npm run ci
node scripts/flows.mjs selftest -g core,local,privacy,style
npm pack --offline --ignore-scripts --json
```

- [ ] `npm run ci` 调用 `release-all.mjs --check`，与 GitHub CI 一样跑 `core,local,privacy,style` 完整离线四组，并额外执行本地安全审计、隐私闸门与严格发布检查。确认未运行项、跳过和阻塞，设备测试单列。Windows 可用 npm.cmd。
- [ ] `npm pack --ignore-scripts` 会跳过 prepack，发版脚本也用了此选项。将 tgz 解到新的空目录，在解包所得 package 目录重跑上面的校验命令。另比较清单中的组件和文件明细与重新计算结果，当前校验器可能漏报组件差异。检查 Windows、Linux 实际检出与打包的字节差异。
- [ ] 检查实际 tgz 的文件清单与摘要。确认需要的运行文件、依赖、静态资源、许可与示例可用。排除授权文件、身份信息、聊天台账、个人脚本、原始媒体、备份和本机配置。解包复测关键路径。
- [ ] 获准推送后核对 GitHub Actions 的 **提交 SHA** 与候选一致，查看 Linux 测试结果。当前一键脚本不会等待远端 CI，且会在创建 Release 后重新打包。发布前确保最终上传的文件与已验收的候选包一致，不得自动发布未经验证的重打包产物。CI 未绿、SHA 改变、缺文件或存在真实数据时暂停对外发布，修复后复测。浏览器未执行时单列，不能当作实际 DOM 验收。
- [ ] 对外发布前写清可用范围、已知限制及回退办法。不要把仿真、只读探针、实机写入合为一项。

## 3. 已授权发布与复核

- [ ] 从已验收的干净提交发布。核对远端 main、标签、Release、npm 版本和 latest。比较附件与 npm 包的完整性以及候选文件内容。
- [ ] npm 异步处理中不要重复提交。先查询注册表与原任务状态。GitHub 和 npm 都已发布且三方产物一致时，才用 `node scripts/release-all.mjs --resume-market` 续办获准的市场申请。分别记录 PR 已提交和已合并。
- [ ] 安装后核对实际运行副本并做只读冒烟。需要回退时恢复已验证旧包及必要配置，再核对运行状态。勿删除用户数据或覆盖整个工作树。已发布版本不原地替换。
