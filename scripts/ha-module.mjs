// Shared inventory for local deployment. Never recurse through the workspace.
export const desktopFiles=[
  'dist/features/extension-store.js','dist/gateway/debounce.js','dist/transport/events.js',
  'dist/features/ha-authority.js','dist/features/ha-command.js','dist/features/ha-arbiter-grant.js','dist/features/ha-handback.js',
  'dist/features/ha-inbox.js','dist/features/ha-camera.js','dist/features/ha-recovery.js',
  'dshqqbot/.qqbot-extensions/lib/channel-store.mjs','dshqqbot/.qqbot-extensions/lib/channel-directory.mjs','dshqqbot/.qqbot-extensions/lib/person-link.mjs',
  'dist/api/group-admin.js','dist/api/group-admin.d.ts','dist/features/broadcast.js',
  'dshqqbot/.qqbot-extensions/lib/ha-outbound.mjs','dshqqbot/.qqbot-extensions/lib/douyin-ledger.mjs',
  'dshqqbot/.qqbot-extensions/lib/platforms/douyin.mjs','dshqqbot/.qqbot-extensions/lib/comment-watch.mjs',
  'dist/features/intent-delivery.js','dist/features/resource-budget.js','dist/features/queued-followup.js','dist/session/session-manager.js',
  'dist/features/self-guard.js','dist/features/guard-worker.js',
  'scripts/dsh-instance-guard.mjs','voice-convert.mjs',
  'dist/gateway/middleware-setup.js','dist/gateway/bootstrap.js','dist/index.js',
  'client/qqbot-settings.js','settings-host.js',
  // 2026-12-29：表情包/识图低 Token 链路（内容哈希共享缓存/后台唯一队列/人工锁/逐张状态/预检复用）
  'dist/features/sticker-store.js','dist/features/sticker-tagger.js','dist/features/sticker-tag-queue.js',
  'dist/middleware/sticker-capture.js','dist/transport/inbound.js','dist/transport/outbound.js','dist/channel-tools.js',
  'dshqqbot/.qqbot-extensions/lib/vision.mjs','dshqqbot/.qqbot-extensions/inbound/00-vision.mjs',
  'dshqqbot/.qqbot-extensions/inbound/ac-image-see.mjs','dshqqbot/.qqbot-extensions/tools/sticker_tag.mjs',
  'dist/features/outbound-review.js','dshqqbot/.qqbot-extensions/lib/final-copy.mjs'
]
export const phoneFiles=[
  'scripts/ha-module.mjs',
  'scripts/ha-assist-client.mjs','scripts/x21a-console.sh','scripts/x21a-phone-keeper.sh','scripts/x21a-install-local.sh',
  'scripts/x21a-history.mjs','scripts/x21a-live.mjs',
  'dist/features/pair-recovery.js','dist/features/dsh-pair.js','dist/features/ha-authority.js',
  'dist/features/ha-command.js','dist/features/ha-handback.js','dist/features/ha-arbiter-grant.js','dist/features/ha-inbox.js',
  'scripts/dsh-duplex-core.mjs','scripts/dsh-business-merge.mjs','scripts/x21a-sync.mjs',
  'scripts/x21a-standby.mjs','scripts/x21a-receipts.mjs','scripts/x21a-service.mjs',
  'scripts/ha-arbiter.mjs','scripts/ha-arbiter-client.mjs'
]
export const phoneExtensionFiles=[
  'dshqqbot/.qqbot-extensions/lib/atomic-write.mjs',
  'dshqqbot/.qqbot-extensions/lib/channel-directory.mjs',
  'dshqqbot/.qqbot-extensions/lib/channel-store.mjs',
  'dshqqbot/.qqbot-extensions/lib/chatlog-db.mjs',
  'dshqqbot/.qqbot-extensions/lib/context-budget.mjs',
  'dshqqbot/.qqbot-extensions/lib/embedder.mjs',
  'dshqqbot/.qqbot-extensions/lib/final-copy.mjs',
  'dshqqbot/.qqbot-extensions/lib/group-tiers.mjs',
  'dshqqbot/.qqbot-extensions/lib/ha-outbound.mjs',
  'dshqqbot/.qqbot-extensions/lib/local-exec.mjs',
  'dshqqbot/.qqbot-extensions/lib/local-llm.mjs',
  'dshqqbot/.qqbot-extensions/lib/memory-core.mjs',
  'dshqqbot/.qqbot-extensions/lib/memory-db.mjs',
  'dshqqbot/.qqbot-extensions/lib/memory-hippo.mjs',
  'dshqqbot/.qqbot-extensions/lib/memory-panel-core.mjs',
  'dshqqbot/.qqbot-extensions/lib/memory-trace.mjs',
  'dshqqbot/.qqbot-extensions/lib/memory.mjs',
  'dshqqbot/.qqbot-extensions/lib/model-policy.mjs',
  'dshqqbot/.qqbot-extensions/lib/person-link.mjs',
  'dshqqbot/.qqbot-extensions/lib/personal-ids.mjs',
  'dshqqbot/.qqbot-extensions/lib/plugin-dir.mjs',
  'dshqqbot/.qqbot-extensions/lib/relationship-review.mjs',
  'dshqqbot/.qqbot-extensions/lib/repo-root.mjs',
  'dshqqbot/.qqbot-extensions/lib/retry.mjs',
  'dshqqbot/.qqbot-extensions/lib/safe-fs.mjs',
  'dshqqbot/.qqbot-extensions/lib/sensitive.mjs',
  'dshqqbot/.qqbot-extensions/lib/strata-control.mjs',
  'dshqqbot/.qqbot-extensions/lib/vision.mjs',
  'dshqqbot/.qqbot-extensions/outbound/aa-sanitize.mjs'
]
export const wechatDistFiles=[
  'dist/features/catchup.js','dist/features/contextless-store.js','dist/features/contextless-trim.js',
  'dist/features/model-recovery.js','dist/features/msg-history.js','dist/features/rotate-config.js',
  'dist/features/rotate-summarizer.js','dist/features/scenario-detect.js','dist/features/schedule-store.js',
  'dist/features/session-rotate.js','dist/features/work-access.js','dist/features/work-goals.js','dist/features/work-intent.js',
  'dist/gateway/data-root.js','dist/session/workspace-attach.js','dist/shared/diag.js','dist/shared/paths.js','dist/util/abs-path.js'
]
export const wechatBridgeFiles=[
  'scripts/adb-broker-client.mjs',
  'wechat-bridge/config.phone.json','wechat-bridge/constants.mjs','wechat-bridge/event-classify.mjs',
  'wechat-bridge/gh-proxy.mjs','wechat-bridge/log-redact.mjs','wechat-bridge/mention.mjs',
  'wechat-bridge/send-direct.mjs','wechat-bridge/server.mjs','wechat-bridge/taobao.mjs',
  'wechat-bridge/util.mjs','wechat-bridge/validate.mjs','wechat-bridge/wxclient.mjs'
]
export const wechatPluginFiles=[
  'dsh-wechat-muu/index.mjs','dsh-wechat-muu/final-copy.mjs','dsh-wechat-muu/relationship-review.mjs',
  'dsh-wechat-muu/package.json','dsh-wechat-muu/cordis.patch.yml'
]
export const phonePluginFiles=[...new Set([
  ...desktopFiles.filter(f=>f.startsWith('dist/')),'dist/features/outbound-review.js',
  ...wechatDistFiles,...phoneExtensionFiles,...wechatBridgeFiles,...wechatPluginFiles
])]
export const hostTools=['scripts/install-ha-logon.ps1','scripts/ha-nodes.mjs','scripts/dsh-ha.mjs','scripts/dsh-ha-service.mjs',
  'dist/features/ha-recovery.js','scripts/ha-recovery-runtime.mjs','scripts/dsh-ha-assist.mjs',
  'scripts/x21a.mjs','scripts/ha.example.json','scripts/ha-module.mjs',
  'scripts/ha-arbiter.mjs','scripts/ha-arbiter-client.mjs',...phoneFiles]

export function phoneBuildId(read,hash) {
  const entries=[...phoneFiles,...phonePluginFiles.map(f=>'probe/qq/'+f),'probe/dsh/lib/x21a-publish-session.mjs']
  for(const f of entries.sort())hash.update(f).update('\0').update(read(f)).update('\0')
  return hash.digest('hex')
}
