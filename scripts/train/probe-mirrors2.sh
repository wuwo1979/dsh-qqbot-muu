#!/usr/bin/env bash
# probe-mirrors2.sh — simple 页面里是相对路径，拼上 host 再测；顺便测 conda 镜像
set -u

for host in "https://pypi.tuna.tsinghua.edu.cn" "https://mirrors.aliyun.com/pypi" "https://mirrors.cloud.tencent.com/pypi"; do
  path=$(curl -s --max-time 12 "$host/simple/nvidia-cudnn-cu12/" | grep -o '/packages/[^"#]*\.whl' | tail -1)
  if [ -z "$path" ]; then
    echo "$host  ->  取包地址失败"
    continue
  fi
  curl -s -o /dev/null --max-time 10 -w "$host  ->  %{speed_download} B/s\n" "$host$path"
done

# conda(pytorch) 镜像上 pytorch-cuda 包的速度
u=$(curl -s --max-time 12 "https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/pytorch/linux-64/" | grep -o 'pytorch-2\.5\.1[^"#]*\.conda' | tail -1)
if [ -n "$u" ]; then
  curl -s -o /dev/null --max-time 10 -w "tuna_conda  ->  %{speed_download} B/s\n" "https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/pytorch/linux-64/$u"
else
  echo "tuna_conda  ->  取包地址失败"
fi
