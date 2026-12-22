# -*- coding: utf-8 -*-
"""网关路由决策（纯函数，无 I/O、无全局状态）。

为什么单独成一个模块（2026-12-20，R2-PORTABLE + Q2）
----------------------------------------------------
原来这套判断写在 app.py 里，而 app.py 被 .gitignore 排除（整个仓库是白名单式忽略，
只放扩展源码/补丁/文档）。后果有两层：

1. **可分发**：别人 checkout 后根本没有 app.py，本机也没有 config.json，
   于是 selftest-gateway-routing.mjs 只能靠"正则搜 app.py 源码 + 读真实 config.json"来断言。
   换台机器 = ENOENT；更糟的是它其实是在**测量文本而不是测量行为**。

2. **正确性**：旧实现里
   - `"35b" in model.lower()` 把 `missing-35b` 这种**不存在**的模型名当成 strata 候选；
   - 未知模型在 `tokens > long_prompt_tokens` 时落到 strata（于是 8 token 返回 404、
     2001 token 反而"成功"去到 35B 冷启）——同一个不存在的名字出现两种结局，等于在掩盖错误。

现在把决策搬到这里：app.py 只负责把 CFG 喂进来，测试只负责喂合成配置。
**app.py 和测试调用的是同一份函数**，所以不存在"测试照抄一遍算法自证正确"。

约定
----
* 所有函数都是纯函数：同样输入必定同样输出，不读文件、不读环境变量、不碰网络。
* 决策只看**配置里登记过的名字**，不看名字里像不像某个型号。
* 未知/未登记的显式模型名一律 `ok=False` + 明确原因，**绝不**因为 prompt 变长就换后端。
"""

from __future__ import annotations

from typing import Any, Dict, List, Tuple

# 与 app.py 的兜底默认保持一处（旧代码里 2000 这个数字出现在 3 个地方，改一处漏两处）
DEFAULT_LONG_PROMPT_TOKENS = 2000
DEFAULT_DEFAULT_MODEL = "muu-8b-v7"
DEFAULT_STRATA_MODEL = "qwen4-35b-a3b-ud-q4_k_xl"


class RouteError(Exception):
    """路由拒绝（不是崩溃）。ok=False 的语义化版本，便于 app.py 映射成 HTTP 状态。"""

    def __init__(self, backend: str, message: str, *, status: int = 404,
                 retryable: bool = False, body: str = "") -> None:
        super().__init__(message)
        self.backend = backend
        self.message = message
        self.status = status
        self.retryable = retryable
        self.body = body or message


def _int(v: Any, fallback: int) -> int:
    """把配置里的值转成 int；非法值退回 fallback（配置写错不该让网关起不来）。"""
    try:
        n = int(v)
    except (TypeError, ValueError):
        return fallback
    return n


def long_prompt_tokens(routing: Dict[str, Any]) -> int:
    """长 prompt 阈值。**必须为正**：0 会让 `tokens > 0` 恒真，阈值形同废除。"""
    n = _int(routing.get("long_prompt_tokens"), DEFAULT_LONG_PROMPT_TOKENS)
    return n if n > 0 else DEFAULT_LONG_PROMPT_TOKENS


def resolve_model(model_in: str, routing: Dict[str, Any]) -> str:
    """别名 → 真名。只走 aliases 表，不做任何启发式猜测。"""
    aliases = routing.get("aliases") or {}
    if not isinstance(aliases, dict):
        return model_in
    return aliases.get(model_in, model_in)


def is_registered(model: str, routing: Dict[str, Any]) -> bool:
    """模型名是否在配置里登记过（ollama_models / strata_models / 两个默认名）。"""
    ollama_models = set(routing.get("ollama_models") or [])
    strata_models = set(routing.get("strata_models") or [])
    known = ollama_models | strata_models
    known.add(str(routing.get("default_model") or DEFAULT_DEFAULT_MODEL))
    known.add(str(routing.get("strata_model") or DEFAULT_STRATA_MODEL))
    return model in known


def backend_for_model(model: str, tokens: int, profile: str,
                      routing: Dict[str, Any], cloud: Dict[str, Any] | None = None
                      ) -> Tuple[str, str]:
    """返回 (backend, model)。失败抛 RouteError。

    分支顺序（每条都有回归用例守着）：
      1. profile == cloud-first  → cloud（云没启用就明确 503，不假装本地能顶）
      2. model 是 auto/空       → 按 tokens 阈值在 ollama / strata 之间选
      3. model 在 strata_models → strata
      4. model 在 ollama_models → ollama
      5. 其余（未知/未登记）    → RouteError 404，**与 tokens 无关**
    """
    cloud = cloud or {}
    strata_model = str(routing.get("strata_model") or DEFAULT_STRATA_MODEL)
    ollama_models = set(routing.get("ollama_models") or [])
    strata_models = set(routing.get("strata_models") or [])
    default_model = str(routing.get("default_model") or DEFAULT_DEFAULT_MODEL)
    threshold = long_prompt_tokens(routing)

    resolved = resolve_model(model, routing)

    # 1. 云端优先
    if profile == "cloud-first":
        if not cloud.get("enabled"):
            raise RouteError(
                "cloud", "当前 profile=cloud-first，但云端兜底未启用",
                status=503, retryable=False, body="cloud.enabled=false",
            )
        return "cloud", str(cloud.get("model") or "")

    # 2. auto：只在这一支看 tokens
    if resolved in ("auto", ""):
        if tokens > threshold:
            return "strata", strata_model
        return "ollama", default_model

    # 3. 显式点名 strata 模型
    if resolved in strata_models:
        return "strata", resolved

    # 4. 显式点名 ollama 模型
    if resolved in ollama_models:
        return "ollama", resolved

    # 5. ★ 未知模型：一律拒绝，不因为 prompt 长就换后端。
    #    旧实现在这里会给长 prompt 返回 strata —— 于是同一个错误的名字
    #    短请求 404、长请求"成功"，把配置错误藏成了冷启 40 秒。
    raise RouteError(
        "gateway", "未知模型 %r" % (resolved,), status=404, retryable=False,
        body="unknown model",
    )


def describe_auto(routing: Dict[str, Any]) -> str:
    """/v1/models 里 local-auto 的说明文字。按配置生成，不许写死。"""
    threshold = long_prompt_tokens(routing)
    default_model = str(routing.get("default_model") or DEFAULT_DEFAULT_MODEL)
    strata_model = str(routing.get("strata_model") or DEFAULT_STRATA_MODEL)
    return (
        "按 prompt 估算 token 数自动选：≤%d 走 ollama(%s)，>%d 走 strata(%s)"
        % (threshold, default_model, threshold, strata_model)
    )


def model_list_entries(routing: Dict[str, Any]) -> List[Dict[str, str]]:
    """给 /v1/models 用的条目（只列配置里登记的，不列 aliases —— 别名不是模型）。"""
    out: List[Dict[str, str]] = []
    seen = set()
    for name in (routing.get("ollama_models") or []):
        if name in seen:
            continue
        seen.add(name)
        out.append({"id": name, "backend": "ollama"})
    for name in (routing.get("strata_models") or []):
        if name in seen:
            continue
        seen.add(name)
        out.append({"id": name, "backend": "strata"})
    return out


def problem_checks(routing: Dict[str, Any]) -> List[str]:
    """配置自检：返回问题列表（空 = 没问题）。给测试和启动时日志共用。"""
    problems: List[str] = []
    raw = routing.get("long_prompt_tokens")
    if _int(raw, 0) <= 0:
        problems.append("long_prompt_tokens=%r 会被当成 %d（0/负数让 tokens>阈值 恒真）"
                        % (raw, DEFAULT_LONG_PROMPT_TOKENS))

    ollama_models = list(routing.get("ollama_models") or [])
    strata_models = list(routing.get("strata_models") or [])
    both = set(ollama_models) & set(strata_models)
    if both:
        problems.append("同名模型同时登记在两个后端：%s" % (", ".join(sorted(both)),))

    default_model = routing.get("default_model")
    if default_model and default_model not in ollama_models:
        problems.append("default_model=%r 不在 ollama_models 里" % (default_model,))

    strata_model = routing.get("strata_model")
    if strata_model and strata_model not in strata_models:
        problems.append("strata_model=%r 不在 strata_models 里" % (strata_model,))

    # 别名指向未登记的名字 = 永远 404 的死别名
    aliases = routing.get("aliases") or {}
    if isinstance(aliases, dict):
        known = set(ollama_models) | set(strata_models)
        if default_model:
            known.add(default_model)
        if strata_model:
            known.add(strata_model)
        for alias, target in aliases.items():
            if alias.startswith("_"):
                continue
            if target == "auto" or target == "":
                continue
            if target not in known:
                problems.append("别名 %r → %r 未登记（永远 404）" % (alias, target))
    return problems
