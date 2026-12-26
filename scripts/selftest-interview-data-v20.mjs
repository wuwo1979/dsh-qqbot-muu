/**
 * selftest-interview-data-v20.mjs — v20 §1 P0 资料识别/增量合并/冲突/显式选择
 * 全部使用临时 dataRoot + 独立 secrets 目录，不读真实资料。
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE = join(fileURLToPath(new URL('..', import.meta.url)), 'dshqqbot', '.qqbot-extensions', 'lib', 'interview-core.mjs');
const core = await import('file:///' + CORE);

let checks = 0, failed = 0;
const lines = [];
function ok(title, cond, detail) {
  checks += 1;
  if (!cond) failed += 1;
  lines.push((cond ? '  ✓ ' : '  ✗ ') + title + (detail ? '  ' + String(detail).slice(0, 180) : ''));
}

const roots = [];
function sandbox(make) {
  const root = mkdtempSync(join(tmpdir(), 'iv20-'));
  roots.push(root);
  const secrets = join(root, 'secrets');
  const interview = join(secrets, 'interview');
  const dataRoot = join(root, 'dataRoot');
  mkdirSync(interview, { recursive: true });
  mkdirSync(join(dataRoot, 'data', 'interview-bank'), { recursive: true });
  process.env.QQBOT_INTERVIEW_SECRETS_DIR = secrets;
  process.env.QQBOT_INTERVIEW_REPO_ROOT = root;
  delete process.env.QQBOT_INTERVIEW_SESSIONS_DIR;
  const w = (p, obj) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2), 'utf8'); };
  const s = {
    root, secrets, interview, dataRoot,
    officialBank: join(interview, 'question-bank.json'),
    extrasDir: join(dataRoot, 'data', 'interview-bank'),
    cacheDir: join(dataRoot, '.qqbot', 'interview-cache'),
    writeOfficial: (o) => w(s.officialBank, o),
    writeExtra: (name, o) => w(join(s.extrasDir, name), o),
    writeMaterial: (name, o) => w(join(interview, 'materials', name), o),
    writeRubric: (name, o) => w(join(interview, name), o),
    sessionsDir: join(interview, 'sessions'),
  };
  return s;
}

const Q = (id, text) => ({ id, text: text || ('题目 ' + id), probeHints: [] });
const cat = (id, questions, extra = {}) => ({ id, name: id + '类', rubricDimension: id, questions, ...extra });
const bank = (categories, modes = [{ id: 'quiz', label: '问答', feedback: 'verdict', itemCount: 0, categoryIds: categories.map((c) => c.id) }]) => ({ version: 1, rules: ['规则'], categories, modes });
const rubric = () => ({ dimensions: [{ id: 'A', label: 'A', keywords: ['甲'] }], levels: [] });
const material = (id, title, items) => ({ id, title, source: '合成来源', text: '原文甲句。原文乙句。原文丙句。', items });
const MItem = (id, extra = {}) => ({ id, topic: 't', text: '题干' + id, answer: '答案' + id, sourceQuote: '原文甲句', keywords: ['甲'], ...extra });
function errOf(fn) { try { fn(); return null; } catch (e) { return e; } }
function countCats(bankRes) { return bankRes.data.categories.map((c) => c.id + ':' + c.questions.map((q) => q.id).join(',')).join(' | '); }

try {
  // ── 1. 增量题库按稳定题目 ID 合并 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a-orig')])]));
    s.writeExtra('01.json', { categories: [cat('A', [Q('a-first')])] });
    s.writeExtra('02.json', { categories: [cat('A', [Q('a-second')])] });
    const r = core.loadQuestionBank(s.dataRoot);
    const ids = r.data.categories.find((c) => c.id === 'A').questions.map((q) => q.id);
    ok('增量同分类按题目 ID 合并保留三题', JSON.stringify(ids) === JSON.stringify(['a-orig', 'a-first', 'a-second']), countCats(r));
    ok('合法增量不产生无效告警', r.source === 'secrets' && r.extras === 2, 'source=' + r.source + ' extras=' + r.extras);
  }

  // ── 2. 空题组 / 半残包必须隔离，不能清空或部分写入 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a-orig')])]));
    s.writeExtra('01.json', { categories: [cat('A', [Q('a-first')])] });
    s.writeExtra('03.json', { categories: [cat('A', [])] });
    s.writeExtra('04.json', { categories: [cat('B', [Q('b1')]), cat('A', [])] });
    const r = core.loadQuestionBank(s.dataRoot);
    const aIds = r.data.categories.find((c) => c.id === 'A').questions.map((q) => q.id);
    ok('空 questions 增量不能清空已有分类', JSON.stringify(aIds) === JSON.stringify(['a-orig', 'a-first']), countCats(r));
    ok('整包中一处为空则整包隔离（B 不部分写入）', !r.data.categories.some((c) => c.id === 'B'));
    const d3 = (r.diagnostics || []).find((d) => String(d.file).includes('03.json') && d.ok === false);
    ok('无效包诊断写明文件/字段/原因', !!d3 && /questions/.test(d3.field || '') && /(空|无效)/.test(d3.reason || ''), JSON.stringify(d3));
    const qdir = join(s.cacheDir, 'quarantine');
    const qf = existsSync(qdir) ? readdirSync(qdir) : [];
    ok('无效包留存隔离副本', qf.some((n) => n.includes('03.json')), qf.join(','));
    ok('原增量文件不被删除', existsSync(join(s.extrasDir, '03.json')));
  }

  // ── 3. 基础库缺失/损坏/空对象：快照优先，占位有标识，扩展仍可用，缺依赖明示 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a-orig')])]));
    core.loadQuestionBank(s.dataRoot); // 建立快照
    ok('合法正式库首次加载后保存快照', existsSync(join(s.cacheDir, 'question-bank.last-good.json')));
    s.writeExtra('05.json', { categories: [cat('C', [Q('c1')])] });
    s.writeExtra('06.json', { categories: [cat('D', [Q('d1')])], requires: ['category:MissingCat'] });
    s.writeOfficial({});
    const r1 = core.loadQuestionBank(s.dataRoot);
    ok('空对象正式库不提前判死：回退上次有效快照', r1.source === 'snapshot' && r1.data.categories.some((c) => c.id === 'A'), 'source=' + r1.source + ' warn=' + r1.warning);
    ok('基础库损坏时合法增量仍可见', r1.data.categories.some((c) => c.id === 'C' && c.questions.length === 1));
    const d6 = (r1.diagnostics || []).find((d) => String(d.file).includes('06.json') && d.ok === false);
    ok('缺依赖增量包明确提示且不写入', !r1.data.categories.some((c) => c.id === 'D') && !!d6 && /缺少依赖/.test(d6.reason || '') && /MissingCat/.test(d6.reason || ''), JSON.stringify(d6));

    // 无快照 + 基础损坏 → 占位必须有标识
    rmSync(join(s.cacheDir, 'question-bank.last-good.json'), { force: true });
    s.writeOfficial('{ broken json');
    const r2 = core.loadQuestionBank(s.dataRoot);
    ok('快照也不可用时使用占位且有占位标识与告警', r2.placeholder === true && /占位/.test(r2.warning || '') && r2.source === 'placeholder', 'source=' + r2.source + ' placeholder=' + r2.placeholder);
    ok('占位状态下合法增量仍可用', r2.data.categories.some((c) => c.id === 'C'));

    // 正式库缺失 + 合法增量
    rmSync(s.officialBank, { force: true });
    const r3 = core.loadQuestionBank(s.dataRoot);
    ok('基础库缺失时合法增量可用且告警说明缺失', r3.data.categories.some((c) => c.id === 'C') && /缺失/.test(r3.warning || ''));
  }

  // ── 4. 旧包整组替换兼容模式：替换有差异记录，已删题不被恢复 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a-orig'), Q('a-keep')])]));
    s.writeExtra('07.json', { categories: [cat('A', [Q('a-new')], { replace: true })] });
    const r = core.loadQuestionBank(s.dataRoot);
    const ids = r.data.categories.find((c) => c.id === 'A').questions.map((q) => q.id);
    ok('replace 兼容模式整组替换', JSON.stringify(ids) === JSON.stringify(['a-new']), JSON.stringify(ids));
    const d7 = (r.diagnostics || []).find((d) => String(d.file).includes('07.json') && d.action === 'replace');
    const diff = d7 && d7.diff || {};
    ok('整组替换记录增删差异', JSON.stringify(diff.removed || []) === JSON.stringify(['a-orig', 'a-keep']) && JSON.stringify(diff.added || []) === JSON.stringify(['a-new']), JSON.stringify(diff));
    // 后续增量只新增一题：不得把 replace 时有意删掉的原题恢复出来
    s.writeExtra('10.json', { categories: [cat('A', [Q('a-late')])] });
    const r2 = core.loadQuestionBank(s.dataRoot);
    ok('替换后的后续增量不复活已删原题', JSON.stringify(r2.data.categories.find((c) => c.id === 'A').questions.map((q) => q.id)) === JSON.stringify(['a-new', 'a-late']), countCats(r2));
  }

  // ── 5. 显式删除 + 可恢复记录 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a1'), Q('a2')])]));
    s.writeExtra('08.json', { categories: [{ id: 'A', removedQuestionIds: ['a1'] }] });
    const r = core.loadQuestionBank(s.dataRoot);
    const ids = r.data.categories.find((c) => c.id === 'A').questions.map((q) => q.id);
    ok('显式 removedQuestionIds 才执行删除', JSON.stringify(ids) === JSON.stringify(['a2']), JSON.stringify(ids));
    const delDir = join(s.cacheDir, 'deletions');
    const files = existsSync(delDir) ? readdirSync(delDir) : [];
    let rec = '';
    for (const f of files) rec += readFileSync(join(delDir, f), 'utf8');
    ok('删除保留可恢复记录（含被删题目原文）', files.length > 0 && rec.includes('a1'), files.join(','));
    const r2 = core.loadQuestionBank(s.dataRoot);
    ok('删除后重载不复活被删题', JSON.stringify(r2.data.categories.find((c) => c.id === 'A').questions.map((q) => q.id)) === JSON.stringify(['a2']));
  }

  // ── 6. 资料 ID 冲突：列表/详情/练习同一索引，不按遍历顺序猜 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a1')])], [{ id: 'quiz', label: '问答', feedback: 'verdict', itemCount: 0, categoryIds: ['A'] }]));
    s.writeMaterial('one.json', material('dup', '资料一', [MItem('q1')]));
    s.writeMaterial('two.json', material('dup', '资料二', [MItem('q2'), MItem('q3')]));
    s.writeMaterial('three.json', material('solo', '独立资料', [MItem('s1')]));
    const list = core.loadMaterials(s.dataRoot);
    const dupEntries = list.filter((m) => m.baseId === 'dup' || String(m.id).startsWith('dup@'));
    ok('冲突资料列表以唯一标识列出两份并标冲突', dupEntries.length === 2 && new Set(dupEntries.map((m) => m.id)).size === 2 && dupEntries.every((m) => m.conflict === true && /@/.test(m.id)), JSON.stringify(list.map((m) => ({ id: m.id, t: m.title, c: m.questionCount, cf: m.conflict }))));
    ok('无冲突资料保持原 id', list.some((m) => m.id === 'solo' && m.questionCount === 1));
    ok('冲突时按裸 id 读取不按遍历顺序猜', core.loadMaterial(s.dataRoot, 'dup') === null);
    const m1 = core.loadMaterial(s.dataRoot, dupEntries.find((m) => m.title === '资料一').id);
    const m2 = core.loadMaterial(s.dataRoot, dupEntries.find((m) => m.title === '资料二').id);
    ok('显式来源可分别读到正确资料', m1 && m2 && m1.title === '资料一' && m1.items.length === 1 && m2.title === '资料二' && m2.items.length === 2, (m1 && m1.title) + '/' + (m2 && m2.title));
    const res = core.resolveMaterial(s.dataRoot, 'dup');
    ok('resolveMaterial 对歧义返回可恢复冲突与候选', res.ok === false && res.code === 'MATERIAL_CONFLICT' && Array.isArray(res.candidates) && res.candidates.length === 2 && res.candidates.every((x) => String(x).includes('@')), JSON.stringify(res).slice(0, 200));

    // createSession 显式歧义 id → 报错且不开错场次
    const before = existsSync(s.sessionsDir) ? readdirSync(s.sessionsDir).length : 0;
    const e1 = errOf(() => core.createSession(s.dataRoot, { mode: 'quiz', materialId: 'dup' }));
    const after = existsSync(s.sessionsDir) ? readdirSync(s.sessionsDir).length : 0;
    ok('createSession 遇到冲突资料报可恢复错误且不建场次', !!e1 && e1.code === 'MATERIAL_CONFLICT' && after === before, e1 && (e1.code + ': ' + e1.message));
    // 显式选择来源 → 正常开场并出对应题数
    const chosen = dupEntries.find((m) => m.title === '资料二').id;
    const sess = core.createSession(s.dataRoot, { mode: 'quiz', materialId: chosen });
    const sFull = core.loadSession(s.dataRoot, sess.sid);
    ok('显式选择来源后场次用对应资料题目', sFull && sFull.material && sFull.material.id === chosen && sFull.queue.length === 2 && sFull.queue.every((q) => ['q2', 'q3'].includes(String(q.qid).split('::').pop()) || String(q.source || '').includes('资料二')), JSON.stringify({ mat: sFull && sFull.material, ids: sFull && sFull.queue.map((q) => q.qid) }));
    ok('列表可用题数与实际出题数一致', dupEntries.find((m) => m.title === '资料二').questionCount === sFull.queue.length, 'list=' + dupEntries.find((m) => m.title === '资料二').questionCount + ' queue=' + sFull.queue.length);
  }

  // ── 7. 资料题项校验：缺答案/缺引用/引用找不到/重复 id 不算可用 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a1')])], [{ id: 'quiz', label: '问答', feedback: 'verdict', itemCount: 0, categoryIds: ['A'] }]));
    s.writeMaterial('mix.json', material('mix', '混合资料', [
      MItem('good1'),
      MItem('noans', { answer: '' }),
      MItem('noquote', { sourceQuote: '' }),
      MItem('badquote', { sourceQuote: '原文里没有这句' }),
      MItem('good1'),
      MItem('notext', { text: '' }),
    ]));
    const list = core.loadMaterials(s.dataRoot);
    const ent = list.find((m) => m.id === 'mix');
    ok('题项校验只计可用题（1/6）', ent && ent.questionCount === 1 && ent.total === 6, JSON.stringify(ent));
    const doc = core.loadMaterial(s.dataRoot, 'mix');
    ok('详情加载与列表可用数一致', doc && doc.items.length === ent.questionCount && doc.items[0].id === 'good1');
    const sess = core.createSession(s.dataRoot, { mode: 'quiz', materialId: 'mix' });
    const sf = core.loadSession(s.dataRoot, sess.sid);
    ok('选题数=可用题数', sf.queue.length === ent.questionCount && sf.queue.length === 1, 'queue=' + sf.queue.length);
  }

  // ── 8. 显式失效 materialId：可恢复错误、保留选择、不退回内置库 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a1')]), cat('B', [Q('b1')])], [{ id: 'quiz', label: '问答', feedback: 'verdict', itemCount: 0, categoryIds: ['A'] }]));
    const before = existsSync(s.sessionsDir) ? readdirSync(s.sessionsDir).length : 0;
    const e = errOf(() => core.createSession(s.dataRoot, { mode: 'quiz', materialId: 'deleted-material' }));
    const after = existsSync(s.sessionsDir) ? readdirSync(s.sessionsDir).length : 0;
    ok('失效 materialId 返回 MATERIAL_NOT_FOUND 且不建场次', !!e && e.code === 'MATERIAL_NOT_FOUND' && /deleted-material/.test(e.message) && after === before, e && (e.code + ': ' + e.message));
    // 不传 materialId 才允许默认内置题库
    const okSess = core.createSession(s.dataRoot, { mode: 'quiz' });
    ok('未指定资料时才用默认内置题库', !!okSess && okSess.sid);
    // 空资料可用性：所选资料存在但 0 道可用题 → MATERIAL_UNUSABLE
    s.writeMaterial('empty.json', material('empty', '空资料', [MItem('bad', { answer: '' })]));
    const e2 = errOf(() => core.createSession(s.dataRoot, { mode: 'quiz', materialId: 'empty' }));
    ok('资料存在但无可用题时报错说明原因', !!e2 && e2.code === 'MATERIAL_UNUSABLE' && /可用|可用题|校验/.test(e2.message), e2 && (e2.code + ': ' + e2.message));
  }

  // ── 9. 同 ID 模式覆盖 + 自定义 rubricFile 配套加载 ──
  {
    const s = sandbox();
    s.writeOfficial(bank([cat('A', [Q('a1')])], [{ id: 'm1', label: '旧名', feedback: 'score', categoryIds: ['A'], rubricFile: 'rubric.json' }]));
    s.writeRubric('rubric.json', rubric());
    s.writeRubric('rubric-algo.json', { dimensions: [{ id: 'algoDim', label: '算法维度', keywords: ['甲'] }], levels: [] });
    s.writeExtra('09.json', { modes: [{ id: 'm1', label: '新名', feedback: 'score', categoryIds: ['A'], rubricFile: 'rubric-algo.json' }] });
    const modes = core.loadModes(s.dataRoot);
    ok('同 ID 模式覆盖且只保留一条', modes.filter((m) => m.id === 'm1').length === 1 && modes.find((m) => m.id === 'm1').label === '新名' && modes.find((m) => m.id === 'm1').rubricFile === 'rubric-algo.json');
    const sess = core.createSession(s.dataRoot, { mode: 'm1' });
    const sf = core.loadSession(s.dataRoot, sess.sid);
    ok('自定义 rubricFile 正确配套加载', sf.rubric && sf.rubric.dimensions[0].id === 'algoDim' && sf.rubricSource === 'secrets', JSON.stringify({ src: sf.rubricSource, dims: sf.rubric && sf.rubric.dimensions.map((d) => d.id) }));
    // 自定义 rubricFile 缺失不得用占位评分表冒充
    s.writeExtra('09.json', { modes: [{ id: 'm1', label: '新名', feedback: 'score', categoryIds: ['A'], rubricFile: 'rubric-missing.json' }] });
    const e = errOf(() => core.createSession(s.dataRoot, { mode: 'm1' }));
    ok('模式所需自定义评分表缺失时明确报错', !!e && /rubric-missing\.json/.test(e.message), e && e.message);
  }
} catch (e) {
  ok('夹具异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 2).join(' ') : String(e)), false);
} finally {
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } }
  delete process.env.QQBOT_INTERVIEW_SECRETS_DIR;
  delete process.env.QQBOT_INTERVIEW_REPO_ROOT;
}

console.log(lines.join('\n'));
console.log('\n通过 ' + (checks - failed) + ' 项，失败 ' + failed + ' 项');
process.exitCode = failed ? 1 : 0;
