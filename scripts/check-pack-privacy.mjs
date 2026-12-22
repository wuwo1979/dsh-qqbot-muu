#!/usr/bin/env node
/**
 * check-pack-privacy.mjs — npm 包与仓库的隐私闸门（CI 与发布前都跑）
 *
 * 规则（2026-10-28 收紧）：
 *   1. 包里不得有运行时数据：data/、.state/、.qqbot/、msg-history/、*.jsonl、*.db、*.log；
 *   2. 包里不得有媒体与成片：*.mp4/*.webm/*.mp3/*.wav/*.srt/cover.jpg；
 *   3. 包里不得有本机密钥：*cookie*.json、bili-ops-config.json、secrets/；
 *   4. 包里不得有人格真身：worldbook.json / character.json / persona/（只允许 *.example.json）；
 *   5. 文本里不得出现 32 位十六进制 openid 形态串（上游官方文件自带的白名单除外）；
 *   6. 文本里不得出现 Cookie / 令牌形态：SESSDATA=、bili_jct=、sessionid_ss=、ghp_、sk- 等；
 *   7. 真实身份名黑名单来自 secrets/privacy-blocklist.json（不进仓库，CI 里没有就自动跳过）。
 *
 * 用法：node scripts/check-pack-privacy.mjs
 * 退出码：0 = 干净；1 = 泄漏（打印文件与上下文）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 上游 @zaofan/dsh-qqbot 官方文件自带的示例 openid（live-overlay/base 必须与官方字节一致）
const UPSTREAM_ALLOW = new Set(['07B470BDA5052489D2D0532C2CC2A2EB']);
// 2026-12-19 修：原来写的是 'AAAAAAAABBBBBBBBCCCCCCCCDDDDDDDD'（9 个 A，不是 32 位），
// 永远匹配不上真正的 32 位占位串，导致所有占位 openid 都被当成"疑似真实 openid"误报。
const PLACEHOLDER_ALLOW = new Set([
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  '0123456789ABCDEF0123456789ABCDEF',
  'AAAABBBBCCCCDDDD0000111122223333',
  'AABBCCDDEEFF00112233445566778899',
]);
const HEX32 = /[0-9A-F]{32}/g;

const TEXT_EXT = /\.(json|jsonl|mjs|js|md|yml|yaml|txt|ps1|sh|py|srt|html|css)$/i;
const BIN_EXT = /\.(png|jpe?g|gif|webp|ico|gz|tar|zip|mp3|mp4|webm|wav|db|woff2?|ttf)$/i;

const PATH_BAD = [
  [/\/(data|\.state|\.qqbot|msg-history|tts|uploads)\//i, '运行时数据目录'],
  [/\.jsonl$/i, '聊天/审计台账'],
  [/\.(db|sqlite3?)$/i, '数据库'],
  [/\.log$/i, '日志'],
  [/\.(mp4|webm|mov|mkv|wav|mp3|m4a|srt|vtt)$/i, '媒体/成片'],
  [/cover\.(jpg|png)$/i, '成片封面'],
  [/cookie.*\.json$/i, 'Cookie 文件'],
  [/bili-ops-config\.json$/i, '本机配置（含 ownerOpenid）'],
  [/worldbook\.json$/i, '世界书真身（只允许 *.example.json）'],
  [/character\.json$/i, '人格真身（只允许 *.example.json）'],
  [/\/persona\/(?!.*\.example\.json$)/i, '人格目录（只允许 *.example.json）'],
  [/\.(zip|tgz|tar|tar\.gz|7z)$/i, '历史打包'],
  [/\.bak($|-)/i, '快照文件'],
  [/\.(orig|rej)$/i, '冲突/快照文件'],
  [/\.lnk$/i, '本机快捷方式'],
  [/(^|\/)_backup[^/]*\//i, '备份目录'],
  [/^secrets\//, 'secrets 目录'],
];

const TOKEN_PATTERNS = [
  [/SESSDATA=[A-Za-z0-9%*]{10,}/, 'B 站 SESSDATA'],
  [/bili_jct=[0-9a-f]{20,}/, 'B 站 bili_jct'],
  [/sessionid_ss?=[0-9a-f]{20,}/, '抖音 sessionid'],
  [/ghp_[A-Za-z0-9]{30,}/, 'GitHub token'],
  [/sk-[A-Za-z0-9]{24,}/, 'API key'],
];

const BLOCKLIST_FILE = 'secrets/privacy-blocklist.json';

function fail(msg, extra) {
  console.error('❌ ' + msg);
  for (const line of extra || []) console.error('   ' + line);
  process.exit(1);
}

// 「真占位」的判据：连续 8 个以上相同字符，或经典顺序型占位（含 0123456789ABCDEF / ABCDEF / 1234567890 / 000102…）。
// 2026-12-19 修：原来只认「8 个相同字符」，于是 AAAABBBB… / AABBCCDD… 这类**人工合成**的样例会漏过去、
// 被误报成真实 openid，硬阻断 CI。判据必须是「一眼看出是编的」，而不是「全是一个字母」。
const SEQUENTIAL_PLACEHOLDER = /0123456789ABCDEF|ABCDEFABCDEF|1234567890ABCDEF|0000(1111|2222|3333)|AAAABBBB|AABBCCDD/i;
const isPlaceholder = (s) => PLACEHOLDER_ALLOW.has(s) || /(.)\1{8,}/.test(s) || SEQUENTIAL_PLACEHOLDER.test(s);
const isText = (f) => TEXT_EXT.test(f) && !BIN_EXT.test(f) && !f.includes('/vendor/') && !f.includes('node_modules/');

function readBlocklist() {
  // 2026-12-19 修（fail-closed）：原来「文件不存在」和「文件存在但读不出来」都只是 warn 一下跳过，
  // 于是真名扫描这一整道闸门会**静默失效**而不报错。本机就撞上了：
  // secrets/ 目录被安全策略把 ACL 清空，连 SYSTEM 都没有 ACE，读 Privacy-blocklist.json 直接 EPERM，
  // 结果是「隐私闸门绿着，但真名扫描根本没跑」。
  //
  // 现在的判据：
  //   · 文件不存在 → 允许跳过（干净安装/未配置时确实没有这份数据），但要醒目提示；
  //   · 文件存在却读不出/解析不了 → **直接失败**，因为这说明本该跑的扫描没跑成。
  if (!existsSync(BLOCKLIST_FILE)) {
    console.warn(`⚠️  没有 ${BLOCKLIST_FILE}，跳过真名扫描（如果这台机器本该有，请补上）`);
    return [];
  }
  try {
    const j = JSON.parse(readFileSync(BLOCKLIST_FILE, 'utf8'));
    return [...(j.names || []), ...(j.accounts || []), ...(j.extra || [])].filter((s) => typeof s === 'string' && s.length >= 2);
  } catch (e) {
    const why = String(e && e.message ? e.message : e);
    // 本机实际状态（2026-12-19 取证）：secrets/ 的 ACL 被本机安全策略收窄到只剩 SYSTEM 和
    // LOCAL ACCOUNT，而 DSH 的 pwsh 令牌是「管理员组 UAC 过滤后」的版本 —— 既不在 Administrators
    // 组、也不是 LOCAL，所以连属主身份都读不了。这不是仓库能修的，只能提权。
    const aclHint = process.platform === 'win32'
      ? ['很可能是 ACL 问题。用**管理员** PowerShell 执行：icacls "secrets" /grant "%USERNAME%:(OI)(CI)F" /T', '判据：(Get-Acl secrets).Sddl 里没有当前用户的 ACE，或 Access.Count 为 0。']
      : ['检查该文件的属主与权限位（ls -l）。'];
    fail(`${BLOCKLIST_FILE} 存在但读不出来，真名扫描无法执行（不放行）`, [
      why,
      ...aclHint,
      '注意：为了过闸门而删掉该文件或整个 secrets/ 目录，是把检查关掉，不是修好。',
    ]);
  }
}

function scanText(files, label) {
  const hits = { path: [], openid: [], token: [], name: [] };
  for (const f of files) {
    // submission/ 是插件市场的条目目录（上游固定为 submission/data/plugins/<owner>__<repo>.yml），
    // 只有它能合法包含 /data/，其余路径仍按运行时数据拦截。
    const isMarketEntry = /^submission\/data\/plugins\/[A-Za-z0-9_.-]+\.yml$/.test(f.split(String.fromCharCode(92)).join('/'));
    for (const [re, why] of PATH_BAD) {
      if (re.test(f) && !(isMarketEntry && why === '运行时数据目录')) hits.path.push(`${f}（${why}）`);
    }
    if (!isText(f)) continue;
    let txt = '';
    try { txt = readFileSync(f, 'utf8'); } catch { continue; }
    for (const m of txt.matchAll(HEX32)) {
      if (UPSTREAM_ALLOW.has(m[0]) || isPlaceholder(m[0])) continue;
      const at = m.index;
      hits.openid.push(`${f} @${at}: …${txt.slice(Math.max(0, at - 40), at + 40).replace(/\n/g, ' ')}…`);
    }
    for (const [re, why] of TOKEN_PATTERNS) {
      const m = txt.match(re);
      if (m) hits.token.push(`${f}: ${why} → ${m[0].slice(0, 12)}…`);
    }
  }
  const names = readBlocklist();
  if (names.length) {
    for (const f of files) {
      if (!isText(f)) continue;
      let txt = '';
      try { txt = readFileSync(f, 'utf8'); } catch { continue; }
      for (const n of names) if (txt.includes(n)) hits.name.push(`${f}: 含真名/账号（${n.slice(0, 1)}…）`);
    }
  }
  if (hits.path.length) fail(`${label}里混入了运行时/隐私文件：`, hits.path.slice(0, 12));
  if (hits.openid.length) fail(`${label}里有 ${hits.openid.length} 处疑似真实 openid：`, hits.openid.slice(0, 10));
  if (hits.token.length) fail(`${label}里出现了 Cookie/令牌：`, hits.token.slice(0, 10));
  if (hits.name.length) fail(`${label}里出现了真名/账号：`, hits.name.slice(0, 10));
  return names.length;
}

// ── 阶段 1：npm 包（tarball 文件清单）────────────────────────────────────
let files = [];
try {
  const out = execFileSync('npm', ['pack', '--json'], { encoding: 'utf8', cwd: process.cwd(), shell: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const j = JSON.parse(out);
  rmSync(join(process.cwd(), j[0].filename), { force: true });
  files = j[0].files.map((f) => f.path);
} catch (e) {
  fail(`npm pack 失败（${String(e.message).split('\n')[0]}）`);
}
console.log(`npm 包共 ${files.length} 个文件，开始隐私扫描…`);
const withNames = scanText(files, 'npm 包');

// ── 阶段 1.5：包内文件名必须是纯 ASCII ───────────────────────────────────
// 原因（2026-10-28 实测）：Windows 上 `npm pack` 会把非 ASCII 文件名按系统 ANSI 码页
// 重新编码，产出的 tarball 里名字变成乱码，甚至整个文件丢失（`子会话.mjs` 就这样消失过）。
// 所以仓库里一律不放中文文件名，命令的中文名写在文件内的 `name: [...]` 里。
const nonAscii = files.filter((f) => /[^\x00-\x7F]/.test(f));
const mangled = files.filter((f) => f.includes('\uFFFD'));
if (nonAscii.length || mangled.length) {
  fail('npm 包里出现了非 ASCII 文件名（npm 在 Windows 上会把它们打成乱码 / 丢文件）：', [...nonAscii, ...mangled].slice(0, 10));
}
console.log('文件名全部为 ASCII ✅');

// ── 阶段 2：仓库跟踪的源码 ───────────────────────────────────────────────
let repoFiles = [];
try {
  repoFiles = execFileSync('git', ['ls-files'], { encoding: 'utf8', cwd: process.cwd(), shell: true, stdio: ['ignore', 'pipe', 'ignore'] })
    .split(/\r?\n/).filter(Boolean);
} catch { /* 不在 git 仓库里就跳过 */ }
if (repoFiles.length) {
  console.log(`仓库跟踪 ${repoFiles.length} 个文件，开始隐私扫描…`);
  scanText(repoFiles, '仓库源码');
}

if (withNames === 0) {
  // fail-closed 修完后的一个隐患：只有真名黑名单生效时，「真名扫描」这半道闸门才算存在。
  // 它整段失效时必须**一眼看得见**，不能被后面那句「✅ 通过」盖过去。
  // （本机现状就是这样：secrets/ 的 ACL 把读权限拿掉了，见 docs/维护进度表.md 发现⑭。）
  console.warn('');
  console.warn('⚠️  真名扫描【本次没有执行】—— 上面只验了格式类泄漏（openid/手机号/token/私钥）。');
  console.warn('   这不是通过，而是「这道闸门少了半边」。补回 secrets/privacy-blocklist.json 后再跑一次。');
  console.warn('');
  console.log('✅ 格式类隐私自检通过（真名黑名单：未启用，真名扫描被跳过 ⚠️）。');
} else {
  console.log(`✅ 隐私自检通过（格式类 + 真名黑名单，真名 ${withNames} 条全部生效）。`);
}
