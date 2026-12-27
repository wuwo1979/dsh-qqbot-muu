import { chatVoice } from '../lib/tts-core.mjs';
// P2（2026-12-21）：原来这里是 39 份一模一样的复制，已收进 lib/repo-root.mjs。
// 保留 __repoRoot 这个名字，调用点不用改。
const __repoRoot = repoRoot
/**
 * voice.mjs — 让她"用嘴说话"（主动发语音条）
 *
 * 平时出站扩展会按概率自动把短回复转成语音；
 * 这个工具给她**自主权**：想专门念一句的时候自己调。
 *
 * ★ 2026-10-23 第二次修（真机第二次打我脸）：
 *   第一版改成"合成 → 排发件箱 → 出站 turnEnd 补发"，结果线上队列里躺着 2 条
 *   永远没人取（`{dataRoot}/.qqbot/voice-queue.json` mtime 停在 08:25）——
 *   说明 **turnEnd 那一跳并不可靠**（回合异常/会话复用失败时根本跑不到）。
 *
 *   第二版：工具被调用时宿主已经塞了 `env.caps`
 *   （`dist/channel-tools.js:3096-3119` 用 makeExtCaps 构造，内部持有
 *    **本回合真的 sender + replyTarget**），所以 `await env.caps.voice(path)`
 *   是**当场发、发对地方、不依赖任何后续钩子**的正解。
 *   只有在 caps 缺失或直发失败（返回 false / 抛错）时，才退回发件箱兜底。
 *
 *   ⚠️ 别再改回 `globalThis[Symbol.for('im-qqbot.outbound')].sendMedia()`：
 *      那条通道取 lastCtx，工具运行在回合中段时它是 null（`ext-outbound.js:358-362`）。
 */

import { synthesize, listVoices } from '../lib/tts-core.mjs';
import { enqueue, pending, pendingReport, scopeOf } from '../lib/voice-queue.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { repoRoot } from '../lib/repo-root.mjs'

const DATA_ROOT_FALLBACK = __repoRoot() + "/dshqqbot";

function dataRoot(env) {
  const envRoot = String(process.env.QQBOT_MEMORY_DATA_ROOT || '').trim();
  if (envRoot) return envRoot;
  const capsRoot = String(env?.caps?.dataRoot || '').trim();
  if (capsRoot) return capsRoot;
  return DATA_ROOT_FALLBACK;
}

function voiceCfg(root) {
  const def = { ...chatVoice, rate: '+8%', pitch: '+10Hz', timeoutMs: 20000 };
  try {
    const p = join(root, '.qqbot-extensions', 'voice-config.json');
    if (!existsSync(p)) return def;
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    return { ...def, ...(raw && typeof raw === 'object' ? raw : {}) };
  } catch { return def; }
}

/** 直发：优先 caps.voice，退而求其次 caps.media('voice', …)。返回 {sent, why} */
async function sendNow(caps, path) {
  if (!caps) return { sent: false, why: '没有 caps（宿主没给能力包）' };
  try {
    if (typeof caps.voice === 'function') {
      const r = await caps.voice(path);
      if (r === true) return { sent: true, why: 'caps.voice' };
      if (r === false) return { sent: false, why: 'caps.voice 返回 false（sender/目标缺失或上传失败）' };
      return { sent: false, why: `caps.voice 返回 ${String(r)}` };
    }
    if (typeof caps.media === 'function') {
      const r = await caps.media('voice', path);
      if (r === true) return { sent: true, why: "caps.media('voice')" };
      return { sent: false, why: 'caps.media 返回 false' };
    }
    return { sent: false, why: 'caps 里没有 voice/media' };
  } catch (e) {
    return { sent: false, why: `直发抛错: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export default {
  name: 'voice',
  description: '发一条语音（真·语音条）。想说出口的、带情绪的短句用它；技术长回答别用。'
    + 'action=list 看有哪些音色；action=status 看有没有待发的。',
  inputSchema: {
    action: { type: 'string', description: 'say(默认，念出来) | list(列音色) | status(待发队列)' },
    text: { type: 'string', description: 'say 必填：要念的话，≤70 字，别带表情/markdown' },
    voice: { type: 'string', description: '群聊固定 xiaolan_vox，省略即可' },
  },

  run: async (args, env) => {
    const log = env?.logger || console;
    const root = dataRoot(env);
    const action = String(args?.action || 'say').trim();

    try {
      if (action === 'list') {
        return { ok: true, voices: listVoices() };
      }
      if (action === 'status') {
        // ★ 2026-12-20 U2-VOICE 两处修复：
        //  ① 旧版 `pending(root)` 不带 scope 恒返回 [] ⇒ 队列里明明有 3 条，status 永远显示 0 条。
        //     现在按**当前会话身份**查；拿不到身份就如实说"看不到本会话"，绝不把"看不到"报成"没有"。
        //  ② 旧版把 `i.text`（语音正文）原样吐出来 —— 那是**用户说的话**，会进模型上下文/日志。
        //     只回可判定的元信息：条数、字节、年龄、归属是否已知。
        const who = scopeOf(env?.caps) || scopeOf(env) || '';
        const rep = pendingReport(root, who);
        const brief = (arr) => arr.map((i) => ({
          bytes: Number(i.bytes || 0),
          ageSec: Math.max(0, Math.round((Date.now() - Number(i.ts || 0)) / 1000)),
          claimed: !!i.claimAt,
        }));
        if (!rep.identified) {
          return {
            ok: true, count: rep.n, scopeKnown: false, items: brief(rep.items),
            note: '拿不到当前会话身份：上面是全部会话的合计（管理视角）。要确认"本会话有没有待发"需要从消息回合里调用。',
          };
        }
        return { ok: true, count: rep.n, scopeKnown: true, items: brief(rep.items) };
      }

      const text = String(args?.text || '').trim();
      if (!text) return { ok: false, msg: 'text 不能为空' };
      if (text.length > 120) return { ok: false, msg: `太长（${text.length} 字）—— 语音只念短句，压到 70 字内` };

      const cfg = voiceCfg(root);
      if (args?.voice && args.voice !== chatVoice.voice) return {ok:false,msg:'仅支持群聊默认音色 xiaolan_vox，请省略 voice 参数'};
      const useVoice = chatVoice.voice;
      const r = await synthesize(text, {
        dataRoot: root,
        voice: useVoice,
        rate: cfg.rate,
        pitch: cfg.pitch,
        timeoutMs: cfg.timeoutMs,
        // 本地模型接线（2026-10-25）：voice-config.json 里写 provider/endpoint 就能切后端。
        // 原来这里只透传 dataRoot/voice/rate/pitch，provider 永远是默认 edge —— 改配置等于没改。
        provider: cfg.provider,
        endpoint: cfg.endpoint,
        model: cfg.model,
        vramSoft: cfg.vramSoft === true || cfg.vramSoft === 'true',
        // [qqbot-mod] wsl-index 2026-10-29：主人专属开关（默认关闭）。开着时本地档直连
        // WSL 的 IndexTTS2 且只许 index、绝不降级；别人不开这个开关完全不受影响。
        wslIndex: cfg.wslIndex || null,
        apiKey: cfg.apiKey,
        speed: cfg.speed,
        ...chatVoice,
      });
      if (!r.ok) return { ok: false, msg: `合成失败：${r.error}` };

      const kb = (r.bytes / 1024).toFixed(0);

      // ① 当场直发（首选）
      const direct = await sendNow(env?.caps, r.path);
      if (direct.sent) {
        log?.info?.(`[voice] 已直发 ${r.bytes}B (${direct.why}): ${text.slice(0, 20)}`);
        return {
          ok: true,
          msg: `语音已发出（${kb}KB，${direct.why}）—— 别再说"我发了"，正常往下聊就行`,
          voice: useVoice,
          direct: true,
        };
      }

      // ② 退回发件箱兜底
      // ★ 入队必须带会话标识，否则出站那一跳会把这条发进**别人的**会话（U2 已实证）。
      //   拿不到标识就干脆别排，直接如实告诉调用方没发出去。
      const scope = scopeOf(env?.caps) || scopeOf(env);
      if (!scope) {
        return { ok: false, msg: `语音没发出去（直发失败：${direct.why}；也拿不到会话标识，不排队以免发错地方）` };
      }
      const q = enqueue(root, { path: r.path, text, voice: useVoice, bytes: r.bytes }, scope);
      if (!q.ok) return { ok: false, msg: `语音发不出去（直发失败：${direct.why}；排队也失败：${q.msg}）` };
      log?.warn?.(`[voice] 直发失败(${direct.why}) → 已排发件箱: ${text.slice(0, 20)}`);
      return {
        ok: true,
        msg: `语音合成好了（${kb}KB），直发没成功（${direct.why}），已排进发件箱等下一跳补发`,
        voice: useVoice,
        direct: false,
      };
    } catch (e) {
      return { ok: false, msg: `语音工具异常：${e instanceof Error ? e.message : String(e)}` };
    }
  },
};
