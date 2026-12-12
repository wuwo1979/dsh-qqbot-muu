/**
 * local_llm_execute — 云端把一段**明确的文本子任务**交给本地 Strata 执行。
 *
 * 语义（阶段 0 的唯一本地文本入口）：
 *   · 云端是决策者：它决定要不要委派、委派什么、失败怎么办；
 *   · 本地只回"工具结果"，不产出面向用户的话术；
 *   · 只有 state==='completed' 才算成功；accepted / running / failed / cancelled 都不是；
 *   · 模型凉着时，只有 wait_for_completion=true 且截止时间够，才会付冷启成本。
 *
 * 什么时候该调：用户明确要求"用本地算力/本地模型"，或批量、重复、长文本这类
 * 明显划算的活。普通聊天、短问答**不要调**（省不了 token 还白付 68s 冷启）。
 */
import { executeLocalLlm } from '../lib/local-exec.mjs';

export default {
  name: 'local_llm_execute',
  description:
    '把一段文本子任务交给本地 Strata 模型执行，并（默认）等待结果。'
    + '仅当用户明确要求使用本地算力，或任务是批量/重复/长文本、明显值得付冷启成本时才调用；'
    + '普通对话与短问答由云端自己完成，不要调用本工具。'
    + '返回 state: accepted|running|completed|failed|cancelled —— 只有 completed 才是成功。',
  inputSchema: {
    task_description: { type: 'string', required: true, description: '这次委派要干什么（写进 trace，便于追溯原因）' },
    input: { type: 'string', required: true, description: '真正喂给本地模型的输入文本' },
    system: { type: 'string', description: '可选 system 提示' },
    task_id: { type: 'string', description: '幂等键；同一 task_id 重复提交不会重复执行。留空自动生成' },
    turn_id: { type: 'string', description: '所属用户 Turn（留空自动生成）' },
    parent_task_id: { type: 'string', description: '父任务 id（子任务时填）' },
    expected_output_schema: { type: 'string', description: '填 json 时会把结果解析成对象放在 result_json' },
    deadline_ms: { type: 'number', description: '最多等多久（默认 240000；冷启约 70000）' },
    wait_for_completion: { type: 'boolean', description: '默认 true。false=模型凉着就不启动、直接回 accepted' },
    max_tokens: { type: 'number', description: '输出上限，默认 512' },
    temperature: { type: 'number', description: '默认 0.6' },
    model: { type: 'string', description: '模型名，默认 qwen4-35b-a3b-ud-fast' },
  },

  run: async (args, env) => {
    const r = await executeLocalLlm({
      turnId: args?.turn_id,
      taskId: args?.task_id,
      parentTaskId: args?.parent_task_id,
      description: args?.task_description,
      input: args?.input,
      system: args?.system,
      expectedSchema: args?.expected_output_schema,
      deadlineMs: args?.deadline_ms,
      waitForCompletion: args?.wait_for_completion,
      maxTokens: args?.max_tokens,
      temperature: args?.temperature,
      model: args?.model,
      taskSource: 'cloud-tool',
      dataRoot: env?.dataRoot,
    });
    if (!r.ok) {
      return {
        ok: false,
        msg: `${r.msg || '本地执行未完成'}｜state=${r.state} task_id=${r.task_id} turn_id=${r.turn_id}`
          + `${r.lease_id ? ` lease=${r.lease_id}` : ''}`,
        state: r.state,
        task_id: r.task_id,
        turn_id: r.turn_id,
        lease_id: r.lease_id || '',
        error: r.error || '',
      };
    }
    return {
      ok: true,
      msg: r.msg,
      state: r.state,
      task_id: r.task_id,
      turn_id: r.turn_id,
      execution_id: r.execution_id,
      lease_id: r.lease_id || '',
      text: r.result,
      result_json: r.result_json || null,
      ms: r.timings?.total_ms || 0,
      boot_ms: r.timings?.boot_ms || 0,
      usage: r.usage || null,
    };
  },
};
