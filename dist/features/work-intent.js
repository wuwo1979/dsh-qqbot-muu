export function stripWorkMention(value) {
    return String(value ?? '').trim().replace(/^(?:<@!?[\w-]+>|[@＠](?:MuUAstra|bot|肥鱼|小蓝)(?![\w.-]))[\s,，:：]*/i,'').trim();
}
/** Only classify direct requests. This signal never grants a tool or a permission. */
export function workIntent(value) {
    const text = stripWorkMention(value);
    if (text.length > 4000) return;
    const cmd = /^(查看|查询|继续|取消|停止)目标\s*#?([a-f\d]{10})?[。！!]?$/i.exec(text);
    if (cmd) return {kind:'control', op:cmd[1], id:cmd[2]?.toLowerCase(), text};
    if (!text || /^(?:不要|别|不用|无需|假如|比如|举例|怎么|如何|为什么|什么是|解释|讨论|你觉得|如果不是|[“「"])/.test(text)
        || /(?:只(?:是|要)?(?:问|讲|解释)|不(?:要|用)执行|是什么意思|的区别|怎么做[？?]?$)/.test(text)) return;
    if (/^(?:检查|测试|执行|调试|修复|验证|排查|下载|搜索)(?:是什么|的(?:意思|原理|方法)|和.{0,12}区别|怎么|为什么|能不能|失败了[。！]?$)/.test(text)) return;
    const scheduled = /^.{0,24}(?:提醒我|定时(?:执行|检查|提醒)|每天.{0,15}(?:查|发|提醒|运行)|(?:如果|当|一旦).{1,40}(?:就|时)(?:通知|提醒|检查|执行))/.test(text);
    const action = /^(?:麻烦|请|帮忙|帮我|给我|替我|能不能帮我)\s*(?:查|搜|找|跑|修|测)(?!是什么)/.test(text) || /^(?:(?:麻烦|请|能否|能不能|可以|帮(?:我们|我|忙|[他她]们?)?|给我|你|来|先|再|现在|马上|去|持续|继续|仔细|深入|彻底|一下|小蓝[，, ]*|肥鱼[，, ]*)\s*){0,6}(?:查(?:一下|下|查|看|找|资料|一查|个|(?=\s*(?:bug|日志|报错)))|搜(?:索|一下|下|搜)|联网查|检查|排查|调试|诊断|复现|测试|验证|修复|修一下|跑(?:一下|下|测试)|执行|读取|打开|下载|生成(?:一份|文件|图片)|处理(?:一下|下|这个|这件)|做(?:个|件)(?:小事|事)|看(?:一?看|一下|下|个)?.{0,32}(?:bug|报错|故障|异常|日志|代码|文件|问题|失败)|把.{1,35}(?:修复|查清|跑完|修好|检查))/i.test(text);
    if (!scheduled && !action) return;
    const kind = scheduled ? 'schedule' : /持续|直到|跨回合|跟进|彻底|并(?:且)?(?:修|跑|验证|测试)|修复.{0,18}(?:验证|测试)|排查.{0,18}(?:根因|修好|修复)/.test(text) ? 'goal' : 'action';
    return {kind,text};
}
