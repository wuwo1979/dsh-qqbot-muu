#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
qce-pull.py — 从本机 QQ Chat Exporter（NapCat Framework）拉一个会话的全部历史文字

为什么不用它的「导出任务」：实测长会话导出会卡在 55% 不动（卡在资源下载/打包）。
这里改走 /api/messages/fetch 分页接口，按月切时间窗（接口单次总数上限 5000），
自己去重、自己落盘，纯文字、可断点续跑。

用法：
  python scripts/chat-archive/qce-pull.py --peer-uid u_xxx --peer-uin 2905608061 \
      --name 启星 --out f:/qqbot/archive/chat/qq-qixing

产物：
  <out>/messages.jsonl   一条消息一行（含 text / time / sender / type）
  <out>/chat.txt         人读版：2024-01-02 03:04 木囿: 内容
  <out>/state.json       已拉完的月份（断点续跑）
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

BASE = 'http://127.0.0.1:40653'
TZ = timezone.utc


def post(path, payload, token, timeout=60):
    req = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode(),
        headers={'content-type': 'application/json', 'authorization': 'Bearer ' + token},
        method='POST',
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8', 'ignore'))


def elem_text(el):
    """把 elements 里能读的文字/占位提出来"""
    if not isinstance(el, dict):
        return ''
    t = el.get('textElement')
    if t and t.get('content'):
        return str(t['content'])
    if el.get('faceElement'):
        return '[表情]'
    if el.get('marketFaceElement'):
        return '[表情包]'
    if el.get('picElement'):
        return '[图片]'
    if el.get('pttElement'):
        return '[语音]'
    if el.get('videoElement'):
        return '[视频]'
    if el.get('fileElement'):
        return '[文件]'
    if el.get('replyElement'):
        return '[回复]'
    if el.get('arkElement') or el.get('structElement'):
        return '[卡片]'
    return ''


def msg_text(m):
    parts = []
    for el in (m.get('elements') or []):
        s = elem_text(el)
        if s:
            parts.append(s)
    return ''.join(parts).strip()


def fmt_time(ts):
    try:
        return datetime.fromtimestamp(int(ts), TZ).astimezone().strftime('%Y-%m-%d %H:%M:%S')
    except Exception:
        return str(ts)


def chunk_windows(start_year=2022, start_month=1, days=5):
    """按 5 天切片。

    为什么不用整月：实测 /api/messages/fetch 单次查询只回 400 条左右
    （2026-11 实际 488 条，整月窗口只拿到 400；换成 limit=100 又只回 100 条），
    所以靠**时间切片**把每次查询压到 400 条以内，才拿得全。
    """
    now = datetime.now()
    cur = datetime(start_year, start_month, 1)
    while cur <= now:
        nxt = cur + timedelta(days=days)
        yield (cur.strftime('%Y-%m-%d'),
               int(cur.timestamp() * 1000),
               int((nxt - timedelta(milliseconds=1)).timestamp() * 1000))
        cur = nxt


def fetch_window(peer, a, b, token, limit=100):
    out, page = [], 1
    while True:
        j = post('/api/messages/fetch',
                 {'peer': peer, 'page': page, 'limit': limit,
                  'filter': {'startTime': a, 'endTime': b}}, token)
        if not j.get('success'):
            raise RuntimeError('fetch failed: %s' % j.get('error'))
        d = j['data']
        got = d.get('messages') or []
        out.extend(got)
        # 不能信 hasNext：实测 total=203 时第 2 页就返回 hasNext=false，会少 3 条。
        # 只有「不满一页 / 空页」才是真的到底。
        if len(got) < limit or not got:
            break
        page += 1
        if page > 40:  # 单窗口最多 4000 条
            break
        time.sleep(0.12)
    return out


CAP = 400  # 接口单次查询实测只回 400 条（2026-11 实际 488 条，只拿到 400）


def gather(peer, a, b, token, depth=0):
    """拉一个时间窗；命中 400 上限就二分时间，避免静默截断"""
    msgs = fetch_window(peer, a, b, token)
    if len(msgs) >= CAP and depth < 6 and (b - a) > 2 * 86400000:
        mid = (a + b) // 2
        return gather(peer, a, mid, token, depth + 1) + gather(peer, mid + 1, b, token, depth + 1)
    return msgs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--token', required=True)
    ap.add_argument('--peer-uid', required=True)
    ap.add_argument('--peer-uin', default='')
    ap.add_argument('--name', default='')
    ap.add_argument('--out', required=True)
    ap.add_argument('--from-year', type=int, default=2022)
    ap.add_argument('--from-month', type=int, default=1)
    ap.add_argument('--force-from', default='', help='从某月(YYYY-MM)起重拉，忽略断点（用来自动补截断的月份）')
    a = ap.parse_args()

    os.makedirs(a.out, exist_ok=True)
    db = os.path.join(a.out, 'messages.jsonl')
    st = os.path.join(a.out, 'state.json')
    seen = set()
    if os.path.exists(db):
        with open(db, encoding='utf-8') as f:
            for line in f:
                try:
                    seen.add(json.loads(line)['id'])
                except Exception:
                    pass
    done = set()
    if os.path.exists(st):
        try:
            done = set(json.load(open(st, encoding='utf-8')).get('months') or [])
        except Exception:
            done = set()

    peer = {'chatType': 1, 'peerUid': a.peer_uid, 'peerUin': a.peer_uin, 'name': a.name}
    total_new = 0
    for key, s, e in chunk_windows(a.from_year, a.from_month):
        if key in done and not (a.force_from and key >= a.force_from):
            continue
        msgs = gather(peer, s, e, a.token)
        fresh = []
        for m in msgs:
            mid = str(m.get('msgId') or '')
            if not mid or mid in seen:
                continue
            txt = msg_text(m)
            seen.add(mid)
            fresh.append({
                'id': mid,
                'time': int(m.get('msgTime') or 0),
                'time_str': fmt_time(m.get('msgTime')),
                'sender': m.get('sendNickName') or '',
                'sender_uid': m.get('senderUid') or '',
                'type': int(m.get('msgType') or 0),
                'text': txt,
            })
        fresh.sort(key=lambda x: x['time'])
        if fresh:
            with open(db, 'a', encoding='utf-8') as f:
                for r in fresh:
                    f.write(json.dumps(r, ensure_ascii=False) + '\n')
            total_new += len(fresh)
        done.add(key)
        json.dump({'months': sorted(done)}, open(st, 'w', encoding='utf-8'), ensure_ascii=False)
        print('%s: +%d (本月 %d 条, 累计新增 %d)' % (key, len(fresh), len(msgs), total_new), flush=True)

    # 出人读版
    rows = []
    with open(db, encoding='utf-8') as f:
        for line in f:
            try:
                r = json.loads(line)
            except Exception:
                continue
            if r.get('text'):
                rows.append(r)
    rows.sort(key=lambda x: x['time'])
    with open(os.path.join(a.out, 'chat.txt'), 'w', encoding='utf-8') as f:
        for r in rows:
            f.write('%s %s: %s\n' % (r.get('time_str'), r.get('sender'), r['text']))
    print('done: %d 条有文字的消息 -> %s/chat.txt' % (len(rows), a.out), flush=True)


if __name__ == '__main__':
    sys.exit(main())
