// v39/v40 版本状态模型：把「运行中 / 当前安装目标 / 模块磁盘 / 远端最新」分开记录，
// 并保留各组件（设置服务/核心/客户端/评论 hook）的证据与不确定性，避免假升级与误报重启。
// 纯函数，无 IO；settings-host 与离线回归共用。
export function buildVersionInfo(input = {}) {
  const s = (v) => String(v == null ? '' : v).trim();
  const running = s(input.running);
  const disk = s(input.disk);
  // v40：明确知道安装目标缺失时不得拿磁盘/来源目录冒充安装版本
  const installExists = input.installExists === false ? false : true;
  const installedRaw = s(input.installed);
  const installed = installExists ? installedRaw : '';
  const runningBuild = s(input.runningBuild);
  const installedBuild = s(input.installedBuild);
  const remoteLatest = s(input.remoteLatest);
  const loadedAtMs = Number(input.loadedAtMs || 0);
  const generation = Number(input.generation || 0);
  const target = installed; // 只认安装目标；不再用 disk 充当安装目标
  const bothKnown = !!(running && target);
  const sameVersion = bothKnown && running === target;
  // 同版本内容变化：只在双方都有内容构建标识且确实不同时判定（未知不等于需重启）
  const contentChanged = !!(sameVersion && runningBuild && installedBuild && runningBuild !== installedBuild);
  const buildUnknown = !!(sameVersion && (!runningBuild || !installedBuild));
  const mode = s(input.updateMode) || 'auto';
  const developer = mode === 'developer' || (mode === 'auto' && input.sourceCheckout === true);
  const needRestart = !!(bothKnown && (running !== target || (contentChanged && !developer)));
  const runningUnknown = !running;
  const installedUnknown = !target;
  let summary = 'unknown';
  if (!running && !target) summary = 'unknown';
  else if (!running) summary = 'running-unknown';
  else if (!target) summary = 'installed-unknown';
  else if (sameVersion && !contentChanged) summary = 'running-current';
  else if (contentChanged) summary = 'content-changed';
  else summary = 'restart-needed';
  const banner = !needRestart ? ''
    : contentChanged && running === target
      ? ('已安装 v' + target + ' 内容已更新，仍运行 v' + running + '，需重启')
      : ('已安装 v' + target + '，运行 v' + running + '，需重启');
  const ev = input.evidence && typeof input.evidence === 'object' ? input.evidence : {};
  const comp = input.components && typeof input.components === 'object' ? input.components : {};
  const core = comp.core || {};
  const hook = comp.commentHook || {};
  const client = comp.client || {};
  const uncertain = [];
  if (target && installedBuild && runningBuild && !sameVersion) uncertain.push('version-mismatch');
  if (installedUnknown) uncertain.push('install-target');
  if (buildUnknown) uncertain.push('build-id');
  if (ev.core && ev.core.matches === false) uncertain.push('core');
  if (ev.commentHook && ev.commentHook.matches === false) uncertain.push('commentHook');
  if (ev.core && ev.core.evidence === 'unknown') uncertain.push('core-unknown');
  if (ev.commentHook && ev.commentHook.evidence === 'unknown') uncertain.push('commentHook-unknown');
  if (ev.client && ev.client.verified === false) uncertain.push('client');
  return {
    ok: true, developer,
    // 兼容旧字段：version 表示安装目标版本（缺失时为空，旧客户端会回落到 running/installed）
    version: target,
    disk,
    installed,
    installExists,
    running,
    remote: {
      latest: remoteLatest,
      ok: input.remoteOk === true,
      error: s(input.remoteError),
    },
    loadedAt: s(input.loadedAt) || (loadedAtMs ? new Date(loadedAtMs).toISOString() : ''),
    loadedAtMs,
    generation,
    buildId: installedBuild || runningBuild || '',
    runningBuildId: runningBuild,
    installedBuildId: installedBuild,
    contentChanged,
    buildUnknown,
    inSync: !!(sameVersion && !contentChanged && runningBuild && installedBuild && runningBuild === installedBuild),
    needRestart,
    runningUnknown,
    installedUnknown,
    summary,
    displayVersion: running || target || '',
    banner,
    degraded: uncertain.length > 0,
    degradedNote: uncertain.length ? ('部分组件证据待确认：' + uncertain.join('/')) : '',
    uncertain,
    evidence: {
      settingsHost: ev.settingsHost || { evidence: runningBuild ? 'loaded-content' : 'unknown', matches: null },
      core: ev.core || { evidence: 'unknown', matches: null },
      client: ev.client || { evidence: 'disk-manifest-only', verified: false },
      commentHook: ev.commentHook || { evidence: 'unknown', matches: null },
    },
    // 兼容旧结构字段（v39 客户端/测试仍读取）
    components: {
      settingsHost: { running, buildId: runningBuild, loadedAt: s(input.loadedAt), generation },
      installTarget: {
        version: target,
        buildId: installedBuild,
        source: s(input.installSource) || 'unknown',
        evidence: installedUnknown ? 'missing' : (installedBuild ? 'manifest-or-content' : 'unknown'),
      },
      botCore: { version: core.version || '', status: core.status || (ev.core && ev.core.evidence ? 'verified' : 'not-verified'), ...core },
      extensions: { version: hook.version || '', status: hook.status || (ev.commentHook && ev.commentHook.evidence ? 'verified' : 'not-verified'), ...hook },
      client: { version: client.version || '', status: client.status || 'dynamic', ...client },
    },
  };
}
