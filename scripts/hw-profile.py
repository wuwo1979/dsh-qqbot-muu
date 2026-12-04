#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
hw-profile.py — 这台机器到底能跑到多大的本地模型？（小白也能看懂的上限推荐）

为什么要有（2026-12-02 主人要求）：
  "有的用户拿核显 + 16G 内存跑 7B，理论能跑但也就那样" —— 所以不能只给"能/不能"，
  要给「推荐档位 + 预期速度 + 不建议的原因」，并能一键写进 local-llm-config.json。

用法：
  python scripts/hw-profile.py            # 只诊断 + 推荐
  python scripts/hw-profile.py --write    # 顺便把推荐写进扩展配置（自动备份）
  python scripts/hw-profile.py --json     # 机器可读
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CFG = os.path.join(ROOT, 'dshqqbot', '.qqbot-extensions', 'local-llm-config.json')


def sh(cmd: list[str], timeout=8) -> str:
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                           creationflags=0x08000000)
        return (r.stdout or '').strip()
    except Exception:
        return ''


def gpu_info() -> list[dict]:
    out = []
    txt = sh(['nvidia-smi', '--query-gpu=name,memory.total,memory.used', '--format=csv,noheader,nounits'])
    for line in txt.splitlines():
        parts = [p.strip() for p in line.split(',')]
        if len(parts) >= 2:
            try:
                out.append({'name': parts[0], 'vram_mb': int(float(parts[1])),
                            'used_mb': int(float(parts[2])) if len(parts) > 2 else None})
            except ValueError:
                pass
    if not out:
        # 没有 nvidia-smi：看看是不是 AMD/Intel/核显
        w = sh(['powershell', '-NoProfile', '-Command',
                "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name"])
        out = [{'name': n.strip(), 'vram_mb': 0, 'used_mb': None, 'integrated': True}
               for n in w.splitlines() if n.strip()]
    return out


def ram_gb() -> float:
    class MEMORYSTATUSEX(ctypes.Structure):
        _fields_ = [('dwLength', ctypes.c_ulong), ('dwMemoryLoad', ctypes.c_ulong),
                    ('ullTotalPhys', ctypes.c_ulonglong), ('ullAvailPhys', ctypes.c_ulonglong),
                    ('ullTotalPageFile', ctypes.c_ulonglong), ('ullAvailPageFile', ctypes.c_ulonglong),
                    ('ullTotalVirtual', ctypes.c_ulonglong), ('ullAvailVirtual', ctypes.c_ulonglong),
                    ('ullAvailExtendedVirtual', ctypes.c_ulonglong)]
    m = MEMORYSTATUSEX()
    m.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
    return round(m.ullTotalPhys / 1024 ** 3, 1)


def ollama_models() -> list[str]:
    try:
        import urllib.request
        j = json.loads(urllib.request.urlopen('http://127.0.0.1:11434/api/tags', timeout=3).read())
        return [m['name'] for m in j.get('models', [])]
    except Exception:
        return []


def recommend(vram_gb: float, ram: float, integrated: bool) -> dict:
    """返回推荐档位。经验值，按 Q4_K_M 量化、2048 上下文估。"""
    if integrated or vram_gb <= 0:
        if ram >= 32:
            return dict(tier='CPU/核显·保守', params='3B', quant='Q4_K_M',
                        speed='约 4~8 tok/s（纯 CPU）', model_hint='qwen2.5:3b',
                        note='核显/无独显：7B 也能"跑起来"，但 2~4 tok/s、风扇狂转、聊两句就卡；建议 3B 或直接用云')
        if ram >= 16:
            return dict(tier='CPU/核显·最低', params='1.5B~3B', quant='Q4_K_M',
                        speed='约 2~5 tok/s', model_hint='qwen2.5:1.5b',
                        note='16G 内存 + 核显：7B 理论可跑但体验很差（每次回复 30s+），只适合极简短句')
        return dict(tier='不建议本地', params='—', quant='—', speed='—', model_hint='',
                    note='内存 <16G：本地 7B 会频繁换页，建议直接用云端')
    if vram_gb >= 20:
        return dict(tier='旗舰', params='32B~35B(MoE)', quant='Q4', speed='约 20~40 tok/s',
                    model_hint='qwen3.6-35b-a3b', note='可常驻大模型；注意与 TTS/出图抢显存')
    if vram_gb >= 14:
        return dict(tier='高', params='14B', quant='Q4_K_M', speed='约 15~25 tok/s',
                    model_hint='qwen2.5:14b', note='14B 性价比最高的一档，性格/常识都不错')
    if vram_gb >= 10:
        return dict(tier='中高', params='8B~9B', quant='Q5_K_M', speed='约 25~40 tok/s',
                    model_hint='qwen3:8b', note='8B Q5 比 Q4 更稳，显存刚好够')
    if vram_gb >= 7:
        return dict(tier='中', params='7B~8B', quant='Q4_K_M', speed='约 25~45 tok/s',
                    model_hint='qwen3:8b', note='7/8B Q4 是甜点档，聊天足够')
    if vram_gb >= 5:
        return dict(tier='入门', params='3B~4B', quant='Q4_K_M', speed='约 30~50 tok/s',
                    model_hint='qwen2.5:3b', note='显存 5~7G：4B 刚好，7B 会溢出到内存变慢')
    return dict(tier='入门', params='1.5B~3B', quant='Q4_K_M', speed='约 40~60 tok/s',
                model_hint='qwen2.5:1.5b', note='显存 <5G：只建议 3B 以下')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--write', action='store_true')
    a = ap.parse_args()

    gpus = gpu_info()
    ram = ram_gb()
    best = max(gpus, key=lambda g: g.get('vram_mb') or 0) if gpus else {'name': '未知', 'vram_mb': 0}
    vram = round((best.get('vram_mb') or 0) / 1024, 1)
    rec = recommend(vram, ram, bool(best.get('integrated')) or vram <= 0)
    models = ollama_models()
    rep = {
        'at': time.strftime('%Y-%m-%d %H:%M:%S'),
        'cpu_cores': os.cpu_count(),
        'ram_gb': ram,
        'gpus': gpus,
        'vram_gb': vram,
        'recommend': rec,
        'ollama_models': models,
        'fits': [m for m in models if rec.get('model_hint') and rec['model_hint'].split(':')[0] in m],
    }
    if a.json:
        print(json.dumps(rep, ensure_ascii=False, indent=2))
    else:
        print('=' * 56)
        print('本机硬件画像  ' + rep['at'])
        print('=' * 56)
        print(f"CPU 核心 {rep['cpu_cores']} | 内存 {ram} GB")
        for g in gpus:
            print(f"显卡 {g.get('name')}  " + (f"{round((g.get('vram_mb') or 0)/1024,1)} GB 显存" if g.get('vram_mb') else '(共享/核显)'))
        r = rec
        print('\n推荐档位：' + r['tier'] + f"  →  {r['params']} {r['quant']}")
        print('预期速度：' + r['speed'])
        print('参考模型：' + (r['model_hint'] or '—'))
        print('说明：' + r['note'])
        if models:
            print('\n本机 ollama 已有：' + ', '.join(models[:10]))
    if a.write:
        try:
            cfg = json.load(open(CFG, encoding='utf-8'))
        except Exception:
            cfg = {}
        bak = CFG + '.bak-' + time.strftime('%Y%m%d-%H%M%S')
        try:
            shutil.copy2(CFG, bak)
        except Exception:
            pass
        cfg['_hw_recommend'] = rec
        cfg['_hw_checked_at'] = rep['at']
        if models and rec.get('model_hint'):
            hit = [m for m in models if rec['model_hint'].split(':')[0] in m]
            if hit:
                cfg['provider'] = 'ollama'
                cfg['baseUrl'] = 'http://127.0.0.1:11434'
                cfg['model'] = hit[0]
        json.dump(cfg, open(CFG, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
        print('\n已写入配置（备份 ' + os.path.basename(bak) + '）：model=' + str(cfg.get('model')))
    return 0


if __name__ == '__main__':
    sys.exit(main())
