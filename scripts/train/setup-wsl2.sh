#!/usr/bin/env bash
# setup-wsl2.sh — 网络抖的时候用：先 curl 断点续传把 torch wheel 拉到本地，再离线装
set -e

WHL=/opt/torch-2.5.1-cu121.whl
URL='https://download.pytorch.org/whl/cu121/torch-2.5.1%2Bcu121-cp312-cp312-linux_x86_64.whl'

for i in 1 2 3 4 5 6 7 8 9 10; do
  curl -L -C - --retry 5 --retry-delay 2 --connect-timeout 15 -o "$WHL" "$URL" && break
  echo "retry $i ..."
  sleep 3
done

ls -lh "$WHL"
/opt/train/bin/pip install -q "$WHL"
/opt/train/bin/pip install -q transformers==4.57.6 datasets==3.6.0 peft trl accelerate bitsandbytes \
  -i https://mirrors.aliyun.com/pypi/simple/

/opt/train/bin/python - <<'EOF'
import torch
print('TORCH_OK', torch.__version__, 'cuda:', torch.cuda.is_available(),
      torch.cuda.get_device_name(0) if torch.cuda.is_available() else '')
import transformers, trl, peft
print('LIB_OK', transformers.__version__, trl.__version__, peft.__version__)
EOF
