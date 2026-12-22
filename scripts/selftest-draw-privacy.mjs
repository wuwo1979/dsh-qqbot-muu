#!/usr/bin/env node
/**
 * selftest-draw-privacy.mjs — 出图隐私 / 特别关心可见性 纯逻辑自测（2026-12-17）
 *
 * 不连 QQ、不真的出图、不碰真实数据根；只在临时目录里造 group-tiers.json。
 * 覆盖：
 *   1) 关键词/显式 private 判定；普通用户写 public 盖不过隐私关键词；主人可显式公开
 *   2) viewerOf / canSeePrivate：主人 + priorityPeople 才可看私密
 *   3) targetAllowsPrivate：只允许 c2c，群聊与非特别关心的 c2c 都拒绝
 *   4) 私密路径判定：只有 <dataRoot>/.qqbot/private/** 算私密
 *   5) draw 工具 schema 有 privacy 入参；/画 命令已注册
 *   6) 宿主发送咽喉与 actorOpenid 修复在位（静态断言）
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '');
const EXT = join(REPO, 'dshqqbot', '.qqbot-extensions');
const importExt = (rel) => import(pathToFileURL(join(EXT, rel)).href);

const P = await importExt('lib/privacy-media.mjs');

const CARE = 'CARE0000000000000000000000000001';
const GROUP = 'GROUP000000000000000000000000001';
const OWNER = 'OWNER000000000000000000000000001';
const STRANGER = 'STRANGER000000000000000000000001';
const root = mkdtempSync(join(tmpdir(), 'qqbot-privacy-'));
try {
  mkdirSync(join(root, '.qqbot-extensions', 'data'), { recursive: true });
  writeFileSync(join(root, '.qqbot-extensions', 'data', 'group-tiers.json'), JSON.stringify({
    defaultTier: 'normal',
    priority: [GROUP],
    priorityPeople: [CARE],
    normal: [],
    profileInNormal: false,
    digestNormal: false,
  }), 'utf8');

  const cfg = { privacy: { enabled: true } };
  const care = P.viewerOf({ caps: { user: { openid: CARE, isOwner: false }, owners: [OWNER], peer: { scope: 'group', peerId: GROUP } } }, root);
  const owner = P.viewerOf({ caps: { user: { openid: OWNER, isOwner: true }, owners: [OWNER], peer: { scope: 'group', peerId: GROUP } } }, root);
  const stranger = P.viewerOf({ caps: { user: { openid: STRANGER, isOwner: false }, owners: [OWNER], peer: { scope: 'group', peerId: GROUP } } }, root);
  const local = P.viewerOf({}, root);

  // 1) 可见性判定
  assert.equal(P.decideVisibility({ argsPrivacy: 'auto', prompt: '一只在云上睡觉的猫', cfg, viewer: stranger }).private, false);
  assert.equal(P.decideVisibility({ argsPrivacy: 'auto', prompt: '画一张我家的自拍', cfg, viewer: stranger }).private, true);
  assert.equal(P.decideVisibility({ argsPrivacy: 'private', prompt: '一只猫', cfg, viewer: care }).private, true);
  assert.equal(P.decideVisibility({ argsPrivacy: 'public', prompt: '画一张我家的自拍', cfg, viewer: stranger }).private, true, '普通用户写 public 不能盖过隐私关键词');
  // 2026-12-19（与 privacy-media.mjs 重排后的策略对齐）：
  // 名单给的是「能看私密图」的资格，不是「能把私密图公开」。
  // 主人显式 public + 真隐私词（自拍）默认仍私密；只有 allowTrustedPublicSensitive=true 才放行。
  assert.equal(P.decideVisibility({ argsPrivacy: 'public', prompt: '画一张我家的自拍', cfg, viewer: owner }).private, true, '主人显式公开也盖不过真隐私词（默认策略）');
  assert.equal(P.decideVisibility({ argsPrivacy: 'public', prompt: '一只猫', cfg, viewer: owner }).private, false, '主人显式公开（无隐私词）放行');
  assert.equal(P.decideVisibility({
    argsPrivacy: 'public', prompt: '画一张我家的自拍',
    cfg: { privacy: { allowTrustedPublicSensitive: true } }, viewer: owner,
  }).private, false, '显式打开 allowTrustedPublicSensitive 后主人可公开隐私图');
  assert.equal(P.decideVisibility({ argsPrivacy: 'auto', prompt: '一只猫', cfg: { privacy: { defaultVisibility: 'private' } }, viewer: care }).private, true);
  assert.equal(P.decideVisibility({ argsPrivacy: 'auto', prompt: '自拍', cfg: { privacy: { enabled: false } }, viewer: care }).private, false);

  // 2) 查看资格
  assert.equal(P.canSeePrivate(owner), true);
  assert.equal(P.canSeePrivate(care), true, '特别关心的人可看');
  assert.equal(P.canSeePrivate(stranger), false, '普通群友不可看');
  assert.equal(local.known, false, '无身份的本地会话不冒充群友');

  // 3) 私密发送目标
  assert.equal(P.targetAllowsPrivate(root, { scope: 'c2c', targetId: CARE }, [OWNER]), true);
  assert.equal(P.targetAllowsPrivate(root, { scope: 'c2c', targetId: OWNER }, [OWNER]), true);
  assert.equal(P.targetAllowsPrivate(root, { scope: 'c2c', targetId: STRANGER }, [OWNER]), false);
  assert.equal(P.targetAllowsPrivate(root, { scope: 'group', targetId: GROUP }, [OWNER]), false, '群聊永远不能收私密图');

  // 4) 私密路径
  assert.equal(P.isPrivateMediaPath(root, join(root, '.qqbot', 'private', 'draw', '2026-12', 'a.png')), true);
  assert.equal(P.isPrivateMediaPath(root, join(root, 'out', 'image', 'a.png')), false);
  assert.equal(P.isPrivateMediaPath(root, join(root, '.qqbot', 'private-other', 'a.png')), false);

  // 5) 工具/命令形状
  const drawTool = await importExt('tools/draw.mjs');
  const toolDef = drawTool.default || drawTool;
  assert.ok(toolDef.inputSchema && toolDef.inputSchema.privacy, 'draw 工具有 privacy 入参');
  assert.ok(toolDef.inputSchema.privacy.enum.includes('private'));
  const cmd = await importExt('commands/draw.mjs');
  const names = (Array.isArray(cmd.default.name) ? cmd.default.name : [cmd.default.name]).map(String);
  assert.ok(names.includes('画') && names.includes('draw'), '/画 命令已注册');
  const sb = await importExt('tools/storyboard.mjs');
  const sbDef = sb.default || sb;
  assert.ok(sbDef.inputSchema && sbDef.inputSchema.privacy, 'storyboard 工具同样有 privacy 入参');

  // 6) 宿主咽喉静态断言
  const bs = readFileSync(join(REPO, 'dist', 'gateway', 'bootstrap.js'), 'utf8');
  assert.ok(bs.includes('assertPrivateMediaTarget'), 'sendMedia 有私密媒体闸门');
  assert.ok(bs.includes("readCareLists(dr)"), '闸门读特别关心名单');
  const ct = readFileSync(join(REPO, 'dist', 'channel-tools.js'), 'utf8');
  assert.ok(ct.includes('actorOpenid: sess?.rec?.senderId'), '全局工具拿到真实请求者 openid');
  const ms = readFileSync(join(REPO, 'dist', 'gateway', 'middleware-setup.js'), 'utf8');
  assert.ok(ms.includes('manager.channelSender ?? ctx.bot'), '命令能力包用插件 sender（caps.image 可用）');

  console.log('PASS draw-privacy: ' + [
    'visibility', 'viewer', 'targets', 'paths', 'tool+cmd', 'host-gates',
  ].join(' / '));
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
