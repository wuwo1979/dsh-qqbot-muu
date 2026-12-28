# 插件市场提交

市场条目位于 [data/plugins/wuwo1979__dsh-qqbot-muu.yml](data/plugins/wuwo1979__dsh-qqbot-muu.yml)。文件名使用双下划线。市场收录状态以 [上游仓库](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 合并结果为准。

1. 在插件仓库根目录运行 `node scripts/check-submission.mjs`。核对 GitHub 仓库、分类、中英文描述、tarball、包号和 `dsh.bundle`。发布流程见[检查清单](../docs/RELEASE_CHECKLIST.md)。
2. 获准发布后确认 GitHub Release 与 npm 产物一致，检查是否已有对应市场 PR。已有申请应跟进原申请。已发布且需要续办时，参考发布清单中的 `--resume-market`。
3. 如需手工准备，先在插件仓库根目录运行以下 PowerShell 命令。目标应为已经检出的市场仓库工作分支。命令只复制与检查，不提交或推送。

~~~powershell
$entry = 'data/plugins/wuwo1979__dsh-qqbot-muu.yml'
$market = (Resolve-Path -LiteralPath '../awesome-dsh-plugin').Path
$source = Join-Path (Resolve-Path -LiteralPath './submission').Path $entry
$target = Join-Path $market $entry
git -C $market status --short -- $entry
# 确认该文件没有待保留的修改后再复制
Copy-Item -LiteralPath $source -Destination $target
git -C $market status --short
git -C $market diff -- $entry
~~~

市场 PR 仅包含目标条目。不得提交运行数据、凭据、真实账号、用户消息、素材或本地备份。单独记录 PR 地址、审核状态和合并结果。
