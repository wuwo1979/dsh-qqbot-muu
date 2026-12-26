#!/usr/bin/env node
// check-script-encoding.mjs -- 守门脚本：scripts/ 下的运维脚本必须是「Windows 能可靠读」的编码。
//
// 为什么要有这个文件
//   cmd.exe 读 .cmd 用的是当前控制台代码页（cp936），Windows Script Host 读 .vbs
//   用的是 ANSI，而 PowerShell 5.1 读不带 BOM 的 .ps1 也按 ANSI —— 只要文件里
//   有一个非 ASCII 字节，紧随其后的行就可能被吞掉或解析失败。
//   12/19 的 logs/sleep.log 里那行 "SKIP weekend: <乱码>"、sleep-reminder.ps1
//   的 6 个 ParserError，都是这么来的。人在编辑器里看不出来，所以让机器盯。
//
// 规则
//   .ps1        带 UTF-8 BOM，或者纯 ASCII。带 BOM 才允许出现中文。
//   .cmd .bat   纯 ASCII（不含 BOM）。
//   .vbs .js    (WSH) 纯 ASCII，并且不许有 BOM —— cscript 会把 BOM 当语法错误。
//   全部        一律 CRLF —— 但这一条由 --fix 归一化，不拦提交。
//               （git 里本来就有 44 个裸 LF 的历史文件，纯换行不改语义，
//               跟「编码错会被 cmd 吞行」不是一回事，不该挡住别人提交。）
//
// 用法
//   node scripts/check-script-encoding.mjs                 扫 scripts/ 全部
//   node scripts/check-script-encoding.mjs --fix           就地把裸 LF 改成 CRLF
//   node scripts/check-script-encoding.mjs --allow-lf      不报告裸 LF
//   node scripts/check-script-encoding.mjs --only a.cmd,b.ps1
//                                                          只查这几个（相对 scripts/），
//                                                          selftest 用来钉白名单
//   node scripts/check-script-encoding.mjs --json          机器可读
//
// 退出码
//   0  全部合规
//   1  有违规（每条打印 文件 : 行号 : 原因）
//   2  参数错误
//
// 本身不写任何文件，纯只读。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = HERE; // 这个文件就住在 scripts/ 里告警区
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// 扩展名 -> 规则。够用就行，别为了「以后可能加个 .psm1」把表写复杂。
const RULES = {
  '.ps1': { asciiOnly: false, requireBomOrAscii: true, banBom: false, label: 'PowerShell' },
  '.psm1': { asciiOnly: false, requireBomOrAscii: true, banBom: false, label: 'PowerShell' },
  '.cmd': { asciiOnly: true, requireBomOrAscii: false, banBom: true, label: 'cmd' },
  '.bat': { asciiOnly: true, requireBomOrAscii: false, banBom: true, label: 'cmd' },
  '.vbs': { asciiOnly: true, requireBomOrAscii: false, banBom: true, label: 'Windows Script Host' },
};
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__']);

function parseArgs(argv) {
  const out = { allowLf: false, only: null, json: false, fix: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--allow-lf') out.allowLf = true;
    else if (a === '--fix') out.fix = true;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--only') {
      const v = argv[++i];
      if (!v) return { error: '--only 后面要跟逗号分隔的文件名' };
      out.only = v.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (a.startsWith('--only=')) {
      out.only = a.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      return { error: `不认识的参数：${a}` };
    }
  }
  return out;
}

function walk(dir, acc) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walk(full, acc);
    } else if (ent.isFile()) {
      if (RULES[path.extname(ent.name).toLowerCase()]) acc.push(full);
    }
  }
  return acc;
}

// 行号：按 LF 数，BOM 不算一行。报告用 1 起始。
function lineOf(buf, offset) {
  let n = 1;
  for (let i = 0; i < offset && i < buf.length; i++) if (buf[i] === 0x0a) n++;
  return n;
}

// 找到第一处非 ASCII（跳过 BOM 那三个字节），返回 offset；没有则 -1。
function firstNonAscii(buf, startAt) {
  for (let i = startAt; i < buf.length; i++) if (buf[i] > 0x7f) return i;
  return -1;
}

// 裸 LF：前一个字节不是 CR。返回所有 offset。
function loneLFs(buf) {
  const hits = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) hits.push(i);
  }
  return hits;
}

function checkFile(full, opts) {
  const rel = path.relative(SCRIPTS_DIR, full).replace(/\\/g, '/');
  const ext = path.extname(full).toLowerCase();
  const rule = RULES[ext];
  const problems = [];
  let buf;
  try {
    buf = fs.readFileSync(full);
  } catch (err) {
    problems.push({ line: 0, reason: `读不了：${err.message}` });
    return { file: rel, problems };
  }

  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const bodyStart = hasBom ? 3 : 0;
  const na = firstNonAscii(buf, bodyStart);

  if (buf.length === 0) {
    problems.push({ line: 1, reason: '空文件（可能是编码换行时截断了）' });
    return { file: rel, problems };
  }

  if (rule.banBom && hasBom) {
    problems.push({
      line: 1,
      reason: `${rule.label} 不接受 UTF-8 BOM（cscript 会把它当语法错误，cmd 会把它当输入的一部分）`,
    });
  }

  if (rule.requireBomOrAscii) {
    // PowerShell 5.1：有 BOM 才不会按 ANSI 解码。
    if (na >= 0 && !hasBom) {
      problems.push({
        line: lineOf(buf, na),
        reason:
          '含非 ASCII 但缺 UTF-8 BOM（PowerShell 5.1 会按 cp936 解码，紧随其后的行可能直接解析失败）',
      });
    }
  }

  if (rule.asciiOnly && na >= 0) {
    problems.push({
      line: lineOf(buf, na),
      reason: `${rule.label} 文件必须纯 ASCII（非 ASCII 字节会让 cmd/wscript 吞掉后面的行）`,
    });
  }

  // 裸 LF 只报成提示，不进 problems：编码错了 cmd/PS 会真的跑错，
  // 换行风格不合只影响 diff，两件事不该用同一个退出码。
  const lfs = opts.allowLf ? [] : loneLFs(buf);
  const lfNote = lfs.length
    ? `裸 LF 换行 ${lfs.length} 处（首个第 ${lineOf(buf, lfs[0])} 行）—— 跑 --fix 归一化`
    : null;

  return { file: rel, problems, lfNote, lfCount: lfs.length };
}

// --fix：只把裸 LF 补成 CRLF。BOM 与非 ASCII 字节一个都不动，所以不会
// 把「本来就能跑」的文件改坏（这一点在 selftest 里有回读断言）。
function fixLoneLfs(full) {
  const buf = fs.readFileSync(full);
  if (loneLFs(buf).length === 0) return 0;
  const out = Buffer.allocUnsafe(buf.length + 8);
  let n = 0;
  let fixed = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) {
      out[n++] = 0x0d;
      fixed++;
    }
    out[n++] = buf[i];
  }
  fs.writeFileSync(full, out.subarray(0, n));
  return fixed;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(`参数错误：${opts.error}`);
    return 2;
  }
  if (opts.help) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 30).join('\n'));
    return 0;
  }

  let files;
  if (opts.only) {
    files = [];
    const missing = [];
    for (const rel of opts.only) {
      const full = path.isAbsolute(rel) ? rel : path.join(SCRIPTS_DIR, rel);
      if (!fs.existsSync(full)) missing.push(rel);
      else files.push(full);
    }
    if (missing.length) {
      // 点了名却不存在 —— 当违规处理，避免 selftest 里拼错文件名还静默通过。
      const report = missing.map((m) => ({ file: m, problems: [{ line: 0, reason: '--only 指定的文件不存在' }] }));
      if (opts.json) console.log(JSON.stringify({ ok: false, results: report }, null, 2));
      else for (const r of report) for (const p of r.problems) console.log(`${r.file} : ${p.reason}`);
      return 1;
    }
  } else {
    files = walk(SCRIPTS_DIR, []).sort();
  }

  let fixedTotal = 0;
  if (opts.fix) {
    for (const f of files) fixedTotal += fixLoneLfs(f);
    if (!opts.json) console.log(`FIX_CRLF 补了 ${fixedTotal} 处裸 LF`);
  }

  const results = files.map((f) => checkFile(f, opts));
  const bad = results.filter((r) => r.problems.length);
  const scannedSuffixes = Object.keys(RULES).join(' ');

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ok: bad.length === 0,
          scanned: results.length,
          fixedLoneLf: fixedTotal,
          results: results.filter((r) => r.problems.length || r.lfCount),
        },
        null,
        2,
      ),
    );
  } else {
    for (const r of bad) {
      for (const p of r.problems) {
        console.log(`${r.file} : ${p.line > 0 ? `第 ${p.line} 行 : ` : ''}${p.reason}`);
      }
    }
    const lfFiles = results.filter((r) => r.lfCount);
    if (lfFiles.length && !opts.allowLf) {
      const lfTotal = lfFiles.reduce((n, r) => n + r.lfCount, 0);
      console.log(`提示：${lfFiles.length} 个文件仍用裸 LF（共 ${lfTotal} 处）—— 不影响运行，--fix 可归一化`);
    }
    const total = bad.reduce((n, r) => n + r.problems.length, 0);
    if (bad.length === 0) {
      console.log(`ENCODING_OK 扫描 ${results.length} 个文件（${scannedSuffixes}），无违规`);
    } else {
      console.log(`ENCODING_FAIL ${bad.length} 个文件 / ${total} 处问题（共扫描 ${results.length} 个）`);
    }
  }
  return bad.length ? 1 : 0;
}

process.exitCode = main();
