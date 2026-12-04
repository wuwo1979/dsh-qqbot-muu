#!/usr/bin/env bash
# setup-wsl3.sh — wheel 已下到 /opt（文件名被 curl 改过），改名后离线装 + 装其余依赖
set -e

cd /opt
if [ -f torch-2.5.1-cu121.whl ]; then
  mv -f torch-2.5.1-cu121.whl 'torch-2.5.1+cu121-cp312-cp312-linux_x86_64.whl'
fi

/opt/train/bin/pip install -q '/opt/torch-2.5.1+cu121-cp312-cp312-linux_x86_64.whl' \
  -i https://mirrors.aliyun.com/pypi/simple/

/opt/train/bin/pip install -q transformers==4.57.6 datasets==3.6.0 peft trl accelerate bitsandbytes \
  -i https://mirrors.aliyun.com/pypi/simple/

/opt/train/bin/python - <<'EOF'
import torch
print('TORCH_OK', torch.__version__, 'cuda:', torch.cuda.is_available(),
      torch.cuda.get_device_name(0) if torch.cuda.is_available() else '')
import transformers, trl, peft
print('LIB_OK', transformers.__version__, trl.__version__, peft.__version__)
EOF
