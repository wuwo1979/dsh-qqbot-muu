#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
train-lora.py — 给「小家/小蓝」做 QLoRA 风格微调（8B，单卡 22GB）

为什么是自己写而不是拉一套 LLaMA-Factory：
  数据集只有 3k 条、目标是"说话更像人"而不是灌知识，参数越少越不容易把
  原本的人味训没。这里把关键项都摆在命令行上，跑之前能看懂每一格。

数据：archive/sft4/dataset/{train,val}.jsonl，每行 {"messages":[system,user,assistant],...}
做法：
  · 4bit 量化加载基座（nf4 + double quant），LoRA 只训注意力和 MLP 的投影
  · 用基座自己的 chat template 拼文本（enable_thinking=False，否则 Qwen3 会
    学到"每条都先想一大段"，线上就变成只思考不说话）
  · 超长样本从左边截：保住末尾的 assistant 回复（那才是要学的东西）

用法：
  python scripts/train/train-lora.py --smoke          # 只跑 6 步，验证链路（约 2 分钟）
  python scripts/train/train-lora.py                  # 正式训练（3 epoch）
"""
from __future__ import annotations

import argparse
import inspect
import json
import os
import subprocess
import sys
import time

import torch
from transformers import TrainerCallback


def _gpu_line() -> str:
    """nvidia-smi 读温度/占用；WSL 里同样可用。失败就返回空串（不影响训练）。"""
    try:
        out = subprocess.check_output(
            ['nvidia-smi',
             '--query-gpu=temperature.gpu,utilization.gpu,memory.used,memory.total',
             '--format=csv,noheader,nounits'],
            timeout=2, stderr=subprocess.DEVNULL).decode('utf-8', 'ignore').strip().splitlines()[0]
        t, u, mu, mt = [x.strip() for x in out.split(',')]
        return f'GPU {t}°C {u}% {float(mu) / 1024:.1f}/{float(mt) / 1024:.1f}GB'
    except Exception:
        return ''


class ProgressPrinter(TrainerCallback):
    """每一步都打进度条：百分比 + 已用/剩余 + loss + GPU 温度。

    为什么不用 tqdm：训练常被重定向到日志文件（非 TTY），tqdm 会整条静默，
    这正是"看不到进度"的原因。这里直接 print + flush，同时写一份到 out/train-progress.log。
    """

    def __init__(self, every: int = 1, log_path: str = ''):
        self.every = max(1, int(every))
        self.log_path = log_path
        self.t0 = 0.0
        self.total = 0
        self._gpu = ''
        self._gpu_at = 0.0

    def _emit(self, line: str) -> None:
        print(line, flush=True)
        if not self.log_path:
            return
        try:
            with open(self.log_path, 'a', encoding='utf-8') as f:
                f.write(line + '\n')
        except Exception:
            pass

    def on_train_begin(self, args, state, control, **kwargs):
        self.t0 = time.time()
        self.total = int(state.max_steps or args.max_steps or 0)
        self._emit(f'[训练开始] 总步数 {self.total} | batch {args.per_device_train_batch_size}'
                   f' × 累积 {args.gradient_accumulation_steps} | lr {args.learning_rate}')

    def on_step_end(self, args, state, control, **kwargs):
        step = int(state.global_step or 0)
        if step % self.every or not self.total:
            return
        now = time.time()
        el = now - self.t0
        eta = (el / step) * (self.total - step) if step else 0.0
        pct = 100.0 * step / self.total
        width = 24
        bar = '█' * int(width * step / self.total) + '░' * (width - int(width * step / self.total))
        loss = '—'
        for rec in reversed(state.log_history):
            if 'loss' in rec:
                loss = f"{rec['loss']:.3f}"
                break
        if now - self._gpu_at > 10:
            self._gpu = _gpu_line()
            self._gpu_at = now
        gpu = f' | {self._gpu}' if self._gpu else ''
        self._emit(f'[{bar}] {pct:5.1f}%  step {step}/{self.total} | '
                   f'已用 {el / 60:5.1f}min 剩 {eta / 60:5.1f}min | loss {loss}{gpu}')

    def on_train_end(self, args, state, control, **kwargs):
        el = time.time() - self.t0
        self._emit(f'[训练结束] {int(state.global_step or 0)} 步，用时 {el / 60:.1f} 分钟')


def build_rows(path: str, tok, max_len: int) -> list[dict]:
    """把 messages 变成「只对 assistant 算 loss」的 token 序列。

    为什么必须掩码（2026-12-04 查出的最大问题）：
      旧实现把整段 chat template 当纯文本交给 SFTTrainer，system 和 user 的 token
      也参与 loss —— 模型被训练去"生成用户的提问"和"背系统提示"。
      数据再干净也架不住这个，表现就是答非所问、爱复读、爱念设定。
      现在 prompt 段 completion_mask=0（loss 忽略），只有 assistant 回复 + 结束符算 loss。
    """
    rows = []
    bad = 0
    eot = None
    try:
        eot = tok.convert_tokens_to_ids('<|im_end|>')
        if eot is None or eot == tok.unk_token_id:
            eot = None
    except Exception:
        eot = None
    with open(path, encoding='utf-8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                msgs = json.loads(line)['messages']
                assert msgs[-1]['role'] == 'assistant'
            except Exception:
                bad += 1
                continue
            prompt, answer = msgs[:-1], str(msgs[-1]['content'])
            # enable_thinking=False：Qwen3 模板里不加空的  thinking 段，
            # 这样模型学到的就是"直接说话"（线上要的正是这个）
            try:
                prompt_text = tok.apply_chat_template(
                    prompt, tokenize=False, add_generation_prompt=True, enable_thinking=False)
            except TypeError:
                prompt_text = tok.apply_chat_template(
                    prompt, tokenize=False, add_generation_prompt=True)
            p_ids = tok(prompt_text, add_special_tokens=False)['input_ids']
            a_ids = tok(answer, add_special_tokens=False)['input_ids']
            if eot is not None:
                a_ids = a_ids + [eot]
            # 超长从左边砍 prompt，保住整段 assistant（那才是要学的东西）
            budget = max_len - len(a_ids)
            if budget < 8:
                a_ids = a_ids[:max(1, max_len - 8)] + ([eot] if eot is not None else [])
                budget = max(1, max_len - len(a_ids))
            if len(p_ids) > budget:
                p_ids = p_ids[-budget:]
            ids = list(p_ids) + list(a_ids)
            rows.append({
                'input_ids': ids,
                'completion_mask': [0] * len(p_ids) + [1] * len(a_ids),
            })
    if bad:
        print(f'  [warn] 跳过坏行 {bad} 条')
    return rows


def main():
    ap = argparse.ArgumentParser()
    # 默认路径按 WSL(Ubuntu) 训练环境写：权重在 /mnt/e，数据在 /mnt/f，产物落 ext4（写快）
    ap.add_argument('--base', default='/mnt/e/AI/models/Qwen3-8B-abliterated-hf')
    ap.add_argument('--train', default='/mnt/f/qqbot/archive/sft4/dataset/train.jsonl')
    ap.add_argument('--val', default='/mnt/f/qqbot/archive/sft4/dataset/val.jsonl')
    ap.add_argument('--out', default='/opt/train/out5')
    ap.add_argument('--epochs', type=float, default=2)
    ap.add_argument('--max-len', type=int, default=1024)
    ap.add_argument('--batch', type=int, default=4)
    ap.add_argument('--accum', type=int, default=4)
    ap.add_argument('--lr', type=float, default=2e-4)
    ap.add_argument('--progress-every', type=int, default=1, help='每多少步打一行进度（默认每步）')
    ap.add_argument('--bf16', action='store_true', help='Ampere+ 才开；2080Ti(Turing) 必须用 fp16')
    ap.add_argument('--smoke', action='store_true', help='只跑几步验证链路')
    a = ap.parse_args()

    # 2080 Ti 是 Turing(SM7.5)，没有 bf16 张量核心：用 bf16 会静默回落 fp32，
    # 实测每步 89 秒（本该 2~3 秒）。所以默认 fp16，并把 TF32 打开。
    torch.backends.cuda.matmul.allow_tf32 = True
    torch.backends.cudnn.allow_tf32 = True
    compute_dtype = torch.bfloat16 if a.bf16 else torch.float16

    from transformers import AutoTokenizer, AutoModelForCausalLM, BitsAndBytesConfig
    from peft import LoraConfig
    from trl import SFTTrainer, SFTConfig
    from datasets import Dataset

    print(f'[1/5] 加载 tokenizer：{a.base}')
    tok = AutoTokenizer.from_pretrained(a.base, trust_remote_code=True)

    print(f'[2/5] 读数据：{a.train}')
    t0 = time.time()
    train_rows = build_rows(a.train, tok, a.max_len)
    val_rows = build_rows(a.val, tok, a.max_len)
    print(f'  train={len(train_rows)} val={len(val_rows)}（{time.time() - t0:.1f}s）')
    # 掩码体检：assistant 之外的 token 应该一条都不参与 loss
    if train_rows:
        ids_n = [len(r['input_ids']) for r in train_rows]
        ans_n = [sum(r['completion_mask']) for r in train_rows]
        ids_n.sort()
        print(f'  序列长度 p50={ids_n[len(ids_n) // 2]} p95={ids_n[int(len(ids_n) * 0.95)]} '
              f'max={ids_n[-1]} | 只对 assistant 算 loss：'
              f'答案占 {sum(ans_n) / max(1, sum(ids_n)) * 100:.1f}% 的 token')

    print('[3/5] 4bit 加载基座（约 5GB 显存）')
    bnb = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type='nf4',
        bnb_4bit_use_double_quant=True,
        bnb_4bit_compute_dtype=compute_dtype,
    )
    model = AutoModelForCausalLM.from_pretrained(
        a.base, quantization_config=bnb, device_map={'': 0}, trust_remote_code=True,
        attn_implementation='sdpa',
        # 必须显式指定：Qwen3 的 config 里 torch_dtype=bfloat16，不指定就会把
        # 未量化的层（LoRA/embed/norm）建成 bf16 → Turing 卡上 fp16 scaler 直接报
        # "_amp_foreach_non_finite_check_and_unscale_cuda not implemented for BFloat16"
        torch_dtype=compute_dtype,
    )
    model.config.use_cache = False

    lora = LoraConfig(
        r=16, lora_alpha=32, lora_dropout=0.05, bias='none', task_type='CAUSAL_LM',
        target_modules=['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'],
    )

    print('[4/5] 组装训练器')
    kwargs = dict(
        output_dir=a.out,
        num_train_epochs=a.epochs,
        per_device_train_batch_size=a.batch,
        per_device_eval_batch_size=1,
        gradient_accumulation_steps=a.accum,
        learning_rate=a.lr,
        lr_scheduler_type='cosine',
        warmup_ratio=0.03,
        logging_steps=1,   # 每步都有 loss 可看（进度条要用；开销可忽略）
        save_strategy='no' if a.smoke else 'epoch',
        eval_strategy='no' if a.smoke else 'epoch',
        # 每个 epoch 都验一次，按 eval_loss 选最好的那份保存；连涨两轮就停（小数据必须防过拟合）
        load_best_model_at_end=not a.smoke,
        metric_for_best_model='eval_loss',
        greater_is_better=False,
        save_total_limit=2,
        # 进度由 ProgressPrinter 打（tqdm 在非 TTY/重定向日志时会整条消失）
        disable_tqdm=True,
        bf16=a.bf16,
        # 不开 fp16 AMP：GradScaler 会对全模型参数做 bf16 有限性检查，
        # 只要有一个 bf16 参数就抛 NotImplementedError（Turing 卡上必现）。
        # LoRA 参数本身是 fp32，关掉 scaler 后梯度不会下溢，速度几乎无差。
        fp16=False,
        gradient_checkpointing=True,
        gradient_checkpointing_kwargs={'use_reentrant': False},
        report_to=[],
        packing=False,
        optim='paged_adamw_8bit',
        seed=42,
    )
    sig = inspect.signature(SFTConfig.__init__).parameters
    kwargs['max_length' if 'max_length' in sig else 'max_seq_length'] = a.max_len
    # 预分词 + completion_mask：数据已经是 input_ids/completion_mask 两列，
    # 不能再让 SFTTrainer 去 dataset_text_field 里找纯文本（那样掩码就丢了）。
    if 'completion_only_loss' in sig:
        kwargs['completion_only_loss'] = True
    if 'skip_prepare_dataset' in sig:
        kwargs['skip_prepare_dataset'] = True
    if a.smoke:
        kwargs['max_steps'] = 6
        kwargs.pop('num_train_epochs', None)
    cfg = SFTConfig(**kwargs)
    trainer_kw = dict(model=model, args=cfg, train_dataset=Dataset.from_list(train_rows),
                      eval_dataset=Dataset.from_list(val_rows) if val_rows else None,
                      peft_config=lora)
    tsig = inspect.signature(SFTTrainer.__init__).parameters
    if 'processing_class' in tsig:
        trainer_kw['processing_class'] = tok
    else:
        trainer_kw['tokenizer'] = tok
    trainer = SFTTrainer(**trainer_kw)
    try:
        if not a.smoke:
            from transformers import EarlyStoppingCallback
            # 小数据（1.6k 条）连涨两轮就停：再训只会背样本，人味反而掉
            trainer.add_callback(EarlyStoppingCallback(early_stopping_patience=1))
        if hasattr(trainer.model, 'print_trainable_parameters'):
            trainer.model.print_trainable_parameters()
    except Exception as e:
        print(f'  [warn] 训练器回调挂载失败（训练继续）：{e}')

    # 开训前先把"要跑多少步"说清楚，别让人盯着黑屏猜
    step_bs = max(1, a.batch * a.accum)
    per_epoch = (len(train_rows) + step_bs - 1) // step_bs
    total_steps = 6 if a.smoke else int(per_epoch * a.epochs)
    print(f'  训练集 {len(train_rows)} 条 / 验证集 {len(val_rows)} 条')
    print(f'  每 epoch {per_epoch} 步，计划共 {total_steps} 步；之后每 {a.progress_every} 步打印一行进度')
    try:
        os.makedirs(a.out, exist_ok=True)
        trainer.add_callback(ProgressPrinter(a.progress_every, os.path.join(a.out, 'train-progress.log')))
    except Exception as e:
        print(f'  [warn] 进度回调挂载失败（训练继续，只是少进度条）：{e}')

    print('[5/5] 开训')
    t1 = time.time()
    trainer.train()
    mins = (time.time() - t1) / 60
    print(f'训练完成，用时 {mins:.1f} 分钟')
    trainer.save_model(a.out)
    tok.save_pretrained(a.out)
    print('LoRA 已保存：', a.out)


if __name__ == '__main__':
    main()
