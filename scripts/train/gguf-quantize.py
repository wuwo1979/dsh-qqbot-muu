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

# 2026-12-05 修：原来 --qtype 只认 Q8_0，其余一律落成 Q4_0 —— 所谓"Q4_K_M"其实是 Q4_0，
# 质量崩掉（鲸鲸×40）就是它。现在按 llama.cpp 的 K 系列规则映射：
# Q4_K_M / Q5_K_M 的 _M 指"敏感层用更高的 Q6_K"，其余用主体类型。
K_MIX = {
    'Q4_K_M': (QT.Q4_K, QT.Q6_K),
    'Q5_K_M': (QT.Q5_K, QT.Q6_K),
    'Q6_K': (QT.Q6_K, QT.Q6_K),
}
# llama.cpp 里这几个张量对量化最敏感（attention value / ffn_down / 输出层 / 词嵌入）
SENSITIVE = ('attn_v', 'ffn_down', 'output.weight', 'token_embd')


def pick_qtype(name: str, data: np.ndarray, qt: QT = QT.Q8_0, qhi: QT | None = None) -> QT | None:
    """返回量化类型；None 表示保持原样（norm 这类 1D 权重）。

    K 系列要求每行长度是 256 的倍数（QK_K），普通量化是 32，不满足就保留原精度。
    """
    if data.ndim < 2:
        return None
    need = 256 if qt in (QT.Q4_K, QT.Q5_K, QT.Q6_K) else 32
    if data.shape[-1] % need != 0:
        return None
    if qhi is not None and any(k in name for k in SENSITIVE):
        return qhi
    return qt


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--dst', required=True)
    ap.add_argument('--qtype', default='Q8_0', help='Q8_0 / Q4_0 / Q5_0 / Q5_1 / Q4_K_M / Q5_K_M / Q6_K（K 系列需要 llama-quantize.exe，纯 Python 不支持）')
    a = ap.parse_args()
    name_up = str(a.qtype).upper()
    if name_up == 'Q8_0':
        qt_main, qt_hi = QT.Q8_0, None
    elif name_up == 'Q4_0':
        qt_main, qt_hi = QT.Q4_0, None
    elif name_up == 'Q5_0':
        qt_main, qt_hi = QT.Q5_0, None
    elif name_up == 'Q5_1':
        qt_main, qt_hi = QT.Q5_1, None
    elif name_up in K_MIX:
        qt_main, qt_hi = K_MIX[name_up]
    else:
        raise SystemExit(f'不支持的量化类型：{a.qtype}（可选 Q8_0 / Q4_0 / Q4_K_M / Q5_K_M / Q6_K）')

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

    print('[2/3] 量化张量（K 系列按敏感层混档，norm 保持 F32）')
    stats = {'q4': 0, 'q6': 0, 'keep': 0}
    for i, t in enumerate(r.tensors):
        data = t.data
        qt = pick_qtype(t.name, data, qt_main, qt_hi)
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
