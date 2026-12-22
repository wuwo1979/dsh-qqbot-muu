# -*- coding: utf-8 -*-
"""panel.py —— QQBot 本地面板（唯一显眼入口）。

为什么要有：
  功能其实都在（出图/出视频/直播/面试/记忆/知识库），但入口散在 DSH 浮窗、
  脚本目录和一堆 json 里，用户找不到。这里把「看状态 / 装卸模型 / 开关功能 /
  装知识库 / 触发服务」收在一页，不依赖 DSH 是否在跑。

跑法：
  pythonw services/control/panel.py        (开机由 boot-tasks 拉起)
  http://127.0.0.1:8197

只读本机、只写仓库根下的配置，无外网依赖。
"""
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

# P1-d（2026-12-21）：启动 bat 不再写死 F 盘（新机器上点"启动 ComfyUI"只会得到一行"失败"）
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from qqbot_paths import under_root  # noqa: E402

ROOT = under_root()
EXT = os.path.join(ROOT, "dshqqbot", ".qqbot-extensions")
KB_DIR = os.path.join(ROOT, "data", "kb", "packs")
# 2026-12-19: interpreter is discovered, not pinned to the author's Anaconda env
def _pick_python(want_window: bool = False) -> str:
    """本进程解释器 → .venv-draw → PATH。want_window 时优先 pythonw。"""
    import sys as _s, os as _o
    name = "pythonw.exe" if want_window else "python.exe"
    here = _o.path.dirname(_o.path.dirname(_o.path.abspath(__file__)))
    for cand in (
        _o.path.join(here, ".venv-draw", "Scripts", name),
        _o.path.join(here, ".venv-draw", "bin", "python"),
    ):
        if _o.path.isfile(cand):
            return cand
    if want_window and _s.executable:
        pw = _o.path.join(_o.path.dirname(_s.executable), "pythonw.exe")
        if _o.path.isfile(pw):
            return pw
    return _s.executable or "python"

PY = _pick_python()

LOG = os.path.join(ROOT, "logs", "control-panel.log")
PORT = 8197
CNW = 0x08000000

# 允许面板读写的配置文件（防止路径穿越）
FILES = {
    "local-llm-config.json": "本地代答（谁来回话/用哪个模型）",
    "memory-config.json": "记忆与检索",
    "live-config.json": "直播弹幕",
    "draw-config.json": "出图（旧管线 sd_server）",
    "worldbook.json": "世界书/知识条目",
    "interview/config.json": "面试",
}

SERVICES = [
    ("ollama", 11434, "http://127.0.0.1:11434/api/tags"),
    ("gateway", 8090, "http://127.0.0.1:8090/healthz"),
    ("localai", 8188, "http://127.0.0.1:8188/docs"),
    ("compute", 8199, "http://127.0.0.1:8199/"),
    ("comfyui", 8191, "http://127.0.0.1:8191/system_stats"),
    ("strata", 8080, "http://127.0.0.1:8080/v1/models"),
]


def log(msg):
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
    except Exception:
        pass


def http_ok(url, timeout=2.5):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status < 500
    except Exception:
        return False


def port_up(port):
    import socket
    s = socket.socket()
    s.settimeout(0.6)
    try:
        return s.connect_ex(("127.0.0.1", port)) == 0
    finally:
        s.close()


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def sh(args, timeout=30):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, creationflags=CNW)
        return {"ok": p.returncode == 0, "out": (p.stdout or "")[-4000:], "err": (p.stderr or "")[-2000:]}
    except Exception as e:
        return {"ok": False, "out": "", "err": str(e)}


def ollama_models():
    try:
        with urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=4) as r:
            j = json.loads(r.read().decode("utf-8"))
        return [{"name": m.get("name"), "gb": round((m.get("size") or 0) / 1073741824, 2)} for m in j.get("models", [])]
    except Exception:
        return []


_INV_CACHE = {"at": 0, "data": []}


def gguf_inventory():
    """<仓库根>/.models 各子目录体积。.models 可能有几十万文件，
    全量 walk 会让接口卡住十秒以上，所以只统计两层 + 结果缓存 60 秒。"""
    now = time.time()
    if _INV_CACHE["data"] and now - _INV_CACHE["at"] < 60:
        return _INV_CACHE["data"]
    out = []
    base = os.path.join(ROOT, ".models")
    if os.path.isdir(base):
        for name in sorted(os.listdir(base)):
            d = os.path.join(base, name)
            if not os.path.isdir(d):
                continue
            size = 0
            try:
                for entry in os.scandir(d):
                    if entry.is_file(follow_symlinks=False):
                        size += entry.stat().st_size
                    elif entry.is_dir(follow_symlinks=False):
                        for e2 in os.scandir(entry.path):
                            if e2.is_file(follow_symlinks=False):
                                size += e2.stat().st_size
            except OSError:
                pass
            out.append({"name": name, "gb": round(size / 1073741824, 2)})
    _INV_CACHE["data"] = out
    _INV_CACHE["at"] = now
    return out


def status():
    svc = []
    for name, port, url in SERVICES:
        up = port_up(port)
        svc.append({"name": name, "port": port, "up": up, "healthy": http_ok(url) if up else False})
    vram = sh(["nvidia-smi", "--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"], 12)
    return {"services": svc, "vram": (vram.get("out") or "").strip(), "ts": int(time.time())}


# ── 知识库（世界书 pack）──────────────────────────────────────────────
def pack_path(pid):
    return os.path.join(KB_DIR, pid + ".json")


def list_packs():
    wb = read_json(os.path.join(EXT, "worldbook.json"), {"entries": []})
    installed = {e.get("id") for e in wb.get("entries", []) if str(e.get("id", "")).startswith("kb:")}
    out = []
    if os.path.isdir(KB_DIR):
        for f in sorted(os.listdir(KB_DIR)):
            if not f.endswith(".json"):
                continue
            p = read_json(os.path.join(KB_DIR, f))
            if not p:
                continue
            pid = p.get("id") or f[:-5]
            have = sum(1 for e in wb.get("entries", []) if str(e.get("id", "")).startswith("kb:%s:" % pid))
            out.append({"id": pid, "name": p.get("name", pid), "desc": p.get("desc", ""),
                        "entries": len(p.get("entries", [])), "installed": have})
    return {"packs": out, "total_kb_entries": len(installed)}


def kb_install(pid):
    p = read_json(pack_path(pid))
    if not p:
        return {"ok": False, "error": "pack not found: %s" % pid}
    wb_file = os.path.join(EXT, "worldbook.json")
    wb = read_json(wb_file, {"entries": []})
    wb.setdefault("entries", [])
    wb["entries"] = [e for e in wb["entries"] if not str(e.get("id", "")).startswith("kb:%s:" % pid)]
    for i, e in enumerate(p.get("entries", [])):
        wb["entries"].append({
            "id": "kb:%s:%d" % (pid, i),
            "_pack": pid,
            "keys": e.get("keys", []),
            "w": e.get("w", 1),
            "text": e.get("text", ""),
        })
    write_json(wb_file, wb)
    log("kb install %s (%d entries)" % (pid, len(p.get("entries", []))))
    return {"ok": True, "pack": pid, "count": len(p.get("entries", []))}


def kb_uninstall(pid):
    wb_file = os.path.join(EXT, "worldbook.json")
    wb = read_json(wb_file, {"entries": []})
    before = len(wb.get("entries", []))
    wb["entries"] = [e for e in wb.get("entries", []) if e.get("_pack") != pid and not str(e.get("id", "")).startswith("kb:%s:" % pid)]
    write_json(wb_file, wb)
    log("kb uninstall %s (%d removed)" % (pid, before - len(wb["entries"])))
    return {"ok": True, "pack": pid, "removed": before - len(wb["entries"])}


# ── 动作 ──────────────────────────────────────────────────────────────
RECOMMEND = [
    {"name": "dolphin3:8b", "why": "8B 无内容限制对话（本地代答默认，已装）"},
    {"name": "qwen3:8b", "why": "8B 指令遵循好，记忆整理/翻译用它"},
    {"name": "qwen3-vl:8b", "why": "8B 视觉，看图/表情打标（已装）"},
    {"name": "deepseek-r1:8b", "why": "8B 推理，答题/面试追问"},
    {"name": "gemma3:27b", "why": "27B 通用，质量优先（Q4 约 17G，先释放显存）"},
    {"name": "qwen3-vl:30b-a3b", "why": "30B MoE 视觉，22G 卡可跑但会顶掉 ComfyUI"},
]


def action(name, payload):
    if name == "start_all":
        free = sh([PY, os.path.join(ROOT, "scripts", "vram-free.py"), "--all"], 90)
        comfy = sh(["cmd", "/c", under_root("services", "comfyui", "start_comfyui_8191.bat")], 30)
        return {"ok": bool(comfy.get("ok")),
                "out": json.dumps({"free_vram_ok": free.get("ok"), "comfyui_ok": comfy.get("ok")}, ensure_ascii=False),
                "err": comfy.get("err", "")}
    if name == "start_comfyui":
        return sh(["cmd", "/c", under_root("services", "comfyui", "start_comfyui_8191.bat")], 30)
    if name == "start_strata":
        return sh(["cmd", "/c", under_root("scripts", "start-strata.cmd")], 30)
    if name == "free_vram":
        return sh([PY, os.path.join(ROOT, "scripts", "vram-free.py"), "--all"], 60)
    if name == "gen_image":
        prompt = (payload or {}).get("prompt") or "a red panda barista, cinematic"
        return sh([PY, os.path.join(ROOT, "scripts", "gen-image.py"), "--start", "-p", prompt,
                   "--w", "1024", "--h", "1024", "--steps", "4"], 900)
    if name == "gen_video":
        prompt = (payload or {}).get("prompt") or "a whale over a rainy city, cinematic"
        return sh([PY, os.path.join(ROOT, "scripts", "gen-video.py"), "-p", prompt,
                   "--w", "704", "--h", "480", "--frames", "49", "--steps", "20"], 3600)
    if name == "open_folder":
        subprocess.Popen(["explorer.exe", os.path.join(ROOT, "data", "out")], creationflags=CNW)
        return {"ok": True}
    return {"ok": False, "error": "unknown action"}


PULLING = {}


def pull_model(name):
    if name in PULLING and PULLING[name].get("running"):
        return {"ok": False, "error": "already pulling"}
    st = {"running": True, "log": "", "started": time.time()}

    def run():
        p = subprocess.Popen(["ollama", "pull", name], stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, creationflags=CNW)
        for line in p.stdout:
            st["log"] = (st["log"] + line)[-3000:]
        p.wait()
        st["running"] = False
        st["rc"] = p.returncode
        log("pull %s rc=%s" % (name, p.returncode))

    PULLING[name] = st
    threading.Thread(target=run, daemon=True).start()
    return {"ok": True, "model": name}


class H(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def log_message(self, *a):
        pass

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path in ("/", "/index.html"):
            return self._send(200, INDEX, "text/html; charset=utf-8")
        if u.path == "/api/status":
            return self._send(200, status())
        if u.path == "/api/models":
            return self._send(200, {"ollama": ollama_models(), "gguf": gguf_inventory(), "pulling": PULLING})
        if u.path == "/api/config":
            f = (q.get("file") or ["local-llm-config.json"])[0]
            if f not in FILES:
                return self._send(400, {"ok": False, "error": "not allowed"})
            return self._send(200, {"file": f, "data": read_json(os.path.join(EXT, f), {})})
        if u.path == "/api/kb":
            return self._send(200, list_packs())
        if u.path == "/api/recommend":
            return self._send(200, {"models": RECOMMEND})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        u = urlparse(self.path)
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n).decode("utf-8")) if n else {}
        except Exception:
            return self._send(400, {"ok": False, "error": "bad json"})
        if u.path == "/api/config":
            f = body.get("file")
            if f not in FILES:
                return self._send(400, {"ok": False, "error": "not allowed"})
            p = os.path.join(EXT, f)
            try:
                write_json(p, body.get("data"))
            except Exception as e:
                return self._send(500, {"ok": False, "error": str(e)})
            log("config write %s" % f)
            return self._send(200, {"ok": True, "file": f})
        if u.path == "/api/kb":
            act = body.get("action")
            if act == "install":
                return self._send(200, kb_install(body.get("pack")))
            if act == "uninstall":
                return self._send(200, kb_uninstall(body.get("pack")))
            return self._send(400, {"ok": False, "error": "unknown action"})
        if u.path == "/api/action":
            return self._send(200, action(body.get("name"), body))
        if u.path == "/api/models/pull":
            return self._send(200, pull_model(body.get("name") or ""))
        if u.path == "/api/models/rm":
            r = sh(["ollama", "rm", body.get("name") or ""], 60)
            log("rm %s %s" % (body.get("name"), r.get("ok")))
            return self._send(200, r)
        return self._send(404, {"ok": False})


INDEX = r"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQBot 控制台</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:#0d1117;color:#c9d1d9;font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
header{padding:18px 24px;border-bottom:1px solid #21262d;display:flex;gap:14px;align-items:baseline;flex-wrap:wrap}
h1{font-size:19px;margin:0}h2{font-size:15px;margin:0 0 10px;color:#e6edf3}
.sub{color:#8b949e;font-size:12px}
main{padding:18px 24px;display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(380px,1fr))}
.card{background:#161b22;border:1px solid #21262d;border-radius:10px;padding:14px 16px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.pill{font-size:12px;padding:1px 8px;border-radius:999px;border:1px solid #30363d}
.up{color:#3fb950;border-color:#238636}.down{color:#f85149;border-color:#8b2c26}.warn{color:#d29922;border-color:#9e6a03}
button{background:#21262d;color:#c9d1d9;border:1px solid #30363d;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:13px}
button:hover{background:#30363d}button.pri{background:#238636;border-color:#2ea043;color:#fff}
input,textarea{background:#0d1117;color:#c9d1d9;border:1px solid #30363d;border-radius:6px;padding:6px 8px;font:13px monospace;width:100%}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{padding:4px 6px;border-bottom:1px solid #21262d;text-align:left}
pre{background:#0d1117;border:1px solid #21262d;border-radius:6px;padding:8px;max-height:220px;overflow:auto;font-size:12px;white-space:pre-wrap}
a{color:#58a6ff}
.tabs{display:flex;gap:6px;flex-wrap:wrap}
.tabs button.on{background:#1f6feb;border-color:#1f6feb;color:#fff}
</style></head><body>
<header><h1>QQBot 控制台</h1><span class="sub">本机 · 127.0.0.1:8197 · 所有改动直接写仓库根配置</span>
<button onclick="refresh()">刷新</button></header>
<main>
<section class="card"><h2>服务状态</h2><div id="svc">加载中…</div>
<div class="row" style="margin-top:10px">
<button onclick="act('start_comfyui')">启动 ComfyUI</button>
<button onclick="act('start_strata')">启动 Strata 35B</button>
<button onclick="act('free_vram')">释放显存</button>
<button onclick="act('open_folder')">打开输出目录</button></div></section>

<section class="card"><h2>本地出图 / 出视频</h2>
<input id="prompt" placeholder="提示词，例如：a red panda barista, cinematic light" value="">
<div class="row" style="margin-top:8px"><button class="pri" onclick="gen('gen_image')">出图 FLUX</button>
<button class="pri" onclick="gen('gen_video')">出视频 Wan2.2</button><span class="sub" id="genmsg"></span></div>
<pre id="genout" style="display:none"></pre></section>

<section class="card"><h2>模型</h2>
<div class="row"><button class="pri" onclick="act('start_all')">一键全启（清显存 + ComfyUI）</button>
<button onclick="act('start_strata')">启动 Strata 35B</button></div>
<div class="row" style="margin-top:8px"><span class="sub">推荐（≥8B，本机已清掉所有 &lt;8B 小模型）：</span></div>
<div id="rec" class="row" style="flex-wrap:wrap;gap:6px;margin-top:6px"></div>
<div class="row" style="margin-top:10px"><input id="pullname" placeholder="也可手填 ollama 模型名，例如 gemma3:27b" style="max-width:280px">
<button class="pri" onclick="pull()">下载</button><span class="sub" id="pullmsg"></span></div>
<div id="models" style="margin-top:10px"></div></section>

<section class="card"><h2>知识库（可装可卸）</h2>
<div class="sub">安装后写进世界书，命中关键词才注入；卸载只删 kb: 条目，不动原有设定。</div>
<div id="kb" style="margin-top:10px"></div></section>

<section class="card"><h2>功能开关 / 配置</h2>
<div class="tabs" id="tabs"></div>
<div class="row" style="margin:8px 0"><span class="sub" id="filedesc"></span></div>
<textarea id="cfg" rows="14" spellcheck="false"></textarea>
<div class="row" style="margin-top:8px"><button class="pri" onclick="saveCfg()">保存</button>
<button onclick="loadCfg()">重新读取</button><span class="sub" id="cfgmsg"></span></div></section>

<section class="card"><h2>会话轮换 / 记忆（说明）</h2>
<div class="sub">会话轮换在 QQBot 插件里（默认 60 轮或上下文超阈值自动换档，换档时用本地模型写摘要，不花云 token）。</div>
<pre>DSH 浮窗 → 设置 → 插件 → im-qqbot
  maxTurnsPerSession      旧版兜底轮数（默认 60）
  rotateSummaryUrl        摘要端点（可填 http://127.0.0.1:8080/v1 走本机 35B）
  rotateSummaryModel      摘要模型（留空=自动挑最大的）
  rotateSummaryProtocol   auto / ollama / openai
记忆本体在左栏「记忆与检索」里改（recallTopK / halfLifeDays / digestEvery …）。</pre></section>
</main>
<script>
const $=s=>document.querySelector(s);
async function j(u,o){const r=await fetch(u,o);return await r.json()}
async function refresh(){
  const s=await j('/api/status');
  $('#svc').innerHTML='<table><tr><th>服务</th><th>端口</th><th>状态</th></tr>'+s.services.map(x=>
    `<tr><td>${x.name}</td><td>${x.port}</td><td><span class="pill ${x.up?'up':'down'}">${x.up?(x.healthy?'OK':'端口在/探活失败'):'未运行'}</span></td></tr>`).join('')+
    `</table><div class="sub" style="margin-top:6px">显存: ${s.vram||'n/a'}</div>`;
  const m=await j('/api/models');
  $('#models').innerHTML='<b>Ollama</b><table>'+ (m.ollama.length?m.ollama.map(x=>`<tr><td>${x.name}</td><td>${x.gb} GB</td><td><button onclick="rm('${x.name}')">卸载</button></td></tr>`).join(''):'<tr><td class="sub">（没有模型 / 服务未启动）</td></tr>')+
    '</table><b>.models（仓库根）</b><table>'+m.gguf.map(x=>`<tr><td>${x.name}</td><td>${x.gb} GB</td></tr>`).join('')+'</table>';
  const k=await j('/api/kb');
  $('#kb').innerHTML='<table><tr><th>名称</th><th>条目</th><th>状态</th><th></th></tr>'+k.packs.map(p=>
    `<tr><td>${p.name}<div class="sub">${p.desc}</div></td><td>${p.entries}</td>
     <td><span class="pill ${p.installed?'up':'warn'}">${p.installed?'已装 '+p.installed:'未装'}</span></td>
     <td>${p.installed?`<button onclick="kb('uninstall','${p.id}')">卸载</button>`:`<button class="pri" onclick="kb('install','${p.id}')">安装</button>`}</td></tr>`).join('')+'</table>';
}
const FILES=[['local-llm-config.json','本地代答'],['memory-config.json','记忆与检索'],['live-config.json','直播'],['draw-config.json','出图（ComfyUI/FLUX）'],['worldbook.json','世界书'],['interview/config.json','面试']];
let cur='local-llm-config.json';
$('#tabs').innerHTML=FILES.map(([f,n])=>`<button data-f="${f}" onclick="pick('${f}')">${n}</button>`).join('');
async function pick(f){cur=f;[...document.querySelectorAll('#tabs button')].forEach(b=>b.classList.toggle('on',b.dataset.f===f));await loadCfg()}
async function loadCfg(){const r=await j('/api/config?file='+encodeURIComponent(cur));$('#cfg').value=JSON.stringify(r.data,null,2);$('#cfgmsg').textContent=''}
async function saveCfg(){try{const d=JSON.parse($('#cfg').value);const r=await j('/api/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({file:cur,data:d})});$('#cfgmsg').textContent=r.ok?'已保存（下一条消息生效）':'失败: '+r.error}catch(e){$('#cfgmsg').textContent='JSON 语法错误: '+e.message}}
async function act(n){const r=await j('/api/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:n})});alert(n+' -> '+(r.ok?'ok':'fail')+(r.err?('\n'+r.err):''));refresh()}
async function gen(kind){const p=$('#prompt').value;$('#genmsg').textContent=(kind==='gen_video'?'视频生成中（约几分钟）…':'生成中（首次要加载模型，约 1 分钟）…');const r=await j('/api/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:kind,prompt:p})});$('#genmsg').textContent=r.ok?'完成':'失败';const o=$('#genout');o.style.display='block';o.textContent=(r.out||'')+(r.err||'')}
async function pull(){const n=$('#pullname').value;$('#pullmsg').textContent='已开始下载…';await j('/api/models/pull',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:n})});setTimeout(refresh,3000)}
async function pullOne(n){$('#pullname').value=n;pull()}
async function loadRec(){const r=await j('/api/recommend');$('#rec').innerHTML=(r.models||[]).map(m=>`<button title="${m.why}" onclick="pullOne('${m.name}')">${m.name}</button>`).join('')}
async function rm(n){if(!confirm('卸载模型 '+n+' ?'))return;await j('/api/models/rm',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:n})});refresh()}
async function kb(a,p){await j('/api/kb',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:a,pack:p})});refresh()}
pick('local-llm-config.json');loadRec();refresh();setInterval(refresh,15000);
</script></body></html>
"""


def main():
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    log("panel start on %d" % PORT)
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    srv.serve_forever()


if __name__ == "__main__":
    sys.exit(main())
