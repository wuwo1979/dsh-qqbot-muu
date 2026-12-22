/**
 * comfyui_video — 云端提交视频生成任务（必须经 GPU Resource Manager 授权）。
 *
 * 与 comfyui_generate 同一条纪律：先拿凭证、失败即 fail-closed、结束必 release。
 * 视频是显存最大的一类任务（Wan2.2 权重约 21.2G），所以默认给更长的期限与租约。
 */
import { executeComfy } from '../lib/local-exec.mjs';
import { createModuleGate } from '../lib/module-gate.mjs';

export default {
  name: 'comfyui_video',
  description:
    '用本机 ComfyUI 生成一段短视频（Wan2.2，经 GPU 资源管理器独占授权）。'
    + '默认 512x320、17 帧；显存紧张时请降低 frames/分辨率，不要提高。'
    + '返回 state: accepted|running|completed|failed|cancelled —— 只有 completed 且带 path 才算真出片。',
  inputSchema: {
    prompt: { type: 'string', required: true, description: '镜头描述（主体/动作/环境/光线/运镜/风格）' },
    frames: { type: 'number', description: '帧数，默认 17（越大越吃显存）' },
    width: { type: 'number', description: '宽，默认 512' },
    height: { type: 'number', description: '高，默认 320' },
    steps: { type: 'number', description: '采样步数（留空用工作流默认）' },
    seed: { type: 'number', description: '随机种子' },
    task_id: { type: 'string', description: '幂等键，留空自动生成' },
    turn_id: { type: 'string', description: '所属 Turn' },
    parent_task_id: { type: 'string', description: '父任务 id' },
    deadline_ms: { type: 'number', description: '最多等多久，默认 1800000（30 分钟）' },
    out: { type: 'string', description: '可选输出路径' },
  },

  run: async (args, env) => {
    // 模块闸（2026-12-20）：modules.json 里 video 的 effect 写着
    //   「关掉后浮窗不显示创作台标签，视频流水线不再被调用」。
    //   之前只有设置页藏标签，工具入口照样能跑 —— 属承诺未兑现。
    //   这里在真正占显存之前就拒绝（fail-closed，且不给"UI 藏了但工具还能调"的漏网机会）。
    const gate = createModuleGate({ dataRoot: env?.dataRoot });
    if (!gate.isOn('video')) {
      return { ok: false, state: 'rejected', msg: gate.message('video') };
    }
    const r = await executeComfy('video', {
      prompt: args?.prompt,
      frames: args?.frames,
      width: args?.width,
      height: args?.height,
      steps: args?.steps,
      seed: args?.seed,
      out: args?.out,
      taskId: args?.task_id,
      turnId: args?.turn_id,
      parentTaskId: args?.parent_task_id,
      deadlineMs: args?.deadline_ms,
      taskSource: 'cloud-tool',
      dataRoot: env?.dataRoot,
    });
    return {
      ok: !!r.ok,
      msg: r.msg,
      state: r.state,
      task_id: r.task_id,
      turn_id: r.turn_id,
      lease_id: r.lease_id || '',
      path: r.path || '',
      ms: r.timings?.total_ms || 0,
      error: r.error || '',
    };
  },
};
