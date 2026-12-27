// 已退役的一次性脚本入口（不随 npm 包分发）。
// 旧实现固定 9222、挑第一个 page、固定 sleep、可能选错 file 控件，并返回 ok:true 让人误以为已发布。
// 现在只保留清楚的拒绝提示，不再操作任何浏览器；请使用：
//   - 运行时：QQ/工具 publish_center（同一任务服务；inspect/prepare/status/resume/authorize/submit）
//   - 浮窗：创作台 → 发布（B站/抖音），统一走 /api/qqbot-settings/publish-center
// 新的受支持路径：dshqqbot/.qqbot-extensions/lib/publish-douyin.mjs（明确绑定的创作者页面）
//                  dshqqbot/.qqbot-extensions/lib/publish-bilibili.mjs（授权后单次提交+V2 回读）
const out = {
  ok: false,
  code: 'deprecated_legacy_entry',
  published: false,
  needsManualPublish: false,
  error: '旧版一次性抖音上传脚本已退役：不再固定端口/选第一个标签页/伪造提交结果。请用 publish_center 工具或浮窗发布卡，按明确绑定的创作者页面准备与查询草稿。',
}
console.log(JSON.stringify(out))
process.exitCode = 2
