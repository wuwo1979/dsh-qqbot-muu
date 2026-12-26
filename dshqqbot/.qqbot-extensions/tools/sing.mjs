// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * sing.mjs — 用她自己的嗓子唱一首歌
 *
 * 链路（skills/voice-sing/scripts/sing.py）：
 *   B 站取歌 → demucs 拆人声/伴奏 → RVC 换声（带 faiss index）→ ffmpeg 混音 mp3
 *
 * 两个坑，改之前先读：
 *   1) 本机执行环境**不允许创建管道**（CreatePipe → WinError 5 拒绝访问），
 *      spawn 必须 stdout/stderr 重定向到文件，不能走 pipe。
 *   2) QQ 语音条上限约 5MB / 60s，所以默认只唱 45 秒当语音条发；
 *      要整首就 full=true，改按文件发。
 *
 * 产物固定落在 F:/qqbot/tmp/sing/<slug>/：
 *   cover.mp3   成品
 *   meta.json   台账（原曲链接、音色、音高、时长、大小）
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, openSync, closeSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { repoRoot } from '../lib/repo-root.mjs'

const ROOT = process.env.QQBOT_ROOT || __repoRoot() + "";
// ★ S2 · 2026-12-21：解释器以前写死在 .models/voice-sing-venv。
//   换机器 / 有人把 venv 装在别处，就会"check 通过、一跑就 ModuleNotFoundError"。
//   现在允许 QQBOT_SING_PYTHON 显式指定，默认仍是原来的 venv（行为不变）；
//   check 会把**实际选中的那个**报出来，并且 sing.py 会复用它跑 demo_pipeline（见 sing.py）。
const PY_DEFAULT = join(ROOT, '.models', 'voice-sing-venv', 'Scripts', 'python.exe');
const PY = join(String(process.env.QQBOT_SING_PYTHON || '').trim() || PY_DEFAULT);
const SCRIPT = join(ROOT, 'skills', 'voice-sing', 'scripts', 'sing.py');
const SING_ROOT = join(ROOT, 'tmp', 'sing');
// 混音参数表（S5 要复核它是否真传进 mix.py；这里 check 只确认文件在不在、能不能解析）
const MIX_CFG = join(ROOT, 'config', 'mix-profiles.json');

function slugify(s) {
  return String(s || 'song').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'song';
}

// 每次点歌的独立目录名。抽成函数是为了能被测试直接调用来验证：
// 同一个歌名连点两次必须落到不同目录，否则并发会互相覆盖中间文件。
function taskDirName(song, now = Date.now(), rand = Math.random) {
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const uniq = String(rand()).slice(2, 8) || '0';
  return `${slugify(song)}_${stamp}_${uniq}`;
}

// 超时分档：短试听只要几十秒音频，8 分钟绰绰有余；
// 整首要跑完整条 RVC + 混音链，给 20 分钟。
// ★ 抽成模块级函数是为了能被测试直接调用 —— 原先写死在调用点，
//   想验证"整首给的时间够不够"只能靠读代码，改坏了也没人发现。
const TIMEOUT_SHORT_MS = 8 * 60_000;
const TIMEOUT_FULL_MS = 20 * 60_000;

// "是不是整首"的唯一判据。timeoutFor 和 deliver 必须共用同一套，
// 否则"按整首给 20 分钟超时"和"按语音条发出去"这种自相矛盾的状态会出现。
function isFull(full) {
  return full === true || full === 1 || full === 'true';
}

function timeoutFor(full) {
  return isFull(full) ? TIMEOUT_FULL_MS : TIMEOUT_SHORT_MS;
}

function runScript(args, logPath, timeoutMs) {
  return new Promise((resolve) => {
    const fd = openSync(logPath, 'w');
    let child;
    try {
      child = spawn(PY, [SCRIPT, ...args], {
        cwd: ROOT,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
          OMP_NUM_THREADS: '1',
          MKL_NUM_THREADS: '1',
          HF_HOME: join(ROOT, 'tmp', 'hf-cache'),
          TORCH_HOME: join(ROOT, 'tmp', 'torch-home'),
        },
        stdio: ['ignore', fd, fd], // ★ 不能用 pipe，见文件头注释
      });
    } catch (e) {
      closeSync(fd);
      resolve({ ok: false, code: -1, log: String(e?.message || e) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      try { closeSync(fd); } catch { /* ignore */ }
      resolve({ ok: false, code: -1, log: String(e?.message || e) });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      try { closeSync(fd); } catch { /* ignore */ }
      let log = '';
      try { log = readFileSync(logPath, 'utf8'); } catch { /* ignore */ }
      resolve({ ok: code === 0, code, log });
    });
  });
}

function readMeta(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** QQ 语音条友好：48k 立体声 192kbps 的成品在 QQ 里可能放不出声，
 *  发之前统一转成 24kHz 单声道 48kbps（和 TTS 语音条同规格）。 */
function findFfmpeg() {
  // 2026-12-22（S2）：顺序对齐 Python 侧 common.find_ffmpeg（VOICE_SING_FFMPEG → FFMPEG_BIN →
  //   imageio 自带 → PATH）。以前 Node 先挑 bin/ffmpeg(9.0.2)、Python 用 imageio 的 7.1，
  //  check 验的和真实管线跑的不是同一个。
  const envs = [process.env.VOICE_SING_FFMPEG, process.env.FFMPEG_BIN];
  for (const e of envs) {
    const v = String(e || '').trim();
    if (v && existsSync(v)) return v;
  }
  const cands = [
    join(ROOT, '.venv-draw', 'Lib', 'site-packages', 'imageio_ffmpeg', 'binaries'),
    join(ROOT, 'bin', 'ffmpeg', 'ffmpeg.exe'),
  ];
  for (const c of cands) {
    try {
      if (c.endsWith('.exe') && existsSync(c)) return c;
      if (!c.endsWith('.exe') && existsSync(c)) {
        const hit = readdirSync(c).filter((f) => /^ffmpeg.*\.exe$/i.test(f)).sort().pop();
        if (hit) return join(c, hit);
      }
    } catch { /* ignore */ }
  }
  return 'ffmpeg';
}

function toQqVoice(src, dir) {
  return new Promise((resolve) => {
    const exe = findFfmpeg();
    const out = join(dir, 'cover-qq.mp3');
    if (!exe) return resolve('');
    let child;
    try {
      child = spawn(exe, ['-y', '-hide_banner', '-loglevel', 'error', '-i', src,
        '-ac', '1', '-ar', '24000', '-b:a', '48k', out], { stdio: 'ignore', windowsHide: true });
    } catch { return resolve(''); }
    child.on('error', () => resolve(''));
    child.on('exit', (code) => resolve(code === 0 && existsSync(out) ? out : ''));
  });
}


// ══════════════════════════════════════════════════════════════════════════
// S2 · 三层环境自检（2026-12-21 新写）
//
// 为什么分成三层：以前 action=check 只回答"python.exe 和 sing.py 在不在"，
// 那是最小层都不算。真正会崩的地方在三层里各有一处：
//   最小层：解释器能不能起来、脚本在不在、ffmpeg 能不能用
//   合成层：torch/demucs/librosa 能不能 import、Demucs 权重和 RVC 音色在不在
//   交付层：混音参数表能不能解析、成品目录可不可写、voice 能力在不在
// 缺训练资源 ≠ 缺推理资源：这里只查推理要用的，且**绝不自动下载**。
// ══════════════════════════════════════════════════════════════════════════

const PY_MODULES_MIN = ['torch', 'torchaudio', 'numpy'];
const PY_MODULES_SYNTH = ['demucs', 'librosa', 'soundfile', 'rvc_python'];
const RVC_VOICES = {
  child: ['female1/Female_1.pth', 'female1/Female_1.index'],
  normal: ['sucrose-luomi/sucrose_e100_s5400.pth', 'sucrose-luomi/added_IVF902_Flat_nprobe_1_sucrose_v2.index'],
};

function dirWritable(p) {
  try {
    mkdirSync(p, { recursive: true });
    return true;
  } catch { return false; }
}

/**
 * 跑一段 python 用来探环境。
 *
 * ★ 不能用 runScript：它固定拼 [PY, SCRIPT, ...args]，-c 会被当成 sing.py 的参数。
 *   而且代码里带引号/花括号，走命令行容易被各层 shell 咬 —— 所以写进临时 .py 再执行。
 * 本机不允许建管道（见文件头注释），所以输出一律重定向到文件再读回。
 */
function pyProbe(py, code, tag) {
  return new Promise((resolve) => {
    const dir = join(SING_ROOT, '_check');
    const outFile = join(dir, slugify(tag) + '.log');
    const pyFile = join(dir, slugify(tag) + '.py');
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(pyFile, code, 'utf8');
    } catch (e) {
      return resolve({ text: '', spawnErr: '写探针脚本失败: ' + String(e?.message || e) });
    }
    let fd;
    try { fd = openSync(outFile, 'w'); } catch (e) {
      return resolve({ text: '', spawnErr: '写探针日志失败: ' + String(e?.message || e) });
    }
    let child;
    try {
      child = spawn(py, [pyFile], {
        cwd: ROOT,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
        stdio: ['ignore', fd, fd],
        windowsHide: true,
      });
    } catch (e) {
      try { closeSync(fd); } catch { /* ignore */ }
      return resolve({ text: '', spawnErr: String(e?.message || e) });
    }
    let done = false;
    const finish = (extra) => {
      if (done) return;
      done = true;
      try { closeSync(fd); } catch { /* ignore */ }
      let text = '';
      try { text = readFileSync(outFile, 'utf8'); } catch { text = ''; }
      resolve({ text, ...(extra || {}) });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ timedOut: true });
    }, 120000);
    child.on('error', (e) => { clearTimeout(timer); finish({ spawnErr: String(e?.message || e) }); });
    child.on('exit', (code) => { clearTimeout(timer); finish({ code }); });
  });
}

/**
 * 三层自检。
 * @returns {Promise<object>} 结构化结果；ok 只有在"最小层 + 合成层"都过且交付层无阻塞项时才为 true
 */
async function selfCheck(caps) {
  const out = {
    ok: false,
    layers: {},
    blockers: [],
    warnings: [],
    python: PY,
    pythonIsDefault: PY === PY_DEFAULT,
    script: SCRIPT,
    root: SING_ROOT,
  };

  // ── 第 1 层：最小 ─────────────────────────────────────────────
  const min = {
    pythonExist: existsSync(PY),
    scriptExist: existsSync(SCRIPT),
    ffmpeg: findFfmpeg(),
    ffmpegOK: false,
    pyVersion: '',
    pyModules: null,
    missingMin: [],
  };
  if (min.pythonExist && min.scriptExist) {
    const code = [
      'import importlib.util as u, sys, json',
      'mods=' + JSON.stringify([...PY_MODULES_MIN, ...PY_MODULES_SYNTH]),
      "miss=[m for m in mods if u.find_spec(m) is None]",
      "print('PROBE ' + json.dumps({'v': sys.version.split()[0], 'miss': miss}))",
    ].join('\n');
    const probe = await pyProbe(PY, code, 'min');
    if (probe.spawnErr) min.spawnErr = probe.spawnErr;
    if (probe.timedOut) min.probeTimedOut = true;
    const txt = String(probe.text || '');
    const m = txt.match(/PROBE (\{.*\})/);
    if (m) {
      try {
        const j = JSON.parse(m[1]);
        min.pyVersion = String(j.v || '');
        min.pyModules = Array.isArray(j.miss) ? j.miss : [];
        min.missingMin = min.pyModules.filter((x) => PY_MODULES_MIN.includes(x));
      } catch { /* ignore */ }
    } else {
      // 连探针都跑不出 PROBE：解释器起不来
      min.pythonBroken = true;
      min.probeTail = txt.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ').slice(0, 300);
    }
  }
  if (min.ffmpeg) {
    // ffmpeg -version 退出码 0 才算可用
    min.ffmpegOK = await new Promise((resolve) => {
      let ch;
      try {
        ch = spawn(min.ffmpeg, ['-version'], { stdio: 'ignore', windowsHide: true });
      } catch { return resolve(false); }
      ch.on('error', () => resolve(false));
      ch.on('exit', (c) => resolve(c === 0));
    });
  }
  out.layers.min = min;
  if (!min.pythonExist) out.blockers.push('python 不存在：' + PY);
  else if (min.pythonBroken) out.blockers.push('python 起不来（-c 无输出）：' + PY);
  if (!min.scriptExist) out.blockers.push('sing.py 不存在：' + SCRIPT);
  if (min.missingMin.length) out.blockers.push('缺少基础依赖：' + min.missingMin.join(', '));
  if (!min.ffmpeg) out.blockers.push('找不到 ffmpeg（混音和语音条转码都要它）');
  else if (!min.ffmpegOK) out.blockers.push('ffmpeg 存在但跑不起来：' + min.ffmpeg);

  // ── 第 2 层：合成（拆轨 + 换声）────────────────────────────────
  const synth = {
    missingSynth: (min.pyModules || []).filter((x) => PY_MODULES_SYNTH.includes(x)),
    voices: {},
    voiceOK: true,
    torchHome: process.env.TORCH_HOME || join(ROOT, 'tmp', 'torch-home'),
    demucsCache: join(ROOT, 'tmp', 'torch-home', 'hub', 'checkpoints'),
    demucsCacheExist: false,
  };
  for (const [name, files] of Object.entries(RVC_VOICES)) {
    const abs = files.map((f) => join(ROOT, '.models', 'rvc-voices', f));
    const missing = abs.filter((p) => !existsSync(p));
    synth.voices[name] = { files: abs, missing };
    if (missing.length) synth.voiceOK = false;
  }
  try {
    // 2026-12-22：Demucs 真正要的是 htdemucs 主权重 955717e8-8726e21a.th；
    // 以前"目录里任意 .th/.pt/.bin"就算有，会把 v3 之类的其它权重误判成可用。
    synth.demucsCacheExist = existsSync(join(synth.demucsCache, '955717e8-8726e21a.th'))
      || readdirSync(synth.demucsCache).some((f) => /^955717e8.*\.(th|pt)$/i.test(f));
  } catch { synth.demucsCacheExist = false; }
  out.layers.synth = synth;
  if (synth.missingSynth.length) {
    out.blockers.push('缺少合成依赖：' + synth.missingSynth.join(', ') + '（这些要装进同一个解释器，不能靠换解释器绕过）');
  }
  if (!synth.voiceOK) {
    const bad = Object.entries(synth.voices).filter(([, v]) => v.missing.length).map(([k]) => k);
    out.blockers.push('RVC 音色缺文件：' + bad.join(', '));
  }
  if (!synth.demucsCacheExist) {
    // 缺权重不算致命：第一次跑会自动下（要网络）。这里只提醒，不自动下载。
    out.warnings.push('没看到 Demucs 权重缓存（' + synth.demucsCache + '）：首次拆轨要联网下载');
  }
  if (!process.env.TORCH_HOME) {
    out.warnings.push('TORCH_HOME 未设置，将用默认 ' + synth.torchHome);
  }

  // ── 第 3 层：交付（混音参数 + 目录 + 播放能力）────────────────────
  const deliver = {
    mixConfig: MIX_CFG,
    mixConfigExist: existsSync(MIX_CFG),
    mixProfiles: [],
    hasSinging: false,
    outWritable: dirWritable(SING_ROOT),
    tmpWritable: dirWritable(join(ROOT, 'tmp')),
    ffmpegVoiceEncode: Boolean(min.ffmpegOK),
    // 2026-12-22（S2）：交付层以前只看 ffmpeg，不看宿主有没有发送能力。
    // ★ v6-F3 · 2026-12-23：预检和执行必须用同一份通道判定（fileChannels/voiceChannels）。
    //   以前预检算"media || file 都能交"、执行只找 media —— 只声明 file 的宿主被
    //   先承诺能交、结果 0 次调用。现在两处都从同一对函数来，口径不可能再分叉。
    caps: caps ? {
      media: typeof caps.media === 'function',
      voice: typeof caps.voice === 'function',
      file: typeof caps.file === 'function',
      fileChannels: fileChannels(caps).map((c) => c.name),
      voiceChannels: voiceChannels(caps).map((c) => c.name),
    } : null,
  };
  if (deliver.mixConfigExist) {
    try {
      const raw = readFileSync(MIX_CFG, 'utf8').replace(/^\uFEFF/, '');
      const j = JSON.parse(raw);
      const seg = j.profiles || j;
      deliver.mixProfiles = Object.keys(seg || {});
      deliver.hasSinging = deliver.mixProfiles.includes('singing');
    } catch (e) {
      out.blockers.push('混音参数表解析失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }
  out.layers.deliver = deliver;
  if (!deliver.mixConfigExist) {
    out.warnings.push('没有混音参数表（' + MIX_CFG + '），会回落到旧的写死混音');
  } else if (!deliver.hasSinging) {
    out.warnings.push('混音参数表里没有 singing 段，会回落到旧的写死混音');
  }
  if (!deliver.outWritable) out.blockers.push('成品目录不可写：' + SING_ROOT);
  if (!deliver.tmpWritable) out.blockers.push('临时目录不可写：' + join(ROOT, 'tmp'));
  if (deliver.caps) {
    // ★ v6-F3：这里以前也写 media||file —— 判定本身没错，错在 sendNow 不认 file。
    //   现在两边共用 fileChannels()，这条判定就是「执行时真的会走哪条」的如实转述。
    if (!deliver.caps.fileChannels.length) {
      out.blockers.push('宿主没有 file/media 能力：整首唱好后发不出去（可以 send=false 只生成）');
    }
    if (!deliver.caps.voiceChannels.length) {
      out.warnings.push('宿主没有 voice/media 能力：短试听发不出去');
    }
  }

  out.ok = out.blockers.length === 0;
  out.summary = out.ok
    ? '三层自检通过：可以唱（短试听走语音条，整首走文件）'
    : '有阻塞项，先按 blockers 修：' + out.blockers.join('；');
  return out;
}

/**
 * 「整首按文件发」这条通道有哪些，按宿主真实签名排好序（★ v6-F3 · 2026-12-23）。
 *
 * 宿主（dist/features/ext-capabilities.js）同时给了两个等价入口：
 *   media(kind, src) → sender.sendMedia(target, kind, …)
 *   file(src)        → sender.sendMedia(target, 'file', …)   ← 同一个底层调用
 * 所以「宿主有没有能力发整首」**不能只看 media**：只声明 file 的宿主以前
 * 预检说"能交"（selfCheck 认 media||file）、执行却只找 media → 0 次调用、什么都没发。
 * 这里把预检和执行共用的这一份顺序抽出来，两处再不会各说一套。
 * 优先 media：它是既有兼容通道，语义上能明确带上 kind。
 */
function fileChannels(caps) {
  const out = [];
  if (typeof caps?.media === 'function') out.push({ name: "caps.media('file')", call: () => caps.media('file') });
  if (typeof caps?.file === 'function') out.push({ name: 'caps.file', call: () => caps.file() });
  return out;
}

/** 短试听（语音条）通道排序：voice → media('voice')。 */
function voiceChannels(caps) {
  const out = [];
  if (typeof caps?.voice === 'function') out.push({ name: 'caps.voice', call: () => caps.voice() });
  if (typeof caps?.media === 'function') out.push({ name: "caps.media('voice')", call: () => caps.media('voice') });
  return out;
}

/**
 * 直发：按 kind 选路。
 *
 * ★ S1 · 2026-12-21 修：以前是「先 caps.voice()，收下就算成功」——**完全没看 kind**。
 *   于是 full:true（整首）只要宿主的 caps.voice 肯收，就被当语音条发出去，
 *   用户听到的是被 QQ 截断的前几十秒，而工具还回报"发出去了"。
 *   现在：
 *     kind=file  → 只走文件通道（media('file') → file()）；voice 一律不碰（不给"被截断"的机会）
 *     kind=voice → 先 caps.voice()，不行再退 caps.media('voice', …)
 *   ★ v6-F3 · 2026-12-23：文件通道以前写死只认 media，只声明 file 的宿主直接 0 次调用。
 *     现在走 fileChannels()，和 selfCheck 的判定用同一份顺序。
 *   换路的规矩：**只在能确认上一条没发出去时**才换下一条（sent/uncertain 任何一项都不换），
 *   免得同一首被投两遍。
 *   另外：整首时如果宿主一条文件通道都没有，要**明确失败**并说清楚，
 *   而不是悄悄降级成语音条（降级＝用户以为发了整首，其实只听到开头）。
 */
async function sendNow(caps, path, kind) {
  if (!caps) return { sent: false, uncertain: false, why: '没有 caps' };
  // ★ S1 · 2026-12-21 补：宿主的发送函数返回 `true`/`false`（见 dist/features/ext-capabilities.js
  //   的 send()：成功 return true，抛错 warn 后 return false）。但"**没返回任何东西**"
  //   （undefined/null）是第三种情况 —— 可能是老版本宿主、也可能是 fire-and-forget 实现。
  //   以前一律当失败：上层会以为没发出去然后重发 → **同一条语音/文件发两遍**。
  //   现在把这种"回执未知"单独标出来，交给上层按"不重发、只提示"处理。
  const judge = (r, label) => {
    if (r === true) return { sent: true, uncertain: false, why: label };
    if (r === false) return { sent: false, uncertain: false, why: `${label} 返回 false` };
    return { sent: false, uncertain: true, why: `${label} 没给明确回执（${String(r)}），不重发` };
  };
  // 逐条试通道：只有在**确认没发出去**（sent/uncertain 都为 false）时才换下一条。
  // 任何一次成功或回执未知都立刻收手 —— 换路就等于再发一遍。
  const tries = [];
  const attempt = async (channels) => {
    let last = null;
    for (const ch of channels) {
      let r;
      try {
        r = judge(await ch.call(path), ch.name);
      } catch (e) {
        // 抛错也可能是"已经传上去但回执丢了"，所以同样标不确定 → 不再换路
        r = { sent: false, uncertain: true, why: `${ch.name} 抛错: ${e instanceof Error ? e.message : String(e)}` };
      }
      tries.push(r.why);
      last = r;
      if (r.sent || r.uncertain) return r;
    }
    return last;
  };
  try {
    if (kind === 'file') {
      const channels = fileChannels(caps);
      if (!channels.length) {
        return {
          sent: false,
          uncertain: false,
          why: '整首只能按文件发，但这个宿主没有 file/media 能力（不发语音条，否则会被截断）',
        };
      }
      const r = await attempt(channels);
      // 文件通道都明确失败时，把每条的原因都带上，方便查是哪一层拒的
      return tries.length > 1 ? { ...r, why: tries.join('；') } : r;
    }
    // kind=voice：先 voice，不行再退 media('voice')
    const channels = voiceChannels(caps);
    if (!channels.length) return { sent: false, uncertain: false, why: 'caps 里没有 voice/media' };
    const r = await attempt(channels);
    return tries.length > 1 ? { ...r, why: tries.join('；') } : r;
  } catch (e) {
    return { sent: false, uncertain: true, why: `直发抛错: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * 交付：算 kind → （语音条）转 QQ 兼容格式 → 发送。run() 与离线回归共用这一段。
 * @returns {Promise<{kind:'file'|'voice', sent:boolean, via:string, sendPath:string}>}
 */
async function deliver({ caps, audio, dir, full, seconds, song }) {
  // 整首 > 60 秒走文件；语音条走 voice。
  // full=true 一定是 file（哪怕只唱了 30 秒：用户要的是整首，不是语音条）
  // ★ 用 isFull() 而不是裸 truthy：字符串 "false" 在 JS 里是真值，
  //   一次 45 秒试听要是被当成整首，就会被当成文件而不是语音条发出去。
  const kind = isFull(full) || Number(seconds) > 60 ? 'file' : 'voice';
  let sendPath = audio;
  if (kind === 'voice') {
    const qq = await toQqVoice(audio, dir);
    if (qq) sendPath = qq;
  }
  const direct = await sendNow(caps, sendPath, kind);
  return { kind, sent: direct.sent, uncertain: direct.uncertain === true, via: direct.why, sendPath, song };
}

/**
 * 离线回归专用入口（2026-12-21）。
 * 为什么要有它：整首被当语音条发出去（S1）这件事，只有**交付这一步**能测出来，
 * 而那一步以前埋在 run() 里，run() 又必须真的取歌+换声（要网络+GPU）才能走到。
 * 这个导出只把 deliver() 暴露出去，不改任何生产语义；不参与工具注册。
 */
export const __deliverForTest = deliver;
export const __timeoutForTest = { timeoutFor, TIMEOUT_SHORT_MS, TIMEOUT_FULL_MS, isFull };
export const __taskDirTest = { taskDirName, slugify, SING_ROOT };

export default {
  name: 'sing',
  description:
    '用她自己的嗓子唱一首歌：按歌名在线取歌 → 拆轨 → 换声 → 混音 → 当语音条发出去。'
    + '有人点歌（"唱xx""来一首xx"）就用它。默认只唱 45 秒（语音条限长），full=true 才整首。'
    + 'action=check 只看环境；action=last 看最近唱过什么。',
  inputSchema: {
    action: {
      type: 'string',
      description: 'sing(默认，唱并发出) | check(自检) | last(最近成品)',
    },
    song: { type: 'string', description: 'sing 必填：歌名或关键词，如「茶花开了」' },
    style: { type: 'string', description: '音色：child(默认，童真) | normal' },
    pitch: { type: 'number', description: '可选：覆盖半音（整数）。不填则由 demo_pipeline 按原曲人声中位音高自动靠到 330Hz，夹在 -2~+2（估不准回退档位固定值）' },
    seconds: { type: 'number', description: '唱多少秒，默认 45，上限 240' },
    full: { type: 'boolean', description: 'true 才整首（按文件发，不走语音条）' },
    send: { type: 'boolean', description: '默认 true 发出去；false 只生成' },
  },

  run: async (args, env) => {
    const log = env?.logger || console;
    const action = String(args?.action || 'sing').trim();

    if (action === 'check') return selfCheck(env?.caps);

    if (action === 'last') {
      // 2026-12-22（S6）：last 只返回「当前会话（账号+scope+peer）」生成过的成品；
      // 以前无条件枚举 SING_ROOT 下所有历史，把别人的歌名/源链接/本地路径交给任意调用者。
      const caps = env?.caps;
      const peer = caps?.peer || {};
      const want = `${String(caps?.appId || '')}|${String(peer.scope || '')}|${String(peer.peerId || '')}`;
      if (!peer.scope || !peer.peerId) {
        return { ok: false, msg: 'last 需要当前会话的账号/范围信息（不在会话里不枚举历史成品）' };
      }
      const readOwner = (p) => {
        try { return String(JSON.parse(readFileSync(join(p, 'owner.json'), 'utf8')).scope || '') } catch { return '' }
      };
      try {
        const dirs = readdirSync(SING_ROOT)
          .map((d) => ({ d, p: join(SING_ROOT, d) }))
          .filter((x) => existsSync(join(x.p, 'cover.mp3')) && readOwner(x.p) === want)
          .map((x) => ({ ...x, mtime: statSync(join(x.p, 'cover.mp3')).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, 5);
        return { ok: true, items: dirs.map((x) => ({ name: x.d, meta: readMeta(x.p) })) };
      } catch (e) {
        return { ok: false, msg: String(e?.message || e) };
      }
    }

    const song = String(args?.song || '').trim();
    if (!song) return { ok: false, msg: '要唱哪首？给个歌名（sing 的 song 参数）' };

    const full = isFull(args?.full);
    let seconds = Number(args?.seconds || 45);
    if (!Number.isFinite(seconds) || seconds <= 0) seconds = 45;
    seconds = Math.min(seconds, 240);

    if (!existsSync(PY)) return { ok: false, msg: `唱歌环境没就位：缺 ${PY}` };
    if (!existsSync(SCRIPT)) return { ok: false, msg: `唱歌脚本没就位：缺 ${SCRIPT}` };

    // ★ 每次点歌一个独立目录。只用 slugify(song) 的话，
    //   同一个人连点同一首歌、或两个群同时点同一首，会写进同一个 run.log / mix/，
    //   后一个把前一个的中间文件覆盖掉 → 轻则混出一首缝合怪，重则成品是别人的。
    //   目录名带时间戳 + 随机后缀，并保留歌名方便人肉找。
    const dir = join(SING_ROOT, taskDirName(song));
    mkdirSync(dir, { recursive: true });
    // 记录这次任务属于哪个会话，供 action=last 按授权范围筛选（不记提示词/账号明文）。
    const _caps = env?.caps;
    const _peer = _caps?.peer || {};
    try {
      writeFileSync(join(dir, 'owner.json'), JSON.stringify({
        scope: `${String(_caps?.appId || '')}|${String(_peer.scope || '')}|${String(_peer.peerId || '')}`,
        scopeKind: String(_peer.scope || ''),
        peerId: String(_peer.peerId || ''),
      }, null, 2), 'utf8');
    } catch { /* 归属信息写失败不影响唱歌，只是 last 看不到这条 */ }
    const logPath = join(dir, 'run.log');

    const argv = ['--song', song, '--out', dir, '--style', String(args?.style || 'child')];
    if (args?.pitch !== undefined && args?.pitch !== null && args?.pitch !== '') {
      argv.push('--pitch', String(args.pitch));
    }
    if (!full) argv.push('--max-seconds', String(seconds));

    log?.info?.(`[sing] 开唱 ${song}（${full ? '整首' : seconds + '秒'}）→ ${dir}`);
    const r = await runScript(argv, logPath, timeoutFor(full));
    const meta = readMeta(dir);
    if (!r.ok || !meta) {
      const tail = String(r.log || '').split('\n').filter(Boolean).slice(-6).join(' | ');
      return { ok: false, msg: `没唱成（rc=${r.code}）：${tail.slice(0, 400)}` };
    }

    const audio = meta.audio || join(dir, 'cover.mp3');
    const kb = Math.round((meta.bytes || 0) / 1024);
    const out = {
      ok: true,
      song: meta.song,
      url: meta.url,
      seconds: meta.seconds,
      kb,
      audio,
      style: meta.style,
      pitch: meta.pitch,
      elapsedSec: meta.elapsedSec,
      sent: false,
    };

    if (args?.send === false) {
      out.msg = `唱好了：${audio}（${meta.seconds.toFixed(1)}s，${kb}KB），没发`;
      return out;
    }

    // 整首 > 60s 走文件；语音条走 voice（详见 deliver() 的注释）
    // 2026-12-22（S1）：探时长失败时 meta.seconds=0，以前会让 240 秒的短试听被当成语音条。
    // 取「探测到的时长」与「请求秒数」的较大值（full 不计）。
    const deliveredSeconds = Math.max(Number(meta.seconds) || 0, full ? 0 : seconds);
    const direct = await deliver({ caps: env?.caps, audio, dir, full, seconds: deliveredSeconds, song: meta.song });
    out.kind = direct.kind;
    out.sent = direct.sent;
    out.uncertain = direct.uncertain;
    out.via = direct.via;
    // 三种结果说三种话：发出去了 / 明确没发 / 不知道发没发（后者绝不重发）
    out.msg = direct.sent
      ? `唱完发出去了：${meta.song}（${meta.seconds.toFixed(1)}s，${kb}KB，${direct.via}）—— 别再补一句"我发了"`
      : direct.uncertain
        ? `唱好了，但不确定发没发出去（${direct.via}）。不重发，免得你收到两条：${audio}`
        : `唱好了但没发出去（${direct.via}）：${audio}`;
    log?.info?.(`[sing] ${direct.sent ? '已发' : (direct.uncertain ? '未确认' : '未发')} ${meta.song} ${kb}KB via ${direct.via}`);
    return out;
  },
};
