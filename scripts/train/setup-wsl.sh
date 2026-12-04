#!/usr/bin/env bash
# setup-wsl.sh — 在 WSL(Ubuntu) 里一次装好 8B QLoRA 训练所需环境
# 用法（在 Windows 里）：wsl -d Ubuntu -u root -- bash /mnt/f/qqbot/scripts/train/setup-wsl.sh
set -e

PY=/opt/train/bin/pip
if [ ! -x "$PY" ]; then
  python3 -m venv /opt/train
fi

# torch 走官方源：实测 6MB/s；清华源会断流
"$PY" install -q --upgrade pip -i https://mirrors.aliyun.com/pypi/simple/
"$PY" install -q torch==2.5.1+cu121 --index-url https://download.pytorch.org/whl/cu121
"$PY" install -q transformers==4.57.6 datasets==3.6.0 peft trl accelerate bitsandbytes \
  -i https://mirrors.aliyun.com/pypi/simple/

/opt/train/bin/python - <<'EOF'
import torch
print('TORCH_OK', torch.__version__, 'cuda:', torch.cuda.is_available(),
      torch.cuda.get_device_name(0) if torch.cuda.is_available() else '')
import transformers, trl, peft
print('LIB_OK', transformers.__version__, trl.__version__, peft.__version__)
EOF
