#!/usr/bin/env bash
# setup-wsl4.sh — 换清华源重装（实测 9.3MB/s，阿里只有 1.1MB/s 且会断流）
set -e

pkill -9 -f '/opt/train/bin/pip' 2>/dev/null || true
sleep 1

/opt/train/bin/pip install --no-input -q \
  '/opt/torch-2.5.1+cu121-cp312-cp312-linux_x86_64.whl' \
  -i https://pypi.tuna.tsinghua.edu.cn/simple/

/opt/train/bin/pip install --no-input -q \
  transformers==4.57.6 datasets==3.6.0 peft trl accelerate bitsandbytes \
  -i https://pypi.tuna.tsinghua.edu.cn/simple/

/opt/train/bin/python - <<'EOF'
import torch
print('TORCH_OK', torch.__version__, 'cuda:', torch.cuda.is_available(),
      torch.cuda.get_device_name(0) if torch.cuda.is_available() else '')
import transformers, trl, peft
print('LIB_OK', transformers.__version__, trl.__version__, peft.__version__)
EOF
