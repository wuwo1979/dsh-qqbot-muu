#!/usr/bin/env bash
# probe-mirrors.sh — 测各 pypi 镜像对 nvidia 运行库的真实下载速度（决定换不换源）
set -u

for host in "https://pypi.tuna.tsinghua.edu.cn" "https://mirrors.aliyun.com/pypi" "https://pypi.org" "https://mirrors.cloud.tencent.com/pypi"; do
  u=$(curl -s --max-time 12 "$host/simple/nvidia-cudnn-cu12/" | grep -o 'https://[^"#]*\.whl' | tail -1)
  if [ -z "$u" ]; then
    echo "$host  ->  取包地址失败"
    continue
  fi
  curl -s -o /dev/null --max-time 10 -w "$host  ->  %{speed_download} B/s\n" "$u"
done
