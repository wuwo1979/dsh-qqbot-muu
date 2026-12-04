#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
gguf-to-hf.py — 把 ollama 里的 GGUF 反量化回 HF safetensors（只为微调用）

为什么需要它（2026-12-03 实测）：
  huihui-ai/Qwen3-8B-abliterated 在 HF 上是 gated（要申请），hf-mirror 全超时，
  modelscope 没有镜像 —— 唯一拿得到的 abliterated 权重，就是 ollama 里已经
  下好的 Q4_K_M。Q4_K 反量化到 f16 的精度损失很小（8B 上约 1%），
  再用 QLoRA 训出来的模型，人味（不端着、不拒答）这部分特性是保住的。

用法：
  python scripts/train/gguf-to-hf.py --gguf <blob> --meta E:/AI/models/Qwen3-8B-meta --out E:/AI/models/Qwen3-8B-abliterated-hf
  python scripts/train/gguf-to-hf.py --gguf <blob> --list      # 只看 tensor 名，验证映射
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys

import numpy as np


def map_name(n: str) -> str | None:
    """GGUF（llama.cpp 命名）→ HF（transformers 命名）"""
    if n == 'token_embd.weight':
        return 'model.embed_tokens.weight'
    if n == 'output_norm.weight':
        return 'model.norm.weight'
    if n == 'output.weight':
        return 'lm_head.weight'
    if not n.startswith('blk.'):
        return None
    parts = n.split('.')
    i = parts[1]
    rest = '.'.join(parts[2:])
    table = {
        'attn_q.weight': 'self_attn.q_proj.weight',
        'attn_k.weight': 'self_attn.k_proj.weight',
        'attn_v.weight': 'self_attn.v_proj.weight',
        'attn_output.weight': 'self_attn.o_proj.weight',
        'attn_q_norm.weight': 'self_attn.q_norm.weight',
        'attn_k_norm.weight': 'self_attn.k_norm.weight',
        'attn_norm.weight': 'input_layernorm.weight',
        'ffn_norm.weight': 'post_attention_layernorm.weight',
        'ffn_gate.weight': 'mlp.gate_proj.weight',
        'ffn_up.weight': 'mlp.up_proj.weight',
        'ffn_down.weight': 'mlp.down_proj.weight',
    }
    if rest not in table:
        return None
    return f'model.layers.{i}.{table[rest]}'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--gguf', required=True)
    ap.add_argument('--meta', default='E:/AI/models/Qwen3-8B-meta')
    ap.add_argument('--out', default='E:/AI/models/Qwen3-8B-abliterated-hf')
    ap.add_argument('--list', action='store_true')
    a = ap.parse_args()

    from gguf import GGUFReader, quants
    import torch
    from safetensors.torch import save_file

    print('[1/4] 打开 GGUF（5GB，映射不读全量）')
    r = GGUFReader(a.gguf, 'r')
    print('  tensors =', len(r.tensors))

    if a.list:
        for t in r.tensors[:40]:
            print(f'  {t.name:38s} {str(t.tensor_type):16s} {list(t.shape)}')
        unknown = [t.name for t in r.tensors if map_name(t.name) is None]
        print('未映射:', unknown[:10], '共', len(unknown))
        return

    print('[2/4] 反量化 + 改名（16GB 内存，约 3~6 分钟）')
    out = {}
    for k, t in enumerate(r.tensors):
        hf = map_name(t.name)
        if hf is None:
            print('  [skip]', t.name)
            continue
        arr = t.data
        if t.tensor_type.name.startswith('Q'):
            arr = quants.dequantize(arr, t.tensor_type)   # → float32
        w = torch.from_numpy(np.asarray(arr, dtype=np.float32).copy()).to(torch.float16)
        if t.name == 'token_embd.weight' and 'lm_head.weight' not in out:
            out['lm_head.weight'] = w.clone()
        out[hf] = w
        if k % 60 == 0:
            print(f'  ...{k}/{len(r.tensors)}', flush=True)

    print('[3/4] 写 safetensors')
    os.makedirs(a.out, exist_ok=True)
    save_file(out, os.path.join(a.out, 'model.safetensors'), metadata={'format': 'pt'})

    print('[4/4] 拷 config / tokenizer（同词表，直接复用 Qwen3-8B 的）')
    for fn in os.listdir(a.meta):
        if fn.endswith(('.json', '.txt', '.jinja', '.model')) and not fn.startswith('model') and fn != 'model.safetensors.index.json':
            src = os.path.join(a.meta, fn)
            if os.path.isfile(src):
                shutil.copy2(src, os.path.join(a.out, fn))
    print('DONE →', a.out, ' 文件数', len(os.listdir(a.out)))


if __name__ == '__main__':
    main()
