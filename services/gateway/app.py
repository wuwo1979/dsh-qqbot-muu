# -*- coding: utf-8 -*-
"""本地算力网关（OpenAI 兼容聚合层）

监听 127.0.0.1:8090，把请求按规则分给 ollama / Strata / LocalAI，
并提供客户端 API key、每分钟 token 配额、并发配额与云端兜底。

启动：python services/gateway/app.py（解释器用仓库 .venv-draw 或本机 python）
"""
from __future__ import annotations

import asyncio
import html
import json
import logging
import os
import sys
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse

# 2026-12-20（R2-PORTABLE + Q2）：路由判断搬进 routing_core.py。
# 原因有二：
#   ① 本文件被 .gitignore 排除，别人 checkout 后没有它，测试只能靠"正则搜源码"来断言；
#      而 routing_core.py 随仓库分发，测试可以直接调用同一份实现（不是照抄算法）。
#   ② 旧 backend_for_model 里 `"35b" in model.lower()` 会把不存在的名字当 strata 候选，
#      未知模型在长 prompt 时还会落到 strata —— 于是同名模型短请求 404、长请求"成功"。
try:
    import routing_core as _routing_core
except ImportError:  # 从别的 cwd 启动时补一下同目录
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import routing_core as _routing_core

VERSION = "1.0.0"
ROOT = Path(__file__).resolve().parent
CONFIG_PATH = Path(os.environ.get("GATEWAY_CONFIG", str(ROOT / "config.json")))

# 2026-12-22（P2）：services/gateway/config.json 随包发布，里面的 log_file/clients_file
# 可能是打包机路径（F:\qqbot\...）或 <REPO> 占位。统一在读取时换成当前仓库根，
# 换盘/换用户名后日志与客户端配额才不会写到不存在的目录。没配置时回落到仓库内。
try:
    sys.path.insert(0, str(ROOT.parent))
    from qqbot_paths import ROOT as _REPO_ROOT, rebase_localappdata as _rebase_localappdata
except Exception:  # noqa: BLE001  # 脱离仓库单独拷贝 app.py 时也要能起
    _REPO_ROOT = str(ROOT.parent.parent).replace("\\", "/")

    def _rebase_localappdata(v):  # type: ignore[no-redef]
        return v


def _resolve_path(value: str, fallback: str) -> str:
    v = str(value or fallback).strip()
    for token in ("<REPO>", "${REPO}", "%REPO%"):
        v = v.replace(token, _REPO_ROOT)
    return _rebase_localappdata(v)


def _port_from_env(default: int) -> int:
    try:
        return int(os.environ.get("GATEWAY_PORT", default))
    except ValueError:
        return default


def load_json(path: Path, fallback: dict) -> dict:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return fallback
    except Exception as exc:  # noqa: BLE001
        log = logging.getLogger("gateway")
        log.error("读取配置失败 %s: %s", path, exc)
        return fallback


class Config:
    def __init__(self) -> None:
        self.path = CONFIG_PATH
        self.mtime = 0.0
        self.raw: dict = {}
        self.load(force=True)

    def load(self, force: bool = False) -> bool:
        try:
            mtime = self.path.stat().st_mtime
        except OSError:
            mtime = 0.0
        if not force and mtime == self.mtime and self.raw:
            return False
        self.raw = load_json(self.path, {})
        self.mtime = mtime
        return True

    # 常用字段
    @property
    def listen(self) -> dict:
        return self.raw.get("listen", {"host": "127.0.0.1", "port": 8090})

    @property
    def profile(self) -> str:
        return self.raw.get("profile", "local-first")

    @property
    def fallback_timeout_s(self) -> float:
        return float(self.raw.get("fallback_timeout_s", 25))

    @property
    def routing(self) -> dict:
        return self.raw.get("routing", {})

    @property
    def backends(self) -> dict:
        return self.raw.get("backends", {})

    @property
    def cloud(self) -> dict:
        return self.raw.get("cloud", {})

    @property
    def log_file(self) -> str:
        return _resolve_path(os.environ.get("GATEWAY_LOG") or self.raw.get("log_file"),
                             str(Path(_REPO_ROOT) / "logs" / "gateway.log"))

    @property
    def clients_file(self) -> Path:
        return Path(_resolve_path(os.environ.get("GATEWAY_CLIENTS") or self.raw.get("clients_file"),
                                  str(ROOT / "clients.json")))

    @property
    def profiles(self) -> dict:
        return self.raw.get("profiles", {})


CFG = Config()


def setup_logging() -> logging.Logger:
    log = logging.getLogger("gateway")
    if log.handlers:
        return log
    log.setLevel(logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%Y-%m-%d %H:%M:%S")
    try:
        Path(CFG.log_file).parent.mkdir(parents=True, exist_ok=True)
        fh = logging.FileHandler(CFG.log_file, encoding="utf-8")
        fh.setFormatter(fmt)
        log.addHandler(fh)
    except Exception as exc:  # noqa: BLE001
        print(f"[gateway] 无法写日志文件: {exc}", file=sys.stderr)
    sh = logging.StreamHandler(sys.stdout)
    sh.setFormatter(fmt)
    log.addHandler(sh)
    log.propagate = False
    return log


LOG = setup_logging()


# ---------------------------------------------------------------- 工具函数

def estimate_tokens(text: str) -> int:
    """粗略估算 token：中文 1 字≈0.75 token，英文 4 字符≈1 token。"""
    if not text:
        return 0
    cjk = sum(1 for ch in text if ord(ch) > 0x2E7F)
    ascii_chars = len(text) - cjk
    return max(1, int(cjk * 0.75 + ascii_chars / 4.0))


def content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict):
                if item.get("type") == "text":
                    parts.append(str(item.get("text", "")))
                elif "text" in item:
                    parts.append(str(item.get("text", "")))
            else:
                parts.append(str(item))
        return "\n".join(parts)
    return str(content or "")


def prompt_tokens(body: dict) -> int:
    total = 0
    for msg in body.get("messages", []) or []:
        if isinstance(msg, dict):
            total += estimate_tokens(content_text(msg.get("content")))
            if msg.get("tool_calls"):
                total += estimate_tokens(json.dumps(msg["tool_calls"], ensure_ascii=False))
    if body.get("tools"):
        total += estimate_tokens(json.dumps(body["tools"], ensure_ascii=False))
    return max(1, total)


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())


def openai_error(message: str, *, status: int, code: str, err_type: str, hint: str = "", extra: dict | None = None) -> JSONResponse:
    error = {"message": message, "type": err_type, "code": code}
    if hint:
        error["hint"] = hint
    if extra:
        error.update(extra)
    return JSONResponse(status_code=status, content={"error": error})


# ---------------------------------------------------------------- 客户端 / 配额

class Client:
    def __init__(self, name: str, data: dict) -> None:
        self.name = name
        self.key = str(data.get("key", ""))
        self.tokens_per_min = int(data.get("tokens_per_min", 0))
        self.concurrency = int(data.get("concurrency", 1))
        self.note = str(data.get("note", ""))
        self.inflight = 0
        self.window: deque[tuple[float, int]] = deque()
        self.total_requests = 0
        self.total_tokens = 0
        self.rejected = 0

    def prune(self) -> None:
        cutoff = time.monotonic() - 60.0
        while self.window and self.window[0][0] < cutoff:
            self.window.popleft()

    def used_last_min(self) -> int:
        self.prune()
        return sum(t for _, t in self.window)

    def reserve_tokens(self, tokens: int) -> None:
        self.window.append((time.monotonic(), max(0, int(tokens))))
        self.total_tokens += max(0, int(tokens))

    def retry_after(self) -> int:
        self.prune()
        if not self.window:
            return 1
        oldest = self.window[0][0]
        return max(1, int(60 - (time.monotonic() - oldest)) + 1)


class ClientBook:
    def __init__(self) -> None:
        self.path = CFG.clients_file
        self.mtime = 0.0
        self.require_key = True
        self.clients: dict[str, Client] = {}
        self.by_key: dict[str, Client] = {}
        self.load(force=True)

    def load(self, force: bool = False) -> None:
        try:
            mtime = self.path.stat().st_mtime
        except OSError:
            mtime = 0.0
        if not force and mtime == self.mtime and self.clients:
            return
        data = load_json(self.path, {"require_key": True, "clients": {}})
        self.mtime = mtime
        self.require_key = bool(data.get("require_key", True))
        # 保留旧对象的运行计数，避免热重载清空配额窗口
        old = self.clients
        clients: dict[str, Client] = {}
        for name, item in (data.get("clients") or {}).items():
            c = old.get(name)
            if c is None:
                c = Client(name, item)
            else:
                c.key = str(item.get("key", c.key))
                c.tokens_per_min = int(item.get("tokens_per_min", c.tokens_per_min))
                c.concurrency = int(item.get("concurrency", c.concurrency))
                c.note = str(item.get("note", c.note))
            clients[name] = c
        self.clients = clients
        self.by_key = {c.key: c for c in clients.values() if c.key}
        LOG.info("clients loaded: %s", ", ".join(f"{n}({c.tokens_per_min}/min,conc={c.concurrency})" for n, c in clients.items()))


# ---------------------------------------------------------------- 后端

class BackendGate:
    def __init__(self, name: str, concurrency: int) -> None:
        self.name = name
        self.concurrency = max(1, int(concurrency))
        self.sem = asyncio.Semaphore(self.concurrency)
        self.inflight = 0
        self.queued = 0
        self.total = 0
        self.errors = 0

    async def acquire(self, timeout: float) -> float:
        start = time.monotonic()
        self.queued += 1
        try:
            if timeout <= 0:
                await self.sem.acquire()
            else:
                await asyncio.wait_for(self.sem.acquire(), timeout=timeout)
        finally:
            self.queued -= 1
        self.inflight += 1
        return (time.monotonic() - start) * 1000.0

    def release(self) -> None:
        self.inflight = max(0, self.inflight - 1)
        self.sem.release()


class BackendError(Exception):
    def __init__(self, backend: str, message: str, *, status: int = 502, retryable: bool = True, body: str = "") -> None:
        super().__init__(message)
        self.backend = backend
        self.message = message
        self.status = status
        self.retryable = retryable
        self.body = body


class State:
    def __init__(self) -> None:
        self.start = time.monotonic()
        self.http = httpx.AsyncClient(
            timeout=httpx.Timeout(connect=8.0, read=300.0, write=60.0, pool=10.0),
            limits=httpx.Limits(max_connections=64, max_keepalive_connections=16),
        )
        self.gates: dict[str, BackendGate] = {}
        self.health: dict[str, dict] = {}
        self.profile = CFG.profile
        self.total_requests = 0
        self.fallbacks = 0
        self.recent: deque[dict] = deque(maxlen=80)
        self._task: asyncio.Task | None = None

    def start_state(self) -> None:
        for name, b in CFG.backends.items():
            self.gates[name] = BackendGate(name, b.get("concurrency", 1))
        self.gates["cloud"] = BackendGate("cloud", int(CFG.cloud.get("concurrency", 2)))
        self.health = {name: {"online": None, "checked_at": 0.0, "detail": "未探测"} for name in CFG.backends}
        self.profile = CFG.profile
        self._task = asyncio.create_task(self._health_loop())

    async def stop_state(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
        await self.http.aclose()

    async def _probe(self, name: str, backend: dict) -> dict:
        url = backend.get("health_url")
        if not url:
            return {"online": False, "detail": "未配置 health_url"}
        try:
            r = await self.http.get(url, timeout=5.0)
            return {
                "online": r.status_code < 500,
                "status": r.status_code,
                "detail": f"HTTP {r.status_code}",
                "checked_at": time.time(),
            }
        except Exception as exc:  # noqa: BLE001
            return {"online": False, "detail": f"{type(exc).__name__}: {exc}", "checked_at": time.time()}

    async def check_all(self) -> None:
        names = list(CFG.backends)
        results = await asyncio.gather(*(self._probe(n, CFG.backends[n]) for n in names))
        for n, res in zip(names, results):
            self.health[n] = res

    async def _health_loop(self) -> None:
        while True:
            try:
                await self.check_all()
            except Exception as exc:  # noqa: BLE001
                LOG.warning("健康探测异常: %s", exc)
            await asyncio.sleep(5)


BOOK = ClientBook()
STATE = State()


# ---------------------------------------------------------------- 路由

def normalized(name: str) -> str:
    return (name or "").strip()


def resolve_model(model_in: str) -> str:
    return _routing_core.resolve_model(model_in, CFG.routing)


def backend_for_model(model: str, tokens: int, profile: str) -> tuple[str, str]:
    """返回 (backend, model)。决策在 routing_core.backend_for_model（纯函数、有契约测试）。

    2026-12-20：旧实现在这里内联，含两条错：
      · 用子串匹配把名字里带 35b 的模型当成 strata 候选 ⇒ missing-35b 这类不存在的名字被选中；
      · 未知模型在 tokens 超过长 prompt 阈值时落到 strata ⇒
        同一个不存在的名字，8 token 得 404、2001 token 却"成功"去冷启 35B。
    现在未知/未登记的名字一律 404，与 prompt 长度无关。
    """
    try:
        return _routing_core.backend_for_model(model, tokens, profile, CFG.routing, CFG.cloud)
    except _routing_core.RouteError as e:
        raise BackendError(e.backend, e.message, status=e.status,
                           retryable=e.retryable, body=e.body) from None


def other_local(backend: str) -> str:
    return "strata" if backend == "ollama" else "ollama"


def is_online(backend: str) -> bool:
    # 还没探测过（None）视为可用，避免启动瞬间把请求误路由到别的后端
    return (STATE.health.get(backend) or {}).get("online") is not False


async def ensure_backend(backend: str) -> None:
    """后端离线时按需拉起（交给算力管理器 8199），拉起后重新探测一次。

    只在真正要发请求前调用；失败不抛，让后面的真实请求给出错误。
    """
    if backend not in ("ollama", "strata", "localai"):
        return
    if is_online(backend):
        return
    mgr = CFG.raw.get("manager") or {}
    panel = str(mgr.get("panel_url") or "http://127.0.0.1:8199").rstrip("/")
    wait_s = float(mgr.get("ensure_timeout_s") or 240)
    lg = logging.getLogger("gateway")
    t0 = time.time()
    try:
        await STATE.http.post(f"{panel}/api/backend/{backend}/start",
                              timeout=httpx.Timeout(connect=3.0, read=wait_s, write=10.0, pool=5.0))
    except Exception as exc:  # noqa: BLE001
        lg.warning("按需拉起 %s 失败：%s", backend, exc)
        return
    deadline = t0 + wait_s
    res: dict = {"online": False}
    while True:
        res = await STATE._probe(backend, CFG.backends.get(backend) or {})
        STATE.health[backend] = res
        if res.get("online") or time.time() >= deadline:
            break
        await asyncio.sleep(2.0)
    lg.info("按需拉起 %s：%.1fs，online=%s", backend, time.time() - t0, res.get("online"))


def prepare_payload(backend: str, body: dict, model: str) -> dict:
    payload = json.loads(json.dumps(body))  # 深拷贝，避免污染原请求
    payload["model"] = model
    if backend == "strata":
        ctk = payload.get("chat_template_kwargs") or {}
        ctk.setdefault("enable_thinking", False)
        payload["chat_template_kwargs"] = ctk
        payload.setdefault("max_tokens", 2048)
    if backend == "cloud":
        payload.pop("chat_template_kwargs", None)
        payload.pop("think", None)
    return payload


def backend_url(backend: str) -> str:
    if backend == "cloud":
        base = str(CFG.cloud.get("base_url") or "").rstrip("/")
        return base + "/chat/completions"
    base = str(CFG.backends[backend].get("openai_base") or "").rstrip("/")
    return base + "/chat/completions"


def backend_headers(backend: str) -> dict:
    headers = {"Content-Type": "application/json", "Accept-Encoding": "identity"}
    b = CFG.backends.get(backend) or {}
    # 2026-12-11：llm-wake-proxy（8080/8081）从 2026-12-09 起默认**收到请求也不再冷启**
    # （见 F:\qqbot\scripts\llm-wake-proxy.mjs 的 x-wake-allow 注释：云端答完本地又跑一遍）。
    # 调用方必须显式带 x-wake-wait / x-wake-allow 才愿意等加载。网关以前没带，模型一旦
    # 空闲卸载（idle_sec=1800），8090 就 16ms 回 503，DSH 只能切云端。
    if b.get("wake_wait"):
        headers["x-wake-wait"] = "1"
    elif b.get("wake_allow"):
        headers["x-wake-allow"] = "1"
    if backend == "cloud":
        key = CFG.cloud.get("api_key") or ""
        if key:
            headers["Authorization"] = f"Bearer {key}"
    return headers


# ---------------------------------------------------------------- 请求日志

def log_request(*, request_id: str, client: str, backend: str, model: str, pt: int, ct: int, ms: int,
                fallback: bool, status: int, queue_ms: int, stream: bool) -> None:
    STATE.total_requests += 1
    if fallback:
        STATE.fallbacks += 1
    LOG.info(
        "rid=%s client=%s backend=%s model=%s pt=%d ct=%d ms=%d queue_ms=%d fallback=%s stream=%s status=%d",
        request_id, client, backend, model, pt, ct, ms, queue_ms, fallback, stream, status,
    )
    STATE.recent.appendleft({
        "time": time.strftime("%H:%M:%S"),
        "client": client,
        "backend": backend,
        "model": model,
        "pt": pt,
        "ct": ct,
        "ms": ms,
        "queue_ms": queue_ms,
        "fallback": fallback,
        "status": status,
    })


def auth_client(request: Request) -> tuple[Client | None, JSONResponse | None]:
    BOOK.load()
    if not BOOK.require_key:
        first = next(iter(BOOK.clients.values()), None)
        return first, None
    auth = request.headers.get("authorization", "")
    key = ""
    if auth.lower().startswith("bearer "):
        key = auth[7:].strip()
    if not key:
        key = request.headers.get("x-api-key", "").strip()
    if not key:
        return None, openai_error(
            "缺少 API key", status=401, code="missing_api_key", err_type="authentication_error",
            hint=f"请求头加 Authorization: Bearer <key>；key 在 {CFG.clients_file}",
        )
    c = BOOK.by_key.get(key)
    if c is None:
        return None, openai_error(
            "API key 无效", status=401, code="invalid_api_key", err_type="authentication_error",
            hint="确认 key 属于 clients.json 里登记的客户端；不要用云端 key",
        )
    return c, None


def check_quota(c: Client, estimated: int) -> JSONResponse | None:
    c.prune()
    if c.inflight >= c.concurrency:
        c.rejected += 1
        return JSONResponse(
            status_code=429,
            headers={"Retry-After": "2"},
            content={"error": {
                "message": f"客户端 {c.name} 并发已达上限 {c.concurrency}",
                "type": "rate_limit_error",
                "code": "concurrency_exceeded",
                "hint": f"等当前请求结束再试；或让管理员改 clients.json 里 {c.name}.concurrency",
                "client": c.name,
                "limit_concurrency": c.concurrency,
                "inflight": c.inflight,
                "retry_after_s": 2,
            }},
        )
    used = c.used_last_min()
    if c.tokens_per_min > 0 and used + estimated > c.tokens_per_min:
        c.rejected += 1
        retry = c.retry_after()
        return JSONResponse(
            status_code=429,
            headers={"Retry-After": str(retry)},
            content={"error": {
                "message": f"客户端 {c.name} 每分钟 token 配额不足（已用 {used}/{c.tokens_per_min}，本次预估 {estimated}）",
                "type": "rate_limit_error",
                "code": "token_quota_exceeded",
                "hint": f"等 {retry}s，或让管理员改 clients.json 里 {c.name}.tokens_per_min",
                "client": c.name,
                "limit_tokens_per_min": c.tokens_per_min,
                "used_tokens_last_min": used,
                "estimated_tokens": estimated,
                "retry_after_s": retry,
            }},
        )
    return None


# ---------------------------------------------------------------- SSE 计数

class SSECounter:
    def __init__(self) -> None:
        self.buf = b""
        self.chars = 0
        self.usage: dict | None = None

    def feed(self, data: bytes) -> None:
        self.buf += data
        while b"\n" in self.buf:
            line, self.buf = self.buf.split(b"\n", 1)
            line = line.strip()
            if not line.startswith(b"data:"):
                continue
            payload = line[5:].strip()
            if payload in (b"", b"[DONE]"):
                continue
            try:
                obj = json.loads(payload.decode("utf-8", "ignore"))
            except Exception:  # noqa: BLE001
                continue
            if isinstance(obj.get("usage"), dict):
                self.usage = obj["usage"]
            for ch in obj.get("choices") or []:
                delta = ch.get("delta") or {}
                text = delta.get("content")
                if isinstance(text, str):
                    self.chars += len(text)
                msg = ch.get("message") or {}
                text2 = msg.get("content")
                if isinstance(text2, str):
                    self.chars += len(text2)

    def completion_tokens(self) -> int:
        if self.usage and isinstance(self.usage.get("completion_tokens"), int):
            return int(self.usage["completion_tokens"])
        return estimate_tokens("x" * self.chars) if self.chars else 0


# ---------------------------------------------------------------- FastAPI

@asynccontextmanager
async def lifespan(_: FastAPI):
    CFG.load(force=True)
    STATE.start_state()
    pid = ROOT / "gateway.pid"
    try:
        pid.write_text(str(os.getpid()), encoding="utf-8")
    except OSError:
        pass
    LOG.info("gateway %s 启动，profile=%s，端口=%s", VERSION, STATE.profile, CFG.listen.get("port"))
    try:
        yield
    finally:
        try:
            pid.unlink(missing_ok=True)
        except OSError:
            pass
        await STATE.stop_state()
        LOG.info("gateway 停止")


app = FastAPI(title="Local Compute Gateway", version=VERSION, lifespan=lifespan)


@app.exception_handler(Exception)
async def unhandled_exception(_: Request, exc: Exception):
    LOG.exception("未处理异常: %s", exc)
    return openai_error(
        f"网关内部错误: {type(exc).__name__}: {exc}", status=500,
        code="gateway_internal_error", err_type="server_error",
    )


@app.get("/healthz")
async def healthz():
    return {
        "ok": True,
        "version": VERSION,
        "uptime_s": int(time.monotonic() - STATE.start),
        "profile": CFG.profile,
        "backends": {
            name: {
                "online": (STATE.health.get(name) or {}).get("online"),
                "detail": (STATE.health.get(name) or {}).get("detail"),
                "concurrency": CFG.backends[name].get("concurrency"),
                "inflight": (STATE.gates.get(name).inflight if name in STATE.gates else 0),
            }
            for name in CFG.backends
        },
        "cloud": {"enabled": bool(CFG.cloud.get("enabled")), "configured": bool(CFG.cloud.get("base_url"))},
    }


@app.get("/v1/models")
async def list_models():
    # 2026-12-19：这里原来**不调 CFG.load()**，于是 config.json 改了之后
    #   /v1/chat/completions 走新配置、/v1/models 还在念开服时那份旧的 ——
    #   实测改完 long_prompt_tokens=2000 后，路由已生效但 models 列表仍显示旧描述。
    #   两套真相就是这么来的。补上和 chat/completions（app.py:959）一致的 mtime 热加载。
    CFG.load()
    r = CFG.routing
    # 2026-12-19 修正：这里原来写死「按 prompt 长度自动选 ollama(qwen2.5:7b) 或 strata(35b)」，
    #   两处都过期了 —— 本机 default_model 是 muu-8b-v7（qwen2.5:7b 根本没装），
    #   而阈值 long_prompt_tokens 曾被写成 0 导致前半句也失效。
    #   改成按真实配置生成，这样描叙永远不会和实际路由分叉。
    _default_model = str(r.get("default_model") or "（未配置）")
    _strata_model = str(r.get("strata_model") or "（未配置）")
    # 2026-12-20：说明文字也交给 routing_core，这样它和真正的路由判据共用同一个阈值函数，
    #   不会出现"路由改了、描述没改"的第二套真相。
    _auto_desc = _routing_core.describe_auto(r)
    items: list[dict] = [{
        "id": "local-auto",
        "object": "model",
        "created": int(STATE.start),
        "owned_by": "gateway",
        "context_length": int(r.get("strata_context_window", 131072)),
        "description": _auto_desc,
    }]
    seen = {"local-auto"}
    for model in r.get("ollama_models", []) + r.get("strata_models", []):
        if model in seen:
            continue
        seen.add(model)
        is_strata = model in set(r.get("strata_models", []))
        items.append({
            "id": model,
            "object": "model",
            "created": int(STATE.start),
            "owned_by": "strata" if is_strata else "ollama",
            "context_length": int(r.get("strata_context_window", 131072) if is_strata else r.get("default_context_window", 32768)),
        })
    if CFG.cloud.get("enabled") and CFG.cloud.get("model") and CFG.cloud["model"] not in seen:
        items.append({"id": CFG.cloud["model"], "object": "model", "created": int(STATE.start), "owned_by": "cloud"})
    return {"object": "list", "data": items}


@app.post("/v1/embeddings")
async def embeddings(request: Request):
    c, err = auth_client(request)
    if err:
        return err
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return openai_error("请求体不是合法 JSON", status=400, code="invalid_json", err_type="invalid_request_error")
    text = body.get("input")
    est = estimate_tokens(json.dumps(text, ensure_ascii=False) if text is not None else "")
    qerr = check_quota(c, est)
    if qerr:
        return qerr
    c.inflight += 1
    started = time.monotonic()
    try:
        payload = dict(body)
        payload["model"] = payload.get("model") or "nomic-embed-text:latest"
        gate = STATE.gates["ollama"]
        await gate.acquire(60.0)
        try:
            r = await STATE.http.post(
                str(CFG.backends["ollama"]["openai_base"]).rstrip("/") + "/embeddings",
                json=payload, headers={"Content-Type": "application/json"},
            )
        finally:
            gate.release()
        ms = int((time.monotonic() - started) * 1000)
        if r.status_code >= 400:
            log_request(request_id="emb", client=c.name, backend="ollama", model=payload["model"], pt=est, ct=0,
                        ms=ms, fallback=False, status=r.status_code, queue_ms=0, stream=False)
            return Response(content=r.content, status_code=r.status_code, media_type="application/json")
        data = r.json()
        c.reserve_tokens(est)
        c.total_requests += 1
        log_request(request_id="emb", client=c.name, backend="ollama", model=payload["model"], pt=est, ct=0,
                    ms=ms, fallback=False, status=200, queue_ms=0, stream=False)
        return JSONResponse(data)
    except Exception as exc:  # noqa: BLE001
        LOG.warning("embeddings 失败: %s", exc)
        return openai_error(f"向量化失败: {exc}", status=502, code="embedding_backend_error", err_type="server_error")
    finally:
        c.inflight = max(0, c.inflight - 1)


@app.post("/v1/audio/transcriptions")
async def transcriptions(
    request: Request,
    file: UploadFile = File(...),
    model: str = Form("small"),
    language: str | None = Form(None),
    response_format: str = Form("json"),
):
    c, err = auth_client(request)
    if err:
        return err
    c.inflight += 1
    started = time.monotonic()
    try:
        content = await file.read()
        data = {"model": model or "small"}
        if language:
            data["language"] = language
        files = {"file": (file.filename or "audio.wav", content, file.content_type or "application/octet-stream")}
        gate = STATE.gates["localai"]
        queue_ms = await gate.acquire(120.0)
        try:
            r = await STATE.http.post(str(CFG.backends["localai"]["base_url"]).rstrip("/") + "/asr",
                                      files=files, data=data, timeout=300.0)
        finally:
            gate.release()
        ms = int((time.monotonic() - started) * 1000)
        if r.status_code >= 400:
            log_request(request_id="asr", client=c.name, backend="localai", model=model, pt=0, ct=0,
                        ms=ms, fallback=False, status=r.status_code, queue_ms=int(queue_ms), stream=False)
            return openai_error(f"ASR 后端错误 HTTP {r.status_code}: {r.text[:300]}", status=502,
                                code="asr_backend_error", err_type="server_error")
        obj = r.json()
        text = str(obj.get("text", ""))
        log_request(request_id="asr", client=c.name, backend="localai", model=model,
                    pt=estimate_tokens(text), ct=0, ms=ms, fallback=False, status=200,
                    queue_ms=int(queue_ms), stream=False)
        if (response_format or "json") == "text":
            return Response(content=text, media_type="text/plain; charset=utf-8")
        return JSONResponse({"text": text, "model": model, "language": obj.get("lang"), "duration": obj.get("duration")})
    except Exception as exc:  # noqa: BLE001
        LOG.warning("ASR 失败: %s", exc)
        return openai_error(f"语音转写失败: {exc}", status=502, code="asr_backend_error", err_type="server_error")
    finally:
        c.inflight = max(0, c.inflight - 1)


# ---------------------------------------------------------------- chat

def cloud_ready() -> bool:
    return bool(CFG.cloud.get("enabled") and CFG.cloud.get("base_url"))


async def open_backend_stream(backend: str, payload: dict, timeout_s: float, wait_s: float) -> tuple[httpx.Response, float]:
    await ensure_backend(backend)
    gate = STATE.gates[backend]
    try:
        queue_ms = await gate.acquire(wait_s)
    except asyncio.TimeoutError as exc:
        # 排队超时以前是裸 TimeoutError -> 500 + traceback；改成可重试的 429，
        # 让调用方（DSH）能判断“本地忙”，而不是“链路坏了”。
        raise BackendError(backend, f"本地后端 {backend} 排队超时（{int(wait_s)}s）",
                           status=429, retryable=True) from exc
    try:
        req = STATE.http.build_request("POST", backend_url(backend), json=payload, headers=backend_headers(backend))
        resp = await STATE.http.send(req, stream=True)
        if resp.status_code >= 400:
            body = (await resp.aread()).decode("utf-8", "ignore")
            await resp.aclose()
            raise BackendError(backend, f"HTTP {resp.status_code}: {body[:500]}", status=resp.status_code,
                               retryable=resp.status_code >= 500, body=body)
        return resp, queue_ms
    except BackendError:
        gate.release()
        raise
    except Exception as exc:  # noqa: BLE001
        gate.release()
        raise BackendError(backend, f"{type(exc).__name__}: {exc}", status=502, retryable=True) from exc


async def call_backend_json(backend: str, payload: dict, timeout_s: float, wait_s: float) -> tuple[dict, float, httpx.Response]:
    await ensure_backend(backend)
    gate = STATE.gates[backend]
    try:
        queue_ms = await gate.acquire(wait_s)
    except asyncio.TimeoutError as exc:
        raise BackendError(backend, f"本地后端 {backend} 排队超时（{int(wait_s)}s）",
                           status=429, retryable=True) from exc
    try:
        r = await STATE.http.post(backend_url(backend), json=payload, headers=backend_headers(backend),
                                  timeout=httpx.Timeout(connect=8.0, read=timeout_s, write=60.0, pool=10.0))
        if r.status_code >= 400:
            raise BackendError(backend, f"HTTP {r.status_code}: {r.text[:500]}", status=r.status_code,
                               retryable=r.status_code >= 500, body=r.text)
        return r.json(), queue_ms, r
    except BackendError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise BackendError(backend, f"{type(exc).__name__}: {exc}", status=502, retryable=True) from exc
    finally:
        gate.release()


def all_local_down_response(errors: dict) -> JSONResponse:
    cloud_on = bool(CFG.cloud.get("enabled"))
    hint = (f"云端兜底未启用。需要时在 {CFG.path} 里设置 "
            "cloud.enabled=true 并填 base_url / api_key / model，然后重启网关。")
    return JSONResponse(
        status_code=503,
        content={"error": {
            "message": "所有本地后端都不可用，且云端兜底未启用" if not cloud_on else "所有本地后端都不可用，云端兜底也失败了",
            "type": "service_unavailable",
            "code": "all_backends_down",
            "hint": hint,
            "backends": {k: {"online": is_online(k), "error": v} for k, v in errors.items()},
            "cloud": {"enabled": cloud_on, "configured": bool(CFG.cloud.get("base_url"))},
        }},
    )


COLD_START_TYPES = ("local_not_started", "local_warming", "local_wake_failed", "local_swap_failed")


def is_cold_start(exc: "BackendError") -> bool:
    """llm-wake-proxy 在模型凉着时回的 503（请求根本没进推理引擎）。"""
    return exc.status == 503 and any(t in (exc.body or "") for t in COLD_START_TYPES)


def alt_local_target(backend: str) -> tuple[str, str] | None:
    """冷启没成功时，同一台机器上还有没有别的后端能接；没有返回 None。"""
    alt = other_local(backend)
    if not is_online(alt):
        return None
    if alt == "ollama":
        return alt, str(CFG.routing.get("default_model") or "qwen2.5:7b")
    return alt, str(CFG.routing.get("strata_model") or "")


def queue_wait_for(backend: str, default_s: float) -> float:
    """本地后端排队上限：strata 只有 1 个槽，冷启/长生成都会把槽占住。"""
    return float((CFG.backends.get(backend) or {}).get("queue_wait_s") or default_s)


def backend_timeout(backend: str) -> float:
    if backend == "cloud":
        return float(CFG.cloud.get("timeout_s", 120))
    return float((CFG.backends.get(backend) or {}).get("timeout_s", 300))


async def send_stream(backend: str, model: str, body: dict, wait_s: float) -> tuple[str, str, httpx.Response, float, bool]:
    """流式发送；模型凉着（冷启 503）时先在同机换后端，不把失败直接丢给客户端。"""
    payload = prepare_payload(backend, body, model)
    try:
        resp, queue_ms = await open_backend_stream(backend, payload, backend_timeout(backend),
                                                   queue_wait_for(backend, wait_s))
        return backend, model, resp, queue_ms, False
    except BackendError as exc:
        alt = alt_local_target(backend) if is_cold_start(exc) else None
        if not alt:
            raise
        LOG.warning("冷启失败，本地换后端 %s -> %s（%s）", backend, alt[0], exc.message[:180])
        backend, model = alt
        payload = prepare_payload(backend, body, model)
        resp, queue_ms = await open_backend_stream(backend, payload, backend_timeout(backend),
                                                   queue_wait_for(backend, wait_s))
        return backend, model, resp, queue_ms, True


async def send_json(backend: str, model: str, body: dict, wait_s: float) -> tuple[str, str, dict, float, bool]:
    payload = prepare_payload(backend, body, model)
    try:
        data, queue_ms, _raw = await call_backend_json(backend, payload, backend_timeout(backend),
                                                       queue_wait_for(backend, wait_s))
        return backend, model, data, queue_ms, False
    except BackendError as exc:
        alt = alt_local_target(backend) if is_cold_start(exc) else None
        if not alt:
            raise
        LOG.warning("冷启失败，本地换后端 %s -> %s（%s）", backend, alt[0], exc.message[:180])
        backend, model = alt
        payload = prepare_payload(backend, body, model)
        data, queue_ms, _raw = await call_backend_json(backend, payload, backend_timeout(backend),
                                                       queue_wait_for(backend, wait_s))
        return backend, model, data, queue_ms, True


@app.post("/v1/chat/completions")
async def chat_completions(request: Request):
    c, err = auth_client(request)
    if err:
        return err
    try:
        body = await request.json()
    except Exception:  # noqa: BLE001
        return openai_error("请求体不是合法 JSON", status=400, code="invalid_json", err_type="invalid_request_error")
    if not isinstance(body, dict):
        return openai_error("请求体必须是 JSON 对象", status=400, code="invalid_json", err_type="invalid_request_error")

    CFG.load()
    requested_profile = request.headers.get("x-gateway-profile") or CFG.profile
    if requested_profile not in CFG.profiles:
        return openai_error(
            f"未知 profile {requested_profile!r}", status=400, code="invalid_profile", err_type="invalid_request_error",
            hint="可用：local-first / local-only / cloud-first",
        )
    profile_def = CFG.profiles.get(requested_profile, {})

    pt = prompt_tokens(body)
    model_in = str(body.get("model") or "local-auto")
    qerr = check_quota(c, pt)
    if qerr:
        log_request(request_id=f"{int(time.time() * 1000) % 1000000:06d}", client=c.name, backend="-",
                    model=model_in, pt=pt, ct=0, ms=0, fallback=False, status=429, queue_ms=0, stream=False)
        return qerr

    c.inflight += 1
    request_id = f"{int(time.time() * 1000) % 1000000:06d}"
    started = time.monotonic()
    stream = bool(body.get("stream", False))
    fallback_used = False
    errors: dict[str, str] = {}
    handed_off = False
    fail_status = 500
    attempt_backend = "-"
    attempt_model = model_in
    queue_ms = 0
    ct_final = 0
    try:
        try:
            backend, model = backend_for_model(model_in, pt, requested_profile)
        except BackendError as exc:
            fail_status = exc.status
            attempt_backend = "gateway"
            return openai_error(exc.message, status=exc.status, code="routing_error",
                                err_type="invalid_request_error", hint="检查 model 名称或 profile")
        attempt_backend, attempt_model = backend, model

        # cloud-first：只走云
        if backend == "cloud":
            if not cloud_ready():
                fail_status = 503
                return openai_error(
                    "profile=cloud-first 但云端未配置", status=503, code="cloud_not_configured",
                    err_type="service_unavailable",
                    hint="config.json -> cloud.enabled=true, base_url, api_key, model；或改用 local-first",
                )
        else:
            # 本地后端离线时：先让算力管理器按需拉起，真拉不起来再退另一个本地
            if not is_online(backend):
                await ensure_backend(backend)
            if not is_online(backend):
                alt = other_local(backend)
                if is_online(alt):
                    alt_model = CFG.routing.get("default_model", "qwen2.5:7b") if alt == "ollama" else CFG.routing.get("strata_model", "")
                    backend, model = alt, alt_model
                elif CFG.profiles.get(requested_profile, {}).get("cloud_fallback") and cloud_ready():
                    backend, model = "cloud", (CFG.cloud.get("model") or model)
                    fallback_used = True
                attempt_backend, attempt_model = backend, model

        wait_s = CFG.fallback_timeout_s if requested_profile == "local-first" and backend != "cloud" else 600.0
        alt_local_used = False

        if stream:
            try:
                backend, model, resp, queue_ms, alt_local_used = await send_stream(backend, model, body, wait_s)
                attempt_backend, attempt_model = backend, model
            except BackendError as exc:
                errors[backend] = exc.message
                can_fallback = (
                    exc.retryable
                    and requested_profile == "local-first"
                    and backend != "cloud"
                    and profile_def.get("cloud_fallback")
                    and cloud_ready()
                    and (time.monotonic() - started) <= CFG.fallback_timeout_s
                    and not alt_local_used
                )
                if not can_fallback:
                    if backend != "cloud" and all(not is_online(b) for b in CFG.backends):
                        fail_status = 503
                        return all_local_down_response(errors)
                    fail_status = exc.status if exc.status >= 400 else 502
                    return openai_error(
                        f"后端 {backend} 失败: {exc.message}", status=exc.status if exc.status >= 400 else 502,
                        code="local_cold" if is_cold_start(exc) else "backend_error", err_type="server_error",
                        hint=(f"模型没被拉起（看 {Path(_REPO_ROOT) / 'logs' / 'wake-proxy.log'} 的冷启记录），稍后重试一下"
                              if is_cold_start(exc) else
                              "本地排队超时/不可用；可在 config.json 调大 fallback_timeout_s 或启用云端兜底"
                              if exc.status in (429, 408) else "查看 gateway.log 和对应后端日志"),
                    )
                backend, model = "cloud", (CFG.cloud.get("model") or model)
                attempt_backend, attempt_model = backend, model
                fallback_used = True
                backend, model, resp, queue_ms, alt_local_used = await send_stream(backend, model, body, 120.0)

            counter = SSECounter()

            async def gen():
                try:
                    async for chunk in resp.aiter_raw():
                        counter.feed(chunk)
                        yield chunk
                except Exception as exc:  # noqa: BLE001
                    LOG.warning("流式转发中断 rid=%s: %s", request_id, exc)
                finally:
                    await resp.aclose()
                    STATE.gates[backend].release()
                    ct = counter.completion_tokens()
                    c.reserve_tokens(pt + ct)
                    c.total_requests += 1
                    ms = int((time.monotonic() - started) * 1000)
                    log_request(request_id=request_id, client=c.name, backend=backend, model=model, pt=pt, ct=ct,
                                ms=ms, fallback=fallback_used, status=200, queue_ms=int(queue_ms), stream=True)

            headers = {
                "X-Gateway-Client": c.name,
                "X-Gateway-Backend": backend,
                "X-Gateway-Model": model,
                "X-Gateway-Fallback": "1" if fallback_used else "0",
                "X-Gateway-Queue-Ms": str(int(queue_ms)),
                "X-Gateway-Alt-Local": "1" if alt_local_used else "0",
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            }
            handed_off = True
            return StreamingResponse(gen(), media_type="text/event-stream", headers=headers)

        # 非流式
        try:
            backend, model, data, queue_ms, alt_local_used = await send_json(backend, model, body, wait_s)
            attempt_backend, attempt_model = backend, model
        except BackendError as exc:
            errors[backend] = exc.message
            can_fallback = (
                exc.retryable
                and requested_profile == "local-first"
                and backend != "cloud"
                and profile_def.get("cloud_fallback")
                and cloud_ready()
                and (time.monotonic() - started) <= CFG.fallback_timeout_s
                and not alt_local_used
            )
            if not can_fallback:
                if backend != "cloud" and all(not is_online(b) for b in CFG.backends):
                    fail_status = 503
                    return all_local_down_response(errors)
                fail_status = exc.status if exc.status >= 400 else 502
                return openai_error(
                    f"后端 {backend} 失败: {exc.message}", status=exc.status if exc.status >= 400 else 502,
                    code="local_cold" if is_cold_start(exc) else "backend_error", err_type="server_error",
                    hint=(f"模型没被拉起（看 {Path(_REPO_ROOT) / 'logs' / 'wake-proxy.log'} 的冷启记录），稍后重试一下"
                          if is_cold_start(exc) else
                          "本地排队超时/不可用；可在 config.json 调大 fallback_timeout_s 或启用云端兜底"
                          if exc.status in (429, 408) else "查看 gateway.log 和对应后端日志"),
                )
            backend, model = "cloud", (CFG.cloud.get("model") or model)
            attempt_backend, attempt_model = backend, model
            fallback_used = True
            backend, model, data, queue_ms, alt_local_used = await send_json(backend, model, body, 120.0)

        usage = data.get("usage") if isinstance(data, dict) else None
        if not isinstance(usage, dict):
            usage = {}
        ct = int(usage.get("completion_tokens") or 0)
        if not ct:
            try:
                ct = estimate_tokens(content_text(((data.get("choices") or [{}])[0].get("message") or {}).get("content")))
            except Exception:  # noqa: BLE001
                ct = 0
        usage.setdefault("prompt_tokens", pt)
        usage.setdefault("completion_tokens", ct)
        usage.setdefault("total_tokens", pt + ct)
        if isinstance(data, dict):
            data["usage"] = usage
        c.reserve_tokens(pt + ct)
        c.total_requests += 1
        fail_status = 200
        ct_final = ct
        headers = {
            "X-Gateway-Client": c.name,
            "X-Gateway-Backend": backend,
            "X-Gateway-Model": model,
            "X-Gateway-Fallback": "1" if fallback_used else "0",
            "X-Gateway-Queue-Ms": str(int(queue_ms)),
        }
        return JSONResponse(data, headers=headers)
    finally:
        c.inflight = max(0, c.inflight - 1)
        if not handed_off:
            log_request(request_id=request_id, client=c.name, backend=attempt_backend, model=attempt_model,
                        pt=pt, ct=ct_final, ms=int((time.monotonic() - started) * 1000),
                        fallback=fallback_used, status=fail_status, queue_ms=int(queue_ms), stream=stream)


# ---------------------------------------------------------------- 面板

def render_panel() -> str:
    CFG.load()
    BOOK.load()
    health = STATE.health
    rows = []
    for name, b in CFG.backends.items():
        h = health.get(name) or {}
        gate = STATE.gates.get(name)
        online = h.get("online")
        dot = "#3ddc84" if online else ("#ff5c5c" if online is False else "#888")
        rows.append(
            "<tr><td><span class='dot' style='background:%s'></span>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>"
            % (dot, html.escape(name), html.escape(str(h.get("detail") or "—")),
               html.escape(str(b.get("openai_base") or b.get("base_url"))),
               gate.inflight if gate else 0, gate.queued if gate else 0)
        )
    client_rows = []
    for c in BOOK.clients.values():
        used = c.used_last_min()
        pct = min(100, int(used * 100 / c.tokens_per_min)) if c.tokens_per_min else 0
        client_rows.append(
            "<tr><td>%s</td><td><code>%s</code></td><td>%d</td><td>%d/min</td><td>%d</td>"
            "<td><div class='bar'><i style='width:%d%%'></i></div>%d%%</td><td>%d</td><td>%d</td></tr>"
            % (html.escape(c.name), html.escape(c.key[:10] + "…"), c.concurrency, c.tokens_per_min,
               c.inflight, pct, pct, c.total_requests, c.rejected)
        )
    recent = []
    for r in list(STATE.recent)[:20]:
        recent.append(
            "<tr><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%d</td><td>%d</td><td>%d</td><td>%s</td></tr>"
            % (r["time"], html.escape(r["client"]), html.escape(r["backend"]), html.escape(r["model"]),
               r["ms"], r["queue_ms"], r["pt"] + r["ct"], "是" if r["fallback"] else "否")
        )
    cloud = CFG.cloud
    cloud_state = "已启用" if cloud.get("enabled") else "未启用（默认）"
    profile_desc = {
        "local-first": "本地优先，排队/失败超过 fallback_timeout_s 才走云端",
        "local-only": "只走本地，云端永不使用",
        "cloud-first": "优先云端（需先配置 cloud）",
    }.get(CFG.profile, CFG.profile)
    html_doc = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="5">
<title>本地算力网关</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#0d1117;color:#c9d1d9;font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
header{padding:22px 28px;border-bottom:1px solid #21262d;display:flex;align-items:baseline;gap:16px;flex-wrap:wrap}
h1{font-size:20px;margin:0;color:#e6edf3}
.sub{color:#8b949e;font-size:13px}
main{padding:20px 28px;display:grid;gap:20px}
.card{background:#161b22;border:1px solid #21262d;border-radius:10px;padding:16px 18px}
.card h2{font-size:14px;margin:0 0 12px;color:#8b949e;font-weight:600;letter-spacing:.04em;text-transform:uppercase}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #21262d;font-size:13px}
th{color:#8b949e;font-weight:500}
tr:last-child td{border-bottom:0}
code{background:#0d1117;border:1px solid #30363d;border-radius:4px;padding:1px 5px;font-size:12px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:7px}
.bar{display:inline-block;width:90px;height:6px;background:#21262d;border-radius:3px;margin-right:7px;vertical-align:middle}
.bar i{display:block;height:6px;background:#2f81f7;border-radius:3px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}
.kv{background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:12px}
.kv .k{color:#8b949e;font-size:12px;margin-bottom:4px}
.kv .v{font-size:15px;color:#e6edf3}
a{color:#58a6ff;text-decoration:none}
.ok{color:#3ddc84}.warn{color:#d29922}.bad{color:#ff5c5c}
footer{color:#484f58;padding:0 28px 24px;font-size:12px}
</style></head><body>
<header><h1>🐋 本地算力网关</h1><span class="sub">v__VERSION__ · 127.0.0.1:__PORT__ · 运行 __UP__s</span></header>
<main>
<div class="card"><h2>运行状态</h2><div class="grid">
<div class="kv"><div class="k">当前 profile</div><div class="v">__PROFILE__</div><div class="sub">__PROFILE_DESC__</div></div>
<div class="kv"><div class="k">云端兜底</div><div class="v">__CLOUD_STATE__</div><div class="sub">__CLOUD_DETAIL__</div></div>
<div class="kv"><div class="k">累计请求</div><div class="v">__TOTAL__</div><div class="sub">兜底 __FALLBACKS__ 次</div></div>
<div class="kv"><div class="k">日志</div><div class="v"><code>gateway.log</code></div><div class="sub">每请求一行</div></div>
</div></div>
<div class="card"><h2>后端</h2><table><thead><tr><th>后端</th><th>健康</th><th>地址</th><th>在跑</th><th>排队</th></tr></thead><tbody>__BACKEND_ROWS__</tbody></table></div>
<div class="card"><h2>客户端配额</h2><table><thead><tr><th>客户端</th><th>API key</th><th>并发上限</th><th>token/分钟</th><th>在跑</th><th>最近 60s 用量</th><th>请求数</th><th>被拒</th></tr></thead><tbody>__CLIENT_ROWS__</tbody></table>
<p class="sub">改配额：__CLIENTS_FILE__（保存后自动热加载；key 立即生效）</p></div>
<div class="card"><h2>最近请求</h2><table><thead><tr><th>时间</th><th>客户端</th><th>后端</th><th>模型</th><th>耗时 ms</th><th>排队 ms</th><th>tokens</th><th>兜底</th></tr></thead><tbody>__RECENT_ROWS__</tbody></table></div>
<div class="card"><h2>接口</h2>
<p><code>POST /v1/chat/completions</code> · <code>GET /v1/models</code> · <code>POST /v1/embeddings</code> · <code>POST /v1/audio/transcriptions</code> · <code>GET /healthz</code></p>
<p class="sub">示例：<code>curl http://127.0.0.1:8090/v1/models</code></p>
</div>
</main><footer>本地优先，云端兜底。面板每 5 秒自动刷新。</footer></body></html>"""
    return (html_doc
            .replace("__VERSION__", VERSION)
            .replace("__PORT__", str(CFG.listen.get("port")))
            .replace("__UP__", str(int(time.monotonic() - STATE.start)))
            .replace("__PROFILE__", html.escape(CFG.profile))
            .replace("__PROFILE_DESC__", html.escape(profile_desc))
            .replace("__CLOUD_STATE__", html.escape(cloud_state))
                .replace("__CLOUD_DETAIL__", html.escape(str(cloud.get("base_url") or "config.json -> cloud")))
                .replace("__CLIENTS_FILE__", html.escape(str(CFG.clients_file)))
                .replace("__TOTAL__", str(STATE.total_requests))
            .replace("__FALLBACKS__", str(STATE.fallbacks))
            .replace("__BACKEND_ROWS__", "".join(rows))
            .replace("__CLIENT_ROWS__", "".join(client_rows))
            .replace("__RECENT_ROWS__", "".join(recent) or "<tr><td colspan='8' class='sub'>还没有请求</td></tr>"))


@app.get("/", response_class=HTMLResponse)
async def panel():
    return HTMLResponse(render_panel())


def main() -> None:
    cfg = CFG.listen
    host = str(os.environ.get("GATEWAY_HOST", cfg.get("host", "127.0.0.1")))
    port = _port_from_env(int(cfg.get("port", 8090)))
    uvicorn.run(app, host=host, port=port, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
