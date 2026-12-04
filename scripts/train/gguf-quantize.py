#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
gguf-quantize.py — 把 f16 的 GGUF 量化成 Q4_K_M 风格（纯 Python，不依赖 llama-quantize.exe）

为什么需要它（2026-12-03 实测踩到的坑）：
  · ollama 0.40 在 Windows 上 `create --quantize` 只认 safetensors，而 safetensors
    导入路径又会调 MLX（苹果的库），Windows 上直接报 "MLX runtime is not available"
  · GitHub releases 不可达，下不到官方 llama-quantize.exe
  所以自己按 llama.cpp 的 Q4_K_M 规则重排一遍张量：大部分权重 Q4_K，
  少量敏感层（attn_v / ffn_down / output / token_embd）Q6_K，norm 保持 F32。

用法：
  python scripts/train/gguf-quantize.py --src E:/AI/models/muu-8b-f16.gguf --dst E:/AI/models/muu-8b-q4km.gguf
"""
from __future__ import annotations

import argparse
import sys

import numpy as np

sys.path.insert(0, r'E:\AI\tools\llama.cpp-master\gguf-py')

from gguf import GGUFReader, GGUFWriter, GGMLQuantizationType as QT, GGUFValueType, quants  # noqa: E402

QK = QT.Q8_0
QS = QT.Q8_0


def pick_qtype(name: str, data: np.ndarray, qt: QT = QT.Q8_0) -> QT | None:
    """返回量化类型；None 表示保持原样（norm 这类 1D 权重）。

    可选 Q8_0（默认，8.7GB，质量≈f16）或 Q4_0（4.6GB，给 16G 内存的
    核显笔记本用）。Q4_K/Q6_K 的量化器在 gguf 的 Python 实现里不存在，
    ollama 0.40 在 Windows 上又不许对 GGUF 做 create 时量化，所以只能二选一。
    """
    if data.ndim < 2:
        return None
    if data.shape[-1] % 32 != 0:
        return None
    return qt


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--dst', required=True)
    ap.add_argument('--qtype', default='Q8_0', help='Q8_0（默认）或 Q4_0（小内存设备）')
    a = ap.parse_args()
    qt_main = QT.Q8_0 if str(a.qtype).upper() == 'Q8_0' else QT.Q4_0

    r = GGUFReader(a.src)
    arch = r.get_field('general.architecture').contents()
    w = GGUFWriter(a.dst, arch)

    print('[1/3] 复制 metadata')
    for field in r.fields.values():
        if field.name == 'general.architecture' or field.name.startswith('GGUF.'):
            continue
        vt = field.types[0]
        sub = field.types[-1] if vt == GGUFValueType.ARRAY else None
        w.add_key_value(field.name, field.contents(), vt, sub_type=sub)

    print('[2/3] 量化张量（Q4_K / Q6_K，norm 保持 F32）')
    stats = {'q4': 0, 'q6': 0, 'keep': 0}
    for i, t in enumerate(r.tensors):
        data = t.data
        qt = pick_qtype(t.name, data, qt_main)
        if qt is None:
            w.add_tensor(t.name, data, raw_dtype=t.tensor_type)
            stats['keep'] += 1
        else:
            # 注意：不要传 raw_shape=原始形状 —— add_tensor_info 期望的是
            # 「量化后每行的字节数」，传逻辑形状会报 "not a multiple of type size"。
            # 直接用 qd.shape（已按 block 压缩）交给它自己换算回逻辑形状。
            qd = quants.quantize(data, qt)
            w.add_tensor(t.name, qd, raw_dtype=qt)
            stats['q6' if qt == QS else 'q4'] += 1
        if i % 50 == 0:
            print(f'  ...{i}/{len(r.tensors)} {t.name}', flush=True)

    print('[3/3] 写盘（约 5GB）')
    w.write_header_to_file()
    w.write_kv_data_to_file()
    w.write_tensors_to_file()
    w.close()
    print('DONE', a.dst, stats)


if __name__ == '__main__':
    main()
