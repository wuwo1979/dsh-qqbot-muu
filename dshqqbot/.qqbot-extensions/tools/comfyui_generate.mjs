/**
 * comfyui_generate — 云端提交图像生成任务（必须经 GPU Resource Manager 授权）。
 *
 * 纪律：
 *   · 先 POST /api/job/acquire 拿凭证（manager 会腾退 LLM、拉起 ComfyUI、写 vram.hold）；
 *   · 拿不到凭证 = fail-closed，绝不直接打 8191；
 *   · 结束时无论成败都 release（失败也归还，否则 GPU 一直被占）。
 */
import { executeComfy } from '../lib/local-exec.mjs';

export default {
  name: 'comfyui_generate',
  description:
    '用本机 ComfyUI 生成一张图片（经 GPU 资源管理器独占授权）。'
    + '画质档：krea/dev8=FLUX 最高画质(28/24步)、schnell=最快(4步)、qwen=中文与画内文字最强。'
    + '返回 state: accepted|running|completed|failed|cancelled —— 只有 completed 且带 path 才算真出图。',
  inputSchema: {
    prompt: { type: 'string', required: true, description: '画面描述（结构化：主体/属性/动作/构图/环境/光线/视角/风格/质感/质量约束）' },
    model: { type: 'string', enum: ['schnell', 'dev', 'dev8', 'krea', 'qwen'], description: '画质档，默认 krea' },
    width: { type: 'number', description: '宽（像素，留空用档位默认）' },
    height: { type: 'number', description: '高（像素，留空用档位默认）' },
    steps: { type: 'number', description: '步数（留空用档位默认）' },
    seed: { type: 'number', description: '随机种子（固定种子便于复现）' },
    task_id: { type: 'string', description: '幂等键，留空自动生成' },
    turn_id: { type: 'string', description: '所属 Turn' },
    parent_task_id: { type: 'string', description: '父任务 id' },
    deadline_ms: { type: 'number', description: '最多等多久，默认 900000' },
    out: { type: 'string', description: '可选输出路径' },
  },

  run: async (args, env) => {
    const r = await executeComfy('image', {
      prompt: args?.prompt,
      model: args?.model,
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
      width: r.width || null,
      height: r.height || null,
      ms: r.timings?.total_ms || 0,
      error: r.error || '',
    };
  },
};
