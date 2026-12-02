"""把显卡风扇从「手动 22% 被驱动曲线抽到 63%」改成稳定的固定 45%（约 2600 转）。

用法（需要管理员/提权）：python apply-fan-gpu45.py
它会：改 userConfig.json 里 GPU 控制项 → 备份 → 重启 FanControl。
"""
import io
import json
import subprocess
import sys
import time

CFG = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
GPU_ID = "NVApiWrapper/0-TU102-A/control/0"
TARGET = int(sys.argv[1]) if len(sys.argv) > 1 else 45


def main() -> int:
    with io.open(CFG, encoding="utf-8") as f:
        cfg = json.load(f)
    hit = None
    for ctl in cfg["FanControl"]["Controls"]:
        if ctl.get("Identifier") == GPU_ID:
            hit = ctl
            break
    if hit is None:
        print("找不到显卡控制项", file=sys.stderr)
        return 2
    old = hit.get("ManualControlValue")
    hit["ManualControl"] = True
    hit["ManualControlValue"] = TARGET
    hit["MinimumPercent"] = min(int(hit.get("MinimumPercent") or 0), TARGET)
    bak = CFG + time.strftime(".bak-gpu45-%Y%m%d-%H%M%S")
    with io.open(bak, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    with io.open(CFG, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    print(f"GPU 风扇 {old} -> {TARGET}%，备份 {bak}")

    subprocess.run(["taskkill", "/IM", "FanControl.exe", "/F"], capture_output=True)
    time.sleep(2)
    subprocess.run([r"C:\Program Files (x86)\FanControl\FanControl.exe"],
                   cwd=r"C:\Program Files (x86)\FanControl")
    time.sleep(6)
    out = subprocess.run(["nvidia-smi", "--query-gpu=fan.speed,temperature.gpu,power.draw",
                          "--format=csv,noheader"], capture_output=True, text=True)
    print("当前显卡：", out.stdout.strip())
    return 0


if __name__ == "__main__":
    sys.exit(main())
