// 用假 object_info 核验 Krea2 四件套；核验失败给出可操作的修复项。
// 探针独立于 draw-core（面板/工具调它也安全），draw-core 内部复用同一个函数。

/** Krea2 需要的四件套 → ComfyUI 的 object_info 里查哪个字段的候选列表 */
export const KREA2_REQUIRED = [
  { node: 'UNETLoader', field: 'unet_name', value: (c) => c.comfyUnet, dir: 'unet', label: '扩散模型' },
  { node: 'CLIPLoader', field: 'clip_name', value: (c) => c.comfyTe, dir: 'clip', label: '文本编码器' },
  { node: 'VAELoader', field: 'vae_name', value: (c) => c.comfyVae, dir: 'vae', label: 'VAE' },
];

/** 从 object_info 里取某节点某字段的候选值（V3 schema / 老格式都认） */
export function comboOptions(info, node, field) {
  const spec = info && info[node];
  if (!spec || !spec.input) return null;
  const bucket = spec.input.required && spec.input.required[field] ? spec.input.required[field]
    : spec.input.optional && spec.input.optional[field] ? spec.input.optional[field] : null;
  if (!bucket) return null;
  // V3：字段直接就是 { type:'COMBO', options:[...] }（外面没有那层数组）
  if (!Array.isArray(bucket) && typeof bucket === 'object' && Array.isArray(bucket.options)) return bucket.options;
  if (!Array.isArray(bucket)) return null;
  // 老格式：[[ "a","b" ], {...}]；V3 数组形态：[{ type:'COMBO', options:[...] }, {...}]
  if (Array.isArray(bucket[0])) return bucket[0];
  if (bucket[0] && typeof bucket[0] === 'object' && Array.isArray(bucket[0].options)) return bucket[0].options;
  return null;
}

/**
 * 核验"选 Krea2 之后到底能不能出图"。**只读 object_info，不提交任何任务**。
 * @returns {{ok:boolean, missing:Array, nodeMissing:Array, hint:string, checkedAt:number}}
 */
export function verifyKrea2(info, cfg) {
  const c = cfg || {};
  const nodeMissing = [];
  const missing = [];
  if (!info || typeof info !== 'object') {
    return { ok: false, missing, nodeMissing, hint: 'ComfyUI 的 /object_info 拿不到（服务没起或版本太老），无法确认节点与权重是否就位', checkedAt: 0 };
  }
  for (const want of ['UNETLoader', 'CLIPLoader', 'VAELoader', 'CLIPTextEncode', 'EmptySD3LatentImage', 'KSampler', 'VAEDecode', 'SaveImage']) {
    if (!info[want]) nodeMissing.push(want);
  }
  for (const item of KREA2_REQUIRED) {
    const v = String(item.value(c) || '');
    if (!v) { missing.push({ ...item, want: '', why: '配置里没写文件名' }); continue; }
    const opts = comboOptions(info, item.node, item.field);
    if (!opts) { nodeMissing.push(item.node + '.' + item.field); continue; }
    if (!opts.includes(v)) missing.push({ ...item, want: v, got: opts.slice(0, 6) });
  }
  // LoRA 是可选的：配了就查，没配不算错
  const lora = c.comfyLora && c.comfyLora.name ? String(c.comfyLora.name) : '';
  if (lora) {
    const opts = comboOptions(info, 'LoraLoader', 'lora_name');
    if (!opts) nodeMissing.push('LoraLoader.lora_name');
    else if (!opts.includes(lora)) missing.push({ node: 'LoraLoader', field: 'lora_name', want: lora, dir: 'loras', label: '画风 LoRA', got: opts.slice(0, 6) });
  }

  const ok = !missing.length && !nodeMissing.length;
  let hint = '';
  if (!ok) {
    const parts = [];
    if (nodeMissing.length) {
      parts.push('ComfyUI 里没有这些节点/字段：' + [...new Set(nodeMissing)].join('、') +
        '（多半是 ComfyUI 装的是精简版或 Krea2 相关自定义节点没装）');
    }
    for (const m of missing) {
      if (!m.want) {
        parts.push(`【${m.label}】${m.node}.${m.field} 配置里是空的，请在 draw-config.json 的 krea2 档里填上文件名`);
      } else {
        parts.push(`【${m.label}】找不到「${m.want}」：把它放进 .models/krea2/${m.dir}/ 或 .models/image/${m.dir}/，` +
          `并确认 services/comfyui/ComfyUI/extra_model_paths.yaml 里 ${m.field} 的搜索目录包含该路径。` +
          (m.got ? `ComfyUI 现在能看到的同名候选：${m.got.join('、')}` : ''));
      }
    }
    hint = parts.join('\n');
  }
  return { ok, missing, nodeMissing, hint, checkedAt: Date.now() };
}

/** 拉一次 /object_info（带超时，失败返回 {ok:false, reason}） */
export async function fetchObjectInfo(baseUrl, timeoutMs = 8000) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  try {
    const r = await fetch(base + '/object_info', { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, reason: 'http-' + r.status };
    const j = await r.json();
    return { ok: true, info: j };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** ComfyUI 的 /prompt 400 里藏的错误 → 说人话 + 指位置 */
export function explainComfyReject(j, cfg) {
  const c = cfg || {};
  const err = (j && (j.error || j.node_errors)) ? j : null;
  if (!err) return '';
  const bits = [];
  const msg = typeof j.error === 'string' ? j.error : (j.error && (j.error.message || j.error.type)) || '';
  if (msg) bits.push(String(msg));
  const ne = j.node_errors || {};
  for (const nid of Object.keys(ne)) {
    const node = ne[nid];
    const errs = (node && node.errors) || [];
    for (const e of errs) {
      const t = [e.message, e.details].filter(Boolean).join('：');
      if (t) bits.push(`节点${nid}(${node.class_type || '?'}) ${t}`);
    }
  }
  if (!bits.length) return '';
  const joined = bits.join(' | ');
  const extra = [];
  if (/value not in list|not in list/i.test(joined)) {
    extra.push('这是「权重文件不在 ComfyUI 的候选列表里」。检查 draw-config.json 的 krea2 档文件名是否与实际文件一致，' +
      '以及 extra_model_paths.yaml 有没有把 .models/krea2/{diffusion_models,text_encoders,vae,loras} 列进去。');
    const names = [c.comfyUnet, c.comfyTe, c.comfyVae, c.comfyLora && c.comfyLora.name].filter(Boolean);
    if (names.length) extra.push('当前配置要用的文件：' + names.join('、'));
  }
  if (/cannot execute because [a-z]* ?input is missing|required input/i.test(joined)) {
    extra.push('这是「有节点的必填输入没接上」——多半是 LoRA 被摘掉/加上时连线没跟随，检查工作流连线而不是权重文件。');
  }
  return joined + (extra.length ? '\n' + extra.join('\n') : '');
}
