/**
 * Markdown 文本切分器
 *
 * QQ 单条消息有字符数限制（约 5000），需要在合适边界切分，
 * 并保持 GFM 表格、代码块的完整性。
 */
const CODE_FENCE_OPEN = /^```/;
const GFM_TABLE_LINE = /^\|.+\|$/;
/**
 * 单行超过 limit 时的兜底切分：按字符切，且绝不切在 UTF-16 代理对中间。
 * 不处理的话，一行超长的 emoji 会被 QQ 在任意位置截断，可能停在一半代理对上，
 * 发出去就是乱码（出站 aa-sanitize 只能事后补救，源头切干净更稳）。
 */
function splitLongLine(line, limit) {
    const parts = [];
    let s = line;
    while (s.length > limit) {
        let cut = limit;
        const code = s.charCodeAt(cut - 1);
        if (code >= 0xD800 && code <= 0xDBFF) cut -= 1; // 落在高代理位上 → 后退一位
        if (cut <= 0) cut = limit;
        parts.push(s.slice(0, cut));
        s = s.slice(cut);
    }
    if (s) parts.push(s);
    return parts;
}
/**
 * 按换行边界切分 Markdown 文本
 * - 不在代码块中间断开
 * - 不在 GFM 表格中间断开
 * - 优先在空行处断开
 */
export function chunkMarkdownText(text, limit) {
    if (text.length <= limit)
        return [text];
    const lines = text.split('\n');
    const chunks = [];
    let current = '';
    let inCodeBlock = false;
    let tableBuffer = [];
    const flushTable = () => {
        if (tableBuffer.length === 0)
            return;
        const block = tableBuffer.join('\n');
        tableBuffer = [];
        if (!current) {
            current = block;
            return;
        }
        const candidate = `${current}\n${block}`;
        if (candidate.length > limit) {
            chunks.push(current);
            current = block;
        }
        else {
            current = candidate;
        }
    };
    const appendLine = (line) => {
        if (line.length > limit) {
            if (current) {
                chunks.push(current);
                current = '';
            }
            for (const part of splitLongLine(line, limit)) chunks.push(part);
            return;
        }
        if (!current) {
            current = line;
            return;
        }
        const candidate = `${current}\n${line}`;
        if (candidate.length > limit) {
            chunks.push(current);
            current = line;
        }
        else {
            current = candidate;
        }
    };
    for (const line of lines) {
        if (CODE_FENCE_OPEN.test(line)) {
            flushTable();
            inCodeBlock = !inCodeBlock;
            appendLine(line);
            continue;
        }
        if (inCodeBlock) {
            appendLine(line);
            continue;
        }
        if (GFM_TABLE_LINE.test(line)) {
            tableBuffer.push(line);
            continue;
        }
        flushTable();
        appendLine(line);
    }
    flushTable();
    if (current)
        chunks.push(current);
    return chunks.length > 0 ? chunks : [text];
}
//# sourceMappingURL=chunker.js.map
