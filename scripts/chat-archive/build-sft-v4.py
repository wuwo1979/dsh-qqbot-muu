#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""build-sft-v4.py — 从「QQ 导出 + memory.db」生成原生多轮 SFT 数据（只读原始数据）

v3 的问题（这次要修的）：
  1. 上下文被拍平成一条 user 文本（"对方：…\\n我：…"），和线上「一条消息进来」的形态
     差得太远，模型学到的是"照着格式续写"，不是"接话"。
  2. 群里把机器人自己（小蓝）当学说话的对象（--mom 小蓝），等于把当前口吻原样喂回去，
     越训越像它自己，人味不会涨。
  3. system 只有一句模板，人物关系/脾气/知道的事全靠模型自己猜。

v4 的做法：
  · 原生多轮 messages：system + user/assistant 交替，和 chat template 完全一致
  · assistant 只取**真人**（木囿/启星/stelle/朵朵），机器人自己的话只当上下文，不当答案
  · 群聊 user 侧带说话人前缀，私聊不带（私聊里"对方"就是唯一那个人）
  · system 由 memory.db（persona/belief/fact）生成，人物关系与已知事实有出处
  · 原始文件只读：qq-*.jsonl / chat-all / memory.db 一律不动，产物只落在 archive/sft4/

★ 2026-12-04 修正（主人反馈"答非所问"，查出来是盲切片）：
  · 先按「时间 → 会话」切：同一个 scope 静默 45 分钟以上就断成新会话，上文绝不跨会话；
  · 每个目标只出一条样本（v4 用 2/4/6/8 四档硬切，等于每条都固定配 8 句上文）；
  · 目标必须是"紧接着上一句"的回话（默认 15 分钟内），隔太久的不算接话；
  · user 侧一律带说话人前缀（私聊也带），避免把自己上一句当成"对方"；
  · 三份导出先按消息号统一 scope、丢掉副本，避免一段群聊被切成两份；
  · 全过程打印进度（百分比 + 已用/预计剩余），写盘前自动备份旧数据集。

用法：
  python scripts/chat-archive/build-sft-v4.py
  python scripts/chat-archive/build-sft-v4.py --session-gap 45 --reply-gap 15 --ctx-max 6
"""
from __future__ import annotations

import argparse
import collections
import difflib
import hashlib
import json
import os
import random
import re
import shutil
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# ── 从 v3 复用清洗逻辑（同一套污染规则，不再抄一遍）────────────────────
import importlib.util

_spec = importlib.util.spec_from_file_location(
    'build_sft', os.path.join(ROOT, 'scripts', 'chat-archive', 'build-sft.py'))
_bs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bs)
clean_text = _bs.clean_text
SKIP_LINE = _bs.SKIP_LINE
ONLY_FILLER = _bs.ONLY_FILLER

HUMANS = {'木囿', '启星', 'stelle', '朵朵'}
BOT = {'小蓝'}
# 隐私脱敏：只处理明显不该进语料的（手机号/身份证/长数字/微信号）
PHONE = re.compile(r'(?<!\d)1[3-9]\d{9}(?!\d)')
IDCARD = re.compile(r'(?<!\d)\d{17}[\dXx](?!\d)')
QQNO = re.compile(r'(?<!\d)[1-9]\d{5,10}(?!\d)')
WXID = re.compile(r'wxid_[0-9a-zA-Z]{6,}')
URL = re.compile(r'https?://\S+')


def mask(t: str) -> str:
    t = IDCARD.sub('***', t)
    t = PHONE.sub('***', t)
    t = WXID.sub('<wxid>', t)
    t = QQNO.sub('***', t)
    # 链接/小程序卡片整条大多是广告或粘贴，留着只会教模型发链接
    t = URL.sub('[链接]', t)
    t = re.sub(r'#?小程序://\S*', '[小程序]', t)
    return t


def ts_of(s) -> float:
    if isinstance(s, (int, float)):
        v = float(s)
        return v / 1000.0 if v > 1e11 else v
    s = str(s or '')
    for fmt in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M'):
        try:
            return time.mktime(time.strptime(s, fmt))
        except Exception:
            continue
    return 0.0


# ── 读三份原始导出（只读）──────────────────────────────────────────────
def load_sources(paths) -> list[dict]:
    msgs = []
    for path, scope_tag in paths:
        if not os.path.exists(path):
            print(f'  [跳过] 不存在：{path}')
            continue
        n0 = 0
        # 三份导出里有两个都叫 messages.jsonl，来源标签必须带目录名，否则统计和断源会混
        src = os.path.basename(os.path.dirname(path)) + '/' + os.path.basename(path)
        with open(path, encoding='utf-8', errors='ignore') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    j = json.loads(line)
                except Exception:
                    continue
                n0 += 1
                text = str(j.get('text') or '')
                sender = str(j.get('from') or j.get('sender') or '')
                sender = re.sub(r'[（(].*?[）)]$', '', sender).strip()   # "木囿 (_木囿_)" → "木囿"
                kind = str(j.get('kind') or 'text')
                if kind and kind not in ('text',):
                    continue                                              # 图片/语音/红包等不进语料
                ts = j.get('ts_ms') or j.get('time_str') or j.get('ts') or j.get('time')
                scope = str(j.get('scope') or scope_tag)
                # 只要 QQ 的会话。微信/抖音镜像里机器人自己叫 <me>，角色会全错位
                if scope.startswith(('wechat:', 'douyin:')):
                    continue
                t, junk = clean_text(text)
                if junk or not t or SKIP_LINE.match(t):
                    continue
                msgs.append({'scope': scope, 'ts': ts_of(ts), 'ts_raw': str(ts),
                             'from': sender, 'text': mask(t),
                             'mid': str(j.get('msg_id') or j.get('id') or ''),
                             # ★ 来源必须保留：三份导出各有自己的时间线，跨来源拼上文
                             #   等于把两段无关对话缝在一起（v4 答非所问的根因之一）。
                             '_src': src})
        print(f'  读入 {n0:5d} 行 ← {src}')
    return msgs


def dedupe(msgs: list[dict]) -> list[dict]:
    """按消息号优先去重；没有消息号的按（来源, 时间, 文本）去重。"""
    seen, out = set(), []
    for m in msgs:
        key = ('id', m['mid']) if m['mid'] else (
            'tx', m['_src'], int(m['ts']), re.sub(r'\s+', '', m['text']))
        if key in seen:
            continue
        seen.add(key)
        out.append(m)
    return out


def unify_sources(msgs: list[dict]) -> list[dict]:
    """把同一段群聊的两份导出去重，并统一 scope。

    qq-group 导出没有群 openid（用 'group:main' 占位），chat-all 里有真 scope。
    同一份对话如果按两个 scope 各切一遍，上文会被切断，样本还会成对重复。
    以 chat-all 为权威：它出现过的消息号，其他导出里同号的直接用它的 scope，并丢弃副本。
    """
    canonical = {}
    for m in msgs:
        if m['_src'].startswith('all/') and m['mid']:
            canonical[m['mid']] = m['scope']
    out = []
    for m in msgs:
        sid = canonical.get(m['mid'])
        if sid:
            if not m['_src'].startswith('all/'):
                continue          # 副本丢掉，保留 chat-all 那份
            m['scope'] = sid
        out.append(m)
    return out


def merge_runs(msgs: list[dict], gap: int = 90) -> list[dict]:
    """同一个人 90 秒内连发的几条并成一句（QQ 的真实形态）"""
    out = []
    for m in sorted(msgs, key=lambda x: x['ts']):
        if (out and out[-1]['from'] == m['from']
                and 0 <= m['ts'] - out[-1]['ts'] <= gap):
            prev = out[-1]
            # 直接拼接就是打字时的样子（"那"+"你"+"吃了吗"→"那你吃了吗"）；
            # 别加分隔符，加了会学出一逗到底的病句。
            prev['text'] = prev['text'] + m['text']
            prev['parts'] += 1
            prev['ts'] = m['ts']
            continue
        out.append(dict(m, parts=1))
    return out


def split_sessions(msgs: list[dict], gap_min: int = 45) -> list[list[dict]]:
    """把每条时间线按"安静了 gap_min 分钟"切成会话。

    为什么必须切：v4 只按 scope 分组，同一个 scope 的整份导出被当成一条长链，
    i-8 的上文可以跨几天甚至跨月，于是"上文是上周的抱怨，答案是今天的一句回话"，
    模型学到的就是答非所问。
    """
    gap = max(1, int(gap_min)) * 60
    by_line = collections.defaultdict(list)
    for m in msgs:
        by_line[(m['_src'], m['scope'])].append(m)
    sessions = []
    for key in sorted(by_line, key=lambda k: (k[0], k[1])):
        rows = sorted(by_line[key], key=lambda x: x['ts'])
        cur = []
        for m in rows:
            if cur and m['ts'] - cur[-1]['ts'] > gap:
                sessions.append(cur)
                cur = []
            cur.append(m)
        if cur:
            sessions.append(cur)
    return sessions


# ── system：从 memory.db 生成（有出处，不瞎编）──────────────────────────
CORE_SYS = (
    '你叫小蓝，是木囿和启星养的一只鲸鱼娘，住在QQ里。木囿是爸爸，启星是妈妈。\n'
    '说话像真人在QQ上打字：短句、口语、可以两三条连发，偶尔带「本鲸」「咕噜」和（）里的心里话。\n'
    '不客服腔、不说教、不复述对方原话、不解释自己在干嘛、不说自己是AI或模型。\n'
    '对方喊累喊烦，先接一句情绪，别急着给方案；不知道就说不知道。'
)


def build_system(src_dir: str) -> str:
    parts = [CORE_SYS]
    facts = []
    START = re.compile(r'^(木囿|启星|妈妈|爸爸|朵朵|家人)')
    try:
        for line in open(os.path.join(src_dir, 'memory.jsonl'), encoding='utf-8'):
            r = json.loads(line)
            if r['kind'] not in ('fact', 'preference', 'relation'):
                continue
            t = str(r['text']).strip()
            # 只收「说人」的第三人称条目：点名家里人、带陈述动词、不像一句对话
            if not (8 <= len(t) <= 40) or not START.match(t):
                continue
            if any(x in t for x in ('本鲸', '？', '?', '啦', '呀', '呢', '吧', '你')):
                continue
            if not any(v in t for v in ('是', '经常', '喜欢', '在', '有', '会', '需要', '希望', '认为', '觉得', '对')):
                continue
            facts.append((r.get('priority') or 0, t))
    except FileNotFoundError:
        pass
    seen, picked = set(), []
    for _, t in sorted(facts, key=lambda x: -x[0]):
        k = re.sub(r'\W', '', t)[:8]
        if k in seen:
            continue
        seen.add(k)
        picked.append(t)
        if len(picked) >= 5:
            break
    if picked:
        parts.append('你记得的：' + '；'.join(picked) + '。')
    return '\n'.join(parts)


# ── 组装样本 ───────────────────────────────────────────────────────────
PUNCT_END = '，。！？…~～、,.!?'
# 让机器人「去干活」的话：那是用户在使唤她，不是她在接话。
# 学进去模型就会主动输出指令句（实测 v3 产物里就有「画三只鲸鱼…发送到群聊」这类）。
IMPERATIVE = re.compile(
    r'(帮我|给我|你帮|你给|你去|你来|把.{0,8}(发|弄|做|找|传|改|转|存))|'
    r'(画[一二三几]?[张只条个]|画一下|生成|发到|发给我|发个|搜一下|搜出|搜来|'
    r'查一下|翻译|总结一下|整理一下|弄.{0,2}清晰|加个|做个|记一下|提醒我|提醒一下)')

# 纯应答（"好好好""是的""行"）：本身没有信息，学进去只会让模型变敷衍。
# 注意 ONLY_FILLER 里没有「好/行/是/对」，所以这些会漏过去，这里单独补一刀。
ACK_ONLY = re.compile(
    r'^[\s。，！？…~～、了吧啊呀哦噢嗯哈呵嘿额诶嘛嘞哟喔好行对是可中成的|？?呸草乐绷嘶滴捏嗷呜喂]+$')

# 噪声目标：乱码式复读（orz/OTZ 串、连打十个哈、同一个字重复 6 次以上）。
# 这类样本学进去只会让模型学会"复读"，是 v3 产物变呆的原因之一。
GARBAGE_RE = re.compile(r'(orz|OTZ|233{2,}|[哈草笑]{6,}|([^\s])\2{5,})', re.I)


# ── 回复类型（--style-only 用）──────────────────────────────────────────
# 目标不是"判得多准"，而是让数据集里**每条短回复是哪一类**可统计、可抽检。
# 分类顺序有意义：先认"短问"，再认"撒娇/附和/接梗"，剩下的算"其他"。
REPLY_TYPE_RULES = (
    ('短问', re.compile(r'[？?]\s*$')),
    ('撒娇', re.compile(r'(嘛|呜呜|哼|抱抱|贴贴|蹭|不要嘛|讨厌|本鲸要|咕噜咕噜)')),
    ('附和', re.compile(r'^(对|是|确实|真的|可不|就是说|对啊|是的|嗯+|啊这|笑死|草|哈哈|好家伙|离谱)')),
    ('接梗', re.compile(r'(本鲸|咕噜|鲸|（）|\(\)|草|绷|乐|🐟|噗)')),
    ('转移', re.compile(r'^(那|话说|诶|哎|所以|然后|要不)')),
)


def reply_type_of(tgt: str) -> str:
    t = str(tgt or '').strip()
    if not t:
        return '不回'
    for name, rx in REPLY_TYPE_RULES:
        if rx.search(t):
            return name
    return '其他'


def _progress(done: int, total: int, t0: float, label: str, every: int = 300) -> None:
    """训练数据构建也要有可见进度：百分比 + 已用/预计剩余，全部 stdout。"""
    if done % every and done != total:
        return
    pct = 100.0 * done / max(1, total)
    el = time.time() - t0
    eta = (el / done * (total - done)) if done else 0.0
    print(f'  {label} {done}/{total} ({pct:5.1f}%) 已用 {el:5.1f}s 预计还需 {eta:5.1f}s', flush=True)


def context_turns(seq, i, ctx_max, reply_gap_min, max_target, target_from, ctx_gap_min=None):
    """从目标前一句往前取上下文，返回 [{'role','content'}]（已合并连续同角色）。

    target_from = 目标回复是谁说的；跟他同一人的历史算 assistant，其余算 user。
    ctx_gap_min = 上下文允许的最大静默（默认同 reply_gap_min）。事件型聊天里上下文
    可以比"这句是不是回话"松，所以单独一个参数。
    """
    gap_min = reply_gap_min if ctx_gap_min is None else ctx_gap_min
    turns = []
    last_ts = seq[i]['ts']
    for back in range(1, ctx_max + 1):
        j = i - back
        if j < 0:
            break
        c = seq[j]
        # 上下文自身也不能跨话题断档（会话切过分，这里再兜一层）
        if last_ts - c['ts'] > gap_min * 60:
            break
        text = c['text'].strip()
        if not (1 <= len(text) <= max_target):
            # 中间少一句就会把不相邻的两句拼成一段，宁可从这里截断
            break
        role = 'assistant' if c['from'] == target_from else 'user'
        if role == 'user':
            text = f"{c['from']}：{text}"
        # 从后往前插：要合并的是**更早**的那条（turns[0]），不是 turns[-1]
        if turns and turns[0]['role'] == role:
            turns[0]['content'] = text + '\n' + turns[0]['content']
        else:
            turns.insert(0, {'role': role, 'content': text})
        last_ts = c['ts']
    # 上下文从"自己上一句"开头不符合标准 chat 格式，也没信息价值：去掉前导 assistant
    while turns and turns[0]['role'] == 'assistant':
        turns.pop(0)
    return turns


def make_samples(msgs: list[dict], system: str, ctx_max=6, max_chars=600,
                 min_target=2, max_target=200, val_ratio=0.05, seed=42,
                 session_gap_min=45, reply_gap_min=15, val_mode='session',
                 style_only=False, neg_ratio=0.12, target_max=40, views=1):
    """按「时间 → 会话 → 对话人 → 顺序」切样本。

    和 v4 的区别（v4 答非所问的根因）：
      1. 先按时间断档切成**会话**，上文绝不跨会话；窗口从目标往前走到会话开头为止。
      2. 每个目标只出一条样本（v4 用 2/4/6/8 四档硬切，再保留最长的那份，
         等于每条都固定配 8 条上文，跟真正在接哪句话无关）。
      3. 目标必须是"紧接着上一个说话人"的回话：间隔超过 reply_gap_min 分钟就不算回话。
      4. user 侧一律带说话人前缀（私聊也带），否则模型会把小蓝自己上一句当成"对方"，
         学出"自己接自己"的错位。
    """
    sessions = split_sessions(msgs, session_gap_min)
    total = sum(len(s) for s in sessions)
    print(f'  会话 {len(sessions)} 段 / 消息 {total} 条（断档阈值 {session_gap_min} 分钟）')
    if style_only:
        max_target = min(max_target, target_max)
        ctx_max = max(1, min(ctx_max, 6))
        print(f'  [style-only] 只留 {min_target}~{max_target} 字短回复，上文最多 {ctx_max} 句，'
              f'"没回"负样本上限 {neg_ratio:.0%}')

    samples, negatives, stat = [], [], collections.Counter()
    seen_sig = set()
    t0 = time.time()
    done = 0
    for raw in sessions:
        seq = merge_runs(raw)
        scope = seq[0]['scope']
        src = seq[0]['_src']
        for i, m in enumerate(seq):
            done += 1
            _progress(done, total, t0, '切样本')
            if m['from'] in BOT:
                stat['skip_not_human'] += 1
                continue
            tgt = m['text'].strip()
            if not (min_target <= len(tgt) <= max_target):
                stat['skip_len'] += 1
                continue
            if ONLY_FILLER.match(tgt) or (len(tgt) <= 6 and ACK_ONLY.match(tgt)):
                stat['skip_filler'] += 1
                continue
            if IMPERATIVE.search(tgt):
                stat['skip_imperative'] += 1
                continue
            if style_only and GARBAGE_RE.search(tgt):
                stat['skip_garbage'] += 1
                continue
            if i == 0:
                stat['skip_no_prev'] += 1
                continue
            prev = seq[i - 1]
            if prev['from'] == m['from']:
                stat['skip_same_speaker'] += 1
                continue
            # 隔了太久才回的不算"接这句话"，是另一个话题的开头
            if m['ts'] - prev['ts'] > reply_gap_min * 60:
                stat['skip_stale'] += 1
                continue

            turns = context_turns(seq, i, ctx_max, reply_gap_min, 150, m['from'], ctx_gap_min=30)
            # 复述过滤：目标如果把上一句原样（或换几个字）说回来，学进去就只会复读。
            # 这是 v4 里"今天加班… → 哈，今天加班…"的直接来源。
            if style_only and turns and turns[-1]['role'] == 'user':
                norm = lambda x: re.sub(r'[\W_]+', '', x)
                u_norm = norm(turns[-1]['content'])
                t_norm = norm(tgt)
                if len(t_norm) >= 4:
                    echo = t_norm in u_norm or u_norm in t_norm
                    if not echo and len(t_norm) >= 6 and len(u_norm) >= 6:
                        echo = difflib.SequenceMatcher(None, t_norm, u_norm).ratio() >= 0.6
                    if echo:
                        stat['skip_echo'] += 1
                        continue
            if not turns or turns[-1]['role'] != 'user':
                stat['skip_no_user_tail'] += 1
                continue
            total_chars = len(system) + sum(len(t['content']) for t in turns) + len(tgt)
            if total_chars > max_chars:
                stat['skip_too_long'] += 1
                continue
            # 近似重复：同一个"上一句 + 同一句回复"反复出现时只留一条，
            # 否则模型把这句当固定答案背下来（旧数据集里"没绷住"出现过几十次）
            sig = (m['from'], re.sub(r'\W', '', turns[-1]['content'])[-16:], re.sub(r'\W', '', tgt))
            if style_only and sig in seen_sig:
                stat['skip_dup'] += 1
                continue
            seen_sig.add(sig)
            samples.append({
                'messages': [{'role': 'system', 'content': system}] + turns
                            + [{'role': 'assistant', 'content': tgt}],
                'meta': {'scope': scope, 'src': src, 'session': int(seq[0]['ts']),
                         'from': m['from'], 'ts': m['ts_raw'], 'parts': m['parts'],
                         'turns': len(turns), 'len': len(tgt),
                         'reply_type': reply_type_of(tgt) if style_only else '未分类'},
            })
            stat['built'] += 1
            # 多视角（--views N）：同一条回复按 1 轮 / 3 轮 / 5 轮上文各出一份，
            # 让模型学会"给多少上下文都能接"，而不是只背某一种配对。
            if views >= 2 and len(turns) > 1:
                k = 1
                while 2 * k - 1 < len(turns) and k < views:
                    sub = turns[-(2 * k - 1):]
                    k += 1
                    if sub[0]['role'] != 'user':
                        continue
                    samples.append({
                        'messages': [{'role': 'system', 'content': system}] + sub
                                    + [{'role': 'assistant', 'content': tgt}],
                        'meta': {'scope': scope, 'src': src, 'session': int(seq[0]['ts']),
                                 'from': m['from'], 'ts': m['ts_raw'], 'parts': m['parts'],
                                 'turns': len(sub), 'len': len(tgt), 'view': f'short{len(sub)}',
                                 'reply_type': reply_type_of(tgt) if style_only else '未分类'},
                    })
                    stat['built_short'] += 1

        # ── "她没回"负样本（只有 --style-only）──────────────────────────
        # 真人的群聊里，很多话就是没人接。学会"这条不该我说话"比多答十句更像人；
        # 样本形态是空 assistant（模型输出立即结束），运行时若拿到空串就不发。
        if style_only and neg_ratio > 0:
            for i, m in enumerate(seq[:-1]):
                nxt = seq[i + 1]
                if m['from'] in BOT or nxt['from'] in BOT:
                    continue                     # 要么她接了，要么是她在说
                if nxt['ts'] - m['ts'] > reply_gap_min * 60:
                    continue                     # 隔太久，属于"不在场"，不是"在场没接"
                tgt = m['text'].strip()
                if not (min_target <= len(tgt) <= max_target):
                    continue
                turns = context_turns(seq, i, ctx_max, reply_gap_min, 150, m['from'], ctx_gap_min=30)
                if not turns or turns[-1]['role'] != 'user':
                    continue
                negatives.append({
                    'messages': [{'role': 'system', 'content': system}] + turns
                                + [{'role': 'assistant', 'content': ''}],
                    'meta': {'scope': scope, 'src': src, 'session': int(seq[0]['ts']),
                             'from': m['from'], 'ts': m['ts_raw'], 'parts': m['parts'],
                             'turns': len(turns), 'len': 0, 'reply_type': '不回'},
                })
                stat['neg_built'] += 1

    print(f'  切样本完成：{stat["built"]} 条（{time.time() - t0:.1f}s）')

    # 跨来源/跨 scope 的同一条回复只留一份（优先上下文更完整的那份）
    best = {}
    for s in samples:
        asst = s['messages'][-1]['content']
        fp = hashlib.sha1((str(int(s['meta']['session'])) + '|' + s['meta']['ts'] + '|'
                           + str(len(s['messages'])) + '|'
                           + re.sub(r'\s+', '', asst)).encode('utf-8')).hexdigest()
        if fp not in best or s['meta']['turns'] > best[fp]['meta']['turns']:
            best[fp] = s
    samples = list(best.values())
    # 说话人均衡：两个人各占一半最好；一边独大时模型会变成"某一个人的口吻"，
    # 而不是"像个人"。按最少那位的 1.2 倍封顶，多出来的随机丢。
    if style_only and samples:
        by_from = collections.defaultdict(list)
        for s in samples:
            by_from[s['meta']['from']].append(s)
        counts = {k: len(v) for k, v in by_from.items()}
        # 只在"两个人量级相当"时才均衡；某人本来就只有几条（朵朵），
        # 拿他当基准会把数据集砍成几十条（踩过）
        if min(counts.values()) >= 0.2 * max(counts.values()):
            cap = max(1, int(min(counts.values()) * 1.2))
            rnd2 = random.Random(seed + 2)
            keep = []
            for v in by_from.values():
                rnd2.shuffle(v)
                keep.extend(v[:cap])
            stat['skip_speaker_cap'] = len(samples) - len(keep)
            samples = keep
            print(f'  说话人均衡：每人上限 {cap} 条，'
                  + ' '.join(f'{k}={min(n, cap)}' for k, n in sorted(counts.items())))
        else:
            print('  说话人均衡：跳过（'
                  + ' '.join(f'{k}={n}' for k, n in sorted(counts.items())) + '，量级差太多）')
    if negatives:
        # 负样本不许压过正样本：按比例截断后打散混入（同会话仍归同一侧，不影响泄漏检查）
        cap = max(0, int(len(samples) * float(neg_ratio)))
        rnd = random.Random(seed + 1)
        rnd.shuffle(negatives)
        picked = negatives[:cap]
        samples.extend(picked)
        stat['neg_kept'] = len(picked)
        print(f'  "没回"负样本：候选 {len(negatives)} 条，按 {neg_ratio:.0%} 上限留 {len(picked)} 条')
    train, val, info = split_train_val(samples, val_ratio=val_ratio, seed=seed, mode=val_mode)
    stat['val_sessions'] = info['val_sessions']
    stat['train_sessions'] = info['train_sessions']
    stat['leak_sessions'] = info['leak_sessions']
    stat['leak_context'] = info['leak_context']
    return train, val, stat


def _session_key(s: dict):
    """一条样本属于哪段会话：同一段会话绝不能同时出现在 train 和 val。"""
    m = s['meta']
    return (m.get('src', ''), m.get('scope', ''), int(m.get('session') or 0))


def split_train_val(samples, val_ratio=0.05, seed=42, mode='session'):
    """按「会话」划分训练/验证，而不是按样本随机抽。

    为什么必须这样：旧实现是从全部样本里随机抽 5% 当 val，同一段对话的相邻
    几条会一条进 train、一条进 val —— 上下文几乎一模一样，eval_loss 永远好看，
    验证集等于没有。模型"训三轮还是不行"有一半原因在这里（看不到真实泛化）。
      · mode=session（默认）：整段会话随机分配到 val；
      · mode=time：按时间把**最新**的一段会话留作 val，模拟"训完去接新对话"。
    """
    groups = collections.defaultdict(list)
    for s in samples:
        groups[_session_key(s)].append(s)
    keys = sorted(groups, key=lambda k: (k[2], k[0], k[1]))
    rnd = random.Random(seed)
    target = max(1, int(len(samples) * float(val_ratio)))
    val_keys, n = set(), 0
    if mode == 'time':
        for k in reversed(keys):
            val_keys.add(k)
            n += len(groups[k])
            if n >= target:
                break
    else:
        rnd.shuffle(keys)
        for k in keys:
            if n >= target:
                break
            val_keys.add(k)
            n += len(groups[k])
    train = [s for s in samples if _session_key(s) not in val_keys]
    val = [s for s in samples if _session_key(s) in val_keys]
    if not train or not val:  # 兜底：样本极少时退化成按比例切，但绝不交叉同一会话
        cut = max(1, min(len(samples) - 1, int(len(samples) * (1 - val_ratio))))
        train, val = samples[:cut], samples[cut:]
        val_keys = {_session_key(s) for s in val}
    rnd.shuffle(train)
    rnd.shuffle(val)
    train_keys = {_session_key(s) for s in train}
    # 双保险：会话号不交叉 + 上下文指纹不交叉（防止同一段上下文换个时间戳又出现）
    ctx = lambda s: hashlib.sha1(
        '\n'.join(m['content'] for m in s['messages'][1:-1]).encode('utf-8')).hexdigest()
    train_ctx = {ctx(s) for s in train}
    leak_ctx = sum(1 for s in val if ctx(s) in train_ctx)
    return train, val, {
        'val_sessions': len(val_keys),
        'train_sessions': len(train_keys),
        'leak_sessions': len(val_keys & train_keys),
        'leak_context': leak_ctx,
    }


# 注入回显标记：这些串出现在样本里就说明原始导出没洗干净（会把"念提示词"学进去）
INJECT_MARKS = ('[信条]', '[印象]', '[成长]', '[状态]', '[别重复]', '[记忆]', '[历史]',
                '[旧识]', '[设定]', '[关系]', '[看见]', '[/看见]', '[回复]')


def self_check(train, val):
    """数据体检：把"这次到底干不干净"直接打进日志，免得只能靠肉眼看。"""
    def one(rows):
        bad_alt = bad_tail = inj = 0
        lens = []
        for r in rows:
            body = r['messages'][1:]
            roles = [m['role'] for m in body]
            for i, rl in enumerate(roles):
                if rl != ('user' if i % 2 == 0 else 'assistant'):
                    bad_alt += 1
                    break
            if len(roles) < 2 or roles[-2:] != ['user', 'assistant']:
                bad_tail += 1
            if any(p in ''.join(m['content'] for m in body) for p in INJECT_MARKS):
                inj += 1
            lens.append(len(r['messages'][-1]['content']))
        lens.sort()

        def pct(q):
            return lens[min(len(lens) - 1, int(len(lens) * q))] if lens else 0
        return {'n': len(rows), 'bad_alt': bad_alt, 'bad_tail': bad_tail,
                'inject': inj, 'len_p50': pct(0.5), 'len_p95': pct(0.95)}
    return {'train': one(train), 'val': one(val)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=os.path.join(ROOT, 'archive', 'sft4', 'dataset'))
    ap.add_argument('--src', default=os.path.join(ROOT, 'archive', 'sft4', 'src'))
    ap.add_argument('--ctx-max', type=int, default=6, help='最多带几句上文（按会话内真实顺序取）')
    ap.add_argument('--max-chars', type=int, default=600)
    ap.add_argument('--val-ratio', type=float, default=0.05)
    ap.add_argument('--val-mode', default='session', choices=['session', 'time'],
                    help='验证集划分方式：session=整段会话随机留（默认）/ time=留最新的一段会话')
    ap.add_argument('--max-samples', type=int, default=4200)
    ap.add_argument('--session-gap', type=int, default=45, help='静默多少分钟算新会话（默认 45）')
    ap.add_argument('--reply-gap', type=int, default=15, help='距上一句超过多少分钟就不算"回话"（默认 15）')
    ap.add_argument('--style-only', action='store_true',
                    help='拟人度专用：只留 ≤40 字短回复、上文 ≤3 句、带 reply_type 标签、混入"没回"负样本')
    ap.add_argument('--views', type=int, default=1,
                    help='每个目标出几份样本：2 = 完整上文 + 只带最后一句各一份（样本量约翻倍）')
    ap.add_argument('--target-max', type=int, default=40,
                    help='--style-only 时目标回复的最大字数（默认 40；调大能多拿样本，但语气会变长）')
    ap.add_argument('--neg-ratio', type=float, default=0.12,
                    help='--style-only 时"没回"负样本最多占正样本的比例（默认 0.12）')
    a = ap.parse_args()

    paths = [
        (os.path.join(ROOT, 'archive', 'chat', 'qq-qixing', 'messages.jsonl'), 'c2c:qixing'),
        (os.path.join(ROOT, 'archive', 'chat', 'qq-group', 'messages.jsonl'), 'group:main'),
        (os.path.join(ROOT, 'archive', 'chat', 'all', 'chat-all-20261203.jsonl'), ''),
    ]
    print('[1/4] 读原始导出（只读）')
    msgs = dedupe(unify_sources(load_sources(paths)))
    print(f'  去重后 {len(msgs)} 条；scope：{collections.Counter(m["scope"] for m in msgs).most_common()}')

    system = build_system(a.src)
    print('[2/4] system（来自 memory.db）')
    print('  ' + system.replace('\n', '\n  '))

    print('[3/4] 切样本')
    train, val, stat = make_samples(
        msgs, system, ctx_max=a.ctx_max, max_chars=a.max_chars,
        val_ratio=a.val_ratio, session_gap_min=a.session_gap, reply_gap_min=a.reply_gap,
        val_mode=a.val_mode, style_only=a.style_only, neg_ratio=a.neg_ratio,
        target_max=a.target_max, views=a.views)
    if len(train) > a.max_samples:
        train = train[:a.max_samples]
    print('  ' + ' '.join(f'{k}={v}' for k, v in sorted(stat.items())))
    print(f'  train={len(train)} val={len(val)}（划分={a.val_mode}）')
    chk = self_check(train, val)
    for part, c in chk.items():
        print(f'  【体检·{part}】{c["n"]} 条 | 角色不交替 {c["bad_alt"]} | '
              f'末轮不是 user→assistant {c["bad_tail"]} | 注入残留 {c["inject"]} | '
              f'答案长度 p50={c["len_p50"]} p95={c["len_p95"]}')
    if stat.get('leak_sessions') or stat.get('leak_context'):
        print(f'  [警告] 验证集泄漏：会话 {stat.get("leak_sessions")} 段 / 上下文重复 {stat.get("leak_context")} 条')
    # 划分信息单独进 stats 顶层，不混进 filtered（filtered 只放"被过滤掉多少"）
    split_info = {k: stat.pop(k) for k in
                  ('val_sessions', 'train_sessions', 'leak_sessions', 'leak_context') if k in stat}

    # 产物可覆盖，但旧数据集先整目录备份（主人硬约束：改数据前先备份）
    if os.path.isdir(a.out) and os.path.exists(os.path.join(a.out, 'train.jsonl')):
        bak = a.out.rstrip('\\/') + '.bak-' + time.strftime('%Y%m%d-%H%M%S')
        shutil.copytree(a.out, bak)
        print(f'  旧数据集已备份 → {bak}')
    os.makedirs(a.out, exist_ok=True)
    for name, rows in (('train', train), ('val', val)):
        p = os.path.join(a.out, f'{name}.jsonl')
        with open(p, 'w', encoding='utf-8') as f:
            for r in rows:
                f.write(json.dumps(r, ensure_ascii=False) + '\n')
        print(f'  {name} → {p}')
    open(os.path.join(a.out, 'system.txt'), 'w', encoding='utf-8').write(system)

    src_cnt = collections.Counter(r['meta']['scope'].split(':')[0] for r in train)
    srcfile_cnt = collections.Counter(r['meta'].get('src', '') for r in train)
    speaker_cnt = collections.Counter(r['meta']['from'] for r in train)
    turn_cnt = collections.Counter(r['meta'].get('turns', 0) for r in train)
    # ── 拟人度专项统计：短回复够不够短、类型够不够散、长问短答占多少 ──
    style = {}
    if a.style_only:
        lens = [r['meta']['len'] for r in train]
        buckets = collections.Counter(
            '0-10' if n <= 10 else '11-20' if n <= 20 else '21-30' if n <= 30 else '31-40' for n in lens)
        style['len_buckets'] = dict(sorted(buckets.items()))
        style['len_avg'] = round(sum(lens) / max(1, len(lens)), 1)
        style['len_p50'] = sorted(lens)[len(lens) // 2] if lens else 0
        style['reply_type'] = dict(collections.Counter(r['meta'].get('reply_type', '') for r in train).most_common())
        neg = sum(1 for r in train if r['meta'].get('reply_type') == '不回')
        style['neg_ratio'] = round(neg / max(1, len(train)), 3)
        long_short = sum(
            1 for r in train
            if r['messages'][-2]['role'] == 'user' and len(r['messages'][-2]['content']) >= 15
            and r['meta']['len'] <= 10)
        style['long_q_short_a'] = long_short
        style['long_q_short_a_ratio'] = round(
            long_short / max(1, sum(1 for r in train if r['messages'][-2]['role'] == 'user'
                                    and len(r['messages'][-2]['content']) >= 15)), 3)
        print('  【拟人度】' + json.dumps(style, ensure_ascii=False))
    stats = {
        'at': time.strftime('%Y-%m-%d %H:%M:%S'),
        'train': len(train), 'val': len(val), 'raw_after_dedupe': len(msgs),
        'style_only': bool(a.style_only),
        'style': style,
        'by_scope': dict(src_cnt), 'by_source_file': dict(srcfile_cnt), 'by_speaker': dict(speaker_cnt),
        'by_turns': dict(sorted(turn_cnt.items())),
        'avg_target_chars': round(sum(r['meta']['len'] for r in train) / max(1, len(train)), 1),
        'avg_turns': round(sum(len(r['messages']) - 2 for r in train) / max(1, len(train)), 1),
        'session_gap_min': a.session_gap, 'reply_gap_min': a.reply_gap,
        'val_mode': a.val_mode,
        'split': split_info,
        'checks': chk,
        'filtered': dict(stat),
    }
    json.dump(stats, open(os.path.join(a.out, 'stats.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    print('[4/4] ' + json.dumps(stats, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
