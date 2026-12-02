import io, json
p = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
d = json.load(io.open(p, encoding="utf-8"))
s = d["Sensors"]["LibreHardwareMonitorSettings"]
s.update({"Controller": True, "Cpu": True, "Motherboard": True, "Gpu": True, "Memory": True})
want = {
    "/lpc/nct6797d/control/1": 30,
    "/lpc/nct6797d/control/2": 24,
    "/lpc/nct6797d/control/3": 30,
    "/lpc/nct6797d/control/4": 24,
    "/lpc/nct6797d/control/5": 30,
    "/NVApiWrapper/0-TU102-A/control/0": 25,
}
for c in d["FanControl"]["Controls"]:
    i = c.get("Identifier")
    if i in want:
        c["Enable"] = True
        c["ManualControl"] = True
        c["ManualControlValue"] = want[i]
        c["MinimumPercent"] = 0
    elif i in ("/lpc/nct6797d/control/0", "/lpc/nct6797d/control/6"):
        c["Enable"] = False
json.dump(d, io.open(p, "w", encoding="utf-8"), ensure_ascii=False, indent=4)
print("PATCHED")
