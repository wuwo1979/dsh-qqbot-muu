import io, json
p = r"C:\Program Files (x86)\FanControl\Configurations\userConfig.json"
d = json.load(io.open(p, encoding="utf-8"))
vals = {"/lpc/nct6797d/control/1": 17, "/lpc/nct6797d/control/2": 23, "/lpc/nct6797d/control/3": 29,
        "/lpc/nct6797d/control/4": 35, "/lpc/nct6797d/control/5": 41, "/lpc/nct6797d/control/6": 47,
        "NVApiWrapper/0-TU102-A/control/0": 53}
for c in d["FanControl"]["Controls"]:
    c["ManualControl"] = True
    c["SelectedFanCurve"] = None
    if c["Identifier"] in vals:
        c["ManualControlValue"] = vals[c["Identifier"]]
io.open(p, "w", encoding="utf-8").write(json.dumps(d, ensure_ascii=False, indent=2))
print("tagged", list(vals.values()))
