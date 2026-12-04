#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
merge-lora.py — 把训练好的 LoRA 合并回基座，产出可直接转 GGUF 的 f16 权重

为什么在 CPU 上合并：基座 bf16/f16 是 16GB，显卡只剩不到 5GB 余量，
放 GPU 会 OOM；CPU 合并慢几分钟但稳。

用法（WSL）：
  /opt/train/bin/python scripts/train/merge-lora.py \
    --base /opt/models/Qwen3-8B-abliterated-hf \
    --lora /opt/train/out \
    --out  /mnt/e/AI/models/Qwen3-8B-muu-merged
"""
from __future__ import annotations

import argparse
import os

import torch


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='/opt/models/Qwen3-8B-abliterated-hf')
    ap.add_argument('--lora', default='/opt/train/out')
    ap.add_argument('--out', default='/mnt/e/AI/models/Qwen3-8B-muu-merged')
    a = ap.parse_args()

    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import PeftModel

    print('[1/3] 读 tokenizer')
    tok = AutoTokenizer.from_pretrained(a.base, trust_remote_code=True)

    print('[2/3] CPU 加载基座（16GB）+ 合并 LoRA')
    base = AutoModelForCausalLM.from_pretrained(
        a.base, torch_dtype=torch.float16, device_map='cpu', trust_remote_code=True, low_cpu_mem_usage=True,
    )
    model = PeftModel.from_pretrained(base, a.lora, device_map='cpu')
    model = model.merge_and_unload()

    print('[3/3] 保存（分片 4GB）')
    os.makedirs(a.out, exist_ok=True)
    model.save_pretrained(a.out, safe_serialization=True, max_shard_size='4GB')
    tok.save_pretrained(a.out)
    print('DONE →', a.out)


if __name__ == '__main__':
    main()
