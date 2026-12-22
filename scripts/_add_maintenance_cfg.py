# -*- coding: utf-8 -*-
"""给 services/compute/config.json 增加本地维护段（纯本地，不耗云 token）。"""
from pathlib import Path
import io, json
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

P = str(REPO / "services" / "compute" / "config.json")
d = json.load(io.open(P, encoding="utf-8"))
d["maintenance"] = {
    "enabled": True,
    "interval_s": 300,
    "standby_threshold_gb": 8.0,
    "standby_hard_gb": 20.0,
    "purge_task": "LocalPurge",
    "gpu_temp_warn": 82,
    "gpu_temp_critical": 86,
    "gpu_limit_task": "LocalGpuLimit",
    "gpu_limit_w": 180,
    "log_tail": 40,
}
io.open(P, "w", encoding="utf-8", newline="\n").write(json.dumps(d, ensure_ascii=False, indent=2))
print("maintenance section written:", json.dumps(d["maintenance"], ensure_ascii=False))
