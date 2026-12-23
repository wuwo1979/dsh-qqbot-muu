#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
server.py — 本地保密会话窗口（本地模型聊天 / 本地生图），事后可一键焚毁

设计原则（2026-12-02 主人要求）：
  · 只绑 127.0.0.1，带随机 token；不开外网、不引用任何 CDN
  · 服务端**不存对话历史**（历史只在浏览器内存），刷新即消失
  · 生图只落临时文件，读完立刻删；图片字节只放内存，焚毁即清
  · 不写 memory.db / 不写 DSH 日志 / 不经过任何云 API

2026-12-02 第二次修（主人实测「模型太少 / 服务起不来 / 回复就卡死 / 生图不行」）：
  · 模型清单：Ollama 默认库(11434) + 富模型库(.models/llm/ollama，按需起 11435) + Strata 全部档位
    —— 以前只列 11434 的三个。（原文此处写「主人要的 qwen3:8b / deepseek-r1:8b / qwen2.5:7b 等都在富库里」，
       2026-12-19 实测富库已无这三个型号，改为不在此处点名，详见 ensure_rich_ollama 的 docstring）
  · 聊天：Ollama 走原生 /api/chat（NDJSON）→ 统一转成 SSE，前端只认一种格式；
    每次只读一行就 flush，任何后端卡住都有硬超时，不再出现「整个页面僵住」
  · Strata：不再同步等 240 秒才回话；没起来就立刻告诉前端「正在启动」，后台拉起
  · 生图：先确保 ComfyUI(8191) + ai-toolkit(8195) 都起来，再转发 /image

启动：
  python scripts/secure-room/server.py
  → 打开终端里打印的 http://127.0.0.1:8196/?t=<token>
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# services/ 下的共享推导模块：Strata 版本目录漂移时用它的 restore_strata_profile 兜底
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)
try:
    from services.qqbot_paths import restore_strata_profile  # noqa: E402
except Exception:                                     # pragma: no cover - 缺文件时别拖垮服务
    def restore_strata_profile(_p):
        return ''
HTML = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'index.html')
TMP = os.path.join(ROOT, 'data', 'secure-room')
STRATA = 'http://127.0.0.1:8080/v1'
OLLAMA = 'http://127.0.0.1:11434'
OLLAMA_RICH = 'http://127.0.0.1:11435'
RICH_STORE = os.path.join(ROOT, '.models', 'llm', 'ollama')
TOOLKIT = 'http://127.0.0.1:8195'
COMFY = 'http://127.0.0.1:8191'
OLLAMA_EXE = os.path.expandvars(r'%LOCALAPPDATA%\Programs\Ollama\ollama.exe')
STRATA_PROFILES = ('strata-serve-32k.json', 'strata-serve-94k.json')


# ── 基础 HTTP ───────────────────────────────────────────────────────────────
def http_json(url: str, payload: dict | None = None, timeout=5, headers=None):
    data = json.dumps(payload).encode() if payload is not None else None
    h = {'content-type': 'application/json'} if data else {}
    h.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=h, method='POST' if data else 'GET')
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8', 'ignore'))


def up(url: str, timeout=1.5) -> bool:
    try:
        urllib.request.urlopen(url, timeout=timeout).close()
        return True
    except Exception:
        return False


def spawn(args, cwd=None):
    """脱离父进程启动（服务端被杀也不带走子进程）"""
    try:
        subprocess.Popen(args, cwd=cwd or ROOT,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=0x00000008 | 0x00000200)
        return True
    except Exception as e:
        print('[secure-room] spawn 失败:', e, flush=True)
        return False


def py_exe() -> str:
    return os.environ.get('QQBOT_PYTHON') or sys.executable or 'python'


# ── Ollama：默认库 + 富模型库（第二个实例，11435）────────────────────────────
_rich_lock = threading.Lock()
_rich_started_at = 0.0


def rich_ollama_up() -> bool:
    return up(OLLAMA_RICH + '/api/tags')


def ensure_rich_ollama(wait=25) -> bool:
    """富库（.models/llm/ollama）与默认库物理隔离，只能用第二个 ollama 实例
    （11435, OLLAMA_MODELS=富库）读到。

    2026-12-19 更正：这里以前写「富库里放着 qwen3:8b / deepseek-r1:8b / qwen2.5:7b」，
    实测（manifests + manifests-v2 全枚举）**这三个一个都不在**。富库现在实际有：
    muu-8b-v2/v3/v4/v5/v7 系列、qwen36-35b-a3b:q4、qwen3-vl:8b、dolphin3:8b、
    huihui_ai/qwen3-abliterated:8b、nomic-embed-text、smollm:135m。
    不要再往这句里写死具体型号 —— 会过时。要确认真实清单，起 11435 后调 /api/tags。
    """
    global _rich_started_at
    if rich_ollama_up():
        return True
    if not os.path.isdir(RICH_STORE) or not os.path.isfile(OLLAMA_EXE):
        return False
    with _rich_lock:
        if rich_ollama_up():
            return True
        if time.time() - _rich_started_at > 60:  # 一分钟内不重复拉
            _rich_started_at = time.time()
            env = dict(os.environ)
            env['OLLAMA_MODELS'] = RICH_STORE
            env['OLLAMA_HOST'] = '127.0.0.1:11435'
            env['OLLAMA_KEEP_ALIVE'] = '0'
            try:
                subprocess.Popen([OLLAMA_EXE, 'serve'], env=env, cwd=ROOT,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 creationflags=0x00000008 | 0x00000200)
            except Exception as e:
                print('[secure-room] 富模型库启动失败:', e, flush=True)
                return False
    for _ in range(max(1, wait)):
        if rich_ollama_up():
            return True
        time.sleep(1)
    return False


def ollama_tags(base: str):
    try:
        j = json.loads(urllib.request.urlopen(base + '/api/tags', timeout=3).read())
        return [m.get('name') or m.get('model') for m in (j.get('models') or []) if m.get('name') or m.get('model')]
    except Exception:
        return []


# ── 模型清单 ────────────────────────────────────────────────────────────────
def strata_models():
    """Strata 的档位（离线也列出来，点了就自动拉）"""
    out = []
    for name in STRATA_PROFILES:
        p = os.path.join(ROOT, 'services', 'compute', name)
        try:
            j = json.loads(open(p, encoding='utf-8').read())
        except Exception:
            continue
        mid = j.get('model_name') or ''
        if not mid:
            continue
        tag = '32k' if '32k' in name else ('94k' if '94k' in name else name)
        out.append({'id': mid, 'backend': 'strata', 'label': mid + ' · ' + tag, 'profile': name})
    if not out:
        out.append({'id': 'qwen3.6-35b-a3b-ud-q4_k_xl', 'backend': 'strata',
                    'label': 'qwen3.6-35b-a3b-ud-q4_k_xl · 32k', 'profile': STRATA_PROFILES[0]})
    return out


def list_models():
    """本机可选题型：Ollama 默认库 + 富库 + Strata 档位"""
    online_default = ollama_tags(OLLAMA)
    models = []
    for mid in online_default:
        if 'embed' in mid:
            continue
        models.append({'id': mid, 'backend': 'ollama', 'store': 'default',
                       'label': mid + ' · ollama', 'online': True})

    rich_up = rich_ollama_up()
    rich = ollama_tags(OLLAMA_RICH) if rich_up else []
    for mid in rich:
        if 'embed' in mid or any(m['id'] == mid for m in models):
            continue
        models.append({'id': mid, 'backend': 'ollama', 'store': 'rich',
                       'label': mid + ' · ollama(富库)', 'online': True})

    s_up = up(STRATA + '/models')
    seen = set()
    for m in strata_models():
        if m['id'] in seen:
            continue
        seen.add(m['id'])
        m['online'] = s_up
        models.append(m)
    return models


def find_model(model: str):
    for m in list_models():
        if m['id'] == model:
            return m
    return None


# ── 后端拉起 ────────────────────────────────────────────────────────────────
def free_comfy():
    """生图模型先卸掉再拉 35B —— 22G 显存装不下两个"""
    try:
        http_json(COMFY + '/free', {'unload_models': True, 'free_memory': True}, timeout=15)
    except Exception:
        pass


def stop_strata():
    """6222 显存只有一个：要生图就先让 Strata 让位（面板 409 时忽略）"""
    try:
        http_json('http://127.0.0.1:8199/api/backend/strata/stop', {}, timeout=20)
    except Exception:
        pass


def strata_cmd():
    """Strata control 组件的版本号会变（0.1.68 → 之后），不能写死；这里扫最新一个。"""
    base = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Strata', 'components', 'control')
    try:
        vers = [d for d in os.listdir(base) if os.path.isdir(os.path.join(base, d))]
        vers.sort(key=lambda s: [int(x) for x in s.split('.') if x.isdigit()], reverse=True)
        for v in vers:
            p = os.path.join(base, v, 'bin', 'strata.cmd')
            if os.path.exists(p):
                return p
    except Exception:
        pass
    return ''


def ensure_strata(wait=120) -> dict:
    if up(STRATA + '/models'):
        return {'ok': True, 'note': 'already'}
    free_comfy()
    try:
        http_json('http://127.0.0.1:8199/api/backend/strata/start', {}, timeout=8)
    except Exception:
        cmd = strata_cmd()
        if not cmd:
            return {'ok': False, 'error': '找不到 strata.cmd（Strata 没装或目录变了）'}
        profile_src = os.path.join(ROOT, 'services', 'compute', 'strata-serve-32k.json')
        # 2026-12-23: restore_strata_profile 会把真实本机路径写回文件；绝不能写回包里那份
        # （否则运行一次就把作者用户名/本机目录带进工作区）。复制到忽略的 tmp/ 再还原。
        profile = os.path.join(ROOT, 'tmp', 'strata-serve-32k.runtime.json')
        try:
            os.makedirs(os.path.dirname(profile), exist_ok=True)
            shutil.copyfile(profile_src, profile)
        except Exception as exc:
            print('[compute] 复制 strata profile 失败，改用原文件: %s' % exc, flush=True)
            profile = profile_src
        # profile 里的 cwd 写的是打包机的 Strata 版本目录，升级后那个目录就没了；
        # cwd 是交给 subprocess 当工作目录的，不存在则引擎直接起不来（报错是
        # FileNotFoundError，看不出是 cwd；--plan 也不校验它）。启动前先修一遍。
        try:
            note = restore_strata_profile(profile)
            if note:
                print('[compute] ' + note, flush=True)
        except Exception as exc:
            print('[compute] 修 strata profile 失败: %s' % exc, flush=True)
        if not spawn(['cmd', '/c', cmd, 'serve', '--profile', profile, '--port', '8080', '--output', 'human']):
            return {'ok': False, 'error': '拉不起 strata（找不到 strata.cmd）'}
    for _ in range(max(1, wait)):
        if up(STRATA + '/models'):
            return {'ok': True, 'note': 'started'}
        time.sleep(1)
    return {'ok': False, 'error': 'Strata 启动超时'}


def start_strata_bg():
    """后台拉起，不阻塞这一次请求（35B 要 20~60 秒，页面不能陪着等）"""
    if up(STRATA + '/models'):
        return True
    threading.Thread(target=ensure_strata, kwargs={'wait': 180}, daemon=True).start()
    return False


def ensure_comfy(wait=120) -> bool:
    if up(COMFY + '/system_stats', timeout=2):
        return True
    bat = os.path.join(ROOT, 'services', 'comfyui', 'start_comfyui_8191.bat')
    if os.path.isfile(bat):
        spawn(['cmd', '/c', bat])
    for _ in range(max(1, wait)):
        if up(COMFY + '/system_stats', timeout=2):
            return True
        time.sleep(1)
    return False


def ensure_toolkit(wait=90) -> dict:
    # /health 里要做 nvidia-smi 探测，1~2 秒才回，超时必须给够（1.5s 会误判离线）
    if up(TOOLKIT + '/health', timeout=8):
        return {'ok': True}
    spawn([py_exe(), os.path.join(ROOT, 'scripts', 'ai-toolkit.py'), 'serve', '--port', '8195'])
    for _ in range(max(1, wait)):
        if up(TOOLKIT + '/health', timeout=8):
            return {'ok': True}
        time.sleep(1)
    return {'ok': False, 'error': 'ai-toolkit 启动超时'}


# ── token ───────────────────────────────────────────────────────────────────
def _load_token() -> str:
    p = os.path.join(TMP, '.token')
    try:
        t = open(p, encoding='utf-8').read().strip()
        if len(t) >= 12:
            return t
    except Exception:
        pass
    t = secrets.token_urlsafe(12)
    try:
        os.makedirs(TMP, exist_ok=True)
        open(p, 'w', encoding='utf-8').write(t)
    except Exception:
        pass
    return t


TOKEN = _load_token()
IMAGES: dict[str, tuple[bytes, str]] = {}


class Handler(BaseHTTPRequestHandler):
    server_version = 'SecureRoom/1.1'
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        return

    def _send(self, code: int, body: bytes, ctype='application/json; charset=utf-8'):
        self.send_response(code)
        self.send_header('content-type', ctype)
        self.send_header('cache-control', 'no-store')
        self.send_header('x-content-type-options', 'nosniff')
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode('utf-8'))

    def _authed(self) -> bool:
        u = urlparse(self.path)
        if parse_qs(u.query).get('t', [''])[0] == TOKEN:
            return True
        return self.headers.get('x-token', '') == TOKEN

    def do_GET(self):
        u = urlparse(self.path)
        if u.path in ('/', '/index.html'):
            try:
                body = open(HTML, 'rb').read()
            except Exception:
                body = b'<h1>index.html missing</h1>'
            return self._send(200, body, 'text/html; charset=utf-8')
        if u.path.startswith('/img/'):
            if not self._authed():
                return self._json({'error': 'bad token'}, 403)
            item = IMAGES.get(u.path[5:])
            if not item:
                return self._json({'error': 'gone'}, 404)
            return self._send(200, item[0], item[1])
        if u.path == '/api/status':
            if not self._authed():
                return self._json({'error': 'bad token'}, 403)
            return self._json({
                'strata': up(STRATA + '/models'),
                'toolkit': up(TOOLKIT + '/health', timeout=8),
                'comfy': up(COMFY + '/system_stats', timeout=2),
                'ollama': up(OLLAMA + '/api/tags'),
                'ollama_rich': rich_ollama_up(),
            })
        if u.path == '/api/models':
            if not self._authed():
                return self._json({'error': 'bad token'}, 403)
            ensure_rich_ollama(wait=6)
            return self._json({'models': list_models()})
        return self._json({'error': 'not found'}, 404)

    def do_POST(self):
        u = urlparse(self.path)
        if not self._authed():
            return self._json({'error': 'bad token'}, 403)
        n = int(self.headers.get('content-length') or 0)
        try:
            body = json.loads(self.rfile.read(n) or b'{}')
        except Exception:
            body = {}
        if u.path == '/api/chat':
            return self._chat(body)
        if u.path == '/api/image':
            return self._image(body)
        if u.path == '/api/start':
            return self._json({'strata': ensure_strata(wait=int(body.get('wait') or 90)),
                               'comfy': ensure_comfy(wait=int(body.get('comfy_wait') or 60)),
                               'toolkit': ensure_toolkit()})
        if u.path == '/api/start-bg':
            start_strata_bg()
            return self._json({'ok': True, 'starting': True})
        if u.path == '/api/purge':
            IMAGES.clear()
            try:
                for f in os.listdir(TMP):
                    if f.startswith('.'):
                        continue
                    os.remove(os.path.join(TMP, f))
            except Exception:
                pass
            return self._json({'ok': True})
        return self._json({'error': 'not found'}, 404)

    # ── 统一 SSE 输出 ───────────────────────────────────────────────────────
    def _sse_start(self):
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream; charset=utf-8')
        self.send_header('cache-control', 'no-store')
        self.send_header('connection', 'close')
        self.end_headers()
        self.close_connection = True

    def _sse(self, obj):
        try:
            self.wfile.write(('data: ' + json.dumps(obj, ensure_ascii=False) + '\n\n').encode('utf-8'))
            self.wfile.flush()
        except Exception:
            pass

    # ── 聊天 ────────────────────────────────────────────────────────────────
    def _chat(self, body):
        model = str(body.get('model') or '').strip()
        messages = body.get('messages') or []
        temperature = float(body.get('temperature', 0.8))
        # 2026-12-02 主人反馈「输出只有 800，上下文太短」：默认拉到 3072/8192，页面可调
        max_tokens = min(max(int(body.get('max_tokens') or 3072), 64), 8192)
        num_ctx = min(max(int(body.get('num_ctx') or 8192), 2048), 32768)
        top_p = float(body.get('top_p') or 0.95)
        system = str(body.get('system') or '').strip()
        if system:
            messages = [{'role': 'system', 'content': system}] + list(messages)
        info = find_model(model) or {}

        # Strata 没起来：后台拉，立刻回话（以前这里同步等 240 秒 = 页面僵死）
        if info.get('backend') == 'strata' and not up(STRATA + '/models'):
            start_strata_bg()
            self._sse_start()
            self._sse({'starting': '正在启动本地大模型（35B，首次约 30~60 秒）…启动好后再发一次即可'})
            self._sse({'done': True})
            return

        if info.get('backend') == 'ollama':
            base = OLLAMA_RICH if info.get('store') == 'rich' else OLLAMA
            if base == OLLAMA_RICH and not rich_ollama_up():
                if not ensure_rich_ollama(wait=20):
                    self._sse_start()
                    self._sse({'error': '富模型库没起来（11435）'})
                    self._sse({'done': True})
                    return
            return self._chat_ollama(base, model, messages, temperature, max_tokens, num_ctx, top_p)
        return self._chat_strata(model, messages, temperature, max_tokens)

    def _chat_ollama(self, base, model, messages, temperature, max_tokens, num_ctx=8192, top_p=0.95):
        payload = {
            'model': model,
            'messages': messages,
            'stream': True,
            'think': False,
            'options': {'temperature': temperature, 'num_predict': max_tokens,
                        'num_ctx': num_ctx, 'top_p': top_p, 'repeat_penalty': 1.05,
                        'keep_alive': 0},
        }
        req = urllib.request.Request(base + '/api/chat', data=json.dumps(payload).encode(),
                                     headers={'content-type': 'application/json'})
        self._sse_start()
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                for raw in r:  # NDJSON：一行一个事件
                    line = raw.decode('utf-8', 'ignore').strip()
                    if not line:
                        continue
                    try:
                        j = json.loads(line)
                    except Exception:
                        continue
                    if j.get('error'):
                        self._sse({'error': str(j['error'])})
                        break
                    msg = j.get('message') or {}
                    piece = msg.get('content') or ''
                    if msg.get('thinking'):
                        self._sse({'thinking': msg['thinking']})
                    if piece:
                        self._sse({'delta': piece})
                    if j.get('done'):
                        break
        except Exception as e:
            self._sse({'error': 'Ollama 连接中断：' + str(e)})
        self._sse({'done': True})

    def _chat_strata(self, model, messages, temperature, max_tokens):
        payload = {
            'model': model or 'qwen3.6-35b-a3b-ud-q4_k_xl',
            'messages': messages,
            'temperature': temperature,
            'max_tokens': max_tokens,
            'stream': True,
            'enable_thinking': False,
            'chat_template_kwargs': {'enable_thinking': False},
        }
        req = urllib.request.Request(STRATA + '/chat/completions',
                                     data=json.dumps(payload).encode(),
                                     headers={'content-type': 'application/json'})
        self._sse_start()
        try:
            with urllib.request.urlopen(req, timeout=900) as r:
                for raw in r:
                    line = raw.decode('utf-8', 'ignore').strip()
                    if not line:
                        continue
                    if line.startswith('data:'):
                        data = line[5:].strip()
                        if data == '[DONE]':
                            break
                        try:
                            j = json.loads(data)
                        except Exception:
                            continue
                        d = ((j.get('choices') or [{}])[0].get('delta') or {})
                        if d.get('content'):
                            self._sse({'delta': d['content']})
                        continue
                    # 兜底：整包 JSON（非流式）
                    try:
                        j = json.loads(line)
                    except Exception:
                        continue
                    c = (((j.get('choices') or [{}])[0].get('message') or {}).get('content')) or ''
                    if c:
                        self._sse({'delta': c})
        except Exception as e:
            self._sse({'error': 'Strata 连接中断：' + str(e)})
        self._sse({'done': True})

    # ── 生图 ────────────────────────────────────────────────────────────────
    def _image(self, body):
        # 22G 显存只够一个：35B 在跑就先让它停，图的权重才装得下
        if up(STRATA + '/models'):
            stop_strata()
        r = ensure_toolkit()
        if not r.get('ok'):
            return self._json({'ok': False, 'error': r.get('error')})
        if not ensure_comfy(wait=int(body.get('comfy_wait') or 120)):
            return self._json({'ok': False, 'error': 'ComfyUI(8191) 没起来，见 logs/comfyui8191.log'})
        os.makedirs(TMP, exist_ok=True)
        out = os.path.join(TMP, uuid.uuid4().hex + '.png')
        req = {'prompt': body.get('prompt') or '', 'model': body.get('model') or 'krea', 'out': out}
        for k in ('width', 'height', 'steps', 'seed', 'cfg', 'guidance'):
            if body.get(k):
                req[k] = body[k]
        if body.get('negative'):
            req['negative'] = body['negative']
        try:
            j = http_json(TOOLKIT + '/image', req, timeout=2400)
        except Exception as e:
            return self._json({'ok': False, 'error': '出图请求失败：' + str(e)})
        if not j.get('ok'):
            return self._json({'ok': False, 'error': j.get('error') or '出图失败', 'hint': j.get('hint')})
        p = j.get('out') or j.get('path') or out
        try:
            raw = open(p, 'rb').read()
        except Exception:
            return self._json({'ok': False, 'error': '出图失败：' + json.dumps(j, ensure_ascii=False)[:200]})
        key = uuid.uuid4().hex
        IMAGES[key] = (raw, 'image/png')
        try:
            os.remove(p)
        except Exception:
            pass
        return self._json({'ok': True, 'url': '/img/' + key, 'ms': j.get('ms')})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8196)
    ap.add_argument('--open', action='store_true', help='启动后自动打开浏览器')
    a = ap.parse_args()
    os.makedirs(TMP, exist_ok=True)
    url = 'http://127.0.0.1:%d/?t=%s' % (a.port, TOKEN)
    srv = ThreadingHTTPServer(('127.0.0.1', a.port), Handler)
    srv.daemon_threads = True
    print('保密窗口：' + url, flush=True)
    if a.open:
        try:
            os.startfile(url)
        except Exception:
            pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    sys.exit(main())
