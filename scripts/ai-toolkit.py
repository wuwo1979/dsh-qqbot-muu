# -*- coding: utf-8 -*-
"""ai-toolkit.py —— 本地 AI 能力的统一入口（CLI + HTTP），给 qqbot / dsh / workbuddy 调。

为什么要有它：
  以前每个能力散在 gen-image.py / gen-video.py / ollama / gateway 里，调用方各写一套，
  换个人用就出错。这里收敛成**一个稳定契约**：
    · CLI：`python ai-toolkit.py <子命令> ... --json` 永远只打一行 JSON
    · HTTP：`python ai-toolkit.py serve --port 8195`，POST /image /video /text，GET /health
    · 退出码：0 成功；2 参数错；3 后端没起来；4 执行失败
    · 失败 JSON：{"ok": false, "code": 3, "error": "...", "hint": "..."}

子命令:
  health                        各后端健康 + GPU/风扇档位 + 已装模型
  models [--kind llm|image|...] 统一模型注册表（.models 全量扫描，含放哪的说明）
  image -p "提示词" [--model krea|dev8|dev|schnell] [--w 1216 --h 832]
  video -p "提示词" [--frames 49 --w 704 --h 480]
  text  -p "问题" [--model qwen3-vl:8b] [--system "..."]
  serve [--port 8195]           起 HTTP 服务（只监听 127.0.0.1；GET /health /models，POST /image /video /text）

环境变量: COMFY_URL=http://127.0.0.1:8191  OLLAMA_URL=http://127.0.0.1:11434
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request

def _resolve_root():
    """仓库根 = 真正有 .models 的那一层。

    2026-11-29：插件被复制到 DSH 的 pnpm 副本后，本脚本位于副本里，
    按脚本位置上溯会得到副本目录（没有 .models）→ 出图找不到权重、注册表全是空。
    和 scripts/model-registry.py 用同一套判据：环境变量 > 逐级向上找 .models > 脚本位置。
    """
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    cands = []
    for k in ("QQBOT_ROOT", "QQBOT_REPO_ROOT"):
        v = (os.environ.get(k) or "").strip()
        if v:
            cands.append(os.path.abspath(v))
    d = here
    for _ in range(8):
        cands.append(d)
        nd = os.path.dirname(d)
        if nd == d:
            break
        d = nd
    for c in cands:
        try:
            if os.path.isdir(os.path.join(c, ".models")):
                return c
        except Exception:
            continue
    return here


ROOT = _resolve_root()
SCRIPTS = os.path.join(ROOT, "scripts")
PY = sys.executable
COMFY = os.environ.get("COMFY_URL", "http://127.0.0.1:8191")
OLLAMA = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
GATEWAY = os.environ.get("GATEWAY_URL", "http://127.0.0.1:8090")
CREATE_NO_WINDOW = 0x08000000
DETACHED_PROCESS = 0x00000008
DEFAULT_TEXT_MODEL = "qwen3-vl:8b"

EXIT_OK, EXIT_ARG, EXIT_DOWN, EXIT_FAIL = 0, 2, 3, 4


class ToolError(Exception):
    def __init__(self, code, error, hint=""):
        super().__init__(error)
        self.code, self.error, self.hint = code, error, hint


def http_json(url, data=None, timeout=30, headers=None):
    body = None if data is None else json.dumps(data).encode("utf-8")
    h = {"Content-Type": "application/json"} if body else {}
    h.update(headers or {})
    req = urllib.request.Request(url, data=body, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def probe(url, timeout=3.0):
    try:
        urllib.request.urlopen(url, timeout=timeout).close()
        return True
    except Exception:
        return False


def gpu():
    try:
        out = subprocess.run(
            ["nvidia-smi", "--query-gpu=temperature.gpu,fan.speed,power.draw,memory.used,memory.total",
             "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15, creationflags=CREATE_NO_WINDOW)
        t, f, p, mu, mt = [x.strip() for x in out.stdout.strip().split(",")]
        return {"temp_c": int(float(t)), "fan_pct": int(float(f)), "power_w": float(p),
                "vram_mib": int(float(mu)), "vram_total_mib": int(float(mt))}
    except Exception:
        return None


def fan_profile():
    try:
        with open(os.path.join(ROOT, "config", "fan", "state.json"), "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def installed_models():
    want = ("flux1-schnell-Q6_K.gguf", "flux1-dev-Q4_K_S.gguf", "flux1-dev-Q8_0.gguf",
            "flux1-krea-dev-Q8_0.gguf", "t5-v1_1-xxl-encoder-Q5_K_M.gguf",
            "t5-v1_1-xxl-encoder-Q8_0.gguf")
    out = {}
    for name in want:
        for d in ("flux-dev-gguf", "flux-schnell-gguf"):
            p = os.path.join(ROOT, ".models", d, name)
            if os.path.exists(p):
                out[name] = round(os.path.getsize(p) / (1024 ** 3), 2)
                break
    # Qwen-Image-2512 三件套（统一目录 image/{unet,text_encoders,vae}）
    for sub, name in (("unet", "qwen-image-2512-Q4_K_M.gguf"),
                      ("text_encoders", "qwen_2.5_vl_7b_fp8_scaled.safetensors"),
                      ("vae", "qwen_image_vae.safetensors")):
        p = os.path.join(ROOT, ".models", "image", sub, name)
        if os.path.exists(p):
            out[name] = round(os.path.getsize(p) / (1024 ** 3), 2)
    return out


def ollama_models():
    try:
        tags = http_json(OLLAMA + "/api/tags", timeout=5).get("models") or []
        return [m.get("name") for m in tags]
    except Exception:
        return []


def registry(kind=""):
    """统一模型注册表（scripts/model-registry.py 是唯一扫描器，这里只转调）。

    文件名带连字符、不是合法模块名，所以用 spec_from_file_location 现场加载，
    避免再抄一份扫描逻辑（两处不一致就是"面板里选不到"的根源）。
    """
    import importlib.util
    path = os.path.join(SCRIPTS, "model-registry.py")
    if not os.path.exists(path):
        raise ToolError(EXIT_FAIL, "注册表脚本不存在: %s" % path)
    try:
        spec = importlib.util.spec_from_file_location("qqbot_model_registry", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod.payload(kind=kind or None)
    except Exception as e:
        raise ToolError(EXIT_FAIL, "注册表扫描失败: %s: %s" % (type(e).__name__, e),
                        "手动跑: python scripts/model-registry.py --json")


def cmd_models(a):
    kind = getattr(a, "kind", "") or ""
    # 缓存永远写**全量**：按 kind 过滤只影响本次返回，否则下一个调 llm 的人会拿到一份只有图模型的缓存
    full = registry("")
    data = full
    if kind:
        ms = [m for m in full.get("models", []) if m.get("kind") == kind]
        counts = {}
        for m in ms:
            counts[m["kind"]] = counts.get(m["kind"], 0) + 1
        data = dict(full, models=ms, counts=counts,
                    total_gb=round(sum((m.get("size_gb") or 0) for m in ms), 2))
    try:
        os.makedirs(os.path.join(ROOT, "config"), exist_ok=True)
        with open(os.path.join(ROOT, "config", "models.registry.json"), "w", encoding="utf-8") as f:
            json.dump(full, f, ensure_ascii=False, indent=1)
        data["cache"] = os.path.join(ROOT, "config", "models.registry.json").replace("\\", "/")
    except Exception as e:
        data = dict(data, cache_error="%s: %s" % (type(e).__name__, e))
    return data



def _run_py(script, args, timeout, start_hint):
    path = os.path.join(SCRIPTS, script)
    if not os.path.exists(path):
        raise ToolError(EXIT_FAIL, "脚本不存在: %s" % path)
    t0 = time.time()
    p = subprocess.run([PY, "-u", path] + args, capture_output=True, text=True,
                       timeout=timeout, creationflags=CREATE_NO_WINDOW)
    tail = [x for x in (p.stdout or "").strip().splitlines() if x.strip()]
    for line in reversed(tail):
        if line.startswith("{"):
            try:
                data = json.loads(line)
                data.setdefault("seconds_total", round(time.time() - t0, 1))
                return data
            except json.JSONDecodeError:
                continue
    raise ToolError(EXIT_FAIL, "%s 失败 rc=%d: %s" % (script, p.returncode,
                                                     (p.stderr or "")[-400:] or tail[-1:] or "无输出"),
                    start_hint)


def _spawn_comfy():
    """直接 detached 拉起 ComfyUI（run_comfy.py 自己写日志）。

    不用 WMI/wscript：在沙箱或非交互会话下 WMI 虽然返回 rc=0，但 wscript 转手拉起的
    python 经常活不下来（空等 180s）。Popen + DETACHED_PROCESS 更直接，qqbot 重启也不会带走它。
    只用 DETACHED_PROCESS 即可，不要叠加 CREATE_NO_WINDOW（两者语义冲突，容易出怪问题）。
    """
    pf = os.path.join(ROOT, "services", "comfyui", "run_comfy.py")
    if not os.path.exists(pf):
        raise ToolError(EXIT_FAIL, "找不到 %s" % pf, "重新拉一份 ComfyUI 或改 services/comfyui 路径")
    subprocess.Popen([PY, pf], creationflags=DETACHED_PROCESS,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     close_fds=True)


def ensure_comfy(start=False):
    if probe(COMFY + "/system_stats"):
        return
    if start:
        _spawn_comfy()
        t0 = time.time()
        while time.time() - t0 < 180:
            time.sleep(3)
            if probe(COMFY + "/system_stats"):
                return
    raise ToolError(EXIT_DOWN, "ComfyUI 未响应 %s" % COMFY,
                    "看 F:\\qqbot\\logs\\comfyui8191.log；或手动跑 services\\comfyui\\start_comfyui_8191.bat")


def cmd_health(a):
    g = gpu()
    fan = fan_profile()
    if fan and g and fan.get("gpu_fan") is not None:
        # 风扇档位有可能被外部（FanControl 自己加载日常配置）改回去，状态文件就会骗人
        if abs(int(g["fan_pct"]) - int(fan["gpu_fan"])) > 8:
            fan = dict(fan, stale=True,
                       note="状态文件写 %s%%，实际 %s%%（档位可能被外部改回去了）"
                            % (fan.get("gpu_fan"), g["fan_pct"]))
    return {
        "ok": True,
        "comfyui": probe(COMFY + "/system_stats"),
        "ollama": probe(OLLAMA + "/api/tags"),
        "gateway": probe(GATEWAY + "/healthz"),
        "gpu": g,
        "fan": fan,
        "models": installed_models(),
        "text_models": ollama_models(),
    }


def restore_fan(timeout=30):
    """出图后把风扇切回日常档：只切档，不卸 ComfyUI 模型、不等降温。

    交互式调用（qqbot / agent）要的是「马上能回消息」，所以这里不做 gen-image 那套
    卸显存+等温度（最长 240s），模型留在显存里下一张更快。
    """
    script = os.path.join(SCRIPTS, "fan-mode.py")
    if not os.path.exists(script):
        return
    try:
        subprocess.run([PY, script, "--daily"], timeout=timeout,
                       creationflags=CREATE_NO_WINDOW,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def cmd_image(a):
    ensure_comfy(a.start)
    args = ["-p", a.prompt, "--model", a.model, "--json", "--no-cool"]
    if a.w:
        args += ["--w", str(a.w)]
    if a.h:
        args += ["--h", str(a.h)]
    if a.steps:
        args += ["--steps", str(a.steps)]
    if a.seed >= 0:
        args += ["--seed", str(a.seed)]
    if a.out:
        args += ["-o", a.out]
    if getattr(a, "init", ""):
        args += ["--init", a.init, "--denoise", str(getattr(a, "denoise", 0.55) or 0.55)]
    try:
        return _run_py("gen-image.py", args, a.timeout, "看 F:\\qqbot\\logs\\comfyui8191.log")
    finally:
        if not a.no_cool:
            restore_fan()


def cmd_video(a):
    ensure_comfy(a.start)
    args = ["-p", a.prompt]
    if a.out:
        args += ["-o", a.out]
    for k in ("w", "h", "frames", "steps"):
        v = getattr(a, k, 0)
        if v:
            args += ["--" + k, str(v)]
    return _run_py("gen-video.py", args, a.timeout, "Wan2.2 5B 很吃显存，先把 Ollama 模型卸载")


def cmd_text(a):
    if not probe(OLLAMA + "/api/tags"):
        raise ToolError(EXIT_DOWN, "Ollama 未响应 %s" % OLLAMA, "启动 Ollama 或改用 gateway")
    msgs = []
    if a.system:
        msgs.append({"role": "system", "content": a.system})
    msgs.append({"role": "user", "content": a.prompt})
    data = http_json(OLLAMA + "/api/chat",
                     {"model": a.model, "messages": msgs, "stream": False,
                      "options": {"temperature": a.temperature}},
                     timeout=a.timeout)
    return {"ok": True, "model": a.model, "text": (data.get("message") or {}).get("content", "")}


def cmd_serve(a):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class Handler(BaseHTTPRequestHandler):
        server_version = "ai-toolkit/1.0"

        def _send(self, code, obj):
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, fmt, *args):
            sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

        def do_GET(self):
            if self.path.startswith("/health"):
                self._send(200, cmd_health(argparse.Namespace()))
            elif self.path.startswith("/models"):
                try:
                    q = ""
                    if "?" in self.path:
                        for kv in self.path.split("?", 1)[1].split("&"):
                            if kv.startswith("kind="):
                                q = kv[5:]
                    self._send(200, cmd_models(argparse.Namespace(kind=q)))
                except ToolError as e:
                    self._send(200, {"ok": False, "code": e.code, "error": e.error, "hint": e.hint})
                except Exception as e:
                    self._send(200, {"ok": False, "code": EXIT_FAIL,
                                     "error": "%s: %s" % (type(e).__name__, e)})
            else:
                self._send(404, {"ok": False, "code": 404, "error": "no such path"})

        def do_POST(self):
            try:
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(n).decode("utf-8") or "{}")
            except Exception as e:
                self._send(400, {"ok": False, "code": EXIT_ARG, "error": "bad json: %s" % e})
                return
            try:
                if self.path.startswith("/image"):
                    ns = argparse.Namespace(prompt=body.get("prompt", ""), model=body.get("model", "krea"),
                                            w=int(body.get("width") or 0), h=int(body.get("height") or 0),
                                            steps=int(body.get("steps") or 0), seed=int(body.get("seed", -1)),
                                            out=body.get("out", ""), no_cool=bool(body.get("no_cool")),
                                            start=bool(body.get("start")),
                                            timeout=int(body.get("timeout") or 900))
                    self._send(200, cmd_image(ns))
                elif self.path.startswith("/video"):
                    ns = argparse.Namespace(prompt=body.get("prompt", ""), out=body.get("out", ""),
                                            w=int(body.get("width") or 0), h=int(body.get("height") or 0),
                                            frames=int(body.get("frames") or 0),
                                            steps=int(body.get("steps") or 0),
                                            start=bool(body.get("start")),
                                            timeout=int(body.get("timeout") or 1800))
                    self._send(200, cmd_video(ns))
                elif self.path.startswith("/text"):
                    ns = argparse.Namespace(prompt=body.get("prompt", ""), model=body.get("model") or DEFAULT_TEXT_MODEL,
                                            system=body.get("system", ""),
                                            temperature=float(body.get("temperature", 0.7)),
                                            timeout=int(body.get("timeout") or 300))
                    self._send(200, cmd_text(ns))
                else:
                    self._send(404, {"ok": False, "code": 404, "error": "no such path"})
            except ToolError as e:
                self._send(200, {"ok": False, "code": e.code, "error": e.error, "hint": e.hint})
            except Exception as e:
                self._send(200, {"ok": False, "code": EXIT_FAIL, "error": "%s: %s" % (type(e).__name__, e)})

    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    print(json.dumps({"ok": True, "listen": "http://%s:%d" % (a.host, a.port),
                      "routes": ["GET /health", "GET /models", "POST /image", "POST /video", "POST /text"]},
                     ensure_ascii=False), flush=True)
    srv.serve_forever()


def build_parser():
    ap = argparse.ArgumentParser(description="本地 AI 工具箱（CLI + HTTP）")
    ap.add_argument("--json", action="store_true", help="只输出一行 JSON（agent 用）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("health")

    pm = sub.add_parser("models")
    pm.add_argument("--kind", default="", help="只列某一类: llm/image/video/audio/ocr")

    pi = sub.add_parser("image")
    pi.add_argument("-p", "--prompt", required=True)
    pi.add_argument("--model", default="krea",
                    choices=["schnell", "dev", "dev8", "krea", "qwen"])
    pi.add_argument("--w", type=int, default=0)
    pi.add_argument("--h", type=int, default=0)
    pi.add_argument("--steps", type=int, default=0)
    pi.add_argument("--seed", type=int, default=-1)
    pi.add_argument("-o", "--out", default="")
    pi.add_argument("--init", default="", help="img2img 底图（本机图片路径），用来保持角色/姿势只换衣服或加细节")
    pi.add_argument("--denoise", type=float, default=0.55, help="img2img 改动幅度 0.35~0.8")
    pi.add_argument("--start", action="store_true", help="ComfyUI 没起就先拉起来")
    pi.add_argument("--no-cool", action="store_true")
    pi.add_argument("--timeout", type=int, default=900)

    pv = sub.add_parser("video")
    pv.add_argument("-p", "--prompt", required=True)
    pv.add_argument("-o", "--out", default="")
    pv.add_argument("--w", type=int, default=0)
    pv.add_argument("--h", type=int, default=0)
    pv.add_argument("--frames", type=int, default=0)
    pv.add_argument("--steps", type=int, default=0)
    pv.add_argument("--start", action="store_true")
    pv.add_argument("--timeout", type=int, default=1800)

    pt = sub.add_parser("text")
    pt.add_argument("-p", "--prompt", required=True)
    pt.add_argument("--model", default=DEFAULT_TEXT_MODEL)
    pt.add_argument("--system", default="")
    pt.add_argument("--temperature", type=float, default=0.7)
    pt.add_argument("--timeout", type=int, default=300)

    ps = sub.add_parser("serve")
    ps.add_argument("--host", default="127.0.0.1")
    ps.add_argument("--port", type=int, default=8195)
    return ap


def main(argv=None):
    # --json 允许放在任意位置（agent 习惯写在最后），先摘出来再解析
    argv = list(sys.argv[1:] if argv is None else argv)
    force_json = "--json" in argv
    argv = [x for x in argv if x != "--json"]
    a = build_parser().parse_args(argv)
    a.json = force_json
    handler = {"health": cmd_health, "models": cmd_models, "image": cmd_image, "video": cmd_video,
               "text": cmd_text, "serve": cmd_serve}[a.cmd]
    try:
        data = handler(a)
        if a.cmd == "serve":
            return EXIT_OK
        print(json.dumps(data, ensure_ascii=False) if a.json else
              json.dumps(data, ensure_ascii=False, indent=2))
        return EXIT_OK
    except ToolError as e:
        print(json.dumps({"ok": False, "code": e.code, "error": e.error, "hint": e.hint},
                         ensure_ascii=False))
        return e.code
    except subprocess.TimeoutExpired:
        print(json.dumps({"ok": False, "code": EXIT_FAIL, "error": "超时"}, ensure_ascii=False))
        return EXIT_FAIL


if __name__ == "__main__":
    sys.exit(main())
