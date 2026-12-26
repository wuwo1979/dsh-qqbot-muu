import type { GroupAdminClient } from '../api/group-admin.js';
/** 任务状态 */
export type BroadcastState = 'draft' | 'queued' | 'sending' | 'partial_failed' | 'done' | 'cancelled';
/** 目标类型 */
export type BroadcastTarget = {
    scope: 'group' | 'c2c';
    peerId: string;
    name?: string;
};
export interface BroadcastTask {
    task_id: string;
    /** text=纯文本 / markdown=markdown 正文 / card=markdown+按钮卡片(2026-09-10 加 card) */
    type: 'text' | 'markdown' | 'card';
    /** card 类型时 keyboard 为官方 keyboard 对象; 其余类型忽略 */
    payload: {
        content: string;
        keyboard?: Record<string, unknown>;
    };
    targets: BroadcastTarget[];
    state: BroadcastState;
    /**
     * 逐目标结果: targetKey(scope, peerId) → { ok, message_id?, err? }。
     * 2026-12-23 起 key 是 "group:xxx" / "c2c:xxx"（群和私聊是两套 id 域，同一个 id 可以同时出现）。
     * 改造前落盘的老任务 key 只有 peerId，用 targetResult() 读，别直接下标。
     */
    results: Record<string, {
        ok: boolean;
        message_id?: string;
        err?: string;
        /** 这条消息真正的发送时刻（毫秒）。撤回窗口按它算，不能用整批 done_at 代替。 */
        sent_at?: number;
    }>;
    /** 逐目标重试次数: 同上，key 是 targetKey(scope, peerId) */
    retries: Record<string, number>;
    created_at: number;
    created_by: 'dock' | 'agent';
    confirmed_at?: number;
    done_at?: number;
    cancelled_by?: string;
}
export interface BroadcastStore {
    tasks: BroadcastTask[];
}
/**
 * 读任务库的三态结果：区分「首次没有」和「文件坏了」。
 * 以前两者都被 catch 成空库，下一次写就把已确认的队列整批覆盖掉。
 */
export type LoadStoreResult = {
    ok: true;
    reason: 'ok' | 'missing';
    store: BroadcastStore;
} | {
    ok: false;
    reason: 'corrupt' | 'read_error';
    error: string;
};
export declare function loadStoreSafe(dataRoot: string): LoadStoreResult;
export declare function createTask(dataRoot: string, input: {
    type: 'text' | 'markdown' | 'card';
    content: string;
    keyboard?: Record<string, unknown>;
    targets: BroadcastTarget[];
    created_by: 'dock' | 'agent';
}): BroadcastTask | undefined;
export declare function confirmTask(dataRoot: string, taskId: string): BroadcastTask | undefined;
export declare function cancelTask(dataRoot: string, taskId: string, by?: string): BroadcastTask | undefined;
export declare function listTasks(dataRoot: string): BroadcastTask[];
export declare function getTask(dataRoot: string, taskId: string): BroadcastTask | undefined;
/** 目标唯一键: 'group:<peerId>' / 'c2c:<peerId>' */
export declare function targetKey(scope: BroadcastTarget['scope'], peerId: string): string;
/** 读某目标的结果（兼容任务里 targets 唯一的老格式；有歧义时视为未发） */
export declare function targetResult(t: BroadcastTask | undefined, tg: BroadcastTarget | undefined): {
    ok: boolean;
    message_id?: string;
    err?: string;
} | undefined;
/** 读某目标已用重试次数（口径同 targetResult） */
export declare function targetRetries(t: BroadcastTask | undefined, tg: BroadcastTarget | undefined): number;
/**
 * 推进一个 queued/sending 任务(串行逐目标 + 失败退避重试)—— 带并发保护的外层入口。
 * 注意: 本函数是"单步推进"——由调用方(settings-host 定时器或每次请求)驱动,
 * 每步处理 1 个未完成目标; 若同一任务多次调用会串行推进, 天然限频。
 * 返回任务当前状态。
 */
export declare function advanceTask(dataRoot: string, taskId: string, client: GroupAdminClient, opts?: {
    isCancelled?: () => boolean;
}): Promise<BroadcastTask | undefined>;
/** 撤回某任务发给指定目标的某条消息(2 分钟窗口, 由调用方做权限判断) */
export declare function recallTaskMessage(dataRoot: string, taskId: string, peerId: string, client: GroupAdminClient, scope?: BroadcastTarget['scope']): Promise<{
    ok: boolean;
    err?: string;
    message_id?: string;
}>;
//# sourceMappingURL=broadcast.d.ts.map
