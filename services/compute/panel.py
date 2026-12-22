#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""算力管理器面板（127.0.0.1:8199）

* 一页 HTML，内联 CSS/JS，不引 CDN。
* JSON API：
    GET  /api/state
    GET  /api/healthz
    POST /api/backend/{name}/{start|stop|release}
    POST /api/config
    POST /api/free-vram
    POST /api/ensure/{name}
    POST /api/lease/{name}          -> {token}
    DELETE /api/lease/{token}
    GET  /api/job                   -> {mode, job}
    GET  /api/plan?kind=image|video -> 能不能跑、怎么跑的账
    POST /api/job/acquire           -> {token}  图像/视频开跑前抢 GPU
    POST /api/job/release           -> 收尾卸模型并回 LLM 优先
    POST /api/mode                  -> {mode: llm_priority|image_video_priority}
* 面板只是 ComputeManager 的一层皮；所有生命周期逻辑在 manager.py。
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from manager import (  # noqa: E402
    PANEL_PORT,
    BackendBusy,
    ComputeError,
    ComputeManager,
    InsufficientVRAM,
    log,
    now,
)

HOST = "127.0.0.1"
PORT = PANEL_PORT
MANAGER = ComputeManager()


HTML = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>算力管理器 · 8199</title>
<style>
:root{
  --bg:#07131d; --bg2:#0a1c2b; --card:#0d2233; --card2:#10293d;
  --line:#1b3a52; --line2:#24506d; --text:#d9eefb; --muted:#7fa6bd;
  --cyan:#35d0ff; --green:#3ee08f; --amber:#ffc24b; --red:#ff6b7a;
  --violet:#9b8cff;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:
  radial-gradient(1200px 600px at 20% -10%, #0d2e45 0%, transparent 60%),
  radial-gradient(900px 500px at 100% 0%, #10243a 0%, transparent 55%),
  var(--bg);
  color:var(--text);font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
  min-height:100%}
body{padding:26px 20px 60px}
.wrap{max-width:1180px;margin:0 auto}
header{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:22px}
.brand{display:flex;align-items:center;gap:12px}
.brand .dot{width:12px;height:12px;border-radius:50%;background:var(--cyan);
  box-shadow:0 0 16px var(--cyan);animation:pulse 2.4s infinite}
@keyframes pulse{50%{opacity:.45}}
h1{font-size:22px;margin:0;letter-spacing:.5px;font-weight:650}
.sub{color:var(--muted);font-size:12px;font-family:Consolas,monospace}
.mode{font-family:Consolas,monospace;font-size:12px;color:var(--cyan);
  border:1px solid var(--line2);padding:6px 10px;border-radius:999px;background:#0a2233}
.hero{display:grid;grid-template-columns:150px 1fr auto;gap:24px;align-items:center;
  background:linear-gradient(160deg,var(--card2),var(--card));
  border:1px solid var(--line);border-radius:18px;padding:20px 22px;margin-bottom:20px}
.ring{width:132px;height:132px;border-radius:50%;display:grid;place-items:center;
  background:conic-gradient(var(--cyan) 0%, #16364c 0);position:relative;
  transition:background .5s}
.ring::after{content:"";position:absolute;inset:10px;border-radius:50%;background:#0a1b29}
.ring .inner{position:relative;z-index:1;text-align:center}
.ring b{display:block;font-size:25px;font-family:Consolas,monospace;color:#fff}
.ring span{font-size:11px;color:var(--muted);letter-spacing:1px}
.stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.stat{background:#0a1e2d;border:1px solid var(--line);border-radius:12px;padding:10px 12px}
.stat span{display:block;font-size:11px;color:var(--muted);margin-bottom:4px}
.stat b{font-size:17px;font-family:Consolas,monospace;font-weight:600}
.hero-actions{display:flex;flex-direction:column;gap:10px;align-items:stretch}
button{font:inherit;border-radius:10px;border:1px solid var(--line2);
  background:#123147;color:var(--text);padding:8px 13px;cursor:pointer;
  transition:.15s;white-space:nowrap}
button:hover{background:#17405c;border-color:var(--cyan)}
button:disabled{opacity:.45;cursor:not-allowed}
button.primary{background:linear-gradient(135deg,#0f6f96,#18a7c9);border-color:#28c6e8;
  color:#04121a;font-weight:700}
button.primary:hover{filter:brightness(1.08)}
button.danger{border-color:#5c2630;background:#341821;color:#ffb3bd}
button.danger:hover{background:#4a202c;border-color:var(--red)}
button.ghost{background:transparent}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px}
.card{background:linear-gradient(170deg,var(--card2),var(--card));
  border:1px solid var(--line);border-radius:16px;padding:16px 17px;position:relative;
  overflow:hidden}
.card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:#27455c}
.card.running::before{background:var(--green);box-shadow:0 0 12px var(--green)}
.card.stopped::before{background:#3b566a}
.card.disabled::before{background:var(--amber)}
.card.busy::before{background:var(--cyan);animation:pulse 1s infinite}
.card-top{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}
.card h3{font-size:16px;margin:8px 0 3px}
.card code{font-family:Consolas,monospace;font-size:11px;color:var(--muted)}
.badge{display:inline-block;font-size:10px;padding:3px 8px;border-radius:999px;
  border:1px solid var(--line2);color:var(--muted);letter-spacing:.5px}
.badge.running{color:var(--green);border-color:#1f6b49;background:#0c2b20}
.badge.stopped{color:#8fa9ba;border-color:#2b4559;background:#0d2130}
.badge.disabled{color:var(--amber);border-color:#6b5420;background:#2a2210}
.badge.busy{color:var(--cyan);border-color:#1f6b80;background:#0a2a37}
.badge.error{color:var(--red);border-color:#6b2430;background:#2a1016}
.desc{font-size:12px;color:var(--muted);line-height:1.55;margin:8px 0 12px;min-height:34px}
.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;
  border-top:1px dashed var(--line);padding-top:10px}
.metrics span{display:block;font-size:10px;color:var(--muted);margin-bottom:3px}
.metrics b{font-family:Consolas,monospace;font-size:13px;font-weight:600}
.idle{font-size:11px;color:var(--muted);margin-top:8px;font-family:Consolas,monospace}
.idle.hot{color:var(--amber)}
.err{font-size:11px;color:#ff9aa6;background:#281017;border:1px solid #4d202a;
  border-radius:8px;padding:6px 8px;margin-top:8px;display:none;word-break:break-all}
.err.show{display:block}
.actions{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}
.actions button{flex:1;min-width:72px;padding:7px 8px;font-size:12px}
.switch{position:relative;display:inline-block;width:38px;height:21px;flex:0 0 auto}
.switch input{opacity:0;width:0;height:0}
.switch i{position:absolute;inset:0;background:#22384a;border:1px solid var(--line2);
  border-radius:999px;transition:.2s;cursor:pointer}
.switch i::before{content:"";position:absolute;width:15px;height:15px;left:2px;top:2px;
  border-radius:50%;background:#9db8c9;transition:.2s}
.switch input:checked + i{background:#0f6f96;border-color:var(--cyan)}
.switch input:checked + i::before{transform:translateX(16px);background:#fff}
.panel{background:linear-gradient(170deg,var(--card2),var(--card));
  border:1px solid var(--line);border-radius:16px;padding:18px 20px;margin-top:18px}
.panel h2{font-size:15px;margin:0 0 14px;color:#cfe9f8;letter-spacing:.5px}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #153247}
th{color:var(--muted);font-weight:500;font-size:11px}
td code{font-family:Consolas,monospace}
input[type=number]{width:96px}
input[type=number],select{background:#081a27;border:1px solid var(--line2);
  color:var(--text);border-radius:8px;padding:6px 8px;font:inherit;font-family:Consolas,monospace}
.cfg-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-top:14px}
.cfg-item{display:flex;align-items:center;justify-content:space-between;gap:10px;
  background:#0a1e2d;border:1px solid var(--line);border-radius:10px;padding:9px 11px;font-size:12px}
.cfg-item label{color:#c4dfef}
.cfg-actions{display:flex;gap:10px;margin-top:14px;align-items:center}
.hint{color:var(--muted);font-size:11px;margin-left:auto}
footer{margin-top:22px;color:var(--muted);font-size:11px;display:flex;gap:14px;
  justify-content:space-between;flex-wrap:wrap;font-family:Consolas,monospace}
footer a{color:#6fc8e8;text-decoration:none}
#toast{position:fixed;left:50%;bottom:26px;transform:translateX(-50%) translateY(20px);
  background:#0c2a3d;border:1px solid var(--line2);color:var(--text);padding:11px 18px;
  border-radius:12px;font-size:13px;max-width:min(760px,92vw);opacity:0;pointer-events:none;
  transition:.25s;z-index:9;box-shadow:0 10px 40px #0008;line-height:1.5;white-space:pre-wrap}
#toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
#toast.bad{border-color:#6b2430;background:#2a1016;color:#ffc3ca}
body.busy{opacity:.85}
@media(max-width:760px){
  .hero{grid-template-columns:1fr;justify-items:center;text-align:center}
  .hero-actions{width:100%;flex-direction:row;flex-wrap:wrap}
  .hero-actions button{flex:1}
  .stats{width:100%}
  .metrics{grid-template-columns:repeat(2,1fr)}
}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <span class="dot"></span>
      <div><h1>算力管理器</h1><div class="sub">127.0.0.1:8199 · local GPU lifecycle</div></div>
    </div>
    <div class="mode" id="mode">mode: -</div>
  </header>

  <section class="hero">
    <div class="ring" id="ring"><div class="inner"><b id="gpu-used">-</b><span id="gpu-total">显存</span></div></div>
    <div class="stats">
      <div class="stat"><span>显存空闲</span><b id="gpu-free">-</b></div>
      <div class="stat"><span>GPU 利用率</span><b id="gpu-util">-</b></div>
      <div class="stat"><span>内存可用</span><b id="ram-avail">-</b></div>
      <div class="stat"><span>Standby 缓存</span><b id="standby">-</b></div>
      <div class="stat"><span>在途请求</span><b id="inflight">-</b></div>
      <div class="stat"><span>管理器 PID</span><b id="pid">-</b></div>
    </div>
    <div class="hero-actions">
      <button class="primary" id="free-vram">腾出显存给图像/视频</button>
      <button class="ghost" id="refresh">刷新</button>
    </div>
  </section>

  <section class="grid" id="cards"></section>

  <section class="panel">
    <h2>全局设置</h2>
    <table id="timeout-table">
      <thead><tr><th>后端</th><th>端口</th><th>显存需求 GB</th><th>闲置超时 秒（0=不回收）</th><th>状态</th></tr></thead>
      <tbody></tbody>
    </table>
    <div class="cfg-grid">
      <div class="cfg-item"><label for="guard-enabled">显存守卫</label>
        <label class="switch"><input type="checkbox" id="guard-enabled"><i></i></label></div>
      <div class="cfg-item"><label for="reserve-gb">守卫预留 GB</label>
        <input type="number" id="reserve-gb" min="0" max="16" step="0.5"></div>
      <div class="cfg-item"><label for="islc-enabled">ISLC 清 standby</label>
        <label class="switch"><input type="checkbox" id="islc-enabled"><i></i></label></div>
      <div class="cfg-item"><label for="local-first">本地优先</label>
        <label class="switch"><input type="checkbox" id="local-first"><i></i></label></div>
      <div class="cfg-item"><label for="cloud-fallback">云端兜底</label>
        <label class="switch"><input type="checkbox" id="cloud-fallback"><i></i></label></div>
      <div class="cfg-item"><label for="elevated-hint">ISLC 权限</label>
        <span class="hint">非提权时自动跳过（见文档）</span></div>
    </div>
    <div class="cfg-actions">
      <button class="primary" id="save-cfg">保存设置</button>
      <button class="ghost" id="reload-cfg">重新读取</button>
      <span class="hint">改 idle_timeout 后无需重启；空闲线程 5s 内生效</span>
    </div>
  </section>

  <footer>
    <span id="log-path">log: -</span>
    <span><a href="/api/state" target="_blank">/api/state</a> ·
          <a href="/api/healthz" target="_blank">/api/healthz</a> ·
          <a href="http://127.0.0.1:8188/health" target="_blank">localai</a></span>
  </footer>
</div>
<div id="toast"></div>

<script>
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let state = null, cfgReady = false, busy = false, timer = null;

function toast(msg, bad) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (bad ? " bad" : "");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.className = ""; }, 4200);
}
function gb(mb) { return mb == null ? "-" : (mb / 1024).toFixed(1) + " G"; }
function ago(sec) {
  if (!sec && sec !== 0) return "-";
  if (sec < 60) return Math.max(0, Math.round(sec)) + "s";
  if (sec < 3600) return Math.floor(sec / 60) + "m" + Math.round(sec % 60) + "s";
  return (sec / 3600).toFixed(1) + "h";
}
function statusText(s) {
  return ({running:"运行中", stopped:"已停止", disabled:"已停用", busy:"处理中", error:"错误"})[s] || s;
}
async function api(path, opt) {
  opt = opt || {};
  const init = { method: opt.method || "GET", cache: "no-store" };
  if (opt.body !== undefined) {
    init.headers = {"Content-Type":"application/json"};
    init.body = JSON.stringify(opt.body);
  }
  const r = await fetch(path, init);
  let data = null;
  try { data = await r.json(); } catch (e) { data = {ok:false, message:"响应不是 JSON"}; }
  if (!r.ok || data.ok === false) {
    if (data && data.ok === false && !data.message && data.error) data.message = data.error;
    throw new Error((data && data.message) || ("HTTP " + r.status));
  }
  return data;
}

function render(st) {
  state = st;
  const g = st.gpu || {};
  const used = g.ok ? g.used_mb : 0, total = g.ok ? g.total_mb : 0;
  const pct = total ? Math.max(0, Math.min(100, used / total * 100)) : 0;
  $("#ring").style.background = `conic-gradient(var(--cyan) ${pct}%, #16364c 0)`;
  $("#gpu-used").textContent = g.ok ? (g.used_mb/1024).toFixed(1) : "-";
  $("#gpu-total").textContent = g.ok ? "/ " + (g.total_mb/1024).toFixed(1) + " GB" : "显存";
  $("#gpu-free").textContent = g.ok ? g.free_gb.toFixed(1) + " G" : "-";
  $("#gpu-util").textContent = g.ok ? g.util + " %" : "-";
  $("#ram-avail").textContent = st.ram && st.ram.ok ? (st.ram.avail_mb/1024).toFixed(1) + " G" : "-";
  $("#standby").textContent = st.ram && st.ram.standby_gb != null ? st.ram.standby_gb.toFixed(1) + " G" : "-";
  const totalInflight = Object.values(st.backends).reduce((a,b) => a + (b.inflight||0), 0);
  $("#inflight").textContent = totalInflight;
  $("#pid").textContent = st.manager ? st.manager.pid : "-";
  $("#mode").textContent = "mode: " + ((st.manager && st.manager.mode) || "-");
  $("#log-path").textContent = "log: " + ((st.manager && st.manager.log_path) || "-");

  const cards = $("#cards");
  cards.innerHTML = Object.values(st.backends).map((b) => {
    const cls = b.last_error && b.status !== "running" ? "error" : b.status;
    const idle = (b.idle_remaining_s != null)
      ? `<div class="idle ${b.idle_remaining_s < 60 ? "hot" : ""}">${b.idle_remaining_s}s 后闲置回收</div>`
      : (b.idle_timeout ? `<div class="idle">闲置 ${ago(b.idle_for_s)} / 超时 ${b.idle_timeout}s</div>` : `<div class="idle">不参与闲置回收</div>`);
    return `
    <div class="card ${cls}" data-card="${esc(b.name)}">
      <div class="card-top">
        <div>
          <span class="badge ${cls}">${statusText(b.status)}${b.ready ? "" : ""}</span>
          <h3>${esc(b.label)}</h3>
          <code>${esc(b.name)} : ${b.port}${b.pids && b.pids.length ? " · pid " + b.pids.join(",") : ""}</code>
        </div>
        <label class="switch" title="启用/停用（停用后不再自动拉起）">
          <input type="checkbox" data-toggle="${esc(b.name)}" ${b.enabled ? "checked" : ""}><i></i>
        </label>
      </div>
      <p class="desc">${esc(b.description)}</p>
      <div class="metrics">
        <div><span>在途</span><b>${b.inflight}</b></div>
        <div><span>显存需求</span><b>${Number(b.need_gb||0).toFixed(1)}G</b></div>
        <div><span>最后使用</span><b>${esc(b.last_hit_time)}</b></div>
        <div><span>闲置超时</span><b>${b.idle_timeout ? b.idle_timeout + "s" : "不回收"}</b></div>
      </div>
      ${idle}
      <div class="err ${b.last_error ? "show" : ""}">${esc(b.last_error)}</div>
      <div class="actions">
        <button data-act="start" data-name="${esc(b.name)}" ${!b.enabled ? "disabled" : ""}>启动</button>
        <button data-act="stop" data-name="${esc(b.name)}" class="danger" ${!b.ready ? "disabled" : ""}>停止</button>
        <button data-act="release" data-name="${esc(b.name)}" ${!b.ready && b.name !== "ollama" ? "disabled" : ""}>立即释放</button>
      </div>
    </div>`;
  }).join("");

  if (!cfgReady) { renderConfig(st); cfgReady = true; }
  else { updateConfigLive(st); }
}

function renderConfig(st) {
  const tbody = $("#timeout-table tbody");
  tbody.innerHTML = Object.values(st.backends).map((b) => `
    <tr data-row="${esc(b.name)}">
      <td><code>${esc(b.name)}</code><br><span style="color:var(--muted);font-size:11px">${esc(b.label)}</span></td>
      <td>${b.port}</td>
      <td><input type="number" data-need="${esc(b.name)}" min="0" max="64" step="0.5" value="${Number(b.need_gb||0).toFixed(1)}"></td>
      <td><input type="number" data-idle="${esc(b.name)}" min="0" max="86400" step="10" value="${b.idle_timeout}"></td>
      <td><span class="badge ${b.status}">${statusText(b.status)}</span></td>
    </tr>`).join("");
  const g = st.config.guard || {}, i = st.config.islc || {};
  $("#guard-enabled").checked = !!g.enabled;
  $("#reserve-gb").value = g.reserve_gb;
  $("#islc-enabled").checked = !!i.enabled;
  $("#local-first").checked = !!st.config.local_first;
  $("#cloud-fallback").checked = !!st.config.cloud_fallback;
}

function updateConfigLive(st) {
  // 其他页面/ai-mode 改了配置时，同步非输入框状态
  const g = st.config.guard || {}, i = st.config.islc || {};
  if (document.activeElement !== $("#guard-enabled")) $("#guard-enabled").checked = !!g.enabled;
  if (document.activeElement !== $("#islc-enabled")) $("#islc-enabled").checked = !!i.enabled;
  if (document.activeElement !== $("#local-first")) $("#local-first").checked = !!st.config.local_first;
  if (document.activeElement !== $("#cloud-fallback")) $("#cloud-fallback").checked = !!st.config.cloud_fallback;
}

async function refresh() {
  if (busy || document.hidden) return;
  try { render(await api("/api/state")); }
  catch (e) { toast("面板连不上管理器：" + e.message, true); }
}

async function doAction(name, act) {
  if (act === "stop" && !confirm(`确定停止 ${name}？在途请求会被拒绝；确需强停请用 CLI force。`)) return;
  if (act === "release" && name === "strata" && !confirm("立即释放会停掉 Strata 进程，下次请求需重新加载（约 15~60s）。继续？")) return;
  busy = true; document.body.classList.add("busy");
  try {
    const d = await api(`/api/backend/${encodeURIComponent(name)}/${act}`, {method:"POST"});
    const extra = d.freed_mb ? `，释放 ${(d.freed_mb/1024).toFixed(1)}GB 显存` : "";
    toast(`${name} ${act}：${d.message || "ok"}${extra}`);
    if (d.islc && d.islc.reason === "needs_admin") toast("ISLC 需要管理员，本次跳过 standby 清理", true);
  } catch (e) { toast(`${name} ${act} 失败：${e.message}`, true); }
  finally { busy = false; document.body.classList.remove("busy"); refresh(); }
}

document.addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button[data-act]");
  if (btn) { ev.preventDefault(); return doAction(btn.dataset.name, btn.dataset.act); }
});

document.addEventListener("change", async (ev) => {
  const cb = ev.target.closest("input[data-toggle]");
  if (!cb) return;
  const name = cb.dataset.toggle, enabled = cb.checked;
  try {
    await api("/api/config", {method:"POST", body:{backends:{[name]:{enabled}}}});
    toast(`${name} 已${enabled ? "启用" : "停用"}`);
  } catch (e) { toast("切换失败：" + e.message, true); cb.checked = !enabled; }
  refresh();
});

$("#free-vram").addEventListener("click", async () => {
  if (!confirm("会停 Strata、卸载 Ollama 已加载模型，并尝试清 standby。继续？")) return;
  busy = true; document.body.classList.add("busy");
  $("#free-vram").disabled = true;
  try {
    const d = await api("/api/free-vram?force=1", {method:"POST"});
    toast(`已释放 ${d.freed_gb}GB 显存\n` + (d.steps||[]).map(s => `${s.backend}: ${s.message}`).join("\n"));
  } catch (e) { toast("腾显存失败：" + e.message, true); }
  finally { busy = false; document.body.classList.remove("busy"); $("#free-vram").disabled = false; refresh(); }
});

$("#save-cfg").addEventListener("click", async () => {
  const patch = {guard:{}, islc:{}, backends:{}, local_first: $("#local-first").checked, cloud_fallback: $("#cloud-fallback").checked};
  patch.guard.enabled = $("#guard-enabled").checked;
  patch.guard.reserve_gb = Number($("#reserve-gb").value);
  patch.islc.enabled = $("#islc-enabled").checked;
  document.querySelectorAll("[data-idle]").forEach((el) => {
    patch.backends[el.dataset.idle] = patch.backends[el.dataset.idle] || {};
    patch.backends[el.dataset.idle].idle_timeout = Number(el.value);
  });
  document.querySelectorAll("[data-need]").forEach((el) => {
    patch.backends[el.dataset.need] = patch.backends[el.dataset.need] || {};
    patch.backends[el.dataset.need].need_gb = Number(el.value);
  });
  busy = true;
  try { await api("/api/config", {method:"POST", body:patch}); toast("设置已保存并热加载"); cfgReady = false; }
  catch (e) { toast("保存失败：" + e.message, true); }
  finally { busy = false; refresh(); }
});

$("#reload-cfg").addEventListener("click", () => { cfgReady = false; refresh(); toast("已重新读取"); });
$("#refresh").addEventListener("click", refresh);

refresh();
timer = setInterval(refresh, 2000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
</script>
</body>
</html>
"""


class Handler(BaseHTTPRequestHandler):
    server_version = "ComputePanel/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        log.debug("panel %s - %s", self.address_string(), fmt % args)

    # ---------- 基础 ----------
    def _send(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, code: int, obj: Any) -> None:
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self._send(code, data, "application/json; charset=utf-8")

    def _html(self, code: int, text: str) -> None:
        self._send(code, text.encode("utf-8"), "text/html; charset=utf-8")

    def _body_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise ComputeError(f"请求体不是合法 JSON：{exc}")

    def _error(self, exc: Exception) -> None:
        if isinstance(exc, ComputeError):
            code = exc.http_status
            err = exc.code
        else:
            code = 500
            err = type(exc).__name__
            log.error("panel 未处理异常：%s\n%s", exc, traceback.format_exc())
        self._json(code, {"ok": False, "error": err, "message": str(exc)})

    # ---------- GET ----------
    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"
        try:
            if path == "/":
                self._html(200, HTML)
            elif path == "/api/healthz":
                self._json(200, {"ok": True, "pid": os.getpid(), "ts": time.strftime("%F %T"),
                                 "panel": f"http://{HOST}:{PORT}/"})
            elif path == "/api/state":
                self._json(200, MANAGER.state())
            elif path == "/api/job":
                self._json(200, {"ok": True, **MANAGER.job_state()})
            elif path == "/api/maintenance":
                self._json(200, {"ok": True, **MANAGER.maintenance(),
                                 "auto_wake": MANAGER.cfg.get("auto_wake")})
            elif path == "/api/lifecycle":
                self._json(200, {"ok": True,
                                 "backends": {n: {"lifecycle": MANAGER.lifecycle(n),
                                                  "wake_epoch": MANAGER.runtime.get(n, {}).get("wake_epoch", 0)}
                                              for n in MANAGER.cfg["backends"]}})
            elif path == "/api/plan":
                from urllib.parse import parse_qs
                q = parse_qs(urlparse(self.path).query)
                kind = str((q.get("kind") or ["image"])[0]).lower()
                mode = (q.get("mode") or [None])[0]
                self._json(200, {"ok": True,
                                 "plan": MANAGER.plan_job(kind, mode=mode)})
            else:
                self._json(404, {"ok": False, "error": "not_found", "message": f"没有 {path}"})
        except Exception as exc:
            self._error(exc)

    # ---------- POST ----------
    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"
        try:
            if path == "/api/config":
                patch = self._body_json()
                cfg = MANAGER.update_config(patch)
                self._json(200, {"ok": True, "message": "配置已保存", "config": cfg})
                return
            if path == "/api/free-vram":
                # 面板上的“腾出显存”是主人明确点的，允许抢占在途请求；
                # 闲置回收仍然遵守 inflight>0 不回收。
                self._json(200, MANAGER.free_vram(force=self._force_flag()))
                return
            if path == "/api/job/acquire":
                body = self._body_json()
                res = MANAGER.acquire_job(
                    str(body.get("kind") or "image").lower(),
                    backend=str(body.get("backend") or "comfyui"),
                    ttl_s=body.get("ttl_s"),
                    mode=body.get("mode"),
                )
                self._json(200, res)
                return
            if path == "/api/job/release":
                body = self._body_json()
                token = str(body.get("token") or "")
                if not token:
                    from urllib.parse import parse_qs
                    q = parse_qs(urlparse(self.path).query)
                    token = str((q.get("token") or [""])[0])
                if not token:
                    raise ComputeError("缺少 token")
                res = MANAGER.release_job(token, reason=str(body.get("reason") or "api"),
                                          unload=body.get("unload", True) is not False)
                self._json(200, res)
                return
            if path == "/api/mode":
                body = self._body_json()
                mode = str(body.get("mode") or "")
                self._json(200, {"ok": True, "scheduler":
                                 MANAGER.set_mode(mode, reason=str(body.get("reason") or "api"))})
                return
            if path == "/api/maintenance":
                # 临时 GPU 维护模式（阶段1）：开着时拒绝 start/ensure/acquire，
                # 只保留查询与释放。改动写进 state.json，面板重启不会偷偷解除。
                body = self._body_json()
                on = body.get("on")
                if on is None:
                    raise ComputeError("缺少 on（true/false）")
                res = MANAGER.set_maintenance(bool(on),
                                              reason=str(body.get("reason") or "api"))
                self._json(200, {"ok": True, **res})
                return
            if path.startswith("/api/ensure/"):
                name = path.split("/")[-1]
                body = self._body_json()
                res = MANAGER.ensure(
                    name,
                    need_gb=body.get("need_gb"),
                    timeout=body.get("timeout"),
                )
                self._json(200, res)
                return
            if path.startswith("/api/lease/"):
                name = path.split("/")[-1]
                token = MANAGER.acquire(name)
                self._json(200, {"ok": True, "backend": name, "token": token,
                                 "message": "租约已建立；长任务结束请 DELETE /api/lease/{token}"})
                return
            m = __import__("re").match(r"^/api/backend/([^/]+)/(start|stop|release)$", path)
            if m:
                name, action = m.group(1), m.group(2)
                force = self._force_flag()
                if action == "start":
                    res = MANAGER.start(name)
                elif action == "stop":
                    res = MANAGER.stop(name, force=force)
                else:
                    res = MANAGER.release(name, reason="panel", force=force)
                self._json(200, res)
                return
            self._json(404, {"ok": False, "error": "not_found", "message": f"没有 {path}"})
        except Exception as exc:
            self._error(exc)

    # ---------- DELETE ----------
    def do_DELETE(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"
        try:
            m = __import__("re").match(r"^/api/lease/([0-9a-fA-F]+)$", path)
            if m:
                self._json(200, MANAGER.release_lease(m.group(1)))
            else:
                self._json(404, {"ok": False, "error": "not_found", "message": f"没有 {path}"})
        except Exception as exc:
            self._error(exc)

    def _force_flag(self) -> bool:
        from urllib.parse import parse_qs
        q = parse_qs(urlparse(self.path).query)
        return str((q.get("force") or ["0"])[0]).lower() in ("1", "true", "yes")


def main() -> int:
    # 防止重复启动：端口被占时直接退出，不抢已有实例
    try:
        srv = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as exc:
        if sys.stderr is not None:
            print(f"[panel] 无法监听 {HOST}:{PORT}：{exc}", file=sys.stderr)
        log.error("面板启动失败：%s", exc)
        return 3
    srv.daemon_threads = True
    MANAGER.start_idle_loop()
    MANAGER.start_maintenance_loop()
    MANAGER.start_watchdog()
    log.info("算力面板启动：http://%s:%s/（pid %s）", HOST, PORT, os.getpid())
    if sys.stdout is not None:
        print(f"[panel] http://{HOST}:{PORT}/  pid={os.getpid()}", flush=True)
    try:
        srv.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        log.info("面板收到 Ctrl+C，退出")
    finally:
        MANAGER.stop_idle_loop()
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
