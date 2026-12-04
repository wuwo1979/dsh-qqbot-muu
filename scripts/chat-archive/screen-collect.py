#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
screen-collect.py — 「土办法」：截图 + 本地 OCR，把聊天窗口里看得见的文字逐屏记下来

为什么要有它：微信 4.x / QQNT 的库是 SQLCipher，拿不到密钥就读不了（今天已验证两种
思路都失败）。但窗口里显示的正文，人眼能看、本地 OCR 也能读 —— 全程不联网、不上传。

安全性：只读屏幕 + 可选滚轮滚动；不点任何按钮、不发送任何消息；图片默认用完即删，
只留文本。所有产物落在 data/chat-archive/screen/（已在 .gitignore 的 data/ 下）。

用法：
  python scripts/chat-archive/screen-collect.py --list
  python scripts/chat-archive/screen-collect.py --title 启星 --shots 1 --dry-run
  python scripts/chat-archive/screen-collect.py --title 启星 --shots 60 --scroll
"""
from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as wt
import hashlib
import io
import json
import os
import sys
import time

import requests
from PIL import ImageGrab

user32 = ctypes.WinDLL('user32', use_last_error=True)
OCR_URL = 'http://127.0.0.1:8188/ocr'
OUT_ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
                        'data', 'chat-archive', 'screen')


def list_windows() -> list[tuple[int, str, tuple[int, int, int, int]]]:
    out = []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def cb(hwnd, _l):
        if not user32.IsWindowVisible(hwnd):
            return True
        n = user32.GetWindowTextLengthW(hwnd)
        if n <= 0:
            return True
        buf = ctypes.create_unicode_buffer(n + 1)
        user32.GetWindowTextW(hwnd, buf, n + 1)
        title = buf.value.strip()
        if title:
            r = wt.RECT()
            user32.GetWindowRect(hwnd, ctypes.byref(r))
            out.append((hwnd, title, (r.left, r.top, r.right - r.left, r.bottom - r.top)))
        return True

    user32.EnumWindows(cb, 0)
    return out


def find_window(sub: str):
    for hwnd, title, rect in list_windows():
        if sub in title and rect[2] > 300 and rect[3] > 300:
            return hwnd, title, rect
    return None


def show_window(hwnd: int):
    user32.ShowWindow(hwnd, 9)      # SW_RESTORE
    user32.SetForegroundWindow(hwnd)
    time.sleep(0.35)


def grab(rect, crop_left_pct: float = 0.0):
    x, y, w, h = rect
    box = (x + int(w * crop_left_pct / 100), y, x + w, y + h)
    return ImageGrab.grab(bbox=box, all_screens=True)


def ocr(img) -> dict:
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    buf.seek(0)
    r = requests.post(OCR_URL, files={'file': ('shot.png', buf, 'image/png')},
                      data={'model': 'paddleocr'}, timeout=180)
    r.raise_for_status()
    return r.json()


def scroll_at(rect, clicks: int = -3):
    x, y, w, h = rect
    user32.SetCursorPos(x + w // 2, y + h // 2)
    for _ in range(abs(clicks)):
        user32.mouse_event(0x0800, 0, 0, 120 if clicks > 0 else -120, 0)  # MOUSEEVENTF_WHEEL
        time.sleep(0.05)
    time.sleep(0.45)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--list', action='store_true')
    ap.add_argument('--title', default='')
    ap.add_argument('--shots', type=int, default=1)
    ap.add_argument('--scroll', action='store_true', help='每屏后向上滚(看更早的消息)')
    ap.add_argument('--wheel', type=int, default=-3, help='滚轮格数(负=向上)')
    ap.add_argument('--dry-run', action='store_true', help='只截一张、不写文件')
    ap.add_argument('--crop-left', type=float, default=0.0, help='裁掉左侧会话列表百分比')
    ap.add_argument('--min-score', type=float, default=0.5)
    a = ap.parse_args()

    if a.list:
        for hwnd, title, rect in list_windows():
            print(f'{hwnd:>10}  {rect[2]}x{rect[3]:<5} {title[:60]}')
        return
    if not a.title:
        print('要用 --title 指定窗口（先 --list 看看）'); return

    w = find_window(a.title)
    if not w:
        print('没找到窗口:', a.title); return
    hwnd, title, rect = w
    print('窗口:', title, rect)
    show_window(hwnd)

    conv = title.replace('/', '_').replace('\\', '_')[:40]
    out_dir = os.path.join(OUT_ROOT, conv)
    if not a.dry_run:
        os.makedirs(out_dir, exist_ok=True)
    out_file = os.path.join(out_dir, 'ocr-%s.jsonl' % time.strftime('%Y%m%d'))
    seen = set()
    no_new = 0
    t0 = time.time()
    for i in range(a.shots):
        img = grab(rect, a.crop_left)
        t1 = time.time()
        res = ocr(img)
        lines = [x for x in res.get('lines', []) if float(x.get('score', 0)) >= a.min_score]
        new = []
        for ln in lines:
            key = hashlib.md5(ln['text'].encode('utf-8')).hexdigest()
            if key in seen:
                continue
            seen.add(key)
            new.append({'t': ln['text'], 'y': round(ln['box'][0][1], 1), 's': ln.get('score')})
        print(f'[{i+1}/{a.shots}] OCR {len(lines)} 行，新 {len(new)} 行，{(time.time()-t1):.1f}s')
        if not a.dry_run:
            with open(out_file, 'a', encoding='utf-8') as f:
                f.write(json.dumps({'at': time.strftime('%Y-%m-%d %H:%M:%S'), 'shot': i,
                                    'lines': new}, ensure_ascii=False) + '\n')
        no_new = no_new + 1 if not new else 0
        if a.dry_run:
            print(json.dumps([x['text'] for x in lines][:20], ensure_ascii=False))
            break
        if a.scroll:
            scroll_at(rect, a.wheel)
        if no_new >= 3:
            print('连续 3 屏没有新内容，停（可能到顶了）')
            break
    print(f'完成，用时 {time.time()-t0:.0f}s，累计 {len(seen)} 行，输出 {out_file if not a.dry_run else "(dry-run)"}')


if __name__ == '__main__':
    sys.exit(main())
