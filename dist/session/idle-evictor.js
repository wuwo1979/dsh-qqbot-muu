export class IdleEvictor {
    sessions;
    timeoutMs;
    onEvict;
    timer = null;
    constructor(sessions, timeoutMs, onEvict) {
        this.sessions = sessions;
        this.timeoutMs = timeoutMs;
        this.onEvict = onEvict;
        if (timeoutMs > 0) {
            this.timer = setInterval(() => this.check(), 60_000);
        }
    }
    /** 执行一轮回收检查 */
    check() {
        const now = Date.now();
        for (const [key, record] of this.sessions) {
            // 回合还在跑就不是闲置：特别是出图/渲染/长命令时，最后一条入站消息
            // 可能已经是几十分钟前了。会话事件会刷新 lastActivity；真正卡死的回合
            // 由出站看门狗先取消（turnActive 翻回 false），之后才轮到这里的闲置回收。
            if (record.turnActive === true || record.switching || record.queuedFollowupPending === true)
                continue;
            if (now - record.lastActivity > this.timeoutMs) {
                this.onEvict(key, record);
            }
        }
    }
    /** 停止回收定时器 */
    dispose() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}
//# sourceMappingURL=idle-evictor.js.map
