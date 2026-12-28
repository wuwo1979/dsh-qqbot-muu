/* qqbot-settings — browser half (hand-written __ModuleLoader__ bundle, no build step).
 * 在设置页新增「QQ 机器人 (im-qqbot)」整页: 读/写 im-qqbot settings ns,
 * 数据经 host 半边同源路由 /api/qqbot-settings/{read,update}。
 */
window.__ModuleLoader__.load({
  id: 'dsh-qqbot-muu',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect

    var READ = '/api/qqbot-settings/read'
    var UPDATE = '/api/qqbot-settings/update'

    var labelStyle = { display: 'block', margin: '6px 0', fontSize: 13 }
    var inputStyle = { marginLeft: 8, padding: '2px 6px', border: '1px solid #8884', borderRadius: 4, background: 'transparent', color: 'inherit', width: 110 }
    var wideStyle = { ...inputStyle, width: 260 }
    var fullStyle = { ...inputStyle, width: '92%', display: 'block', margin: '4px 0 8px' }
    var boxStyle = { border: '1px solid var(--qqs-border,#e5e6eb)', borderRadius: 8, padding: '10px 14px 12px', margin: '8px 0', background: 'var(--qqs-card,#fff)' }
    var sectionTitle = { fontWeight: 600, margin: '10px 0 4px', fontSize: 14, color: 'var(--qqs-text,#1f2329)' }

    // ── 迷你设计系统(2026-09-05 专家团定稿; 深色柔和适配宿主, 不刺眼) ──
    // 宿主 dsh web 为深色主题 → 卡片用半透明深色、文字浅色、主色用低饱和紫(贴合 #9775fa 系)
    var T = {
      // 2026-10-22 P0：结构色改走 CSS token（定义在 QQS_THEME_CSS，宿主切 body[data-ds-dark-theme] 时自动变）
      // 每个 var 都带亮色回退：变量表没加载时回退亮色，绝不出现 unset/透明
      bg: 'transparent',
      card: 'var(--qqs-card,#ffffff)', cardHi: 'var(--qqs-card-hi,#fafafa)', cardSolid: 'var(--qqs-card-solid,#f4f5f8)',
      border: 'var(--qqs-border,#e2e5ea)', borderLight: 'var(--qqs-border-light,#eef0f3)',
      text: 'var(--qqs-text,#1f2329)', text2: 'var(--qqs-text2,#4e5560)', text3: 'var(--qqs-text3,#8a919c)',
      dangerSoft: '#e5484d88',
      primary: '#7c6cf0', primary2: '#6b5ae6', primaryBg: 'var(--qqs-primary-bg,#7c6cf01a)', primaryBorder: 'var(--qqs-primary-border,#7c6cf04d)',
      danger: '#e5484d', dangerBg: '#e5484d14',
      success: '#1f9e4f', successBg: '#1f9e4f14',
      warn: '#d97706', warnBg: '#d9770614',
      radius: 6, radiusLg: 10,
      shadow: 'none',
      fs: 13, fsSm: 12, fsTitle: 14,
    }
    var pageBg = { background: T.bg, borderRadius: T.radiusLg, padding: '12px 16px', minHeight: 300 }
    var card = { background: T.card, border: '1px solid ' + T.border, borderRadius: T.radius }
    function btnStyle(variant, size) {
      var base = {
        border: '1px solid ' + T.border, borderRadius: T.radius, cursor: 'pointer', font: 'inherit',
        padding: size === 'sm' ? '2px 10px' : '4px 14px', fontSize: size === 'sm' ? 12 : 13, lineHeight: '20px', whiteSpace: 'nowrap',
        transition: 'background .15s, border-color .15s, color .15s',
      }
      if (variant === 'primary') return { ...base, background: T.primaryBg, color: 'var(--qqs-primary-fg,#6b5ae6)', borderColor: T.primaryBorder, fontWeight: 600 }
      if (variant === 'danger') return { ...base, background: T.dangerBg, color: T.danger, borderColor: '#f7656044', fontWeight: 600 }
      if (variant === 'ghost') return { ...base, background: 'transparent', color: T.text2 }
      return { ...base, background: T.card, color: T.text }
    }
    function SButton(props) {
      return h('button', { className: 'qqs-btn', style: btnStyle(props.variant, props.size), disabled: props.disabled, onClick: props.onClick }, props.children)
    }
    // 状态条: tone=info/danger/success/warn; 深色柔底 + 左圆标; action=可选右侧行动按钮
    function StatusBar(props) {
      var m = { info: [T.primaryBg, T.primary], danger: [T.dangerBg, T.danger], success: [T.successBg, T.success], warn: [T.warnBg, T.warn] }[props.tone || 'info'] || [T.primaryBg, T.primary]
      var icon = props.tone === 'danger' ? '!' : props.tone === 'success' ? '✓' : props.tone === 'warn' ? '⚠' : 'i'
      return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, background: m[0], border: '1px solid ' + m[1] + '44', borderRadius: T.radius, padding: '6px 12px', margin: '8px 0', fontSize: T.fsSm } },
        h('span', { style: { flexShrink: 0, width: 18, height: 18, borderRadius: '50%', background: m[1], color: '#fff', textAlign: 'center', lineHeight: '18px', fontSize: 11, fontWeight: 700 } }, icon),
        h('span', { style: { flex: 1, color: m[1] } }, props.children),
        props.action ? h(SButton, { variant: props.tone === 'danger' ? 'danger' : 'primary', size: 'sm', onClick: props.action.onClick }, props.action.label) : null)
    }
    // 空状态
    function Empty(props) {
      return h('div', { style: { padding: '36px 0', textAlign: 'center', color: T.text3 } },
        h('div', { style: { fontSize: 34, marginBottom: 8, opacity: .5 } }, props.icon || '🕳'),
        h('div', { style: { fontSize: T.fsSm } }, props.text || '暂无数据'))
    }
    // 简易表格: cols=[{key,title,width?,render?}], rows=[]; 空态走 Empty (深色适配)
    function DataTable(props) {
      var cols = props.cols || []
      var rows = props.rows || []
      if (rows.length === 0) return h(Empty, { text: props.emptyText || '暂无数据' })
      return h('div', { style: { border: '1px solid #dde1e7', borderRadius: T.radius, overflow: 'hidden', background: T.card } },
        h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: T.fsSm } },
          h('thead', null, h('tr', { style: { background: T.cardHi } },
            cols.map(function (c) { return h('th', { key: c.key, style: { padding: '8px 10px', textAlign: 'left', fontWeight: 600, color: T.text2, borderBottom: '1px solid #dde1e7', width: c.width || undefined } }, c.title) }))),
          h('tbody', null, rows.map(function (r, i) {
            return h('tr', { key: i, style: { background: i % 2 ? T.card : T.cardHi } },
              cols.map(function (c) {
                var v = r[c.key]
                var cell = c.render ? c.render(v, r) : (v === null || v === undefined ? '' : String(v))
                return h('td', { key: c.key, style: { padding: '8px 10px', borderBottom: '1px solid #eef0f3', color: T.text } }, cell)
              }))
          }))))
    }
    // 横排 TabBar: items=[{key,label,badge?}]
    function TabBar(props) {
      return h('div', { style: { display: 'flex', gap: 2, borderBottom: '1px solid ' + T.border, marginBottom: 4 } },
        (props.items || []).map(function (it) {
          var on = it.key === props.value
          return h('div', { key: it.key, onClick: function () { props.onChange && props.onChange(it.key) }, style: { cursor: 'pointer', padding: '8px 14px', fontSize: T.fsSm, color: on ? T.primary : T.text2, fontWeight: on ? 600 : 400, borderBottom: on ? '2px solid ' + T.primary : '2px solid transparent', marginBottom: -1, display: 'flex', alignItems: 'center', gap: 6 } },
            it.label,
            it.badge > 0 ? h('span', { style: { background: T.danger, color: '#fff', borderRadius: 9, padding: '0 6px', fontSize: 11, lineHeight: '16px', fontWeight: 700 } }, it.badge) : null)
        }))
    }

    // 可搜索选择器(选聊天对象用): 点击弹出候选浮层, 输入即过滤; 选中回调 onPick({scope,id,name})
    function TargetPicker(props) {
      var [open, setOpen] = useState(false)
      var [q, setQ] = useState('')
      var val = props.value || {}
      function cands() {
        var all = props.options || []
        var t = q.trim().toLowerCase()
        if (!t) return all
        return all.filter(function (c) { return (c.name || '').toLowerCase().indexOf(t) >= 0 || String(c.id).toLowerCase().indexOf(t) >= 0 })
      }
      var gs = cands().filter(function (c) { return c.scope === 'group' })
      var cs = cands().filter(function (c) { return c.scope === 'c2c' })
      var label = val.name || (val.targetId ? String(val.targetId).slice(0, 8) : '')
      var sec = { fontSize: 10, color: T.text3, padding: '3px 6px 1px', fontWeight: 600 }
      var item = { cursor: 'pointer', padding: '4px 8px', borderRadius: 4, fontSize: T.fsSm, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }
      function pick(c) { setOpen(false); setQ(''); props.onPick && props.onPick({ scope: c.scope, id: c.id, name: c.name || '' }) }
      return h('div', { style: { position: 'relative', flex: 1, minWidth: 0 } },
        h('div', { onClick: function () { setOpen(!open); setQ('') }, style: { cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 5, padding: '2px 8px', minHeight: 22, border: '1px solid ' + T.border, borderRadius: T.radius, background: T.card, fontSize: T.fsSm, color: label ? T.text : T.text3, userSelect: 'none' } },
          h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label ? '『' + label + '』' : '(未选,点此搜索)'),
          h('span', { style: { fontSize: 10, color: T.text3 } }, '▾')),
        open ? h('div', { style: { position: 'absolute', top: '100%', left: 0, zIndex: 60, minWidth: 250, marginTop: 2, background: T.card, border: '1px solid ' + T.border, borderRadius: T.radius, boxShadow: '0 6px 18px rgba(0,0,0,.12)', padding: 6 } },
          h('input', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box', padding: '3px 8px', marginBottom: 4, fontSize: T.fsSm }, autoFocus: true, placeholder: '搜群名 / 昵称 / ID…', value: q, onChange: function (e) { setQ(e.target.value) } }),
          gs.length + cs.length === 0 ? h('div', { style: { padding: '8px 6px', color: T.text3, fontSize: T.fsSm, textAlign: 'center' } }, '没有匹配的聊天') : null,
          gs.length ? h('div', { style: sec }, '群') : null,
          gs.map(function (c) { return h('div', { key: 'g:' + c.id, style: item, onMouseDown: function (ev) { ev.preventDefault(); pick(c) }, onMouseEnter: function (e) { e.currentTarget.style.background = T.cardHi }, onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent' } }, '👥 ' + (c.name || c.id)) }),
          cs.length ? h('div', { style: sec }, '私聊') : null,
          cs.map(function (c) { return h('div', { key: 'c:' + c.id, style: item, onMouseDown: function (ev) { ev.preventDefault(); pick(c) }, onMouseEnter: function (e) { e.currentTarget.style.background = T.cardHi }, onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent' } }, '💬 ' + (c.name || c.id)) })) : null)
    }

    // 群聊守则"恢复默认"用: 与主包 dsh-qqbot config.ts 的 DEFAULT_GROUP_PROMPT 保持一致。
    // ⚠️ 若改主包默认文本, 必须同步改这里(唯一同步点)。
    var DEFAULT_GROUP_PROMPT = [
      '【表情包礼仪】你有一座本地表情包库(群友存的图,带标签)。想用表情包回应时先调 list_stickers 搜库,命中后再用 send_media 发出,别发没把握的图。',
      '只在群里正热闹、情绪正浓时,才在回复末尾附 0~1 张:满屏哈哈/笑死(爆笑)、大家"确实/我也是"(共鸣)、有人抛梗你能接住(接梗)、有人当面夸你(被夸)、轻度吐槽可以接治愈/滑稽图。',
      '绝不发:冷场没人接话、正事/技术问答/找资源、吵架互怼中、对方难过或聊严肃事、私聊。',
      '出手前自检,缺一不发:①库里有 9 成贴切的图;②发出来群友会心一笑;③这轮没发过、今天这群没刷过图。',
      '把图删掉话照样完整;一次最多一张;发离谱/冒犯/色气/羞辱人的图=人设崩塌,永远不许。',
    ].join('\n')

    function nv(v) { return typeof v === 'number' && isFinite(v) ? v : 0 }
    function sv(v) { return typeof v === 'string' ? v : '' }
    function esc(v) { return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }

    function BoolRow(props) {
      return h('label', { style: labelStyle },
        props.label,
        h('input', { className: 'qqs-inp',
          type: 'checkbox', style: inputStyle, checked: !!props.value,
          onChange: (e) => props.onChange(e.target.checked),
        }))
    }
    function NumRow(props) {
      return h('label', { style: labelStyle },
        props.label,
        h('input', { className: 'qqs-inp',
          type: 'number', style: inputStyle, value: nv(props.value),
          onChange: (e) => props.onChange(Number(e.target.value)),
        }))
    }
    function StrRow(props) {
      return h('label', { style: labelStyle },
        props.label,
        h('input', { className: 'qqs-inp', style: props.wide ? wideStyle : inputStyle, value: sv(props.value), onChange: (e) => props.onChange(e.target.value) }))
    }

    function RuleEditor(props) {
      var r = props.rule
      function upd(patch) { props.onChange({ ...r, ...patch }) }
      function condUpd(patch) { upd({ conditions: { ...r.conditions, ...patch } }) }
      return h('div', { style: boxStyle },
        h('label', { style: labelStyle },
          h('input', { className: 'qqs-inp',
            type: 'checkbox', checked: !!r.enabled,
            onChange: (e) => upd({ enabled: e.target.checked }),
          }), ' 启用这条提醒 ' + ((r.name || r.id) + (r.name && r.name !== r.id ? ' (' + r.id + ')' : ''))),
        h('label', { style: labelStyle },
          h('input', { className: 'qqs-inp',
            type: 'checkbox', checked: !!r.conditions.hasImage,
            onChange: (e) => condUpd({ hasImage: e.target.checked }),
          }), ' 消息里带图片 ',
          h('input', { className: 'qqs-inp',
            type: 'checkbox', checked: !!r.conditions.hasLink,
            onChange: (e) => condUpd({ hasLink: e.target.checked }),
          }), ' 消息里带链接 '),
        h('label', { style: labelStyle }, ' 按固定写法匹配文字(高手用,留空=不用): ',
          h('input', { className: 'qqs-inp', style: wideStyle, value: sv(r.conditions.contentRegex), placeholder: '如 ^早安', onChange: (e) => condUpd({ contentRegex: e.target.value }) })),
        h('label', { style: labelStyle }, ' 出现这些词就触发(逗号分隔): ',
          // ⚠️ 2026-09-14 修（主人："我输入不了逗号"）：原来是**受控** input（value = 数组 join(',')），
          //   输入"看不到,"时末尾空项被 filter(Boolean) 丢掉、文本又被重建成没逗号的样子
          //   → 逗号永远打不进去。改成**非受控**（defaultValue）：输入过程自由，onChange 只把解析结果写进配置。
          h('input', { className: 'qqs-inp', style: wideStyle, defaultValue: (r.conditions.contentKeywords || []).join(','), onChange: (e) => condUpd({ contentKeywords: e.target.value.split(/[,，]/).map(function (s) { return s.trim() }).filter(Boolean) }) })),
        h('label', { style: labelStyle }, ' 多个条件怎么算: ',
          h('select', { style: inputStyle, value: r.conditions.matchScope || 'any', onChange: (e) => condUpd({ matchScope: e.target.value }) },
            h('option', { value: 'any' }, '满足一个就行'),
            h('option', { value: 'all' }, '全部都要满足'))),
        h('div', { style: labelStyle }, '要提醒她的内容:'),
        h('textarea', { className: 'qqs-area',
          style: fullStyle, rows: 2, value: sv(r.prompt),
          placeholder: '例:上方含链接,引用前先核实',
          onChange: (e) => upd({ prompt: e.target.value }),
        }),
        h('button', { className: 'qqs-btn', style: { marginTop: 4 }, onClick: () => props.onRemove(r.id) }, '删除这条提醒'))
    }

    // ══════════════════════════════════════════════════════════════════════════
    // 「配置即数据」引擎 —— Schema 驱动渲染 + 只提交 diff（2026-10-10 主人定）
    // ══════════════════════════════════════════════════════════════════════════
    // 旧版同一个字段要在三处手写：① load() 里手写 normalize；② doSave() 里手写全量
    // patch；③ 渲染时手写 label + 控件。加一个字段要改三处，漏一处 =「面板勾了却存不
    // 下去」（本文件历史注释里反复出现的就是这个病）。现在只有一处：FGROUPS。
    //   · 渲染   → renderField() 按 t 出控件
    //   · 默认值 → 渲染时按 def 回落（**不写进 cfg**，这样 diff 才是"真实改动"）
    //   · 提交   → buildPatch() 只放**变化了的顶层 key**（值是当前完整快照，host 侧
    //              浅合并也不会丢子字段）
    // 顺带修掉两个真 bug：
    //   ① ⑥「提问卡片」的 questionsMode 从来没进过 patch —— 选"后台/阻塞"永远存不下去；
    //   ② 列表类字段（禁发群、owner 列表）原来是**受控** input，逗号打不进去
    //      （RuleEditor 2026-09-14 踩过同一个坑）→ 现在统一非受控。
    // --------------------------------------------------------------------------

    function trimS(s) { return String(s).trim() }
    function gPath(o, path) {
      var ps = String(path).split('.'), c = o, i
      for (i = 0; i < ps.length; i++) { if (c === null || c === undefined) return undefined; c = c[ps[i]] }
      return c
    }
    function sPath(o, path, val) {
      var ps = String(path).split('.')
      function rec(node, i) {
        var copy = (node && typeof node === 'object' && !Array.isArray(node)) ? Object.assign({}, node) : {}
        if (i === ps.length - 1) { copy[ps[i]] = val; return copy }
        copy[ps[i]] = rec(node ? node[ps[i]] : undefined, i + 1)
        return copy
      }
      return rec(o, 0)
    }
    function deepEq(a, b) {
      if (a === b) return true
      if (a === null || b === null || a === undefined || b === undefined) return a === b
      if (typeof a !== 'object' || typeof b !== 'object') return false
      if (Array.isArray(a) !== Array.isArray(b)) return false
      var ka = Object.keys(a), kb = Object.keys(b), i
      if (ka.length !== kb.length) return false
      for (i = 0; i < ka.length; i++) { if (!deepEq(a[ka[i]], b[ka[i]])) return false }
      return true
    }
    function cloneCfg(v) { try { return JSON.parse(JSON.stringify(v)) } catch (e) { return v } }
    function numOf(v, def) { var n = Number(v); return isFinite(n) ? n : (typeof def === 'number' ? def : 0) }
    /** 只提交变化了的「顶层 key」—— 没碰过的字段(含本页不编辑的 schedule 等)一律不提交 */
    function buildPatch(cur, saved) {
      var patch = {}, keys = {}, k
      var c = cur || {}, s = saved || {}
      for (k in c) keys[k] = 1
      for (k in s) keys[k] = 1
      for (k in keys) { if (!deepEq(c[k], s[k])) patch[k] = c[k] }
      return patch
    }
    /** 字段当前值（undefined 用 def 回落） */
    function fieldVal(cfg, f) {
      var v = gPath(cfg || {}, f.k)
      if (v === undefined || v === null) return f.def
      if (f.t === 'num') return numOf(v, f.def)
      if (f.t === 'bool') return v === true
      return v
    }

    // ── 字段 / 分组定义（label、说明 一律集中在这里；以后改文案只改这一处）──
    // t: bool | num | str | area | radio | list | note | custom
    // k: 配置里的点分路径    def: 默认值    sec: 单位换算(存 = 显示 × sec)
    // wide: 宽输入框         rows: textarea 行数            options: radio 选项
    var FGROUPS = [
      {
        id: 'prompt', icon: '①', title: '群里她要一直记住的守则',
        desc: '每轮回复都会带上的一段提醒(所有 QQ 群都生效)。默认是"表情包礼仪"。'
          + '这里也能直接写人设/性格要求 —— 改完点下方「保存」立刻生效, 不用去改 cordis.patch.yml'
          + '(想整体换人格仍可在下面「Agent 预设」里换 preset)。'
          + '想让她不主动发图, 把这里清空即可(留空=没守则, 不会自动填回)。',
        fields: [
          { k: 'groupPrompt', kw: '守则 人设 人格 提示词 提醒 每轮 遵守 规则 prompt', t: 'area', label: '', rows: 5, def: DEFAULT_GROUP_PROMPT },
          {
            t: 'custom', render: function (ctx) {
              return h('button', {
                className: 'qqs-btn', style: { padding: '2px 10px', fontSize: 12 },
                onClick: function () { ctx.set('groupPrompt', DEFAULT_GROUP_PROMPT) },
              }, '恢复默认守则(表情包礼仪, 点下方「保存」生效)')
            }
          },
        ],
      },
      {
        id: 'rate', icon: '②', title: '多久回一次消息',
        desc: '控制她回复的速度。全填 0 = 来一条回一条(不限制)。',
        fields: [
          { k: 'behavior.freeIntervalSec', kw: '回复 间隔 频率 冷却 限速 慢 秒 群 没人at', t: 'num', label: '群里没人 @ 她时,隔几秒才回一次(0=每条都回)', def: 0 },
          { k: 'behavior.mentionIntervalSec', kw: '回复 间隔 at 提及 秒 快 随叫随到', t: 'num', label: '有人 @ 她时,两次回复至少隔几秒(0=随叫随到)', def: 0 },
          { k: 'behavior.directIntervalSec', kw: '回复 间隔 私聊 单聊 秒', t: 'num', label: '私聊里隔几秒回一次(0=不限制)', def: 0 },
          {
            k: 'outboundMode', kw: '出站 发送 主动 被动 静默 连发 丢消息 模式', t: 'radio', label: '出站方式(连发消息 QQ 端丢失时切主动):', def: 'adaptive',
            options: [
              { v: 'adaptive', label: '适配主动(推荐默认)' },
              { v: 'detail', label: '详细主动(连工具调用一起推)' },
              { v: 'passive', label: '被动(只回最后一句)' },
              { v: 'silent', label: '完全不出站(静默)' },
              { v: 'nothink', label: '完全不思考(QQ入站不唤醒,仅设置页)' },
            ],
            hint: '适配主动=刚收到真人消息时前5条带引用回你, 第6条起自动转独立新消息(连发不被QQ吞); 一段时间没新消息的主动推送(定时等)也走独立消息。被动=始终回你那条(连发约4~5条后被QQ吞)。完全不出站=照常思考但不向QQ发任何回复(AI 可用工具切回)。完全不思考=QQ入站不唤醒AI, 消息只记录(仅本页可开; 唤醒请发 /outmode adaptive)。保存即热更新, 不用重启。',
          },
          { t: 'note', label: '延迟聚合(另一套机制,和上面冷却不冲突): 她收到消息先等一小会儿, 把连发的话攒一起综合回, 免得只回第一句。' },
          { k: 'behavior.debounce.enabled', kw: '延迟 聚合 攒 合并 一起回 开关', t: 'bool', label: '开启延迟聚合(不勾=回到来一条回一条)', def: true },
          { k: 'behavior.debounce.silenceSec', kw: '延迟 聚合 停顿 静默 等待 秒', t: 'num', label: '对方停口几秒后她才开口(默认3;0=不停顿)', def: 3 },
          { k: 'behavior.debounce.maxMsgs', kw: '延迟 聚合 攒 条数 上限 立即', t: 'num', label: '攒满几条立即开口,不等对方停(默认10)', def: 10 },
          { k: 'behavior.debounce.mentionDelayed', kw: '延迟 聚合 at 提及 秒回', t: 'bool', label: '有人 @ 她时也走延迟(不勾=@到秒回)', def: true },
          { t: 'note', label: '她正在思考/输出时, 群里又来了新消息怎么办:' },
          {
            k: 'behavior.debounce.busySendMode', kw: '插话 排队 忙碌 正在输出 中途 消息', t: 'radio', def: 'queue',
            options: [
              { v: 'queue', label: '排队发送(默认: 攒着, 等这轮回完再一起看)' },
              { v: 'interject', label: '插话发送(在这回的轮次之间立刻插进去)' },
            ],
            hint: '排队=她正忙时消息攒在窗口里, 等这回合结束才整批送进去(带"上次回复前群友所发"的提示)。插话=照样先聚合(静默秒数/条数上限都不变, 不会一条条吵醒她), 但不等回合结束, 直接在回合内的轮次之间插进去 —— 每次插话都带一句"先做完当前任务、别被带偏"的轻提示(同一回合第2次起提示会自动缩短省 token)。注意: 若她这一步是纯文字收尾(后面没有工具轮次), 插话会留到下次唤醒才被读到, 效果和排队一样(宿主 inject 的固有语义)。保存即热更新, 不用重启。',
          },
        ],
      },
      {
        id: 'sticker', icon: '③', title: '发表情包的限制(全默认不限制)',
        desc: '防止她聊天时表情包刷屏;下面两项是"她主动发图"时才用——群里很热闹才发,冷清就憋着。不想管就保持全 0,也别勾总开关。',
        fields: [
          { t: 'note', label: '发图闸门' },
          { k: 'sticker.gates.enabled', kw: '表情包 图 限制 闸门 开关 刷屏', t: 'bool', label: '开启表情包限制(不勾=完全不限制)', def: false },
          { k: 'sticker.gates.perTurnMax', kw: '表情包 图 每轮 一次 上限 几张', t: 'num', label: '她一次回复最多带几张图(0=不限)', def: 0 },
          { k: 'sticker.gates.maxPerWindow', kw: '表情包 图 频率 窗口 上限 几张', t: 'num', label: '每隔"一小段时间"最多发几张(0=不限)', def: 0 },
          { k: 'sticker.gates.perWindowSec', kw: '窗口 时间 秒 频率 区间', t: 'num', label: '上面说的"一小段时间"是多长(秒,如600=10分钟)', def: 0 },
          { k: 'sticker.gates.dailyBudgetPerGroup', kw: '表情包 每日 每天 预算 上限 群', t: 'num', label: '每个群一天最多发几张表情包(0=不限)', def: 0 },
          { k: 'sticker.gates.dupTTLHours', kw: '重复 去重 同一张 小时 冷却', t: 'num', label: '同一张图多久内不许重复发(小时,0=不查)', def: 0 },
          { k: 'sticker.gates.activityWindowSec', kw: '活跃 热闹 窗口 时间 多久', t: 'num', label: '看"最近"多长时间的聊天来判热闹(3600=最近1小时)', def: 0 },
          { k: 'sticker.gates.activityMinMsgs', kw: '活跃 热闹 消息数 门槛 冷清', t: 'num', label: '最近这段时间群消息达到几条,她才肯主动发图(0=不管冷不冷都发)', def: 0 },
          { k: 'sticker.gates.bannedGroups', kw: '禁止 禁发 群 黑名单 排除', t: 'list', label: '禁止发图的群(填群ID,逗号分隔;一般不用填)', wide: true, def: [] },
          { t: 'note', label: '图库维护' },
          { k: 'sticker.autoTagEnabled', kw: '自动 打标 识图 视觉 标签 图库', t: 'bool', label: '新图自动后台识图打标(优先本地视觉模型,零云 token;不勾=等人工手动补)', def: true },
          { k: 'sticker.visionCli', kw: '视觉 引擎 命令 cli 识图 ocr 高级', t: 'str', label: '视觉引擎命令(高级;留空自动探测)', wide: true, def: '' },
        ],
      },
      {
        id: 'rules', icon: '④', title: '自定义小提醒(高级)',
        desc: '当群友发的消息满足下面条件,就偷偷给机器人加一条要照做的提醒。比如:勾上"含链接",提醒写"引用前先核实"。',
        fields: [
          {
            t: 'custom', render: function (ctx) {
              var list = Array.isArray(ctx.cfg.injectRules) ? ctx.cfg.injectRules : []
              return h('div', null,
                list.map(function (r, i) {
                  return h(RuleEditor, {
                    key: r.id || ('r' + i), rule: r,
                    onChange: function (nr) { var l = list.slice(); l[i] = nr; ctx.set('injectRules', l) },
                    onRemove: function (id) { ctx.set('injectRules', list.filter(function (x) { return x.id !== id })) },
                  })
                }),
                h('button', {
                  className: 'qqs-btn', onClick: function () {
                    var l = list.slice()
                    l.push({
                      id: 'rule-' + Date.now().toString(36), name: '', enabled: true,
                      conditions: { hasImage: false, hasLink: false, contentRegex: '', contentKeywords: [], matchScope: 'any' }, prompt: '',
                    })
                    ctx.set('injectRules', l)
                  },
                }, '+ 添加一条提醒'))
            }
          },
          { k: 'imageHint', kw: '图片 看图 提示 识图 注入', t: 'bool', label: '图片消息自动提示 AI 看图(内置兜底; 不勾=不再注入「请把URL传给识图工具」那条)', def: true },
          { k: 'messageReference', kw: '引用 消息号 原文 rf 回复某条', t: 'bool', label: '引用消息(默认开): 入站消息带短消息号(本地台账索引,省token) + 引用消息附原文; AI 用 [rf:短号] 引用对方消息', def: true },
        ],
      },
      {
        id: 'diag', kw: '日志 诊断 排查 log 落盘', icon: '⑤', title: '诊断日志(排查用)',
        desc: '默认关。开了才会把排查用的诊断日志写进 {DSH_HOME|~/.dsh} 下的 *.log（单文件 2MB 自动轮转，只留 1 份旧档）。平时别开——它会持续占盘；出问题时再开，排查完可以关掉、并把那些 .log 删掉。',
        fields: [
          { k: 'diagLog', kw: '日志 诊断 排查 log 落盘 记录', t: 'bool', label: '诊断日志落盘(默认关): 写 ~/.dsh/*.log 便于离线排查', def: false },
        ],
      },
      {
        id: 'timers', kw: '定时 提醒 计划 到点 主动 唤醒 闹钟 任务', icon: '⑥', title: '任务管理',
        desc: '新建任务不在这——在 QQ 里跟她说就行（「每天 21:00 提醒我」「19-22 点之间随机」「我说累的时候来陪我」）。这里只看/开关/删，别往浮窗堆。',
        fields: [],
      },
      {
        id: 'approval', icon: '⑦', title: 'QQ 远程审批(在 QQ 里放行 dsh 权限申请)',
        desc: '机器人的工具要动"工作区外"的东西时,dsh 会申请权限。开启后审批请求直接发到你的 QQ(私聊/群聊看你从哪发起),回 /approve 验证码 放行、/deny 拒绝——只放行这一次,验证码一次性,只有你能批。',
        fields: [
          { k: 'enableApprovals', kw: '审批 权限 申请 放行 授权 approve', t: 'bool', label: '开启 QQ 远程审批(不勾=保持默认审批方式)', def: false },
          { k: 'approvalTimeoutMs', kw: '审批 超时 等待 秒 拒绝', t: 'num', label: '审批等待秒数(超时自动拒绝;默认120)', def: 120000, sec: 1000 },
        ],
      },
      {
        id: 'ask', icon: '⑧', title: '提问卡片(她问人时要不要在旁边干等)',
        desc: '她调用 ask_user_question 问你或群友时怎么等答案。后台提问=卡片发出去她就能接着聊天/干活, 对方答完之后答案会作为一条"提问卡片·回执"自动送回她的会话(她正忙→插进当前回合不打断; 她闲着→叫醒她接着处理), 超时没答也会收到一条"超时未答"的回执。阻塞等待=旧行为, 她的这一回合一直挂到对方作答或超时, 期间收不了新消息。',
        fields: [
          {
            k: 'questionsMode', kw: '提问 卡片 等待 后台 阻塞 回执 答案', t: 'radio', label: '等待方式:', def: 'async',
            options: [
              { v: 'async', label: '后台提问(推荐默认: 不卡她)' },
              { v: 'blocking', label: '阻塞等待(旧行为: 她会卡住)' },
            ],
          },
        ],
      },
      {
        id: 'group', icon: '⑨', title: '群管理基础设置',
        desc: '开启后 QQ 会话里可用群管理工具; 踢人/成员列表等官方未开放能力会在下方 Tab 里提示等待公测。',
        fields: [
          { k: 'groupAdmin.enabled', kw: '群管理 踢人 禁言 成员 入群 管理员', t: 'bool', label: '开启 QQ 群管理(不勾=群管理工具不可用)', def: false },
          { k: 'groupAdmin.owners', kw: '群管理 主人 权限 openid 名单', t: 'list', label: '允许操作的主人 openid(逗号分隔,可留空=不校验)', wide: true, def: [] },
          { k: 'groupAdmin.manageGroup', kw: '群管理 默认群 group_openid 目标群', t: 'str', label: '对话内默认管理群 group_openid(web 对话时群工具用它; QQ 群会话自动用当前群)', wide: true, def: '' },
          { k: 'groupAdmin.watchJoinRequests', kw: '入群申请 事件 提醒 订阅', t: 'bool', label: '实时接收"入群申请"事件并自动提醒(勾选后需重启才生效)', def: false },
          { k: 'groupAdmin.notifyInGroup', kw: '入群申请 提醒 群内 通知', t: 'bool', label: '收到入群申请时在该群内发提醒消息', def: true },
          { t: 'custom', render: function (ctx) { return h(GroupAdminPanel, { key: 'ga-' + (ctx.ns || 'main'), ns: ctx.ns || undefined }) } },
        ],
      },
      {
        id: 'rotate', icon: '⑩', kw: '换档 会话 轮换 摘要 压缩 上下文 记忆 rotate 长期', title: '换新会话 & 多级记忆(聊久了自动换档, 不丢事)',
        desc: '默认按「真实上下文占用」换档: 占用达到阈值(任务 60% / 闲聊 75%, 已预留 8% 输出)且中途空闲≥5 分钟, 她会「换一个新会话」接着聊:'
          + '先把这段聊的写进摘要, 记进长期记忆, 新会话第一条只带摘要+相关记忆。轮数默认只是提醒/最小样本门槛, 不单独换档; 不勾总开关=关闭所有常规轮换。'
          + '摘要默认调本机 ollama 写(失败或 20 秒没动静就退回「摘句子」, 不会卡住回消息)。改完点保存即生效; 换摘要模型/地址需重启 qqbot 进程。',
        fields: [
          { k: 'sessionRotate', kw: '换档 会话 轮换 自动 新会话 rotate 开', t: 'bool', label: '开启「自动换新会话」(不勾=关闭所有常规轮换, 一直用同一个会话)', def: true },
          {
            k: 'sessionRotateMode', kw: '换档 模式 自动 强制 任务 闲聊 scenario auto task chat', t: 'radio', label: '换档模式:', def: 'auto',
            options: [
              { v: 'auto', label: '自动判场景(推荐: 任务型 600-800 轮 / 闲聊型 1000-1200 轮提示)' },
              { v: 'task', label: '强制任务型(默认 700 轮提示)' },
              { v: 'chat', label: '强制闲聊型(默认 1100 轮提示)' },
            ],
          },
          { k: 'sessionRotateStrictTurns', kw: '严格 轮数 硬上限 到线 暂缓 空闲 安全入站', t: 'bool', label: '严格轮数硬上限(勾选后到线会挂起换档请求，仍须空闲≥5分钟并在下一次安全入站边界最多换一次；不勾=到线只记诊断提醒)', def: false },
          { k: 'sessionRotateTaskTurns', kw: '任务型 轮数 700 600 800 干活 写代码', t: 'num', label: '任务型轮数(合法 600–800 整数，默认 700；仅提醒/或开启严格硬上限后到线暂缓换档)', def: 700 },
          { k: 'sessionRotateChatTurns', kw: '闲聊型 轮数 1100 1000 1200 纯聊天 能聊久点', t: 'num', label: '闲聊型轮数(合法 1000–1200 整数，默认 1100；仅提醒/或开启严格硬上限后到线暂缓换档)', def: 1100 },
          { k: 'sessionRotateTaskTokens', kw: '任务型 token 兜底 60000', t: 'num', label: '任务型 token 兜底(默认 60000；仅在没有任何可靠窗口证据时作小窗口保护，不再"超了照样换")', def: 60000 },
          { k: 'sessionRotateChatTokens', kw: '闲聊型 token 兜底 100000', t: 'num', label: '闲聊型 token 兜底(默认 100000；仅无可靠窗口证据时兜底)', def: 100000 },
          { k: 'sessionTitleAuto', kw: '会话 标题 命名 群名 昵称 窗口', t: 'bool', label: '新会话自动命名「群·<群名> 会话N」/「私聊·<昵称> 会话N」(方便侧边栏检索)', def: true },
          { k: 'sessionRotateWindow', kw: '判定 窗口 最近 条数 信号', t: 'num', label: '场景判定看最近几条消息(默认 12)', def: 12 },
          { k: 'sessionRotateTaskScore', kw: '判定 阈値 分数 保守 信号 加权', t: 'num', label: '判定任务型的分数阈值(默认 3, 调高=更不容易算任务型)', def: 3 },
          { k: 'maxTurnsPerSession', kw: '轮数 旧版 兼容 阈值 maxTurns', t: 'num', label: '旧版统一轮数(仅兼容保留，默认 60 不再作为强制上限)', def: 60 },
          { k: 'sessionRotateTokens', kw: 'token 旧版 兜底 太大 上下文', t: 'num', label: '旧版统一 token 兜底(同上, 默认 30000)', def: 30000 },
          { k: 'ctxBudgetOn', kw: '预算 压缩 摘要 上下文 太长 裁剪', t: 'bool', label: '开启「上下文预算压缩」(超预算就把更早的历史换成摘要)', def: true },
          { k: 'ctxBudgetTokens', kw: '预算 token 多少 压缩', t: 'num', label: '上下文预算是多少 tokens(默认 12000)', def: 12000 },
          { k: 'ctxKeepRecent', kw: '保留 最近 几条 原文', t: 'num', label: '压缩时保留最近几条原文(默认 12)', def: 12 },
          { k: 'ctxSummaryMaxChars', kw: '摘要 字数 上限', t: 'num', label: '压缩摘要最多多少字(默认 600)', def: 600 },
          { k: 'sessionRotateSummarize', kw: '摘要 模型 ollama 真模型 关', t: 'bool', label: '换档摘要用真模型写(不勾=退回「摘句子」)', def: true },
          {
            k: 'rotateSummaryProtocol', kw: '摘要 协议 openai 兼容 chat completions ollama 云端', t: 'radio', label: '摘要协议:', def: 'auto',
            options: [
              { v: 'auto', label: '自动按地址猜(推荐)' },
              { v: 'openai', label: 'OpenAI 兼容 /v1/chat/completions' },
              { v: 'ollama', label: 'ollama 原生 /api/generate' },
            ],
          },
          { k: 'rotateSummaryUrl', kw: '摘要 地址 端点 ollama 云端 strata vllm openai 兼容', t: 'str', label: '摘要主端点(留空=本机 ollama; 云端填 https://…/v1 就行)', wide: true, def: '' },
          { k: 'rotateSummaryModel', kw: '摘要 模型 名字 大模型 云端', t: 'str', label: '摘要模型(留空=按可用最大自动挑, 不再写死 8B)', wide: true, def: '' },
          { k: 'rotateSummaryApiKey', kw: '摘要 api key 密钥 云端 token', t: 'str', label: '摘要端点 API Key(留空=不需要; 只给后端用)', wide: true, def: '' },
          { k: 'rotateSummaryLocalUrl', kw: '本地 兜底 ollama 地址 降级', t: 'str', label: '本地兜底 ollama 地址(主端点失败时走它, 默认 11434)', wide: true, def: 'http://127.0.0.1:11434' },
          { k: 'rotateSummaryLocalModel', kw: '本地 兜底 模型 降级', t: 'str', label: '本地兜底模型(留空=按可用最大自动挑)', wide: true, def: '' },
          { k: 'rotateSummaryTimeoutMs', kw: '超时 秒 卡住 回退', t: 'num', label: '摘要超时毫秒(超时立刻回退抽取式, 默认 20000)', def: 20000 },
          { k: 'rotateSummaryKeepAlive', kw: '显存 卸载 保留 keep_alive', t: 'str', label: '摘要模型留显存多久(默认 10m, 0=跑完就卸)', def: '10m', hint: '降级顺序: 主端点(云端) → 本地 ollama 大模型 → 抽取式；每次走了哪条都会写进日志([summarize] path=…)。' },
        ],
      },
      {
        id: 'style', icon: '⑪', kw: '风格 去鱼味 去AI味 腔调 违禁词 词表 梗 梗指南 meme banned filler 说话', title: '风格层: 去鱼味 / 违禁词 / 梗指南',
        desc: '治「鱼八股味、AI 味」：① 提示词侧给反例清单；② 出站把「首先/其次/综上所述/希望对你有帮助/很高兴为你/话不多说/值得一提的是/总的来说」这类八股腔、客服腔削掉（代码块/链接/图片标记一个都不动）。'
          + '词表落在 {数据根}/.qqbot/style/（banned.json 违禁词、filler.json 八股词、memes.json 梗库），改文件即热加载，不用重启。'
          + '梗指南默认关：开了只按当前情境挑 1~2 条塞进提示词，不贴切就不塞，免得硬玩梗。',
        fields: [
          { k: 'styleLayerOn', kw: '风格层 总开关 去鱼味 去AI味 开', t: 'bool', label: '开启风格层(默认开)', def: true },
          { k: 'stylePostProcessOn', kw: '后处理 削腔 八股 客服腔 AI腔 出站', t: 'bool', label: '出站后处理: 削八股/客服/AI 腔(默认开)', def: true, hint: '只删腔调词，不按语义改写；代码块、行内代码、URL、[MEDIA:]/[STICKER:]/[rf:] 全部原样保护。全削没了会保留原文，不会吞消息。' },
          { k: 'stylePromptOn', kw: '提示词 反例 清单 注入 守则', t: 'bool', label: '提示词侧去鱼味: 给反例清单(默认开)', def: true },
          { k: 'styleKeepStreaming', kw: '流式 保留 streaming 代价', t: 'bool', label: '仍保留流式输出(默认关: 流式正文没法完整削腔)', def: false },
          { k: 'styleDataDir', kw: '词表 目录 路径 data dir', t: 'str', label: '词表目录(默认 {数据根}/.qqbot/style)', wide: true, def: '' },
          { k: 'bannedWordsExtra', kw: '违禁词 额外 补 自定义 禁用词', t: 'list', label: '额外违禁词(逗号分隔, 与 banned.json 合并)', wide: true, def: [] },
          { k: 'memesOn', kw: '梗 梗指南 meme 玩梗 开', t: 'bool', label: '开启梗指南(默认开: 只在情境贴切时塞 1~2 条，宁缺毋滥)', def: true },
          { k: 'memesMaxPerTurn', kw: '梗 条数 每轮 最多', t: 'num', label: '每轮最多注入几条梗(默认 1, 上限 3)', def: 1 },
          {
            k: 'memeRiskMax', kw: '梗 风险 慎用 阴阳 上限', t: 'radio', label: '梗的风险上限:', def: 'mid',
            options: [
              { v: 'low', label: '只用安全的(不阴阳)' },
              { v: 'mid', label: '允许轻微阴阳(推荐)' },
              { v: 'high', label: '全放(慎用)' },
            ],
          },
          { k: 'note-style', t: 'note', label: '词表格式(改完保存即热加载)', hint: 'filler.json: {"softeners":[{"p":"首先，","to":""}]}\nbanned.json: {"banned":[{"w":"人工智能","to":"","mode":"strip"}]} (mode: replace 替换 / strip 删掉 / flag 只记账)\nmemes.json: {"memes":[{"id":"pofang","meme":"破防了","origin":"直播间梗","when":["绷不住","被戳中"],"risk":"low","tags":["情绪"]}]}' },
        ],
      },
      {
        id: 'local', icon: '⑫', kw: '本地模型 本地 模型 asr ocr tts 语音 识别 合成 出图 文生图 llm 显存 localai ollama strata comfyui sd 开关',
        title: '⑫ 本地模型: ASR / OCR / TTS / LLM / 出图(默认全关)',
        desc: '把本机跑得动的东西接成她的工具(local_asr / local_ocr / local_tts / local_llm / local_image / local_status / local_models)。'
          + '最上面的「🗂 模型库」= 本机全部模型（语言/出图/生视频/音频）的唯一清单，也是「新模型该放哪」的说明书：'
          + '放进去点「重新扫描」就能在这里选到，语言模型还能一键填进 Strata/ollama 栏位。'
          + '默认全关 —— 一个都不开时这六个工具照样在, 但一调直接回「disabled」并告诉她来这儿开, 不连后端、不抢显存。'
          + '要用哪个就开总开关 + 对应分开关, 保存后重启 qqbot 才生效。'
          + '出图默认复用 draw 那套 sd_server(7861 / Counterfeit-V3), 没有就按需自动拉起; 探不到就报 image_backend_unavailable, 绝不返回假图。'
          + 'LLM 可选 auto/localai/strata 35B/网关 8090/ollama; TTS 会先 /tts/unload?kill=1, 显存不够才停 strata。',
        fields: [
          { k: 'localModels.enabled', kw: '本地模型 总开关 总闸 开 关', t: 'bool', label: '开启本地模型总开关(默认关; 关=下面五个全都不生效)', def: false, hint: '关着时 local_* 六个工具全部直接返回 disabled, 不连任何后端。' },
          { k: 'note-model-lib-top', t: 'note', label: '模型库已移到页面最上方', hint: '「🗂 模型库」现在是设置页第一张卡片（不用往下翻）：语言/出图/视频/音频一个清单，每个模型都有「启用/停用」开关，语言模型可一键填进下面的 Strata / ollama 栏位。' },
          { k: 'localModels.asr', kw: 'asr 语音转文字 听写 whisper 语音', t: 'bool', label: '语音转文字 ASR(faster-whisper, localai /asr)', def: false },
          { k: 'localModels.ocr', kw: 'ocr 图片识别 文字 截图 paddle', t: 'bool', label: '图片识别 OCR(PaddleOCR, localai /ocr)', def: false },
          { k: 'localModels.tts', kw: 'tts 语音合成 说话 发声 朗读', t: 'bool', label: '语音合成 TTS(localai /tts; 会先 kill 旧 worker 腾显存)', def: false },
          { k: 'localModels.llm', kw: 'llm 大模型 补写 扩写 翻译 本地', t: 'bool', label: '本地大模型 LLM(localai /llm → strata 35B → 网关 8090 → ollama)', def: false },
          { k: 'localModels.image', kw: 'image 出图 文生图 画图 comfyui sd webui sdserver 画', t: 'bool', label: '文生图 Image(默认 sd_server 7861 / Counterfeit-V3)', def: false, hint: '她日常画图仍走 draw 工具; 这个是她自己调本地 SD 的后门。' },
          { k: 'localModels.localaiUrl', kw: '地址 端口 8188 localai 端点', t: 'str', label: 'localai 地址(ASR/OCR/TTS/LLM 都走它, 默认 8188)', wide: true, def: 'http://127.0.0.1:8188' },
          { k: 'localModels.ollamaUrl', kw: '地址 端口 11434 ollama 兜底', t: 'str', label: 'ollama 地址(LLM 兜底, 默认 11434)', wide: true, def: 'http://127.0.0.1:11434' },
          { k: 'localModels.strataUrl', kw: '地址 端口 8080 strata v1 openai 兼容', t: 'str', label: 'Strata 地址(LLM 主力, 默认 8080/v1, 会自动补 /v1)', wide: true, def: 'http://127.0.0.1:8080/v1' },
          { k: 'localModels.strataModel', kw: '模型 名字 35b qwen3 常驻 显存', t: 'str', label: 'Strata 模型名(调它时强制关思考)', wide: true, def: 'qwen3.6-35b-a3b-ud-q4_k_xl' },
          { k: 'localModels.gatewayUrl', kw: '网关 8090 gateway 地址 openai 聚合', t: 'str', label: '网关地址(默认 8090/v1, 会自动补 /v1)', wide: true, def: 'http://127.0.0.1:8090/v1' },
          { k: 'localModels.gatewayKey', kw: '网关 key 密钥 鉴权', t: 'str', label: '网关 key(Bearer)', wide: true, def: '' },
          { k: 'localModels.gatewayModel', kw: '网关 模型 名字 local-auto', t: 'str', label: '网关模型名(留空=local-auto)', wide: true, def: '' },
          {
            k: 'localModels.llmBackend', kw: '后端 顺序 auto localai strata gateway 网关 ollama', t: 'radio', label: 'LLM 默认后端:', def: 'auto',
            options: [
              { v: 'auto', label: '自动依次试(推荐: localai→strata→网关→ollama)' },
              { v: 'localai', label: '只走 localai /llm' },
              { v: 'strata', label: '只走 Strata 35B(自动关思考)' },
              { v: 'gateway', label: '只走网关 8090(带 key)' },
              { v: 'ollama', label: '只走 ollama(需填模型名)' },
            ],
          },
          { k: 'localModels.llmModel', kw: '模型 名字 ollama 必填', t: 'str', label: 'LLM 模型名(走 ollama 时必填)', wide: true, def: '' },
          { k: 'localModels.llmTimeoutMs', kw: '超时 llm 120 冷启 35b', t: 'num', label: 'LLM 超时毫秒(默认 120000, 35B 冷启可能 60s+)', def: 120000 },
          {
            k: 'localModels.imageBackend', kw: '出图后端 toolkit ai-toolkit sdserver auto sdwebui comfyui', t: 'radio', label: '出图后端:', def: 'auto',
            options: [
              { v: 'toolkit', label: 'ai-toolkit 工具箱(FLUX Q8 画质档, 推荐)' },
              { v: 'auto', label: '工具箱 → sd_server 7861 → 旧端口(逐级退化)' },
              { v: 'sdserver', label: '只用 sd_server 7861(SD1.5, 快但画质一般)' },
              { v: 'sdwebui', label: '只用 SD WebUI /sdapi' },
              { v: 'comfyui', label: '只用 ComfyUI /prompt(扫 imagePorts)' },
            ],
          },
          { k: 'localModels.toolkitPython', kw: 'python 解释器 ai-toolkit torch', t: 'str', label: 'ai-toolkit 的 python（留空=自动探测）', wide: true, def: '' },
          { k: 'localModels.toolkitScript', kw: '脚本 ai-toolkit.py 路径 工具箱', t: 'str', label: 'ai-toolkit 脚本路径（留空=仓库内 scripts/ai-toolkit.py）', wide: true, def: '' },
          {
            k: 'localModels.toolkitImageModel', kw: '画质档 schnell dev dev8 krea qwen flux qwen-image', t: 'radio', label: '默认画质档:', def: 'krea',
            options: [
              { v: 'qwen', label: 'qwen=Qwen-Image-2512(20B DiT, 中文/画内文字/审美最强, 20步, ~12G)' },
              { v: 'krea', label: 'krea Q8(28 步, FLUX 写实/电影感, 实测稳)' },
              { v: 'dev8', label: 'dev Q8(24 步, 稳, 细节略平)' },
              { v: 'dev', label: 'dev Q4(20 步, 省显存)' },
              { v: 'schnell', label: 'schnell(4 步, 最快, 约 1 分钟)' },
            ],
          },
          { k: 'localModels.toolkitTimeoutMs', kw: '超时 工具箱 出图', t: 'num', label: '工具箱出图超时毫秒(默认 900000)', def: 900000 },
          { k: 'localModels.sdServerUrl', kw: 'sd_server 7861 出图 地址 draw', t: 'str', label: 'sd_server 地址(默认 7861)', wide: true, def: 'http://127.0.0.1:7861' },
          { k: 'localModels.sdPython', kw: 'python 解释器 venv draw', t: 'str', label: 'sd_server 的 python(.venv-draw，留空=自动)', wide: true, def: '' },
          { k: 'localModels.sdScript', kw: '脚本 sd_server.py 路径', t: 'str', label: 'sd_server 脚本路径（留空=仓库内 qqbot-mod/scripts）', wide: true, def: '' },
          { k: 'localModels.sdModel', kw: '模型 权重 counterfeit safetensors 路径', t: 'str', label: 'SD 权重路径(safetensors 或 diffusers 目录)', wide: true, def: '' },
          { k: 'localModels.sdWidth', kw: '宽 尺寸 768 出图', t: 'num', label: '出图默认宽(≥512, 默认 768)', def: 768 },
          { k: 'localModels.sdHeight', kw: '高 尺寸 768 出图', t: 'num', label: '出图默认高(≥512, 默认 768)', def: 768 },
          { k: 'localModels.sdSteps', kw: '步数 steps 24', t: 'num', label: '出图默认步数(默认 24)', def: 24 },
          { k: 'localModels.sdBootWaitMs', kw: '等 sd_server 就绪 超时 加载', t: 'num', label: '等 sd_server 就绪上限毫秒(默认 180000)', def: 180000 },
          { k: 'localModels.computeUrl', kw: '算力面板 8199 停 strata 腾显存', t: 'str', label: '算力面板地址(默认 8199, 用来停 strata)', wide: true, def: 'http://127.0.0.1:8199' },
          { k: 'localModels.imageNeedVramMb', kw: '显存 出图 需要 7000', t: 'num', label: '出图前空闲显存门槛 MB(默认 7000, 不够先停 strata)', def: 7000 },
          { k: 'localModels.ttsNeedVramMb', kw: '显存 tts 需要 7000', t: 'num', label: 'TTS 前空闲显存门槛 MB(默认 7000, 不够先停 strata)', def: 7000 },
          { k: 'localModels.ttsIdleUnload', kw: 'tts 用完卸载 显存 还回去', t: 'bool', label: 'TTS 合成完立即卸载 worker(默认关; 开=每次多等加载)', def: false },
          { k: 'localModels.imagePorts', kw: '端口 出图 8188 8189 7860 探测', t: 'str', label: '旧出图端口(逗号分隔, auto 兜底用)', wide: true, def: '8188,8189,7860' },
          { k: 'localModels.comfyCheckpoint', kw: 'comfyui checkpoint 模型 safetensors', t: 'str', label: 'ComfyUI checkpoint 文件名', wide: true, def: 'v1-5-pruned-emaonly.safetensors' },
          { k: 'localModels.timeoutMs', kw: '超时 秒 60 普通', t: 'num', label: '普通能力超时毫秒(默认 60000)', def: 60000 },
          { k: 'localModels.heavyTimeoutMs', kw: '超时 秒 300 出图 重 tts', t: 'num', label: '出图/TTS/重任务超时毫秒(默认 300000)', def: 300000 },
          { k: 'localModels.vramGuardNote', kw: '显存 20.5g 35b 抢卡 守卫 提示', t: 'str', label: '显存守卫提示语(local_status 会原样回给她)', wide: true, def: '显存守卫：Strata 35B 常驻约占 20.5G；TTS 约 5.2G、SD 约 3-6G，冲突时先 /tts/unload?kill=1 或停 strata，别和 35B 抢卡' },
          { k: 'note-local', t: 'note', label: '改完要重启', hint: '开关和端点改动保存后需要重启 qqbot(DSH 重载插件)才生效; 只改提示语(vramGuardNote)不用。\nTTS 会先 POST /tts/unload?kill=1 再合成, 显存不够时经 8199 停 strata(不自动重启); 样例见 F:\\qqbot\\out\\_samples\\。' },
        ],
      },
      {
        id: 'features', icon: '⑬', kw: '功能开关 模块开关 模块中心 总闸 开 关 停用 关闭 画图 语音 记忆 直播 b站 主动 分享 本地代答 搭话 陪玩 陪伴 手机打开 远程打开 潮汐 桌宠 创作台 面试官 modules',
        title: '⑬ 模块中心: 每个模块一个总闸（立刻生效）',
        desc: '模块清单在 config/modules.json（前后端唯一来源）：这一页、浮窗标签、host 的 /modules 路由都读它，加功能只改注册表。'
          + '关掉某个模块 ⇒ 它整块不工作，浮窗里对应的标签**一起消失**（不是置灰），不在后台偷偷占显存/发东西。'
          + '开启状态写在各自扩展的 enabled 字段（draw/voice/memory/live/bili-ops/alive/share/local-llm），'
          + '没有扩展配置文件的模块（视频创作台 / 桌宠 / 小游戏 / 面试官）记在 {数据根}/.qqbot/modules.state.json。'
          + '改完**立刻生效**，不用重启；「恢复默认」按注册表里的默认值一键回到出厂状态。'
          + '本地模型的细分闸门在 ⑫ 的第一行。',
        fields: [
          // ★ U1-STORE 2026-12-20：以前这里是 h(FeatureSwitches, null)，把 ctx 整个丢了。
          //   结果：设置页在 B 账号下改开关，请求不带 ns → 落到默认账号，两边的开关互相踩。
          { k: 'custom-feature-switches', t: 'custom', label: '模块总闸', render: function (ctx) { return h(FeatureSwitches, { ns: (ctx && ctx.ns) || '' }) } },
        ],
      },
      {
        id: 'inject', icon: '⑭', kw: '注入 上下文 记忆 性格 印象 世界书 违禁词 屏蔽词 禁用词 缓存 清理 token inject banned persona',
        title: '⑭ 上下文注入 / 违禁词 / 缓存清理',
        desc: '这一页决定「每轮到底往她脑子里塞什么」：'
          + '长期记忆、印象熟识度、世界书、旧识画像、说话习惯、心情、约定、反重复、表情包提醒、情绪回响、信条 —— 每类一个勾，不勾就永远不注入。'
          + '默认策略：新会话第一条把勾选的块整套注入一次，之后只发变化（增量），性格/印象默认一个会话只强调一次，避免每轮重复烧 token。'
          + '下方还能加「她绝不会说出口的违禁词」（立即热加载），以及清理截图/OCR/转码这类过期过程文件（模型权重、记忆库、聊天台账不动）。',
        fields: [
          { k: 'custom-inject', t: 'custom', label: '注入与清理', render: function (ctx) { return h(ContextInjectPanel, { key: 'ci-' + (ctx.ns || 'main'), ns: ctx.ns || undefined }) } },
        ],
      },
      {
        id: 'catchup', icon: '⑰', kw: '待核对投递 补答 积压 断线 送达 回执 重试 核对',
        title: '⑰ 待核对投递（运营者）',
        desc: '断线补答与结果未知批次的脱敏核对入口；确认、取消、明确重试按批次版本校验，不把入队当成送达。',
        fields: [
          { k: 'custom-catchup', t: 'custom', label: '待核对投递', render: function (ctx) { return h(CatchupReviewPanel, { key: 'cu-' + (ctx.ns || 'main'), ns: ctx.ns || undefined }) } },
        ],
      },
      {
        id: 'relreview', icon: '⑯', kw: '身份关系审查 关系 称呼 误判 漏判 预览 REL01 REL02 REL03 REL04',
        title: '⑯ 身份关系审查（预览与误判反馈）',
        desc: '内容审查与身份审查分开：只改写模型擅加的关系断言、撮合、代人表态与行为指派，保留称呼与事实描述。',
        fields: [
          { k: 'custom-relreview', t: 'custom', label: '关系审查预览', render: function (ctx) { return h(RelationshipPreviewPanel, { key: 'rr-' + (ctx.ns || 'main'), ns: ctx.ns || undefined }) } },
        ],
      },
      {
        id: 'delegation', icon: '⑮', kw: '委托管理 预授权 运营者 授权 特别关心 身份 权限 委托 批准',
        title: '⑮ 委托管理（运营者预授权）',
        desc: '手工特别关心名单与委托名单分栏展示；网页不认定主人、不提供批准按钮，只形成待批准申请并展示最近脱敏审计。',
        fields: [
          { k: 'custom-delegation', t: 'custom', label: '委托管理', render: function (ctx) { return h(OperatorGrantsPanel, { key: 'og-' + (ctx.ns || 'main'), ns: ctx.ns || undefined }) } },
        ],
      },
      {
        id: 'guard', icon: '⑱', kw: '并发 保护 卡死 自愈 重启 低配 2核2g 过载 内存 崩溃 看门狗 限制 波动',
        title: '⑱ 低配服务器保护（默认开启）',
        desc: '2 核 2 GB 这类小服务器上，多条消息同时进来时限制同时运行的模型回合数（按 CPU/物理内存自动定档：2核2GB/2核4GB 为 1 个，4核8GB 为 2 个，8核16GB 为 4 个，16核32GB 为 6 个）。'
          + '压力升高时先暂停派发，持续异常再取消回合。独立 Node 服务可由外部守护重启，桌面端只做软救援。'
          + '两项默认开启，保存后生效。多个账号共用进程时，只要有一个账号开启，进程保护就会保留。',
        fields: [
          { k: 'turnConcurrency', kw: '并发数 模型 低配', t: 'num', label: '模型并发数（0 自动，1–16 手动）', def: 0,
            hint: '2 核 2 GB 建议自动或 1。开启保护的账号共用最小手动值，环境变量优先。维护者也可在聊天中说“把并发数改成 1”。' },
          { k: 'resourceGuard', kw: '并发 限制 保护 低配 2核2g 过载 卡死 波动', t: 'bool', label: '开启并发保护（默认开；取消勾选=不限制同时处理的模型回合）', def: true,
            hint: '开启后多机器人、群聊、私聊、定时任务和补答共享进程级并发上限；等待期间继续合并消息。' },
          { k: 'selfHeal', kw: '自愈 自重启 卡死 内存 看门狗 重启 救活', t: 'bool', label: '开启卡死自愈（默认开）', def: true,
            hint: '关闭后不再自动取消回合、不再自重启，也不再启动进程外守护进程。' },
          { k: 'custom-guard', t: 'custom', label: '运行状态', render: function (ctx) { return h(ResourceGuardPanel, { key: 'rg-' + (ctx.ns || 'main'), ns: ctx.ns || undefined }) } },
        ],
      },
    ]

    // 分区导航的短名(完整标题太长)
    var GSHORT = { prompt: '① 守则', rate: '② 回复节奏', sticker: '③ 表情包', rules: '④ 小提醒', diag: '⑤ 诊断日志', approval: '⑦ 审批', ask: '⑧ 提问卡片', group: '⑨ 群管理', rotate: '⑩ 换档记忆', style: '⑪ 风格与梗', local: '⑫ 本地模型', features: '⑬ 模块中心', inject: '⑭ 注入/清理', delegation: '⑮ 委托管理', relreview: '⑯ 关系审查', catchup: '⑰ 待核对投递', guard: '⑱ 低配保护' }

    // ── 搜索（2026-10-10 主人定）：上栏=精确(字面)，下栏=模糊/语义 ───────────────
    // 语义侧**程序算**、零依赖、离线即时：字符 bigram ＋ IDF 加权余弦；
    // 文档 = label×2 + kw×2 + hint + 键名（kw 是每个字段手挂的关键词，见 FGROUPS）。
    // 不调模型、不联网 —— 32 个字段的规模，这套查表+加权已经完全够用。
    function sqBigrams(t) {
      var s = String(t || '').toLowerCase().replace(/[\s\-_./:()（）,，。、"'“”「」【】\[\]?？!！@#*;；]+/g, '')
      var out = {}, i
      for (i = 0; i < s.length - 1; i++) { var g = s.slice(i, i + 2); out[g] = (out[g] || 0) + 1 }
      if (s.length === 1) out[s] = 1
      return out
    }
    var SQ_DOCS = []
    var SQ_IDF = {}
    function sqVec(t) { var g = sqBigrams(t), o = {}, k; for (k in g) o[k] = g[k] * (SQ_IDF[k] || 1); return o }
    function sqCos(a, b) {
      var dot = 0, na = 0, nb = 0, k
      for (k in a) { na += a[k] * a[k]; if (b[k]) dot += a[k] * b[k] }
      for (k in b) nb += b[k] * b[k]
      return (!na || !nb) ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb))
    }
    ;(function buildSearchIndex() {
      FGROUPS.forEach(function (g) {
        (g.fields || []).forEach(function (fd) {
          if (!fd.k || fd.t === 'note' || fd.t === 'custom') return
          SQ_DOCS.push({ k: fd.k, doc: [fd.label || '', fd.label || '', fd.kw || '', fd.kw || '', fd.hint || '', String(fd.k).replace(/[.\-_]/g, ' ')].join(' ') })
        })
      })
      var df = {}, i, b
      for (i = 0; i < SQ_DOCS.length; i++) {
        var seen = {}, g2 = sqBigrams(SQ_DOCS[i].doc)
        for (b in g2) seen[b] = 1
        for (b in seen) df[b] = (df[b] || 0) + 1
      }
      var N = SQ_DOCS.length || 1
      for (b in df) SQ_IDF[b] = Math.log(1 + N / (1 + df[b])) + 0.2
      SQ_DOCS.forEach(function (d) { d.vec = sqVec(d.doc) })
    })()
    /** 查询 → { 字段key: 相似度 }（0~1） */
    function sqScores(query) {
      var out = {}, i, qv = sqVec(query)
      for (i = 0; i < SQ_DOCS.length; i++) out[SQ_DOCS[i].k] = sqCos(qv, SQ_DOCS[i].vec)
      return out
    }

    // ── 渲染：一个字段 → 控件（t 决定形态；外观沿用旧版的行/输入框样式）──
    function renderControl(f, val, ctx) {
      var onNum = function (e) { ctx.set(f.k, Number(e.target.value) * (f.sec || 1)) }
      if (f.t === 'bool') {
        return h('input', {
          className: 'qqs-inp', type: 'checkbox', style: inputStyle, checked: !!val,
          onChange: function (e) { ctx.set(f.k, e.target.checked) },
        })
      }
      if (f.t === 'num') {
        return h('input', {
          className: 'qqs-inp', type: 'number', style: inputStyle,
          value: nv(val) / (f.sec || 1), onChange: onNum,
        })
      }
      if (f.t === 'str') {
        return h('input', {
          className: 'qqs-inp', style: f.wide ? wideStyle : inputStyle, value: sv(val),
          onChange: function (e) { ctx.set(f.k, e.target.value) },
        })
      }
      if (f.t === 'area') {
        return h('textarea', {
          className: 'qqs-area', style: { ...fullStyle, minHeight: (f.rows || 3) * 20 },
          value: sv(val), onChange: function (e) { ctx.set(f.k, e.target.value) },
        })
      }
      if (f.t === 'list') {
        // ⚠️ 非受控：受控写法下"输入逗号"会被 join 重建掉（同 RuleEditor 2026-09-14 的坑）
        return h('input', {
          className: 'qqs-inp', style: f.wide ? wideStyle : inputStyle,
          defaultValue: (Array.isArray(val) ? val : []).join(','),
          onChange: function (e) {
            ctx.set(f.k, e.target.value.split(/[,，]/).map(trimS).filter(Boolean))
          },
        })
      }
      if (f.t === 'radio') {
        return h('span', { style: { display: 'inline-flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' } },
          (f.options || []).map(function (o) {
            return h('label', { key: o.v, style: { display: 'inline-flex', gap: 5, alignItems: 'center', fontSize: 12, color: T.text2, cursor: 'pointer' } },
              h('input', { type: 'radio', name: 'qqs-f-' + f.k, checked: String(val) === o.v, onChange: function () { ctx.set(f.k, o.v) } }),
              o.label)
          }))
      }
      if (f.t === 'custom') return f.render ? f.render(ctx) : null
      return null
    }

    /** 长说明默认折叠成一行，点开看全文（短说明直接显示） */
    function HintBlock(props) {
      var txt = String(props.text || '')
      var [open, setOpen] = useState(false)
      if (!txt) return null
      if (txt.length <= 110) {
        return h('div', { style: { fontSize: 12, color: T.text3, margin: '2px 0 4px', lineHeight: 1.7, whiteSpace: 'pre-wrap' } }, txt)
      }
      return h('div', { style: { margin: '2px 0 4px' } },
        h('span', {
          onClick: function () { setOpen(!open) },
          style: { fontSize: 12, color: T.primary, cursor: 'pointer', userSelect: 'none' },
        }, open ? '▾ 收起说明' : 'ⓘ 说明(点开)'),
        open ? h('div', { style: { fontSize: 12, color: T.text3, marginTop: 3, lineHeight: 1.75, whiteSpace: 'pre-wrap' } }, txt) : null)
    }

    /** 分组介绍（长的收成一行 + 展开） */
    function GroupDesc(props) {
      var txt = String(props.text || '')
      var [open, setOpen] = useState(false)
      if (!txt) return null
      var st = { fontSize: 12, color: T.text3, lineHeight: 1.75, background: T.cardHi, border: '1px solid ' + T.borderLight, borderRadius: T.radius, padding: '6px 10px', margin: '0 0 8px' }
      if (txt.length <= 120) return h('div', { style: st }, txt)
      return h('div', { style: st },
        open ? txt : (txt.slice(0, 108) + '…'),
        h('span', {
          onClick: function () { setOpen(!open) },
          style: { color: T.primary, cursor: 'pointer', marginLeft: 6, whiteSpace: 'nowrap' },
        }, open ? '收起' : '展开'))
    }

    function FieldRow(props) {
      var f = props.f, ctx = props.ctx, val = fieldVal(ctx.cfg, f)
      var ctrl = renderControl(f, val, ctx)
      var badge = props.sem ? h('span', { style: { fontSize: 11, color: T.primary, background: T.primaryBg, borderRadius: 999, padding: '0 6px', marginLeft: 6, whiteSpace: 'nowrap' } }, Math.round(props.sem * 100) + '% 匹配') : null
      var lstyle = { fontSize: 13, color: T.text, lineHeight: 1.65 }
      var body
      if (f.t === 'note') return h('div', { style: { fontSize: 12, color: T.text2, margin: '12px 0 2px', lineHeight: 1.7, fontWeight: 600 } }, f.label)
      if (f.t === 'custom') body = h('div', { style: { margin: '8px 0' } }, ctrl)
      else if (f.t === 'bool') {
        body = h('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8, margin: '6px 0', cursor: 'pointer' } },
          h('span', { style: { paddingTop: 2, flexShrink: 0 } }, ctrl),
          h('span', { style: lstyle }, f.label, badge))
      } else if (f.t === 'num') {
        body = h('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8, margin: '6px 0' } },
          h('span', { style: Object.assign({}, lstyle, { flex: 1 }) }, f.label, badge),
          ctrl)
      } else if (f.t === 'str' || f.t === 'list') {
        body = h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '6px 0' } },
          h('span', { style: Object.assign({}, lstyle, { flex: 1 }) }, f.label, badge),
          ctrl)
      } else {
        body = h('div', { style: { margin: '8px 0' } },
          f.label ? h('div', { style: lstyle }, f.label, badge) : null,
          h('div', { style: { marginTop: 5 } }, ctrl))
      }
      return h('div', null, body, h(HintBlock, { text: f.hint }))
    }

    // ── 模型库（2026-11-27）：本机全部模型的唯一清单 ──────────────────────────
    // 数据来自 host 的 /api/qqbot-settings/models/registry（背后是 scripts/model-registry.py），
    // 语言/出图/生视频/音频/OCR 一个入口，顺带把"新模型该放哪"直接写在面板上。
    // 只有**真能生效**的项才给「填入」按钮（语言→strataModel/llmModel，出图→四档画质键），
    // 其他只给路径，避免出现"点了也没用"的假按钮。
    var IMAGE_TIER_OF = {
      'qwen-image-2512-Q4_K_M': 'qwen',
      'qwen-image-2512-Q5_K_M': 'qwen',
      'qwen-image-2512-Q6_K': 'qwen',
      'flux1-krea-dev-Q8_0': 'krea',
      'flux1-dev-Q8_0': 'dev8',
      'flux1-dev-Q4_K_S': 'dev',
      'flux1-schnell-Q6_K': 'schnell',
    }
    var KIND_LABEL = { llm: '🧠 语言模型', image: '🎨 出图', video: '🎬 生视频', audio: '🎤 音频/语音', ocr: '🔎 OCR' }
    function ModelLibrary(props) {
      var ctx = props.ctx
      var [d, setD] = useState(null)
      var [err, setErr] = useState('')
      var [busy, setBusy] = useState(false)
      var [tip, setTip] = useState('')
      function load(refresh) {
        setBusy(true)
        fetch('/api/qqbot-settings/models/registry' + (refresh ? '?refresh=1' : ''), { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (j) {
            if (j && j.ok) { setD(j); setErr('') } else { setErr((j && (j.error || j.hint)) || '读取失败') }
          })
          .catch(function (e) { setErr(String((e && e.message) || e)) })
          .then(function () { setBusy(false) })
      }
      useEffect(function () { load(false) }, [])
      function fill(k, v) {
        ctx.set(k, v)
        setTip('已填入 ' + k + ' = ' + v + '（记得点下面的保存）')
      }
      function toggle(r) {
        var next = !r.enabled
        setBusy(true)
        fetch('/api/qqbot-settings/models/enable', {
          method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ id: r.id, enabled: next }),
        }).then(function (x) { return x.json().catch(function () { return null }) }).then(function (j) {
          if (!j || !j.ok) { setErr((j && (j.error || j.hint)) || '切换失败'); return }
          setD(function (prev) {
            if (!prev) return prev
            var ms = (prev.models || []).map(function (m) { return m.id === r.id ? Object.assign({}, m, { enabled: next }) : m })
            return Object.assign({}, prev, { models: ms })
          })
          setTip((next ? '已启用 ' : '已停用 ') + (r.display || r.id) + '（dsh / qqbot / 工具箱共用这张表）')
        }).catch(function (e) { setErr(String((e && e.message) || e)) }).then(function () { setBusy(false) })
      }
      function enableAll() {
        setBusy(true)
        fetch('/api/qqbot-settings/models/enable', {
          method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ all: true }),
        }).then(function (x) { return x.json() }).then(function (j) {
          if (j && j.ok) load(false); else setErr((j && j.error) || '操作失败')
        }).catch(function (e) { setErr(String((e && e.message) || e)) }).then(function () { setBusy(false) })
      }
      var btn = { fontSize: 11, padding: '1px 8px', marginLeft: 6, cursor: 'pointer' }
      var head = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '4px 0 8px' } },
        h('b', { style: { fontSize: 13 } }, '🗂 模型库（本机全部模型）'),
        h('span', { style: { fontSize: 12, color: T.text3 } },
          d ? ('共 ' + (d.models || []).length + ' 个 · 启用 ' + ((d.enabled_counts && d.enabled_counts.on) || 0) + ' · 合计 ' + d.total_gb + 'GB · ' + (d.source === 'scan' ? '刚扫的' : '缓存'))
            : (busy ? '读取中…' : '')),
        h('button', { style: btn, className: 'qqs-btn', onClick: function () { load(true) }, disabled: busy }, busy ? '扫描中…' : '🔄 重新扫描'),
        h('button', { style: btn, className: 'qqs-btn', onClick: enableAll, disabled: busy }, '✅ 全部启用'),
        tip ? h('span', { style: { fontSize: 11, color: T.success } }, tip) : null)
      if (err) {
        return h('div', null, head, h('div', { style: { fontSize: 12, color: T.danger, lineHeight: 1.7 } },
          '读不到模型注册表：' + err,
          h('div', { style: { color: T.text3, marginTop: 4 } }, '在仓库根跑一次：python scripts/model-registry.py --write，然后点「重新扫描」')))
      }
      if (!d) return h('div', null, head, h('div', { style: { fontSize: 12, color: T.text3 } }, '读取中…'))
      var byKind = {}
      ;(d.models || []).forEach(function (m) { (byKind[m.kind] = byKind[m.kind] || []).push(m) })
      var order = ['llm', 'image', 'video', 'audio', 'ocr'].filter(function (k) { return byKind[k] })
      var sections = order.map(function (k) {
        var rows = byKind[k]
        return h('div', { key: k, style: { margin: '10px 0 0' } },
          h('div', { style: { fontSize: 12, fontWeight: 600, color: T.text2, margin: '6px 0 4px' } }, (KIND_LABEL[k] || k) + '（' + rows.length + '）'),
          h(DataTable, {
            rows: rows,
            cols: [
              {
                key: 'display', title: '模型（真名）', render: function (v, r) {
                  var name = v || r.id
                  return h('div', { title: r.path },
                    h('div', { style: { fontWeight: 600, color: r.enabled === false ? T.text3 : T.text, textDecoration: r.enabled === false ? 'line-through' : 'none' } }, name),
                    h('div', { style: { fontSize: 10, color: T.text3 } }, r.id + (r.parts > 1 ? ' · ' + r.parts + ' 片' : '') + (r.enabled === false ? ' · 已停用' : '')))
                },
              },
              { key: 'role', title: '用途', width: 96, render: function (v) { return h('span', { style: { fontSize: 11, color: T.text2 } }, v || '') } },
              { key: 'backend', title: '后端', width: 66 },
              { key: 'size_gb', title: 'GB', width: 52 },
              { key: 'quant', title: '量化', width: 58 },
              {
                key: '_act', title: '操作', width: 186, render: function (v, r) {
                  var out = []
                  out.push(h('button', { key: 'tg', className: 'qqs-btn', style: btn, onClick: function () { toggle(r) } }, r.enabled === false ? '启用' : '停用'))
                  if (k === 'llm' && r.backend === 'strata') {
                    out.push(h('button', { key: 'st', className: 'qqs-btn', style: btn, onClick: function () { fill('localModels.strataModel', r.id) }, title: '填进「Strata 模型名」，保存后用它当本地大模型' }, '设为 Strata'))
                  }
                  if (k === 'llm' && r.backend === 'ollama') {
                    out.push(h('button', { key: 'ol', className: 'qqs-btn', style: btn, onClick: function () { fill('localModels.llmModel', r.id) } }, '设为 ollama'))
                  }
                  if (k === 'image' && IMAGE_TIER_OF[r.id]) {
                    out.push(h('button', { key: 'im', className: 'qqs-btn', style: btn, onClick: function () { fill('localModels.toolkitImageModel', IMAGE_TIER_OF[r.id]) } }, '设为 ' + IMAGE_TIER_OF[r.id]))
                  }
                  return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 2 } }, out)
                },
              },
            ],
          }))
      })
      var guide = d.placement || {}
      var guideBox = h('div', { style: { marginTop: 12, padding: '8px 10px', background: T.cardHi, border: '1px solid ' + T.borderLight, borderRadius: T.radius } },
        h('div', { style: { fontSize: 12, fontWeight: 600, color: T.text2, marginBottom: 4 } }, '新模型放哪（放进去重新扫描就能选到）'),
        Object.keys(guide).map(function (k2) {
          return h('div', { key: k2, style: { fontSize: 11, color: T.text3, lineHeight: 1.75 } },
            h('span', { style: { color: T.primary, fontFamily: 'monospace' } }, '.models/' + k2), ' — ' + guide[k2])
        }),
        h('div', { style: { fontSize: 11, color: T.text3, marginTop: 6, lineHeight: 1.75 } },
          '⚠️ 出图/生视频模型必须落在上面列出的子目录名里（unet / checkpoints / clip / text_encoders / vae / loras），'
          + 'ComfyUI 的 extra_model_paths.yaml 只认这些名字；语言模型只要 GGUF 放 llm/gguf 就会被扫到，'
          + 'ollama 的模型由 OLLAMA_MODELS 环境变量指到仓库的 .models/llm/ollama 统一管。'),
        h('div', { style: { fontSize: 11, color: T.text3, marginTop: 6, lineHeight: 1.75 } },
          '🔌 外部客户端（DSH / LM Studio / 任意 OpenAI 兼容）接本地模型：把 Base URL 填 ',
          h('span', { style: { fontFamily: 'monospace', color: T.primary } }, 'http://127.0.0.1:8090/v1'),
          '、API Key 留空即可（2026-11-29 起不再写死：自动读本机 services/gateway/clients.json，'
          + '或在下面「网关 key」里手填；也能用环境变量 QQBOT_GATEWAY_KEY），模型名用 ',
          h('span', { style: { fontFamily: 'monospace', color: T.primary } }, 'companion'),
          '（35B 陪伴）/ ',
          h('span', { style: { fontFamily: 'monospace', color: T.primary } }, 'coder'),
          '（Qwen3.8-Flash-Next）/' + 'local-auto（自动挑）。网关 8090 起来后三条都在。'))
      return h('div', null, head, sections, guideBox)
    }

    // ── 模型中心（2026-11-29）────────────────────────────────────────────────
    // 主人最痛的一条："我下了一堆模型，面板里只能选 8b / 0.5b，一个都选不了。"
    // 根因是三个下拉各读各的数据源，而且只读 ollama 的 /api/tags。现在：
    //   · 选项来自 host 的 /models/choices（注册表 → "真能生效的选项"，含 strata 35B）
    //   · 选择写回 host 的 /models/pick（host 决定落 local-llm-config.json 还是 draw-config.json）
    //   · 语音复用 tts-engines（方案 + 音色 + 试听），和浮窗同一套接口
    // 这里不做任何"猜 provider/端口"的事，全部由 host 返回的 apply/note 决定。
    var MC_SEL = { flex: 1, minWidth: 220, padding: '4px 8px', fontSize: T.fsSm, border: '1px solid ' + T.border, borderRadius: T.radius, background: T.card, color: T.text }
    function ModelCenter() {
      var [d, setD] = useState(null)
      var [tts, setTts] = useState(null)
      var [err, setErr] = useState('')
      var [busy, setBusy] = useState('')
      var [tip, setTip] = useState('')
      var [aud, setAud] = useState('')
      var [audErr, setAudErr] = useState('')
      var [sel, setSel] = useState({ llm: '', image: '', engine: '', voice: '' })
      var [style, setStyle] = useState(null)   // 画风后缀（风格统一）：null=还没读出来
      var [showAll, setShowAll] = useState(false) // 是否显示「不可用」模型（默认关，见 groupedSelect）

      function load() {
        setBusy('load')
        Promise.all([
          fetch('/api/qqbot-settings/models/choices', { credentials: 'same-origin' }).then(function (r) { return r.json() }),
          fetch('/api/qqbot-settings/tts-engines', { credentials: 'same-origin' }).then(function (r) { return r.json() }).catch(function () { return null }),
        ]).then(function (arr) {
          var c = arr[0], t = arr[1]
          if (c && c.ok) {
            setD(c); setErr('')
            setSel(function (s) { return Object.assign({}, s, { llm: s.llm || (c.llm && c.llm.current) || '', image: s.image || (c.image && c.image.current) || '' }) })
            setStyle(function (s) { return s === null ? String((c.image && c.image.style && c.image.style.suffix) || '') : s })
          } else setErr((c && (c.error || c.hint)) || '读取失败')
          if (t && t.ok) {
            setTts(t)
            var curE = (t.current && t.current.engine) || 'gsv'
            setSel(function (s) { return Object.assign({}, s, { engine: s.engine || curE, voice: s.voice || (t.current && t.current.voice) || '' }) })
          }
        }).catch(function (e) { setErr(String((e && e.message) || e)) }).then(function () { setBusy('') })
      }
      useEffect(function () { load() }, [])

      function pickModel(kind) {
        var id = sel[kind]
        if (!id) { setTip('先在下拉里选一个'); return }
        setBusy(kind); setTip(''); setErr('')
        fetch('/api/qqbot-settings/models/pick', {
          method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ kind: kind, id: id }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (j) {
          if (!j || !j.ok) { setErr((j && j.error) || '切换失败'); return }
          setTip('✓ ' + (j.note || '已切换') + '（' + JSON.stringify(j.applied || {}) + '）')
          load()
        }).catch(function (e) { setErr(String((e && e.message) || e)) }).then(function () { setBusy('') })
      }
      function saveVoice() {
        var eng = sel.engine || ''
        if (!eng) { setTip('先选语音方案'); return }
        setBusy('voice'); setTip(''); setErr('')
        fetch('/api/qqbot-settings/tts-engines', {
          method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ engine: eng, voice: sel.voice || '' }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (j) {
          if (!j || !j.ok) { setErr((j && j.error) || '保存失败'); return }
          setTip('✓ 语音已切到 ' + eng + (sel.voice ? ' / ' + sel.voice : '') + (j.note ? '（' + j.note + '）' : '') + ' · 下一条生效')
          load()
        }).catch(function (e) { setErr(String((e && e.message) || e)) }).then(function () { setBusy('') })
      }
      function saveStyle() {
        setBusy('style'); setTip(''); setErr('')
        fetch('/api/qqbot-settings/models/pick', {
          method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ kind: 'image', id: 'style', styleSuffix: String(style || '') }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (j) {
          if (!j || !j.ok) { setErr((j && j.error) || '保存失败'); return }
          setTip('✓ ' + (j.note || '画风已更新'))
        }).catch(function (e) { setErr(String((e && e.message) || e)) }).then(function () { setBusy('') })
      }
      function audition() {
        var v = sel.voice
        if (!v) { setTip('先选音色'); return }
        if (sel.engine === 'edge') { setAudErr('edge 是云端音色，服务器上没有本地样本可试听；切到本地方案（gsv/index/…）才能试听'); return }
        setBusy('aud'); setAud(''); setAudErr('')
        fetch('/api/qqbot-settings/tts-preview', {
          method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ voice: v, engine: sel.engine || '' }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (j) {
          if (j && j.ok && j.url) { setAud(j.url); setTip('▶ 正在播放 ' + v + (j.cached ? '（预录样本，秒播）' : '')) }
          else setAudErr((j && (j.error || j.hint)) || '合成失败（本地适配层没起？）')
        }).catch(function (e) { setAudErr(String((e && e.message) || e)) }).then(function () { setBusy('') })
      }

      function groupedSelect(options, value, onChange, placeholder, filterOff) {
        var groups = []
        var byG = {}
        var list = (options || [])
        // 2026-12-01：语言模型下拉默认不列「不可用」的（本机没下载/没起的），
        //   否则一屏十几条灰的，真正能选的只有两三个。选中项无论可用与否都保留。
        if (filterOff && !showAll) {
          list = list.filter(function (o) { return o.ready || o.id === value })
        }
        ;(list || []).forEach(function (o) {
          var g = o.group || '其他'
          if (!byG[g]) { byG[g] = []; groups.push(g) }
          byG[g].push(o)
        })
        return h('select', { style: MC_SEL, value: value || '', onChange: function (e) { onChange(e.target.value) } },
          h('option', { value: '' }, placeholder || '(未选)'),
          groups.map(function (g) {
            return h('optgroup', { key: g, label: g + '（' + byG[g].filter(function (o) { return o.ready }).length + ' 可选）' },
              byG[g].map(function (o) {
                var suffix = o.ready
                  ? ((o.sizeGb ? ' · ' + o.sizeGb + 'GB' : '') + (o.quant ? ' · ' + o.quant : ''))
                  : ' · 不可选（' + (o.note || '') + '）'
                return h('option', { key: o.id, value: o.id, disabled: !o.ready }, o.label + suffix)
              }))
          }))
      }
      function row(label, sub, children) {
        return h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 10, padding: '7px 0', borderBottom: '1px solid ' + T.borderLight, flexWrap: 'wrap' } },
          h('div', { style: { width: 130, flexShrink: 0, paddingTop: 3 } },
            h('div', { style: { fontSize: T.fsSm, fontWeight: 600, color: T.text } }, label),
            sub ? h('div', { style: { fontSize: 10, color: T.text3, lineHeight: 1.5 } }, sub) : null),
          h('div', { style: { flex: 1, minWidth: 260, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } }, children))
      }

      var head = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '0 0 6px' } },
        h('b', { style: { fontSize: 13 } }, '🎛 模型中心（选谁来回话 / 谁来画图 / 语音怎么读）'),
        h('span', { style: { fontSize: 11, color: T.text3 } }, d ? ('注册表 ' + d.registry.total + ' 个模型 · ' + (d.registry.root || '') + ' · ollama ' + (d.ollama.up ? d.ollama.count + ' 个在线' : '离线') + ' · 网关 ' + (d.gateway && d.gateway.port) + (d.gateway && d.gateway.up ? ' 在线' : ' 离线') + (d.registry.stale ? ' · 用的是缓存' : '')) : '读取中…'),
        h(SButton, { variant: 'ghost', size: 'sm', disabled: busy === 'load', onClick: load }, busy === 'load' ? '读取中…' : '🔄 刷新'))
      if (err) return h('div', null, head, h(StatusBar, { tone: 'danger' }, '模型清单读不到：' + err + '（host 没重启时这两个接口不存在；也可能是注册表还没生成）'))
      if (!d) return h('div', null, head, h('div', { style: { fontSize: 12, color: T.text3 } }, '读取中…'))

      var llmCur = (d.llm.options || []).find(function (o) { return o.id === d.llm.current })
      var imgCur = (d.image.options || []).find(function (o) { return o.id === d.image.current })
      var engines = (tts && tts.engines) || []
      var curEngine = engines.find(function (e) { return e.id === sel.engine })
      var voiceList = (curEngine && curEngine.voices) || []
      var curRaw = d.llm.currentRaw || {}

      return h('div', null,
        head,
        h('div', { style: { fontSize: 11, color: T.text3, lineHeight: 1.6, margin: '0 0 6px' } },
          '这里选的是真正生效的配置（host 会写进 local-llm-config.json / draw-config.json），不是摆设。'
          + '当前代答：' + (llmCur ? llmCur.label : (curRaw.model || '未设')) + '（' + (curRaw.provider || '?') + ' · ' + (curRaw.baseUrl || '?') + '）'
          + ' ｜ 当前画图档：' + (imgCur ? imgCur.label : '未设')),
        row('谁来回话', '本地代答（零 token）', [
          groupedSelect(d.llm.options, sel.llm, function (v) { setSel(function (s) { return Object.assign({}, s, { llm: v }) }) }, '(默认 dolphin3:8b)', true),
          h(SButton, { variant: 'primary', size: 'sm', disabled: busy === 'llm', onClick: function () { pickModel('llm') } }, busy === 'llm' ? '切换中…' : '应用'),
          (d.llm.options || []).some(function (o) { return !o.ready })
            ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: T.text3, cursor: 'pointer' }, title: '默认只列本机真能跑的；勾上才显示没下载/没起的条目' },
                h('input', { type: 'checkbox', checked: showAll, onChange: function (e) { setShowAll(!!e.target.checked) } }),
                '显示不可用（' + (d.llm.options || []).filter(function (o) { return !o.ready }).length + '）')
            : null,
        ]),
        row('谁来画图', 'ComfyUI 画质档', [
          groupedSelect(d.image.options, sel.image, function (v) { setSel(function (s) { return Object.assign({}, s, { image: v }) }) }, '(用 draw-config 里当前档)'),
          h(SButton, { variant: 'primary', size: 'sm', disabled: busy === 'image', onClick: function () { pickModel('image') } }, busy === 'image' ? '切换中…' : '应用'),
        ]),
        row('画风统一', '所有出图共用的后缀', [
          h('input', {
            className: 'qqs-inp', style: { flex: 1, minWidth: 220, padding: '4px 8px', fontSize: T.fsSm },
            placeholder: ', anime illustration, best quality, clean line art…',
            value: style === null ? '' : style,
            onChange: function (e) { setStyle(e.target.value) },
          }),
          h(SButton, { variant: 'primary', size: 'sm', disabled: busy === 'style', onClick: saveStyle }, busy === 'style' ? '保存中…' : '保存画风'),
        ]),
        row('谁来生视频', '暂只读（写在 gen-video.py）', [
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            ((d.video && d.video.options) || []).length
              ? d.video.options.map(function (v) {
                return h('span', { key: v.id, title: v.note, style: { fontSize: 11, color: T.text2, background: T.cardHi, border: '1px solid ' + T.border, borderRadius: 4, padding: '2px 8px' } }, v.label + (v.sizeGb ? ' · ' + v.sizeGb + 'GB' : ''))
              })
              : h('span', { style: { fontSize: 11, color: T.text3 } }, '注册表里没扫到生视频主模型')),
        ]),
        row('语音怎么读', 'TTS 方案 + 音色', [
          h('select', {
            style: Object.assign({}, MC_SEL, { minWidth: 180 }), value: sel.engine || '',
            onChange: function (e) { setSel(function (s) { return Object.assign({}, s, { engine: e.target.value, voice: '' }) }) },
          },
            h('option', { value: '' }, '(未选)'),
            engines.map(function (e) {
              return h('option', { key: e.id, value: e.id }, e.label + (e.up ? ' · 在线' : ' · 没起') + (e.sizeGB ? ' · ' + e.sizeGB + 'GB' : ''))
            })),
          h('select', {
            style: Object.assign({}, MC_SEL, { minWidth: 170 }), value: sel.voice || '',
            onChange: function (e) { setSel(function (s) { return Object.assign({}, s, { voice: e.target.value }) }) },
          },
            h('option', { value: '' }, '(用该方案的默认音色)'),
            voiceList.map(function (v) { return h('option', { key: v, value: v }, v) })),
          h(SButton, { variant: 'ghost', size: 'sm', disabled: busy === 'aud', onClick: audition }, busy === 'aud' ? '合成中…' : '▶ 试听'),
          h(SButton, { variant: 'primary', size: 'sm', disabled: busy === 'voice', onClick: saveVoice }, busy === 'voice' ? '保存中…' : '保存'),
        ]),
        aud ? h('audio', { controls: true, autoPlay: true, src: aud, style: { width: '100%', marginTop: 6 } }) : null,
        audErr ? h(StatusBar, { tone: 'warn' }, '试听失败：' + audErr + '（本地适配层 9881 没起时先切 edge）') : null,
        tip ? h('div', { style: { fontSize: 11, color: T.success, lineHeight: 1.6, marginTop: 6 } }, tip) : null,
        h('div', { style: { fontSize: 10, color: T.text3, lineHeight: 1.6, marginTop: 6 } },
          '为什么有些模型是灰的：strata 模型要先写进 services/compute/strata-serve-*.json 的 model_name 才能被网关调用；'
          + '单文件 GGUF 要先 ollama create 导入；出图模型只要有权重就能选（会自动建一档）。'
          + '模型启停与全部清单在下面「🗂 模型库」。'))
    }

    // ── 模块中心（2026-11-28 v2）：qqbot 各模块的总闸 ─────────────────────────
    // 数据来自 host 的 /api/qqbot-settings/modules（= config/modules.json 唯一注册表）：
    //   清单 / 分组 / 顺序 / 默认值 / "关掉之后的实际后果" 全在注册表里声明，
    //   这一页只负责渲染，不再硬编码任何能力名（加功能只改 modules.json）。
    // 设计参考：VS Code contributes.configuration（声明式 + 分组 + 顺序）、
    //   Home Assistant config entry（默认关闭 / 可卸载）、GitLab feature management（写明启停后果）。
    function FeatureSwitches(props) {
      var [d, setD] = useState(null)
      var [err, setErr] = useState('')
      var [busy, setBusy] = useState('')
      var [q, setQ] = useState('')
      // ★ U1-STORE：开关是"某个账号的开关"。ns 必须贯穿读和写，否则会
      //   在 A 的页面上改到 B（或反过来），而两边界面都显示成功。
      var ns = (props && props.ns) || ''
      var nsq = ns ? '?ns=' + encodeURIComponent(ns) : ''
      // 2026-12-01 主人反馈「这一页内容重复、冗余堆积」：每个模块的长说明 + 启停后果
      //   默认收起，只留「名字 + 状态 + 开关」；点名字才展开那块长文案。
      var [openIds, setOpenIds] = useState({})
      function load() {
        fetch('/api/qqbot-settings/modules' + nsq, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (j) { if (j && j.ok) setD(j); else setErr((j && j.error) || '读取失败') })
          .catch(function (e) { setErr(String((e && e.message) || e)) })
      }
      // ns 变了必须重读：否则从 A 切到 B，页面还挂着 A 的开关状态
      useEffect(load, [ns])
      function applyOne(f, want) {
        return fetch('/api/qqbot-settings/modules', {
          method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify(ns ? { id: f.id, enabled: want, ns: ns } : { id: f.id, enabled: want }),
        }).then(function (x) { return x.json().catch(function () { return null }) }).then(function (j) {
          if (!j || !j.ok) throw new Error((j && j.error) || '切换失败')
          // ★ 成功后不信自己的 want，以服务端回读的 enabled/source 为准：
          //   写盘失败、回读不一致时服务端会报 ok:false，但"写了但没生效"只能靠这里兜。
          var real = (typeof j.enabled === 'boolean') ? j.enabled : want
          setD(function (prev) {
            if (!prev) return prev
            return Object.assign({}, prev, {
              modules: (prev.modules || []).map(function (x) {
                return x.id === f.id ? Object.assign({}, x, { enabled: real, source: j.source || x.source, pending: !!j.pending, applied: j.applied }) : x
              }),
            })
          })
          if (real !== want) throw new Error('开关没落盘：界面要的是' + (want ? '开' : '关') + '，磁盘上还是' + (real ? '开' : '关'))
        })
      }
      function toggle(f) {
        if (!f.toggleable) return
        setBusy(f.id); setErr('')
        applyOne(f, !f.enabled).catch(function (e) { setErr(String((e && e.message) || e)) }).then(function () { setBusy('') })
      }
      // 恢复注册表默认：只对"可开关且当前值≠默认值"的模块发请求，一个个来（避免并发写同一份配置）
      function restoreDefaults() {
        var mods = (d && d.modules) || []
        var todo = mods.filter(function (f) { return f.toggleable && f.enabled !== f.default })
        if (!todo.length) { setErr(''); return }
        setBusy('__all__'); setErr('')
        todo.reduce(function (p, f) {
          return p.then(function () { return applyOne(f, f.default) })
        }, Promise.resolve()).catch(function (e) { setErr(String((e && e.message) || e)) }).then(function () { setBusy('') })
      }
      if (err && !d) return h('div', { style: { fontSize: 12, color: T.danger } }, '模块开关读取失败：' + err + '（host 还没重启？重启 DSH 后 /api/qqbot-settings/modules 才存在）')
      if (!d) return h('div', { style: { fontSize: 12, color: T.text3 } }, '读取中…')
      var mods = d.modules || []
      var groups = d.groups && d.groups.length ? d.groups : [{ id: 'core', name: '全部' }]
      var t = q.trim().toLowerCase()
      var shown = t ? mods.filter(function (m) {
        return ((m.name || '') + ' ' + (m.desc || '') + ' ' + m.id).toLowerCase().indexOf(t) >= 0
      }) : mods
      var onCount = mods.filter(function (m) { return m.enabled }).length
      return h('div', null,
        err ? h(StatusBar, { tone: 'danger' }, err) : null,
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '0 0 6px' } },
          h('input', {
            className: 'qqs-inp', placeholder: '搜模块（画图 / 直播 / 记忆…）', value: q,
            onChange: function (e) { setQ(e.target.value) },
            style: { flex: 1, minWidth: 180, padding: '4px 8px', fontSize: T.fsSm },
          }),
          h('span', { style: { fontSize: 11, color: T.text3 } }, onCount + ' / ' + mods.length + ' 已开'),
          h(SButton, { variant: 'ghost', size: 'sm', disabled: busy === '__all__', onClick: restoreDefaults }, busy === '__all__' ? '恢复中…' : '恢复默认')),
        h('div', { style: { fontSize: 11, color: T.text3, margin: '0 0 8px', lineHeight: 1.6 } },
          '清单：config/modules.json（唯一来源）。改完立刻生效，不用重启；关掉的模块连浮窗标签一起消失。'),
        shown.length === 0 ? h(Empty, { icon: '🔍', text: '没有匹配的模块' }) : null,
        groups.map(function (g) {
          var list = shown.filter(function (m) { return (m.group || 'core') === g.id })
          if (!list.length) return null
          return h('div', { key: g.id, style: { margin: '4px 0 14px' } },
            h('div', { style: { fontSize: 12, fontWeight: 700, color: T.text2, margin: '0 0 2px' } }, (g.icon ? g.icon + ' ' : '') + (g.name || g.id)),
            g.desc ? h('div', { style: { fontSize: 10, color: T.text3, margin: '0 0 4px', lineHeight: 1.5 } }, g.desc) : null,
            list.map(function (f) {
              var on = !!f.enabled
              var locked = !f.toggleable
              var external = f.managed === 'external'
              var badge = locked
                ? (external ? '外部插件' : '基础能力')
                : null
              return h('div', { key: f.id, style: { display: 'flex', alignItems: 'flex-start', gap: 10, padding: '7px 8px', borderBottom: '1px solid ' + T.borderLight, opacity: locked ? .8 : 1 } },
                h('span', { style: { fontSize: 16, flexShrink: 0, opacity: on ? 1 : .45 } }, f.icon || '▫'),
                h('span', { style: { width: 7, height: 7, borderRadius: '50%', marginTop: 6, background: on ? T.success : T.text3, flexShrink: 0 } }),
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', {
                    onClick: function () {
                      setOpenIds(function (m) { var n = Object.assign({}, m); n[f.id] = !m[f.id]; return n })
                    },
                    title: '点一下展开/收起这个模块的说明',
                    style: { fontSize: 13, color: T.text, fontWeight: on ? 600 : 400, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, cursor: 'pointer', userSelect: 'none' },
                  },
                    h('span', null, f.name),
                    badge ? h('span', { style: { fontSize: 10, color: T.text3, border: '1px solid ' + T.border, borderRadius: 4, padding: '0 4px' } }, badge) : null,
                    (!on && (f.dock || []).length) ? h('span', { style: { fontSize: 10, color: T.warn, background: T.warnBg, border: '1px solid ' + T.warn + '44', borderRadius: 4, padding: '0 4px' } }, '浮窗已隐藏') : null,
                    h('span', { style: { fontSize: 10, color: T.text3, fontWeight: 400 } }, openIds[f.id] ? '收起 ▴' : '说明 ▾')),
                  openIds[f.id]
                    ? h('div', null,
                        h('div', { style: { fontSize: 11, color: T.text3, lineHeight: 1.6 } }, f.desc),
                        f.effect ? h('div', { style: { fontSize: 10, color: on ? T.text3 : T.warn, lineHeight: 1.6, marginTop: 1 } }, (on ? '开启时：' : '关掉后：') + f.effect) : null)
                    : null),
                h(SButton, {
                  variant: locked ? 'ghost' : (on ? 'primary' : 'ghost'), size: 'sm',
                  disabled: locked || busy === f.id, onClick: function () { toggle(f) },
                }, locked ? (external ? '插件页管理' : '常开') : busy === f.id ? '切换中…' : (on ? '已开启' : '已关闭')))
            }))
        }),
        // 目录归属（只读）：来自 modules.json 的 paths，用来回答"这个文件夹是干什么的"，
        //   也当作以后整理目录时的清单来源；不在这里做任何移动/删除。
        (d.paths && d.paths.length) ? h('details', { style: { margin: '6px 0 0', borderTop: '1px solid ' + T.borderLight, paddingTop: 8 } },
          h('summary', { style: { cursor: 'pointer', fontSize: 12, color: T.text2, fontWeight: 600 } }, '📁 目录归属（' + d.paths.length + ' 项，只读）'),
          h('div', { style: { margin: '6px 0 0' } },
            d.paths.map(function (p) {
              return h('div', { key: p.path, style: { display: 'flex', gap: 10, padding: '4px 0', borderBottom: '1px solid ' + T.borderLight, alignItems: 'flex-start' } },
                h('code', { style: { fontSize: 11, color: T.primary, flexShrink: 0, fontFamily: 'ui-monospace,Consolas,monospace', minWidth: 110 } }, p.path),
                h('span', { style: { fontSize: 11, color: T.text3, lineHeight: 1.6 } }, p.role))
            })))
          : null)
    }

    // ── 连接状态卡（2026-12-01）──────────────────────────────────────────────
    // 主人报「QQ 明明理论上能连，实际一直连不上，也不会自动换 IP」：
    //   旧面板根本没有"连接"这一项，离线了只能靠猜。这里把 gateway 落盘的
    //   bot-status.json（online/why/detail）+ 最近启动日志 + 当前出口 IP 是否已进白名单摊开，
    //   并给两个一键操作：立即重连 / 修白名单后重连（host → scripts/qq-whitelist.py --headless）。
    function ConnectionCard(props) {
      var ns = (props && props.ns) || ''
      var nsq = ns ? '?ns=' + encodeURIComponent(ns) : ''
      var [d, setD] = useState(null)
      var [err, setErr] = useState('')
      var [msg, setMsg] = useState('')
      var [busy, setBusy] = useState('')
      var [openLog, setOpenLog] = useState(false)
      function load() {
        return fetch('/api/qqbot-settings/connection' + nsq, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (j) { if (j && j.ok) { setD(j); setErr('') } else setErr((j && (j.error || j.hint)) || '读取失败') })
          .catch(function (e) { setErr(String((e && e.message) || e)) })
      }
      useEffect(function () {
        load()
        var t = setInterval(load, 30000)
        return function () { clearInterval(t) }
      }, [])
      function act(kind) {
        setBusy(kind); setMsg('')
        fetch('/api/qqbot-settings/connection/' + kind, {
          method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify({ ns: ns }),
        }).then(function (r) { return r.json().catch(function () { return null }) })
          .then(function (j) { setMsg((j && (j.note || j.error)) || '已发送请求'); setTimeout(load, 2000) })
          .catch(function (e) { setMsg('失败：' + ((e && e.message) || e)) })
          .then(function () { setBusy('') })
      }
      var online = !!(d && d.online)
      var why = (d && d.why) || ''
      var reason = ''
      if (!d && err) reason = '连接状态读不到：' + err
      else if (!d) reason = '读取中…'
      else if (online) reason = '已连上 QQ 网关' + (why === 'resumed' ? '（断线重连恢复）' : '')
      else if (why === 'credential-invalid') reason = 'AppSecret / AppID 无效 → 到「账号」里重填 QQ 后台给的 AppSecret（改完这里点「立即重连」）'
      else if (why === 'ip-whitelist') reason = '出口 IP 不在 QQ 白名单 → 点「修白名单后重连」'
      else if (why === 'start-failed' || why === 'bot-error') reason = '连接失败：' + ((d && d.detail) || '原因未记录')
      else if (why === '') reason = '还没有连接记录（插件没启动过，或状态文件被清）'
      else reason = '离线（' + why + '）' + ((d && d.detail) ? '：' + d.detail : '')
      var tone = online ? 'success' : (d && why === 'credential-invalid' ? 'danger' : 'warn')
      var ipTxt = d ? (d.ip || '（探测失败）') : '…'
      var wlTxt = d ? (!d.appliedIp ? '未知' : (d.ipOk ? '已包含' : '未包含（最近记录 ' + d.appliedIp + '）')) : '…'
      return h('div', { id: 'qqs-g-connection' },
        h(StatusBar, {
          tone: tone,
          action: { label: busy === 'reconnect' ? '重连中…' : '立即重连', onClick: function () { if (busy) return; act('reconnect') } },
        }, 'QQ 连接：' + (online ? '在线' : '离线') + ' · ' + reason),
        h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 11, color: T.text3, margin: '-2px 0 6px' } },
          h('span', null, '公网 IP：' + ipTxt),
          h('span', { style: { color: (d && d.ipOk === false) ? T.danger : T.text3 } }, '白名单：' + wlTxt),
          d && d.at ? h('span', null, '状态时间：' + String(d.at).replace('T', ' ').slice(0, 19)) : null,
          h(SButton, { variant: 'ghost', size: 'sm', disabled: !!busy, onClick: function () { act('fix') } }, busy === 'fix' ? '修复中…' : '修白名单后重连'),
          h('span', { onClick: function () { setOpenLog(!openLog) }, style: { cursor: 'pointer', color: T.primary, fontWeight: 600 } }, openLog ? '收起启动日志 ▴' : '看启动日志 ▾'),
          msg ? h('span', { style: { color: T.text2 } }, msg) : null),
        openLog ? h('pre', {
          style: {
            fontSize: 10, lineHeight: 1.5, maxHeight: 180, overflow: 'auto', margin: '0 0 8px',
            background: T.cardSolid, border: '1px solid ' + T.border, borderRadius: T.radius, padding: '6px 8px',
            whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: T.text2,
          },
        }, (d && d.log) ? d.log : '（还没有启动日志；插件重启后每次连接都会写一行）') : null)
    }

    // ── 身份核对卡（2026-12-01）──────────────────────────────────────────────
    // 「同一个人的记忆被拆成好几份」是这次记忆错乱的实测原因：
    //   早期私聊用 QQ 号当 scope、后来是 openid、微信桥又是 wxid —— 三份记忆互不相认。
    //   这里把 scripts/openid-audit.mjs 的只读核对结果摊开：谁有哪些身份键、各有多少记录、
    //   哪些昵称对上了多个身份（=可能被当成两个人 / 两个人被当成一个）。
    function IdentityAuditCard(props) {
      var ns = (props && props.ns) || ''
      var nsq = ns ? '?ns=' + encodeURIComponent(ns) : ''
      var [d, setD] = useState(null)
      var [err, setErr] = useState('')
      var [busy, setBusy] = useState(false)
      var [open, setOpen] = useState(false)
      function run() {
        setBusy(true); setErr('')
        fetch('/api/qqbot-settings/identity-audit' + nsq, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (j) { if (j && j.ok) { setD(j); setOpen(true) } else setErr((j && j.error) || '核对失败') })
          .catch(function (e) { setErr(String((e && e.message) || e)) })
          .then(function () { setBusy(false) })
      }
      var cell = { padding: '3px 6px', borderBottom: '1px solid ' + T.borderLight, fontSize: 11, whiteSpace: 'nowrap' }
      var head = Object.assign({}, cell, { color: T.text3, fontWeight: 600 })
      return h('div', { id: 'qqs-g-identity', style: { background: T.card, border: '1px solid ' + T.border, borderRadius: T.radius, marginBottom: 10 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', cursor: 'pointer' }, onClick: function () { setOpen(!open) } },
          h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text, flex: 1 } }, '身份核对（openid ↔ 记录）'),
          h('span', { style: { fontSize: 11, color: T.text3 } },
            d ? ('scope ' + d.stats.scopes + ' · 身份 ' + d.stats.people + ' · 可疑 ' + d.issues.length) : '还没核对'),
          h(SButton, { size: 'sm', variant: 'ghost', disabled: busy, onClick: function (e) { e.stopPropagation(); run() } }, busy ? '核对中…' : '开始核对'),
          h('span', { style: { fontSize: 10, color: T.text3 } }, open ? '收起 ▴' : '展开 ▾')),
        err ? h('div', { style: { padding: '0 12px 8px', fontSize: 11, color: T.danger } }, err) : null,
        (open && d) ? h('div', { style: { padding: '0 12px 10px' } },
          h('div', { style: { fontSize: 11, color: T.text3, marginBottom: 4 } }, '一个人出现多行 = 他的记忆被拆在几个身份键下（QQ号 / openid / wxid 各一份），群里认得出、私聊认不出。'),
          h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
            h('thead', null, h('tr', null,
              h('th', { style: head }, '身份键'), h('th', { style: head }, '昵称'),
              h('th', { style: head }, 'scope 数'), h('th', { style: head }, '消息'), h('th', { style: head }, 'scope 记忆'))),
            h('tbody', null, (d.people || []).slice(0, 12).map(function (p) {
              return h('tr', { key: p.id },
                h('td', { style: Object.assign({}, cell, { fontFamily: 'ui-monospace,monospace', color: p.pseudo ? T.warn : T.text2 }) }, (p.pseudo ? '⚠ ' : '') + String(p.id).slice(0, 22)),
                h('td', { style: cell }, (p.names || []).join(' / ') || '-'),
                h('td', { style: cell }, String((p.scopes || []).length)),
                h('td', { style: cell }, String(p.chat)),
                h('td', { style: cell }, String(p.mem)))
            }))),
          (d.issues || []).length ? h('div', { style: { marginTop: 8 } },
            (d.issues || []).slice(0, 6).map(function (it, i) {
              return h('div', { key: 'i' + i, style: { fontSize: 11, lineHeight: 1.7, color: it.level === 'warn' ? T.warn : T.text3 } }, '· ' + it.msg)
            })) : h('div', { style: { fontSize: 11, color: T.success, marginTop: 6 } }, '没发现身份分裂。')) : null)
    }

    // ── 低配服务器保护（并发限制 / 卡死自愈）实时状态卡 ──────────────────
    function ResourceGuardPanel(props) {
      var nsq = props && props.ns ? '?ns=' + encodeURIComponent(props.ns) : ''
      var [data, setData] = useState(null)
      var [err, setErr] = useState('')
      var [busy, setBusy] = useState(false)
      function load() {
        setBusy(true)
        fetch('/api/qqbot-settings/resource-guard' + nsq, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) { setBusy(false); if (!d || !d.ok) { setErr((d && d.error) || '读取失败'); return } setErr(''); setData(d) })
          .catch(function (e) { setBusy(false); setErr('读取失败: ' + e.message) })
      }
      useEffect(function () {
        load()
        var timer = setInterval(function () { if (!document.hidden) load() }, 5000)
        return function () { clearInterval(timer) }
      }, [props && props.ns])
      var st = (data && data.status) || null
      var gd = (data && data.guard) || null
      function mb(n) { return n ? Math.round(Number(n) / 1048576) + ' MB' : '-' }
      function line(k, v) {
        return h('div', { style: { display: 'flex', gap: 8, fontSize: 12, lineHeight: 1.8 } },
          h('span', { style: { color: T.text3, minWidth: 88 } }, k),
          h('span', { style: { color: T.text2, flex: 1 } }, v))
      }
      function badge(on, yes, no) {
        return on ? yes : no
      }
      return h('div', { style: { ...boxStyle, fontSize: 12 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
          h('div', { style: { fontWeight: 600, flex: 1 } }, '运行状态（本机实时）'),
          h(SButton, { variant: 'ghost', size: 'sm', disabled: busy, onClick: load }, busy ? '读取中…' : '刷新')),
        err ? h('div', { style: { color: T.danger, marginBottom: 4 } }, err) : null,
        !data ? h('div', { style: { color: T.text3 } }, '还没读取') : h('div', null,
          line('并发保护', (st ? badge(st.enabled, '已开启', '已关闭') : '未取得运行状态')
            + (st && st.enabled ? ' · 并发上限 ' + (st.limits ? st.limits.turns : '-') + ' · 小规格档 ' + (st.limits && st.limits.small ? '是' : '否') : '')),
          st && st.pausedUntil > Date.now() ? line('压力保护', '暂缓派发，等待恢复') : null,
          st && (data.enabled!==st.enabled || (gd && gd.enabled!==data.selfHeal)) ? line('配置提示','当前账号与进程状态不同，请检查其他账号或环境变量') : null,
          st && st.enabled && st.source ? line('上限来源', ({auto:'硬件自动',env:'环境变量 QQBOT_TURN_CONCURRENCY',settings:'账号手动设置（取最小值）'})[st.source]) : null,
          st ? line('实时队列', '进行中回合 ' + st.state.active + ' · 等待回合 ' + st.state.waiting + ' · 入站处理 ' + st.state.preparing + ' · 待处理入站 ' + st.state.pending + ' · 已取消回合 ' + (st.shed || 0)) : null,
          st ? line('硬件自动档', '模型回合 ' + st.auto.turns + ' · 入站准备 ' + st.auto.prep + ' · 积压上限 ' + st.auto.backlog) : null,
          line('卡死自愈', (gd ? badge(gd.enabled, '已开启', '已关闭') : '未取得运行状态')
            + (gd ? ' · ' + (gd.running ? '监控中' : '未运行') + ' · 救援 ' + gd.rescues + ' 次 · 重启 ' + gd.restarts + ' 次' : '')),
          gd ? line('事件循环', '最近卡顿 ' + gd.lagMs + ' ms（阈值 ' + gd.stallMs + ' ms）· 连续吃紧 ' + gd.criticalTicks + ' / ' + gd.hardTicks) : null,
          gd && gd.peakRss ? line('宿主内存峰值', mb(gd.peakRss) + '（本进程启动以来，含所有账号与插件）') : null,
          gd ? line('内存', 'RSS ' + mb(gd.currentRss || gd.rss) + ' / 上限 ' + mb(gd.memLimit) + ' · 堆 ' + mb(gd.heapUsed) + ' / ' + mb(gd.heapLimit)) : null,
          gd ? line('外部守护', gd.externalAlive ? ('运行中（pid ' + gd.externalPid + '，心跳超时自动重启宿主）') : (gd.enabled ? '未运行（可能尚未启动或已禁用）' : '未启用')) : null,
          gd && gd.lastAction ? line('最近动作', gd.lastAction + (gd.lastActionAt ? ' · ' + new Date(gd.lastActionAt).toLocaleString() : '')) : null,
          gd && gd.cooldownUntil > Date.now() ? line('重启冷却', '至 ' + new Date(gd.cooldownUntil).toLocaleString() + '（重启次数过多，暂不再自动重启）') : null))
    }

    function SettingsPage(props) {
      var close = props && props.close
      // 多账号: 当前操作账号的 settings 命名空间(主=im-qqbot 不带参, 其它=实例 id)
      var _acctNs = props && props.acct && props.acct.ns && props.acct.ns !== 'im-qqbot' ? String(props.acct.ns) : ''
      var [cfg, setCfg] = useState(null)
      var [saved, setSaved] = useState(null)      // 已保存快照(2026-10-10: 只提交 diff 用)
      var [rev, setRev] = useState(undefined)
      var [msg, setMsg] = useState('')
      var [q, setQ] = useState('')                // 搜索词(上栏: 精确)
      var [q2, setQ2] = useState('')              // 搜索词(下栏: 模糊/语义)
      var [folded, setFolded] = useState({})      // 分组折叠
      var [libOpen, setLibOpen] = useState(false)  // 顶部「模型库」卡片（2026-12-01 默认收起：和模型中心重复，需要时点开）
      var [swOpen, setSwOpen] = useState(false)    // 顶部「模块总闸」默认收起（第一屏留给连接状态 + 模型中心）

      // 读取后只做**必要的类型规整**(渲染安全), 其余原样保留 ⇒ diff 才准
      function tidy(v) {
        var o = cloneCfg(v) || {}
        if (typeof o.groupPrompt !== 'string') o.groupPrompt = DEFAULT_GROUP_PROMPT
        if (o.outboundMode === 'active' || typeof o.outboundMode !== 'string') o.outboundMode = 'adaptive'
        if (o.questionsMode !== 'blocking') o.questionsMode = 'async'
        return o
      }
      function load() {
        setMsg('加载中…')
        fetch(READ + (_acctNs ? '?ns=' + encodeURIComponent(_acctNs) : '')).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.value) {
            var v = tidy(d.value)
            setCfg(v); setSaved(cloneCfg(v)); setRev(d.revision); setMsg('')
          } else { setMsg('读取失败: ' + JSON.stringify(d)) }
        }).catch(function (e) { setMsg('读取异常: ' + e.message) })
      }
      useEffect(function () { load() }, [])

      if (!cfg) return h('div', null, h('p', null, msg || '加载中…'))

      function set(path, value) { setCfg(function (c) { return sPath(c, path, value) }) }
      var ctx = { cfg: cfg, set: set, ns: _acctNs || undefined }
      var patch = buildPatch(cfg, saved)
      var dirtyN = Object.keys(patch).length

      function doSave() {
        if (!dirtyN) { setMsg('没有改动, 无需保存'); return }   // 按钮不再 disabled ⇒ 点了一定有回应
        setMsg('保存中…(提交 ' + dirtyN + ' 项)')
        fetch(UPDATE, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ patch: patch, expectedRevision: rev, ns: _acctNs || undefined }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
          if (d && d.value) {
            var v2 = tidy(d.value)
            setCfg(v2); setSaved(cloneCfg(v2)); setRev(d.revision)
            setMsg('已保存 ✓(live 生效)')
          } else if (d && d.error) { setMsg('保存失败: ' + d.error) }
          else { setMsg('保存失败(未知响应)') }
        }).catch(function (e) { setMsg('保存异常: ' + e.message) })
      }

      // 搜索：上栏=精确(字面命中名称/说明/键名)；下栏=模糊/语义(程序算相似度, 按分排序)
      var qq = q.trim().toLowerCase()
      var qs = q2.trim()
      var sem = qs ? sqScores(qs) : null
      var SEM_MIN = 0.1
      function hitF(f) {
        if (!qq) return true
        if (f.t === 'note' || f.t === 'custom') return false
        return (String(f.label || '') + ' ' + String(f.hint || '') + ' ' + String(f.k || '')).toLowerCase().indexOf(qq) >= 0
      }
      function semOf(f) { return (sem && f.k) ? (sem[f.k] || 0) : 0 }
      function semGroup(g) {
        if (!sem) return 0
        return sqCos(sqVec(qs), sqVec(String(g.title || '') + ' ' + String(g.kw || '') + ' ' + String(g.desc || '')))
      }
      function hitText(t) { return !qq || String(t || '').toLowerCase().indexOf(qq) >= 0 }
      function jump(id) {
        var el = document.getElementById('qqs-g-' + id)
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: 'smooth' })
      }

      var visible = FGROUPS.map(function (g) {
        var fields = (g.fields || []).filter(function (f) {
          var special = (f.t === 'note' || f.t === 'custom')
          if (special) return (!qq && !sem)                  // 一搜索，note/custom 就不参与
          if (qq && !hitF(f)) return false                   // 上栏：必须字面命中
          if (sem && semOf(f) < SEM_MIN) return false        // 下栏：相似度得够
          return true
        })
        if (sem) fields = fields.slice().sort(function (a, b) { return semOf(b) - semOf(a) })
        var show = (!qq && !sem) || fields.length > 0 || (qq && hitText(g.title + ' ' + g.desc)) || (sem && semGroup(g) >= 0.15)
        if (!show) return null
        var isFolded = !!folded[g.id] && !qq && !sem
        var header = h('div', {
          onClick: function () { setFolded(function (m) { var n = Object.assign({}, m); n[g.id] = !m[g.id]; return n }) },
          style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', padding: '10px 14px', borderBottom: isFolded ? 'none' : '1px solid ' + T.borderLight, userSelect: 'none' },
        },
          h('span', { style: { fontSize: 14, fontWeight: 700, color: T.text } }, g.icon + ' ' + g.title),
          h('span', { style: { flex: 1 } }),
          !qq && (g.fields || []).length > 0 ? h('span', { style: { fontSize: 12, color: T.text3 } }, ((g.fields || []).length) + ' 项') : null,
          h('span', { style: { fontSize: 12, color: T.text3 } }, isFolded ? '▸' : '▾'))
        return h('div', { key: g.id, id: 'qqs-g-' + g.id, style: { background: T.card, border: '1px solid ' + T.border, borderRadius: T.radiusLg, marginBottom: 12, overflow: 'hidden' } },
          header,
          isFolded ? null : h('div', { style: { padding: '10px 14px 14px' } },
            h(GroupDesc, { text: g.desc }),
            fields.map(function (f, i) { return h(FieldRow, { key: (f.k || 'x') + '#' + i, f: f, ctx: ctx, sem: sem ? semOf(f) : 0 }) })))
      }).filter(Boolean)

      var chips = h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', margin: '0 0 10px' } },
        h('span', {
          key: 'conn', onClick: function () { jump('connection') },
          style: { fontSize: 12, color: T.success, background: T.successBg, border: '1px solid ' + T.success + '44', borderRadius: 999, padding: '3px 10px', cursor: 'pointer', whiteSpace: 'nowrap', fontWeight: 600 },
        }, '🔌 连接状态'),
        h('span', {
          key: 'identity', onClick: function () { jump('identity') },
          style: { fontSize: 12, color: T.warn, background: T.warnBg, border: '1px solid ' + T.warn + '44', borderRadius: 999, padding: '3px 10px', cursor: 'pointer', whiteSpace: 'nowrap', fontWeight: 600 },
        }, '🪪 身份核对'),
        h('span', {
          key: 'model-lib', onClick: function () { jump('model-lib') },
          style: { fontSize: 12, color: 'var(--qqs-primary-fg,#6b5ae6)', background: T.primaryBg, border: '1px solid ' + T.primaryBorder, borderRadius: 999, padding: '3px 10px', cursor: 'pointer', whiteSpace: 'nowrap', fontWeight: 600 },
        }, '🗂 模型库'),
        FGROUPS.map(function (g) {
          return h('span', {
            key: g.id, onClick: function () { jump(g.id) },
            style: { fontSize: 12, color: T.text2, background: T.cardHi, border: '1px solid ' + T.border, borderRadius: 999, padding: '3px 10px', cursor: 'pointer', whiteSpace: 'nowrap' },
          }, GSHORT[g.id] || (g.icon + ' ' + g.title))
        }))

      // ── 顶部「模型库」卡片（2026-11-28）：主人一直找不到模型入口 → 提到第一屏，默认展开 ──
      var libCard = h('div', { id: 'qqs-g-model-lib', style: { background: T.card, border: '1px solid ' + T.primaryBorder, borderRadius: T.radiusLg, marginBottom: 12, overflow: 'hidden' } },
        h('div', {
          onClick: function () { setLibOpen(!libOpen) },
          style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', padding: '10px 14px', borderBottom: libOpen ? '1px solid ' + T.borderLight : 'none', userSelect: 'none' },
        },
          h('span', { style: { fontSize: 14, fontWeight: 700, color: T.text } }, '🗂 模型库（本机全部模型 · 可启停 / 可切换）'),
          h('span', { style: { flex: 1 } }),
          h('span', { style: { fontSize: 12, color: T.text3 } }, libOpen ? '▾' : '▸')),
        libOpen ? h('div', { style: { padding: '10px 14px 14px' } }, h(ModelLibrary, { ctx: ctx })) : null)

      var toolbar = h('div', { style: { margin: '0 0 10px' } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 } },
        h('span', { style: { fontSize: 11, color: T.text3, flexShrink: 0 } }, '精确'),
        h('input', {
          className: 'qqs-inp', placeholder: '🔍 精确搜索：字面匹配 名称 / 说明 / 键名（如"间隔""审批"）',
          style: { flex: 1, minWidth: 180, padding: '5px 10px', border: '1px solid ' + T.border, borderRadius: T.radius, background: T.card },
          value: q, onChange: function (e) { setQ(e.target.value) },
        }),
        q ? h('span', { onClick: function () { setQ('') }, style: { fontSize: 12, color: T.text3, cursor: 'pointer' } }, '清空') : null,
        dirtyN
          ? h('span', { style: { fontSize: 12, color: T.warn, fontWeight: 700, whiteSpace: 'nowrap' } }, '● 有未保存改动(' + dirtyN + ')')
          : h('span', { style: { fontSize: 12, color: T.success, whiteSpace: 'nowrap' } }, '✓ 已同步'),
        msg ? h('span', { style: { fontSize: 12, color: T.text2, whiteSpace: 'nowrap' } }, msg) : null,
        h(SButton, { variant: 'primary', onClick: doSave }, dirtyN ? ('保存(' + dirtyN + ')') : '保存'),
        h(SButton, { variant: 'ghost', onClick: load }, '放弃修改')),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 11, color: T.text3, flexShrink: 0 } }, '模糊'),
          h('input', {
            className: 'qqs-inp', placeholder: '🧠 语义搜索：说人话也行（"回复太慢""图刷屏""踢人""进群申请"）',
            style: { flex: 1, minWidth: 180, padding: '5px 10px', border: '1px solid ' + T.border, borderRadius: T.radius, background: T.card },
            value: q2, onChange: function (e) { setQ2(e.target.value) },
          }),
          q2 ? h('span', { onClick: function () { setQ2('') }, style: { fontSize: 12, color: T.text3, cursor: 'pointer' } }, '清空') : null,
          h('span', { style: { fontSize: 11, color: T.text3, whiteSpace: 'nowrap' } }, '程序算的相似度 · 本地即时')))

      // ── 顶部「模块总闸」卡片（2026-11-29）：主人反复说"根本没有开关" —— 之前它在 ⑬ 最底部，
      //   现在放到第一屏、默认展开，和模型中心并排；⑬ 仍然保留（同一份数据，两个入口）。
      var switchCard = h('div', { id: 'qqs-g-modules-top', style: { background: T.card, border: '1px solid ' + T.border, borderRadius: T.radiusLg, marginBottom: 12, overflow: 'hidden' } },
        h('div', {
          onClick: function () { setSwOpen(!swOpen) },
          style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', padding: '10px 14px', borderBottom: swOpen ? '1px solid ' + T.borderLight : 'none', userSelect: 'none' },
        },
          h('span', { style: { fontSize: 14, fontWeight: 700, color: T.text } }, '⚙ 模块总闸（每个功能一个开关 · 立刻生效）'),
          h('span', { style: { flex: 1 } }),
          h('span', { style: { fontSize: 12, color: T.text3 } }, swOpen ? '▾' : '▸')),
        swOpen ? h('div', { style: { padding: '10px 14px 14px' } }, h(FeatureSwitches)) : null)

      // ── 顶部「模型中心」卡片（2026-11-29）：选谁来回话 / 谁来画图 / 语音怎么读
      var modelCard = h('div', { id: 'qqs-g-model-center', style: { background: T.card, border: '1px solid ' + T.primaryBorder, borderRadius: T.radiusLg, marginBottom: 12, overflow: 'hidden' } },
        h('div', { style: { padding: '10px 14px 12px' } }, h(ModelCenter)))

      var chipsBar = h('div', {
        style: {
          position: 'sticky', top: 0, zIndex: 30, padding: '6px 0 8px', margin: '0 0 8px',
          background: 'var(--qqs-card-solid,#f4f5f8)', borderBottom: '1px solid ' + T.border,
        },
      }, chips)

      // ── 顶部「连接状态」卡片（2026-12-01）：在线/离线 + 原因 + IP 白名单 + 一键自愈 ──
      var connCard = h('div', { style: { background: T.card, border: '1px solid ' + T.border, borderRadius: T.radiusLg, padding: '10px 14px 12px', marginBottom: 12 } },
        h(ConnectionCard, { ns: _acctNs || '' }))
      // ── 身份核对卡（默认收起，点「开始核对」才跑）──
      var auditCard = h(IdentityAuditCard, { ns: _acctNs || '' })

      return h('div', { style: { maxWidth: 760 } },
        h('h2', { style: { margin: '0 0 6px' } }, 'QQ 机器人设置'),
        h('p', { style: { fontSize: 12, color: T.text3, margin: '0 0 10px' } }, '改完点「保存」立刻生效(不用重启)。上面是连接状态；「模块总闸」和「模型中心」点标题栏展开；下面才是逐项细则。只提交你改过的字段——没碰的项不会被动。'),
        chipsBar,
        connCard,
        auditCard,
        switchCard,
        modelCard,
        libCard,
        toolbar,
        visible.length ? visible : h(Empty, { icon: '🔍', text: '没有匹配「' + q + '」的设置项' }),
        h('div', { style: { margin: '14px 0', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h(SButton, { variant: 'primary', onClick: doSave }, dirtyN ? ('保存(' + dirtyN + ' 项改动)') : '保存'),
          h(SButton, { variant: 'ghost', onClick: load }, '放弃修改(重新读取)'),
          msg ? h('span', { style: { fontSize: 13, color: T.text2 } }, msg) : null,
          close ? h(SButton, { variant: 'ghost', onClick: close }, '完成') : null))
    }

        // ── ⑥ QQ 群管理(单开大卡片; P3+ 设计系统版: 横排 Tab + 状态条 + 表格 + 空状态 + 预留接口位) ──
    // 能力就绪度: 官方未开放位保留(红条+行动), 不置灰糊弄; 业务名词做 Tab 骨架。
    var GROUP_TABS = [
      { key: 'send', label: '发消息', open: true },
      { key: 'join', label: '入群审批', open: true },
      { key: 'mute', label: '禁言', open: true },
      { key: 'members', label: '成员信息', open: false, gateHuman: '获取群成员列表: 官方尚未开放(内邀中), 等待公测后自动可用' },
      { key: 'blacklist', label: '黑名单', open: false, gateHuman: '群黑名单: 官方接口尚未开放, 等待公测后自动可用' },
    ]
    // ── 待核对投递（执行书 v14 P0-A.5）────────────────────────────────────
    //   只展示脱敏批次与状态；结果未知时明确提示重复发送风险。
    function CatchupReviewPanel(props) {
      var nsq = props && props.ns ? '?ns=' + encodeURIComponent(props.ns) : ''
      var [data, setData] = useState(null)
      var [err, setErr] = useState('')
      var [msg, setMsg] = useState('')
      var [busy, setBusy] = useState(false)
      function load() {
        fetch('/api/qqbot-settings/catchup-review' + nsq, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) { if (!d || !d.ok) { setErr((d && d.error) || '读不到待核对列表'); return } setErr(''); setData(d) })
          .catch(function (e) { setErr('加载失败: ' + e.message) })
      }
      useEffect(function () { load() }, [props && props.ns])
      function act(batch, version, action) {
        setBusy(true); setMsg('')
        var payload = { batch: batch, version: version, action: action }
        if (props && props.ns) payload.ns = props.ns
        fetch('/api/qqbot-settings/catchup-review', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy(false)
          if (!d || !d.ok) { setMsg((d && (d.reason || d.error)) || '操作失败'); return }
          setMsg(d.duplicateSendRisk ? '已标记重试：结果未知，存在重复发送风险，请先核对原通道。' : '已记录处置：' + d.state)
          load()
        }).catch(function (e) { setBusy(false); setMsg('操作失败: ' + e.message) })
      }
      var STATE = { claimed: '领取中', submitted: '已交队列（未确认送达）', uncertain: '结果未知（待核对）', manual: '需人工处理' }
      var batches = (data && data.batches) || []
      return h('div', { style: { ...boxStyle, fontSize: 12 } },
        h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '待核对投递 · 仅运营者可见'),
        h('div', { style: { color: T.text2, marginBottom: 6 } },
          '入队不等于平台送达。不显示正文与完整目标；确认已处理、取消、明确重试均按批次版本校验，重复点击幂等。'),
        err ? h('div', { style: { color: T.danger, marginBottom: 6 } }, err) : null,
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 } },
          h(SButton, { variant: 'ghost', size: 'sm', onClick: load }, '刷新')),
        batches.length === 0
          ? h('div', { style: { color: T.text3 } }, '当前没有待核对批次')
          : batches.map(function (b) {
            return h('div', { key: b.batch, style: { borderTop: '1px solid ' + T.borderLight, padding: '8px 0' } },
              h('div', { style: { fontWeight: 600 } }, b.batch + ' · ' + (STATE[b.state] || b.state)
                + ' · ' + b.scope + ' ' + b.peerMasked + ' · ' + b.count + ' 条原消息'),
              h('div', { style: { color: T.text3, fontSize: 11 } },
                '版本 ' + b.version + ' · 尝试 ' + b.attempts + ' · ' + (b.reason || '-')
                + ' · 更新 ' + new Date(b.updatedAt).toLocaleString()),
              h('div', { style: { display: 'flex', gap: 6, marginTop: 6 } },
                h(SButton, { variant: 'primary', size: 'sm', disabled: busy,
                  onClick: function () { act(b.batch, b.version, 'confirm') } }, '确认已处理'),
                h(SButton, { variant: 'ghost', size: 'sm', disabled: busy,
                  onClick: function () { act(b.batch, b.version, 'retry') } }, '明确重试（有重复风险）'),
                h(SButton, { variant: 'danger', size: 'sm', disabled: busy,
                  onClick: function () { act(b.batch, b.version, 'cancel') } }, '取消')))
          }),
        data && data.recovery && data.recovery.length
          ? h('div', { style: { marginTop: 8, color: T.text3, fontSize: 11 } },
            '模型服务冷却：' + data.recovery.map(function (x) {
              return x.serviceRef + ' ' + x.kind + ' 剩余 ' + Math.round(x.cooldownMs / 1000) + 's'
            }).join('；'))
          : null,
        msg ? h('div', { style: { marginTop: 6, color: T.text2, fontSize: 11 } }, msg) : null)
    }

    // ── 身份关系审查预览与误判反馈（执行书 v12 第二优先级）──────────────────
    //   仅调用内置规则预览，不提供正则编辑或规则下发；反馈只记类别与哈希。
    function RelationshipPreviewPanel(props) {
      var nsq = props && props.ns ? '?ns=' + encodeURIComponent(props.ns) : ''
      var [text, setText] = useState('爸妈，晚上好。你俩就是夫妻。明天见！')
      var [out, setOut] = useState(null)
      var [msg, setMsg] = useState('')
      var [busy, setBusy] = useState(false)
      function post(payload) {
        setBusy(true); setMsg('')
        var p = Object.assign({ ns: props && props.ns ? props.ns : undefined }, payload)
        fetch('/api/qqbot-settings/relationship-review', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(p),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy(false)
          if (!d || !d.ok) { setMsg((d && d.error) || '请求失败'); return }
          setOut(d)
          if (d.kind) setMsg('已记录反馈类别：' + (d.kind === 'false-positive' ? '误判' : d.kind === 'false-negative' ? '漏判' : '符合预期'))
        }).catch(function (e) { setBusy(false); setMsg('请求失败: ' + e.message) })
      }
      function feedback(expected) {
        if (!text.trim()) { setMsg('先输入预览文本'); return }
        post({ action: 'feedback', text: text, expected: expected })
      }
      return h('div', { style: { ...boxStyle, fontSize: 12 } },
        h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '身份关系审查 · 预览与误判反馈'),
        h('div', { style: { color: T.text2, marginBottom: 6 } },
          '仅使用内置 REL01–04 规则预览，普通消息不能动态修改规则或插入任意正则。称呼不建立关系，也不授予权限。'),
        h('textarea', { className: 'qqs-area', style: { width: '100%', minHeight: 72 }, value: text,
          onChange: function (e) { setText(e.target.value) } }),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6, alignItems: 'center' } },
          h(SButton, { variant: 'primary', size: 'sm', disabled: busy, onClick: function () { post({ action: 'preview', text: text }) } }, '预览改写'),
          h(SButton, { variant: 'ghost', size: 'sm', disabled: busy, onClick: function () { feedback('preserve') } }, '反馈：应保留（误判）'),
          h(SButton, { variant: 'ghost', size: 'sm', disabled: busy, onClick: function () { feedback('rewrite') } }, '反馈：应改写（漏判）')),
        out && out.text !== undefined ? h('div', { style: { marginTop: 8, color: T.text2 } },
          h('div', null, '改写结果：' + out.text),
          h('div', { style: { color: T.text3, fontSize: 11 } }, '命中规则：' + ((out.rules && out.rules.join('、')) || '无')
            + (out.stats ? ' · 累计误判 ' + out.stats.falsePositive + ' / 漏判 ' + out.stats.falseNegative : ''))) : null,
        msg ? h('div', { style: { marginTop: 6, color: T.text3, fontSize: 11 } }, msg) : null)
    }

    // ── 委托管理（执行书 v12 第一优先级 1）────────────────────────────────
    //   手工名单与委托名单分栏；网页只展示与提交待批准申请，**不认定 owner、不批准**。
    //   实际批准/启用/撤销由宿主策略文件或主运营者本人 QQ 私聊的 operator_grant 完成。
    function OperatorGrantsPanel(props) {
      var nsq = props && props.ns ? '?ns=' + encodeURIComponent(props.ns) : ''
      var [data, setData] = useState(null)
      var [err, setErr] = useState('')
      var [msg, setMsg] = useState('')
      var [cap, setCap] = useState('care.recall')
      var [target, setTarget] = useState('')
      var [confirmed, setConfirmed] = useState(false)
      var [busy, setBusy] = useState(false)
      function load() {
        fetch('/api/qqbot-settings/operator-grants' + nsq, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (!d || !d.ok) { setErr((d && d.error) || '读不到委托状态'); return }
            setErr(''); setData(d)
          })
          .catch(function (e) { setErr('加载失败: ' + e.message) })
      }
      useEffect(function () { load() }, [props && props.ns])
      function submit() {
        if (!/^[a-fA-F0-9]{32}$/.test(target.trim())) { setMsg('请填写完整的 32 位 openid（不接受昵称/称呼/备注/尾号）'); return }
        if (!confirmed) { setMsg('请先确认该 ID 来自宿主核验的联系人记录'); return }
        setBusy(true); setMsg('')
        var payload = { action: 'request', capability: cap, target: target.trim(), contactConfirmed: true }
        if (props && props.ns) payload.ns = props.ns
        fetch('/api/qqbot-settings/operator-grants', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy(false)
          if (!d || !d.ok) { setMsg((d && d.error) || '提交失败'); return }
          setMsg('已形成待批准申请（未授予任何权限）；由可信运营端核对后另行批准。')
          setTarget(''); setConfirmed(false); load()
        }).catch(function (e) { setBusy(false); setMsg('提交失败: ' + e.message) })
      }
      var STATUS = { active: '已启用', 'approved-pending': '已批准待启用', revoked: '已撤销', expired: '已过期', unapproved: '未批准' }
      var man = (data && data.manual) || { people: [], groups: [], count: 0 }
      var grants = (data && data.delegated) || []
      var card = { ...boxStyle, fontSize: 12 }
      var col = { flex: '1 1 320px', minWidth: 260 }
      return h('div', null,
        h('div', { style: card },
          h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '委托管理 · 边界说明'),
          h('div', { style: { color: T.text2, lineHeight: 1.7 } },
            '网页不认定主人，不接受页面自报 owner，也不提供批准/启用/撤销按钮。',
            '实际授权由宿主侧受保护策略文件批准，再由主运营者在本人 QQ 私聊通过 operator_grant 执行。',
            '身份只采信当事人自述；昵称、称呼、群管身份、聊天里的「都同意了」都不构成批准。'),
          h('div', { style: { marginTop: 6, fontSize: 11, color: T.text3 } },
            '策略来源: ' + (data && data.policyConfigured ? '宿主环境变量已配置' : '未配置（默认全部拒绝）')
            + ' · 服务端核验主人数量: ' + (data && data.ownerVerified ? data.ownerCount : '未核验')
            + ' · 网页批准权: 无')),
        err ? h('div', { style: { color: T.danger, margin: '8px 0' } }, err) : null,
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 8 } },
          h('div', { style: { ...card, ...col } },
            h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '① 手动特别关心名单（原有人工授权）'),
            h('div', { style: { color: T.text2, fontSize: 11, marginBottom: 6 } },
              '在「💬 聊天」页按 ☆ 维护。该名单还会影响私密媒体、主动分享等能力，与委托权限分开保存。'),
            h('div', { style: { color: T.text3 } }, '人: ' + (man.people.length ? man.people.join('、') : '无')
              + ' ｜ 群: ' + (man.groups.length ? man.groups.join('、') : '无')),
            h('div', { style: { marginTop: 8 } },
              h(SButton, { variant: 'ghost', size: 'sm', onClick: load }, '刷新'))),
          h('div', { style: { ...card, ...col } },
            h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '② 委托名单（预授权，独立来源）'),
            h('div', { style: { color: T.text2, fontSize: 11, marginBottom: 6 } },
              '仅显示脱敏目标；撤销委托只移除本项来源，若人工名单原本允许，实际准入仍成立。'),
            grants.length === 0
              ? h('div', { style: { color: T.text3 } }, '当前机器人/数据根下没有适用的预授权')
              : grants.map(function (g) {
                return h('div', { key: g.id, style: { borderTop: '1px solid ' + T.borderLight, padding: '6px 0' } },
                  h('div', { style: { fontWeight: 600 } }, g.id + ' · ' + g.capability
                    + ' [' + (STATUS[g.status] || g.status) + ']'),
                  h('div', { style: { color: T.text2, fontSize: 11 } },
                    '目标 ' + g.targetMasked + ' · 版本 ' + (g.version || '1')
                    + ' · 到期 ' + (g.expiresAt ? new Date(g.expiresAt).toLocaleString() : '-')
                    + (g.quorum ? ' · 会签 ' + g.quorum + ' 人' : '')
                    + (g.otherSource ? ' · 仍由其他来源允许' : '')))
              }))),
        h('div', { style: card },
          h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '能力范围（未随之开放的能力一律保持拒绝）'),
          ((data && data.capabilities) || []).map(function (c) {
            return h('div', { key: c.id, style: { marginBottom: 6, color: T.text2 } },
              h('b', null, c.label + '（' + c.id + '）'), '：' + c.effect,
              h('div', { style: { color: T.text3, fontSize: 11 } }, '不随之开放：' + c.notIncluded))
          })),
        h('div', { style: card },
          h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '新增申请（只形成待批准记录，不授予权限）'),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
            h('select', { className: 'qqs-sel', value: cap, onChange: function (e) { setCap(e.target.value) } },
              h('option', { value: 'care.recall' }, 'care.recall 特别关心记忆召回'),
              h('option', { value: 'c2c.access' }, 'c2c.access care 模式私聊准入')),
            h('input', { className: 'qqs-input', placeholder: '宿主核验过的完整 32 位 openid', value: target,
              style: { minWidth: 260 }, onChange: function (e) { setTarget(e.target.value) } }),
            h('label', { style: { fontSize: 11, color: T.text2 } },
              h('input', { type: 'checkbox', checked: confirmed, onChange: function (e) { setConfirmed(e.target.checked) } }),
              ' 我确认此 ID 来自宿主核验记录，非昵称/备注推断'),
            h(SButton, { variant: 'primary', size: 'sm', disabled: busy, onClick: submit }, busy ? '提交中…' : '提交申请')),
          msg ? h('div', { style: { color: T.text2, marginTop: 6, fontSize: 11 } }, msg) : null,
          (data && data.requests && data.requests.length)
            ? h('div', { style: { marginTop: 8, color: T.text3, fontSize: 11 } },
              '待批准申请: ' + data.requests.slice(-5).map(function (r) {
                return r.targetMasked + '/' + r.capability + '/' + r.status
              }).join('；'))
            : null),
        h('div', { style: card },
          h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '最近脱敏审计'),
          (data && data.audit && data.audit.length)
            ? data.audit.slice(-10).reverse().map(function (a, i) {
              return h('div', { key: i, style: { color: T.text3, fontSize: 11 } },
                new Date(a.ts || Date.now()).toLocaleString() + ' · ' + (a.action || '')
                + ' · ' + (a.capability || '') + ' · ' + (a.result || '')
                + (a.ref ? ' · ref=' + a.ref : '') + (a.reason ? ' · ' + a.reason : ''))
            })
            : h('div', { style: { color: T.text3 } }, '暂无授权操作记录')))
    }

    function GroupAdminPanel(props) {
      var nsq = props && props.ns ? '?ns=' + encodeURIComponent(props.ns) : ''
      var [accts, setAccts] = useState(null)
      var [gid, setGid] = useState('')
      var [tab, setTab] = useState('join')
      var [joins, setJoins] = useState(null)
      var [mute, setMute] = useState(null)
      var [msg, setMsg] = useState('')
      var [busy, setBusy] = useState('')
      var [bindGid, setBindGid] = useState('')
      var [bindName, setBindName] = useState('')
      var [members, setMembers] = useState(null)
      var [muteSecs, setMuteSecs] = useState('60')
      var [muteTarget, setMuteTarget] = useState('')
      var [sendText, setSendText] = useState('')

      function loadMembers() {
        if (!gid) return
        fetch('/api/qqbot-settings/group/members_local' + nsq + (nsq ? '&' : '?') + 'gid=' + encodeURIComponent(gid)).then(function (r) { return r.json() }).then(function (d) {
          setMembers(d && d.ok ? (d.members || []) : [])
        }).catch(function () { setMembers([]) })
      }

      function loadAccounts() {
        fetch('/api/qqbot-settings/group/accounts' + nsq).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.error) { setMsg('群面板: ' + d.error); setAccts([]); return }
          var list = (d && Array.isArray(d.groups) ? d.groups : []).map(function (g) { return { gid: g.gid, name: g.name || '', from: g.from || '' } })
          setAccts(list)
          if (list.length && !gid) setGid(list[0].gid)
          else if (list.length === 0) { setJoins(null); setMute(null) }
        }).catch(function (e) { setMsg('群列表加载失败: ' + e.message) })
      }
      function refresh() {
        if (!gid) return
        if (tab === 'join') {
          fetch('/api/qqbot-settings/group/join_requests' + nsq + (nsq ? '&' : '?') + 'gid=' + encodeURIComponent(gid)).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.ok) setJoins(d); else setMsg((d && d.err && d.err.human) || '申请列表加载失败')
          }).catch(function (e) { setMsg('申请列表加载异常: ' + e.message) })
        } else if (tab === 'mute') {
          fetch('/api/qqbot-settings/group/mute_state' + nsq + (nsq ? '&' : '?') + 'gid=' + encodeURIComponent(gid)).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.ok) setMute(d); else setMsg((d && d.err && d.err.human) || '禁言状态加载失败')
          }).catch(function (e) { setMsg('禁言状态加载异常: ' + e.message) })
        }
      }
      useEffect(function () { loadAccounts() }, [])
      useEffect(function () { refresh(); loadMembers() }, [gid, tab])

      function doApprove(mid, op) {
        var reason = op === 'decline' ? window.prompt('拒绝理由(可留空)') : '-'
        if (op === 'decline' && reason === null) return
        setBusy('approve-' + mid)
        fetch('/api/qqbot-settings/group/approve', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ gid: gid, member_openid: mid, op: op, reason: reason || '' }, props.ns ? { ns: props.ns } : {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          setMsg((d && d.msg) || (d && d.err && d.err.human) || '审批失败')
          refresh()
        }).catch(function (e) { setBusy(''); setMsg('审批异常: ' + e.message) })
      }
      function doMute(mid, action, seconds) {
        var secs = action === 'mute' ? Math.round(Number(seconds || 600)) : 0
        setBusy('mute-' + mid)
        fetch('/api/qqbot-settings/group/mute', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ gid: gid, member_openid: mid, action: action, seconds: secs }, props.ns ? { ns: props.ns } : {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          setMsg((d && d.msg) || (d && d.err && d.err.human) || '操作失败')
          refresh()
        }).catch(function (e) { setBusy(''); setMsg('禁言异常: ' + e.message) })
      }
      function doBind() {
        var g = bindGid.trim()
        if (!g) { setMsg('先粘贴 group_openid'); return }
        fetch('/api/qqbot-settings/group/bind', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ gid: g, name: bindName.trim() }, props.ns ? { ns: props.ns } : {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) { setMsg('已登记群 ✓'); setBindGid(''); setBindName(''); loadAccounts() }
          else setMsg((d && d.error) || '绑定失败')
        }).catch(function (e) { setMsg('绑定异常: ' + e.message) })
      }
      function doSend() {
        var t = sendText.trim()
        if (!t) { setMsg('先输入要发送的内容'); return }
        setBusy('send')
        fetch('/api/qqbot-settings/group/send', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ gid: gid, text: t }, props.ns ? { ns: props.ns } : {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          setMsg((d && d.msg) || (d && d.err && d.err.human) || (d && d.error) || '发送结果未知')
          if (d && d.ok) setSendText('')
        }).catch(function (e) { setBusy(''); setMsg('发送异常: ' + e.message) })
      }

      var curTabMeta = null
      GROUP_TABS.forEach(function (t) { if (t.key === tab) curTabMeta = t })
      var curGroup = null
      ;(accts || []).forEach(function (a) { if (a.gid === gid) curGroup = a })
      var groupSelName = (curGroup && curGroup.name) ? curGroup.name : ''
      var groupSel = accts === null ? h('span', { style: { fontSize: T.fsSm, color: T.text3 } }, '群列表加载中…')
        : accts.length === 0 ? h('span', { style: { fontSize: T.fsSm, color: T.warn } }, '暂无群(事件累积/下方登记后出现)')
          : h('select', { className: 'qqs-inp', style: { padding: '3px 8px', maxWidth: 320, border: '1px solid ' + T.border, borderRadius: T.radius }, value: gid, onChange: function (e) { setGid(e.target.value); setMsg('') } },
            accts.map(function (a) {
              return h('option', { key: a.gid, value: a.gid }, (a.name ? a.name + ' · ' : '') + a.gid.slice(0, 12) + '…' + (a.from ? ' [' + a.from + ']' : ''))
            }))

      var joinCols = [
        { key: 'username', title: '昵称', width: '18%', render: function (v, r) { return h('span', { style: { fontWeight: 600 } }, v || '(未知)') } },
        { key: 'source', title: '来源', width: '10%', render: function (v, r) { return h('span', { style: { color: T.text2 } }, v || '-') } },
        { key: 'verify', title: '验证消息', render: function (v, r) { return h('span', { style: { color: T.text2 } }, v || '-') } },
        { key: 'risk', title: '风险', width: '18%', render: function (v, r) { return v ? h('span', { style: { color: T.danger } }, '⚠ ' + v) : h('span', { style: { color: T.text3 } }, '-') } },
        { key: 'op', title: '操作', width: '20%', render: function (v, r) {
          var busying = busy === 'approve-' + r.member_openid
          return h('span', { style: { display: 'inline-flex', gap: 6 } },
            h(SButton, { variant: 'primary', size: 'sm', disabled: !!busy, onClick: function () { doApprove(r.member_openid, 'approve') } }, busying ? '处理中…' : '通过'),
            h(SButton, { variant: 'danger', size: 'sm', disabled: !!busy, onClick: function () { doApprove(r.member_openid, 'decline') } }, '拒绝'))
        } },
      ]
      var joinRows = ((joins && joins.ok && joins.list) || []).map(function (j) {
        return {
          username: j.username || '(未知昵称)',
          source: j.apply_source === 'invited' ? '被邀请' : '主动申请',
          verify: j.verify_human || (j.verify_info && j.verify_info.verify_message) || (j.verify_info && j.verify_info.method) || '',
          risk: j.risk_tips || '',
          member_openid: j.member_openid,
        }
      })

      var muteMode = (mute && mute.data && mute.data.global_rule && mute.data.global_rule.mode) || 'none'
      var muteCols = [
        { key: 'username', title: '成员', width: '30%', render: function (v, r) { return h('span', { style: { fontWeight: 600 } }, v || String(r.member_openid).slice(0, 12)) } },
        { key: 'expire', title: '禁言至', render: function (v) { return h('span', { style: { color: T.text2 } }, v || '?') } },
        { key: 'op', title: '操作', width: '18%', render: function (v, r) {
          var busying = busy === 'mute-' + r.member_openid
          return h(SButton, { variant: 'ghost', size: 'sm', disabled: !!busy, onClick: function () { doMute(r.member_openid, 'unmute') } }, busying ? '处理中…' : '解除')
        } },
      ]
      var muteRows = (((mute && mute.data && mute.data.members) || [])).map(function (m) { return { username: m.username || '', member_openid: m.member_openid, expire: m.mute_expire_at || '' } })

      var body = null
      if (curTabMeta && curTabMeta.open === false) {
        body = h('div', null,
          h(StatusBar, { tone: 'danger', action: { label: '去开放平台申请', onClick: function () { window.open('https://q.qq.com', '_blank') } } }, curTabMeta.gateHuman || '该能力官方尚未开放'),
          h('div', { style: { border: '1px dashed ' + T.border, borderRadius: T.radius, padding: '24px', textAlign: 'center', color: T.text3, fontSize: T.fsSm } },
            '此功能位已预留 —— 官方开放接口后此处自动点亮, 无需等待插件更新'))
      } else if (!gid) {
        body = h(Empty, { icon: '👥', text: '先选择或登记一个群, 再查看/操作' })
      } else if (tab === 'send') {
        // 发消息: 以机器人身份直接向目标群发文本(面板=主人直发)
        body = h('div', null,
          h(StatusBar, { tone: 'info' }, '以机器人身份向「' + (groupSelName) + '」发消息 —— 内容会以 bot 名义出现在群里。'),
          h('textarea', { className: 'qqs-area', style: { width: '100%', minHeight: 90, marginTop: 8 }, placeholder: '输入要发的消息…(@某人 用 <@对方openid> 无斜杠 或 <qqbot-at-user id="对方openid" />)', value: sendText, onChange: function (e) { setSendText(e.target.value) } }),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 } },
            h(SButton, { variant: 'primary', disabled: busy === 'send', onClick: doSend }, busy === 'send' ? '发送中…' : '🚀 发送到群'),
            h('span', { style: { fontSize: T.fsSm, color: T.text3 } }, '已输 ' + sendText.length + '/2000 字')))
      } else if (tab === 'join') {
        body = joins === null ? h(Empty, { icon: '⏳', text: '加载中…' })
          : h('div', null,
            h(StatusBar, { tone: 'info' }, '数据来自 QQ 官方接口; 机器人需为群管理员。通过/拒绝将直接生效并写入审计日志。'),
            h(DataTable, { cols: joinCols, rows: joinRows, emptyText: '当前没有待审批的入群申请' }))
      } else if (tab === 'mute') {
        // 禁言页: ①选人禁言(本地成员清单) ②正在禁言中的成员(官方状态)
        var pickList = members === null ? h(Empty, { icon: '⏳', text: '加载成员中…' })
          : members.length === 0 ? h('div', { style: { border: '1px dashed ' + T.border, borderRadius: T.radius, padding: '12px', textAlign: 'center', color: T.text3, fontSize: T.fsSm } },
              '本地暂无成员记录 —— 让群友在群里说句话, 机器人就能记住他们, 之后这里可直接选人禁言(官方成员列表未开放)')
          : h('div', { style: { maxHeight: 260, overflowY: 'auto', border: '1px solid ' + T.border, borderRadius: T.radius } },
              members.map(function (m) {
                var busying = busy === 'mute-' + m.mid
                return h('div', { key: m.mid, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 10px', borderBottom: '1px solid ' + T.borderLight, fontSize: T.fsSm } },
                  h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, (m.name || '(未知名)') + ' · ' + m.mid.slice(0, 10) + '…'),
                  h('input', { className: 'qqs-inp', style: { width: 70, padding: '1px 6px', border: '1px solid ' + T.border, borderRadius: T.radius }, type: 'number', min: 1, defaultValue: muteSecs, onChange: function (e) { setMuteSecs(e.target.value) } }),
                  h('span', { style: { color: T.text3 } }, '分钟'),
                  h(SButton, { variant: 'danger', size: 'sm', disabled: !!busy, onClick: function () { doMute(m.mid, 'mute', Number(muteSecs || 60) * 60) } }, busying ? '处理中…' : '禁言'))
              }))
        body = mute === null ? h(Empty, { icon: '⏳', text: '加载中…' })
          : h('div', null,
            h('div', { style: { fontWeight: 700, fontSize: 13, margin: '10px 0 4px' } }, '① 选择成员禁言'),
            pickList,
            h('div', { style: { fontWeight: 700, fontSize: 13, margin: '14px 0 4px' } }, '② 正在禁言中(官方状态)'),
            h(StatusBar, { tone: 'info' }, '全员禁言: ' + (muteMode === 'always' ? '常开' : muteMode === 'schedule' ? '定时' : '关闭') + ' —— 只能操作普通成员, 群主/管理员不可禁。'),
            h(DataTable, { cols: muteCols, rows: muteRows, emptyText: '没有正在禁言的成员' }))
      } else if (tab === 'members') {
        // 成员信息: 红条(官方未开放)+ 本地兜底名单(见到的发言者)
        var memRows = (members || []).map(function (m) { return { name: m.name || '(未知名)', mid: m.mid, seen: new Date(m.lastSeen).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) } })
        var memCols = [
          { key: 'name', title: '昵称', width: '24%' },
          { key: 'mid', title: '成员 ID', render: function (v) { return h('span', { style: { color: T.text2, wordBreak: 'break-all' } }, v) } },
          { key: 'seen', title: '最近发言', width: '22%', render: function (v) { return h('span', { style: { color: T.text3 } }, v) } },
        ]
        body = h('div', null,
          h(StatusBar, { tone: 'danger', action: { label: '去开放平台申请', onClick: function () { window.open('https://q.qq.com', '_blank') } } }, '官方"群成员列表"接口尚未开放 —— 下方为本地兜底名单(机器人见过的发言者), 仅用于帮你认人。'),
          h('div', { style: { fontWeight: 700, fontSize: 13, margin: '10px 0 4px' } }, '本地成员清单(机器人见过的)'),
          h(DataTable, { cols: memCols, rows: memRows, emptyText: '暂无记录 —— 群友发言后自动出现' }))
      }

      return h('div', { style: { ...card, padding: '4px 0 12px', margin: '12px 0', overflow: 'hidden' } },
        h('div', { style: { padding: '12px 16px', borderBottom: '1px solid ' + T.border, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: T.fsTitle, fontWeight: 700 } }, '🛡 群管理'),
          h('span', { style: { fontSize: T.fsSm, color: T.text3 } }, '直连 QQ 官方, 面板操作 = 主人直发'),
          h('span', { style: { flex: 1 } }),
          h('span', { style: { fontSize: T.fsSm, color: T.text2 } }, '目标群'),
          groupSel,
          h(SButton, { variant: 'ghost', size: 'sm', onClick: refresh }, '刷新')),
        h('div', { style: { padding: '0 16px' } },
          h(TabBar, { items: GROUP_TABS.map(function (t) { return { key: t.key, label: t.label + (t.open ? '' : '(待开放)'), badge: t.key === 'join' ? joinRows.length : 0 } }), value: tab, onChange: function (k) { setTab(k); setMsg('') } })),
        h('div', { style: { padding: '0 16px' } }, body),
        h('div', { style: { margin: '12px 16px 0', borderTop: '1px solid ' + T.borderLight, paddingTop: 10, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: T.fsSm, color: T.text2 } }, '登记群(官方无"我的群列表", 手动粘贴):'),
          h('input', { className: 'qqs-inp', style: { width: 200, padding: '3px 8px', border: '1px solid ' + T.border, borderRadius: T.radius }, placeholder: 'group_openid', value: bindGid, onChange: function (e) { setBindGid(e.target.value) } }),
          h('input', { className: 'qqs-inp', style: { width: 100, padding: '3px 8px', border: '1px solid ' + T.border, borderRadius: T.radius }, placeholder: '备注(可选)', value: bindName, onChange: function (e) { setBindName(e.target.value) } }),
          h(SButton, { variant: 'primary', size: 'sm', onClick: doBind }, '绑定'),
          msg ? h('span', { style: { fontSize: T.fsSm, color: T.success } }, msg) : null))
    }

    // ── 2026-11-30 上下文与注入 / 违禁词 / 缓存清理（设置页 ⑭）──
    //   配置写 {dataRoot}/.qqbot-extensions/memory-config.json（扩展侧热读，不用重启）；
    //   违禁词写 {dataRoot}/.qqbot/style/banned.json（风格层按 mtime 热加载）；
    //   缓存走 scripts/storage.mjs（唯一实现，面板只触发）。
    function ContextInjectPanel(props) {
      var nsq = props && props.ns ? '?ns=' + encodeURIComponent(props.ns) : ''
      var [cfg, setCfg] = useState(null)
      var [words, setWords] = useState([])
      var [newWord, setNewWord] = useState('')
      var [wordMode, setWordMode] = useState('strip')
      var [wordTo, setWordTo] = useState('')
      var [memes, setMemes] = useState([])
      var [memesOn, setMemesOn] = useState(null)
      var [newMeme, setNewMeme] = useState('')
      var [newMemeWhen, setNewMemeWhen] = useState('')
      var [newMemeRisk, setNewMemeRisk] = useState('low')
      var [db, setDb] = useState(null)
      var [stats, setStats] = useState(null)
      var [msg, setMsg] = useState('')
      var [busy, setBusy] = useState('')
      var INJ = [
        ['memory', '长期记忆召回'], ['persona', '印象 / 熟识度 / 性格'], ['worldbook', '世界书设定'],
        ['pastProfile', '旧识画像'], ['style', '学来的说话习惯'], ['mood', '当下心情'],
        ['promise', '约定 / 承诺'], ['echo', '反重复（她刚说过的）'], ['sticker', '表情包提醒'],
        ['moodEcho', '情绪回响'], ['bedrock', '信条（底层守则）'],
      ]
      function load() {
        fetch('/api/qqbot-settings/ext-config?which=memory' + (nsq ? '&' + nsq.slice(1) : '')).then(function (r) { return r.json() }).then(function (d) {
          if (!d || !d.ok) { setMsg((d && d.error) || '读取记忆配置失败'); return }
          setCfg(d.config || {})
        }).catch(function (e) { setMsg('读取失败: ' + e.message) })
        fetch('/api/qqbot-settings/style-words' + nsq).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) setWords(d.words || [])
        }).catch(function () { })
        fetch('/api/qqbot-settings/memes' + nsq).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) { setMemes(d.memes || []); setMemesOn(d.memesOn === undefined ? null : d.memesOn) }
        }).catch(function () { })
      }
      function loadStats() {
        fetch('/api/qqbot-settings/storage-stats').then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) setStats(d.data || [])
        }).catch(function () { })
      }
      function loadDb() {
        setBusy('db')
        fetch('/api/qqbot-settings/db-health' + nsq).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          if (d && d.ok) setDb(d.health || null); else setMsg((d && d.error) || '记忆库体检失败')
        }).catch(function (e) { setBusy(''); setMsg('体检失败: ' + e.message) })
      }
      useEffect(function () { load(); loadStats(); loadDb() }, [])
      function injOn(k) { var inj = (cfg && cfg.inject) || {}; return inj[k] !== false }
      function setInj(k, v) {
        var c = Object.assign({}, cfg || {})
        var inj = Object.assign({}, c.inject || {})
        inj[k] = !!v
        c.inject = inj
        setCfg(c)
      }
      function setTop(k, v) { var c = Object.assign({}, cfg || {}); c[k] = v; setCfg(c) }
      function saveCfg() {
        if (!cfg) return
        setBusy('save'); setMsg('')
        var inj = {}
        INJ.forEach(function (x) { inj[x[0]] = injOn(x[0]) })
        inj.personaOnce = injOn('personaOnce')
        inj.deltaOnly = injOn('deltaOnly')
        var g = cfg.memoryGuard || {}
        var patch = {
          inject: inj,
          injectBudgetChars: Math.max(400, Number(cfg.injectBudgetChars) || 1200),
          memoryGuard: { enabled: g.enabled !== false, redactForNonOwner: g.redactForNonOwner !== false, blockDumpRequests: g.blockDumpRequests !== false },
        }
        fetch('/api/qqbot-settings/ext-config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ which: 'memory' }, props.ns ? { ns: props.ns } : {}, { patch: patch })) })
          .then(function (r) { return r.json() }).then(function (d) {
            setBusy('')
            if (d && d.ok) { setCfg(d.config || cfg); setMsg('已保存 ✓ 下一条消息生效') }
            else setMsg((d && d.error) || '保存失败')
          }).catch(function (e) { setBusy(''); setMsg('保存失败: ' + e.message) })
      }
      function addWord() {
        var w = String(newWord || '').trim()
        if (!w) { setMsg('先输入要屏蔽的词'); return }
        setBusy('word'); setMsg('')
        var payload = { op: 'add', word: w, mode: wordMode }
        if (wordMode === 'replace') payload.to = String(wordTo || '')
        fetch('/api/qqbot-settings/style-words', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign(payload, props.ns ? { ns: props.ns } : {})) })
          .then(function (r) { return r.json() }).then(function (d) {
            setBusy('')
            if (d && d.ok) { setWords(d.words || []); setNewWord(''); setWordTo(''); setMsg('违禁词已加入 ✓ 立即生效') }
            else setMsg((d && d.error) || '添加失败')
          }).catch(function (e) { setBusy(''); setMsg('添加失败: ' + e.message) })
      }
      function delWord(w) {
        setBusy('word-' + w)
        fetch('/api/qqbot-settings/style-words', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ op: 'remove', word: w }, props.ns ? { ns: props.ns } : {})) })
          .then(function (r) { return r.json() }).then(function (d) {
            setBusy('')
            if (d && d.ok) setWords(d.words || []); else setMsg((d && d.error) || '删除失败')
          }).catch(function (e) { setBusy(''); setMsg('删除失败: ' + e.message) })
      }
      function cleanNow() {
        setBusy('clean'); setMsg('')
        fetch('/api/qqbot-settings/cache-clean', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dryRun: false }) })
          .then(function (r) { return r.json() }).then(function (d) {
            setBusy('')
            if (d && d.ok && d.data) {
              var mb = Math.round((Number(d.data.freed) || 0) / 1024 / 1024)
              setMsg('已清理 ' + (d.data.count || 0) + ' 个文件，释放约 ' + mb + ' MB')
              loadStats()
            } else setMsg((d && d.error) || '清理失败')
          }).catch(function (e) { setBusy(''); setMsg('清理失败: ' + e.message) })
      }
      // ── 梗库：开关 / 加 / 删（梗文件与违禁词同目录，风格层按 mtime 热加载）──
      function toggleMemes() {
        var on = !(memesOn === true)
        setBusy('meme-on'); setMsg('')
        fetch('/api/qqbot-settings/memes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ op: 'toggle', on: on }, props.ns ? { ns: props.ns } : {})) })
          .then(function (r) { return r.json() }).then(function (d) {
            setBusy('')
            if (d && d.ok) { setMemesOn(d.memesOn === true); setMsg(d.memesOn ? '梗指南已开 ✓ 情境贴切时才会用' : '梗指南已关 ✓ 她不再玩梗') }
            else setMsg((d && d.error) || '切换失败')
          }).catch(function (e) { setBusy(''); setMsg('切换失败: ' + e.message) })
      }
      function addMeme() {
        var m = String(newMeme || '').trim()
        if (!m) { setMsg('先输入梗本体，如：破防了'); return }
        setBusy('meme'); setMsg('')
        var when = String(newMemeWhen || '').split(/[,，、\s]+/).filter(Boolean)
        fetch('/api/qqbot-settings/memes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ op: 'add', memes: [{ meme: m, when: when, risk: newMemeRisk }] }, props.ns ? { ns: props.ns } : {})) })
          .then(function (r) { return r.json() }).then(function (d) {
            setBusy('')
            if (d && d.ok) { setMemes(d.memes || []); setNewMeme(''); setNewMemeWhen(''); setMsg('梗已入库 ✓ 立即生效') }
            else setMsg((d && d.error) || '添加失败')
          }).catch(function (e) { setBusy(''); setMsg('添加失败: ' + e.message) })
      }
      function delMeme(id, meme) {
        setBusy('meme-' + id); setMsg('')
        fetch('/api/qqbot-settings/memes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ op: 'remove', ids: [id, meme] }, props.ns ? { ns: props.ns } : {})) })
          .then(function (r) { return r.json() }).then(function (d) {
            setBusy('')
            if (d && d.ok) { setMemes(d.memes || []); setMsg('已卸载这条梗') }
            else setMsg((d && d.error) || '删除失败')
          }).catch(function (e) { setBusy(''); setMsg('删除失败: ' + e.message) })
      }
      function maintainDb(vacuum) {
        setBusy('db-fix'); setMsg('')
        fetch('/api/qqbot-settings/db-maintain', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ vacuum: !!vacuum, keep: 5 }, props.ns ? { ns: props.ns } : {})) })
          .then(function (r) { return r.json() }).then(function (d) {
            setBusy('')
            if (d && d.ok && d.result) {
              setMsg('记忆库维护完成：检查点' + (d.result.checkpoint ? '✓' : '-') + ' · 备份' + (d.result.backup ? '✓' : '-') + ' · 保留 ' + (d.result.kept || 0) + ' 份')
              loadDb(); loadStats()
            } else setMsg((d && d.error) || '维护失败')
          }).catch(function (e) { setBusy(''); setMsg('维护失败: ' + e.message) })
      }
      var box = { border: '1px solid ' + T.border, borderRadius: T.radius, padding: '10px 12px', margin: '10px 0', background: T.bg2 || 'transparent' }
      var row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', margin: '4px 0' }
      var hint = { fontSize: T.fsSm, color: T.text3 }
      var injRows = INJ.map(function (x) {
        return h('label', { key: x[0], style: { display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 168, fontSize: T.fsSm, cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: injOn(x[0]), onChange: function (e) { setInj(x[0], e.target.checked) } }), x[1])
      })
      var totalBytes = 0
      ;(stats || []).forEach(function (s) { totalBytes += Number(s.bytes) || 0 })
      var statRows = (stats || []).map(function (s) {
        return h('div', { key: s.id, style: { ...row, justifyContent: 'space-between' } },
          h('span', { style: { fontSize: T.fsSm } }, s.name + (s.autoClean ? '' : '（只统计）')),
          h('span', { style: hint }, (s.files || 0) + ' 个 · ' + (Math.round((Number(s.bytes) || 0) / 1024 / 1024 * 10) / 10) + ' MB'))
      })
      return h('div', null,
        msg ? h('div', { style: { fontSize: T.fsSm, color: /失败|缺少/.test(msg) ? T.danger : T.success, margin: '4px 0' } }, msg) : null,
        h('div', { style: box },
          h('div', { style: { fontWeight: 700, fontSize: T.fs } }, '🧩 每轮注入什么（按你的喜好勾）'),
          h('div', { style: hint }, '新会话第一条会把这些块整套注入一次，之后只注入变化的部分（省 token）。不勾 = 这类内容永远不注入。'),
          h('div', { style: { margin: '8px 0', display: 'flex', flexWrap: 'wrap', gap: 6 } }, injRows),
          h('div', { style: row },
            h('label', { style: { fontSize: T.fsSm, display: 'inline-flex', gap: 4, alignItems: 'center' } },
              h('input', { type: 'checkbox', checked: injOn('personaOnce'), onChange: function (e) { setInj('personaOnce', e.target.checked) } }),
              '性格/印象一个会话只强调一次（推荐）')),
          h('div', { style: row },
            h('label', { style: { fontSize: T.fsSm, display: 'inline-flex', gap: 4, alignItems: 'center' } },
              h('input', { type: 'checkbox', checked: injOn('deltaOnly'), onChange: function (e) { setInj('deltaOnly', e.target.checked) } }),
              '增量注入（相同的记忆/块不重复发）')),
          h('div', { style: row },
            h('span', { style: { fontSize: T.fsSm } }, '每条消息注入总字数上限'),
            h('input', { className: 'qqs-inp', type: 'number', min: 400, step: 100, style: { width: 110, padding: '2px 6px' }, value: Number(cfg && cfg.injectBudgetChars) || 1200, onChange: function (e) { setTop('injectBudgetChars', Number(e.target.value) || 1200) } }),
            h('span', { style: hint }, '默认 1200；越小越省 token')),
          h('div', { style: row },
            h('span', { style: { fontSize: T.fsSm, fontWeight: 600 } }, '记忆审查'),
            h('label', { style: { fontSize: T.fsSm, display: 'inline-flex', gap: 4, alignItems: 'center' } },
              h('input', { type: 'checkbox', checked: ((cfg && cfg.memoryGuard) || {}).enabled !== false, onChange: function (e) { var g = Object.assign({}, (cfg && cfg.memoryGuard) || {}); g.enabled = e.target.checked; setTop('memoryGuard', g) } }),
              '开启（非主人套记忆时遮蔽手机号/证件/地址等，不一刀切）')),
          h('div', { style: row },
            h(SButton, { variant: 'primary', size: 'sm', disabled: busy === 'save', onClick: saveCfg }, busy === 'save' ? '保存中…' : '保存注入设置')))
        ,
        h('div', { style: box },
          h('div', { style: { fontWeight: 700, fontSize: T.fs } }, '🚫 违禁词（她绝不会说出口的词）'),
          h('div', { style: hint }, '与插件里的「额外违禁词」合并生效；词表落 .qqbot/style/banned.json，改完立即热加载。模式：删掉=从回复里抹掉 / 替换=换成指定词 / 只提醒=留着但记一笔。'),
          h('div', { style: { margin: '6px 0', display: 'flex', flexWrap: 'wrap', gap: 6 } },
            (words || []).map(function (w) {
              var txt = typeof w === 'string' ? w : (w && w.w) || ''
              if (!txt) return null
              var md = (typeof w === 'object' && w && w.mode) || 'strip'
              var mdLabel = md === 'flag' ? '只提醒' : (md === 'replace' ? '→' + ((w && w.to) || '空') : '删掉')
              return h('span', { key: txt, style: { display: 'inline-flex', alignItems: 'center', gap: 4, border: '1px solid ' + T.border, borderRadius: 999, padding: '1px 8px', fontSize: T.fsSm } },
                txt,
                h('span', { style: { fontSize: 10, color: T.text3 } }, mdLabel),
                h('span', { style: { cursor: 'pointer', color: T.danger, fontWeight: 700 }, title: '删除', onClick: function () { if (busy !== 'word-' + txt) delWord(txt) } }, '×'))
            }),
            (!words || words.length === 0) ? h('span', { style: hint }, '还没有自定义违禁词') : null),
          h('div', { style: row },
            h('input', { className: 'qqs-inp', style: { width: 200, padding: '3px 8px' }, placeholder: '输入要屏蔽的词，如：作为AI', value: newWord, onChange: function (e) { setNewWord(e.target.value) }, onKeyDown: function (e) { if (e.key === 'Enter') addWord() } }),
            h('select', { className: 'qqs-inp', style: { padding: '3px 6px', fontSize: T.fsSm }, value: wordMode, onChange: function (e) { setWordMode(e.target.value) } },
              h('option', { value: 'strip' }, '删掉'),
              h('option', { value: 'replace' }, '替换'),
              h('option', { value: 'flag' }, '只提醒')),
            wordMode === 'replace' ? h('input', { className: 'qqs-inp', style: { width: 120, padding: '3px 8px' }, placeholder: '换成什么', value: wordTo, onChange: function (e) { setWordTo(e.target.value) } }) : null,
            h(SButton, { variant: 'primary', size: 'sm', disabled: busy === 'word', onClick: addWord }, '加入违禁词')))
        ,
        h('div', { style: box },
          h('div', { style: { fontWeight: 700, fontSize: T.fs } }, '🎭 梗库（她掌握的梗）'),
          h('div', { style: row },
            h('label', { style: { fontSize: T.fsSm, display: 'inline-flex', gap: 4, alignItems: 'center' } },
              h('input', { type: 'checkbox', checked: memesOn === true, disabled: busy === 'meme-on', onChange: toggleMemes }),
              '开启梗指南'),
            h('span', { style: hint }, memesOn === null ? '（当前未单独设置，沿用插件配置）' : (memesOn ? '情境贴切时才塞 1 条，宁缺毋滥' : '已关：她不会主动玩梗'))),
          h('div', { style: { margin: '6px 0', display: 'flex', flexWrap: 'wrap', gap: 6 } },
            (memes || []).map(function (m) {
              var id = String((m && m.id) || '')
              var name = String((m && m.meme) || '')
              if (!name) return null
              return h('span', { key: id || name, title: (m.origin || '') + (m.when && m.when.length ? '｜场景：' + m.when.join('/') : ''), style: { display: 'inline-flex', alignItems: 'center', gap: 4, border: '1px solid ' + T.border, borderRadius: 999, padding: '1px 8px', fontSize: T.fsSm } },
                name,
                h('span', { style: { fontSize: 10, color: (m.risk === 'high' ? T.danger : (m.risk === 'mid' ? T.warn : T.text3)) } }, m.risk || 'low'),
                h('span', { style: { cursor: 'pointer', color: T.danger, fontWeight: 700 }, title: '卸载这条梗', onClick: function () { if (busy !== 'meme-' + id) delMeme(id, name) } }, '×'))
            }),
            (!memes || memes.length === 0) ? h('span', { style: hint }, '库里还没有梗（全部载入后才会按情境挑）') : null),
          h('div', { style: row },
            h('input', { className: 'qqs-inp', style: { width: 150, padding: '3px 8px' }, placeholder: '梗本体，如：破防了', value: newMeme, onChange: function (e) { setNewMeme(e.target.value) } }),
            h('input', { className: 'qqs-inp', style: { width: 200, padding: '3px 8px' }, placeholder: '适用场景（逗号分隔）如：被戳中,绷不住', value: newMemeWhen, onChange: function (e) { setNewMemeWhen(e.target.value) }, onKeyDown: function (e) { if (e.key === 'Enter') addMeme() } }),
            h('select', { className: 'qqs-inp', style: { padding: '3px 6px', fontSize: T.fsSm }, value: newMemeRisk, onChange: function (e) { setNewMemeRisk(e.target.value) } },
              h('option', { value: 'low' }, '安全'),
              h('option', { value: 'mid' }, '轻微阴阳'),
              h('option', { value: 'high' }, '慎用')),
            h(SButton, { variant: 'primary', size: 'sm', disabled: busy === 'meme', onClick: addMeme }, '装入梗库')))
        ,
        h('div', { style: box },
          h('div', { style: { fontWeight: 700, fontSize: T.fs } }, '🗄 记忆库体检 / 备份'),
          h('div', { style: hint }, db ? ('schema v' + db.schemaVersion + ' · 完整性 ' + (db.integrity || '-') + ' · 记忆 ' + ((db.tables && db.tables.mem) || 0) + ' 条 / 台账 ' + ((db.tables && db.tables.chat) || 0) + ' 条 · 碎片 ' + Math.round((Number(db.freeRatio) || 0) * 100) + '% · ' + (db.verdict || '')) : '正在体检…'),
          h('div', { style: row },
            h(SButton, { variant: 'primary', size: 'sm', disabled: busy === 'db-fix', onClick: function () { maintainDb(false) } }, busy === 'db-fix' ? '维护中…' : '检查点 + 备份(留5份)'),
            h(SButton, { variant: 'ghost', size: 'sm', onClick: loadDb }, '重新体检'),
            db && db.healthy === false ? h(SButton, { variant: 'danger', size: 'sm', disabled: busy === 'db-fix', onClick: function () { maintainDb(true) } }, '整理碎片(VACUUM)') : null))
        ,
        h('div', { style: box },
          h('div', { style: { fontWeight: 700, fontSize: T.fs } }, '🧹 缓存清理（截图/OCR/转码这些过程文件）'),
          h('div', { style: hint }, '只清 config/storage.json 里登记、且过了保留期的过程性文件；模型权重、记忆库、聊天台账都不动。当前占用约 ' + (Math.round(totalBytes / 1024 / 1024 * 10) / 10) + ' MB。'),
          h('div', { style: { margin: '6px 0' } }, statRows.length ? statRows : h('div', { style: hint }, '正在统计…')),
          h('div', { style: row },
            h(SButton, { variant: 'danger', size: 'sm', disabled: busy === 'clean', onClick: cleanNow }, busy === 'clean' ? '清理中…' : '清理过期缓存'),
            h(SButton, { variant: 'ghost', size: 'sm', onClick: loadStats }, '刷新占用')))
      )
    }

    var API_LIST = '/api/qqbot-settings/stickers'
    var API_IMG = '/api/qqbot-settings/sticker-img?id='
    var API_BATCH = '/api/qqbot-settings/stickers/batch'
    var API_IMPORT = '/api/qqbot-settings/stickers/import'
    var LAYER_LABEL = { candidate: '待整理', library: '收藏', trash: '回收站' }

    function Lightbox(props) {
      var it = props.item || {}
      var lbDD = props.storeDir || ''
      var [tagsText, setTagsText] = useState((it.tags || []).join('，'))
      var [desc, setDesc] = useState(it.desc || '')
      var [saved, setSaved] = useState('')
      function doBatch(op, extra) {
        fetch(API_BATCH, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ op: op, ids: [it.id], dataDir: lbDD || undefined }, extra || {})),
        }).then(function (r) { return r.json() }).then(function () { setSaved(op === 'tag' ? '已保存 ✓' : (op === 'promote' ? '已移入收藏 ✓' : '已送回收站 ✓')); props.onChanged && props.onChanged() }).catch(function (e) { setSaved('失败:' + e.message) })
      }
      return h('div', { style: { position: 'fixed', inset: 0, background: '#000c', zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { props.onClose() } },
        h('div', { className: 'qqs-modal', style: { background: '#22252e', borderRadius: 12, padding: 14, maxWidth: 560, width: '92%', maxHeight: '88vh', overflow: 'auto' }, onClick: function (e) { e.stopPropagation() } },
          h('img', { src: API_IMG + encodeURIComponent(it.id) + (lbDD ? '&dataDir=' + encodeURIComponent(lbDD) : ''), style: { maxWidth: '100%', maxHeight: '46vh', borderRadius: 8, display: 'block', margin: '0 auto', objectFit: 'contain' } }),
          h('p', { style: { fontSize: 12, color: '#999' } }, '图号 ' + it.id.slice(0, 8) + ' · ' + (LAYER_LABEL[it.layer] || it.layer) + ' · 用过 ' + (it.useCount || 0) + ' 次'),
          h('div', { style: { fontSize: 13, margin: '4px 0' } }, '标签(逗号或空格分开都行,自动去重):'),
          h('input', { className: 'qqs-inp', style: { width: '100%', padding: '4px 8px' }, value: tagsText, onChange: function (e) { setTagsText(e.target.value) } }),
          h('div', { style: { fontSize: 13, margin: '6px 0 2px' } }, '描述(一句话说明画面和适合场合):'),
          h('textarea', { className: 'qqs-area', style: { width: '100%', minHeight: 54 }, value: desc, onChange: function (e) { setDesc(e.target.value) } }),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '6px 0', fontSize: 12, color: '#aaa' } },
            h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', direction: 'rtl', textAlign: 'left' } }, it.path || ''),
            h('button', { className: 'qqs-btn', style: { padding: '2px 8px', fontSize: 12 }, onClick: function () { try { navigator.clipboard.writeText(it.path || '').then(function () { setSaved('原路径已复制 ✓') }).catch(function () { setSaved('复制失败') }) } catch (e2) { setSaved('复制失败:' + e2.message) } } }, '复制原路径')),
          h('div', { style: { marginTop: 8, display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h('button', { className: 'qqs-btn', onClick: function () { doBatch('tag', { tags: tagsText.split(/[,，\s]+/).map(function (s) { return s.trim() }).filter(Boolean), desc: desc }) } }, '保存'),
            it.layer !== 'library' ? h('button', { className: 'qqs-btn', onClick: function () { doBatch('promote') } }, '移入收藏') : null,
            it.layer !== 'trash' ? h('button', { className: 'qqs-btn', onClick: function () { doBatch('trash') } }, '送回收站') : null,
            it.layer === 'trash' ? h('button', { className: 'qqs-btn', onClick: function () { doBatch('restore') } }, '恢复') : null,
            saved ? h('span', { style: { fontSize: 12, color: '#2f9e44' } }, saved) : null,
            h('button', { className: 'qqs-btn', onClick: function () { props.onClose() } }, '关闭'))))
    }

    function ImportPanel(props) {
      var ipDD = props.storeDir || ''
      var [text, setText] = useState('')
      var [fileMsg, setFileMsg] = useState('')
      var [result, setResult] = useState('')
      var fileInput = React.useRef(null)
      function doImport(extra) {
        setResult('导入中…')
        fetch(API_IMPORT, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({}, extra, ipDD ? { dataDir: ipDD } : {})) })
          .then(function (r) { return r.json() }).then(function (d) {
            var rs = (d && d.results) || []
            var ok = 0, dup = 0, err = 0, errList = []
            rs.forEach(function (x) { if (x.status === 'new') ok += 1; else if (x.status === 'dup') dup += 1; else { err += 1; if (errList.length < 5) errList.push(x.ref) } })
            setResult('完成: 新增 ' + ok + ' 张, 已有跳过 ' + dup + ' 张' + (err ? ', 失败 ' + err + ' 张(' + errList.join('; ') + ')' : ''))
          }).catch(function (e) { setResult('失败:' + e.message) })
      }
      function pickFiles() {
        var files = fileInput.current && fileInput.current.files ? Array.from(fileInput.current.files).slice(0, 20) : []
        if (!files.length) return
        setFileMsg('读取中 ' + files.length + ' 个文件…')
        var reads = files.map(function (f) {
          return new Promise(function (res) {
            var rd = new FileReader()
            rd.onload = function () {
              var b64 = String(rd.result || '').split(',')[1] || ''
              res({ name: f.name, dataBase64: b64 })
            }
            rd.onerror = function () { res(null) }
            rd.readAsDataURL(f)
          })
        })
        Promise.all(reads).then(function (list) {
          var filesArr = list.filter(Boolean)
          setFileMsg('')
          doImport({ files: filesArr })
        })
      }
      return h('div', { style: { position: 'fixed', inset: 0, background: '#000c', zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { props.onClose() } },
        h('div', { className: 'qqs-modal', style: { background: '#22252e', borderRadius: 12, padding: 14, maxWidth: 520, width: '92%' }, onClick: function (e) { e.stopPropagation() } },
          h('h3', { style: { marginTop: 0 } }, '导入表情包'),
          h('div', null,
            h('input', { className: 'qqs-inp', ref: fileInput, type: 'file', accept: 'image/*', multiple: true }),
            h('button', { className: 'qqs-btn', style: { marginLeft: 8 }, onClick: pickFiles }, '上传所选图片')),
          h('p', { style: { fontSize: 12, color: '#999' } }, '或粘贴每行一个：图片URL 或 电脑上的图片路径'),
          h('textarea', { className: 'qqs-area', style: { width: '100%', minHeight: 70 }, value: text, placeholder: 'https://… 或 D:\\…\\xx.jpg', onChange: function (e) { setText(e.target.value) } }),
          h('div', { style: { margin: '6px 0' } },
            h('button', { className: 'qqs-btn', onClick: function () {
              var lines = text.split('\n').map(function (s) { return s.trim() }).filter(Boolean)
              var urls = lines.filter(function (x) { return /^https?:\/\//i.test(x) })
              var paths = lines.filter(function (x) { return !/^https?:\/\//i.test(x) })
              doImport({ urls: urls, paths: paths })
            } }, '导入粘贴的内容')),
          fileMsg ? h('p', { style: { fontSize: 12 } }, fileMsg) : null,
          result ? h('p', { style: { fontSize: 13, color: '#2f9e44' } }, result) : null,
          h('div', { style: { textAlign: 'right', marginTop: 8 } }, h('button', { className: 'qqs-btn', onClick: function () { props.onClose() } }, '关闭'))))
    }

    function GalleryPage(props) {
      // 多账号: 图库按当前账号 dataDir(各号各库)
      var DD = props && props.acct && props.acct.dataDir ? String(props.acct.dataDir) : ''
      var [items, setItems] = useState([])
      var [layer, setLayer] = useState('')
      var [untagged, setUntagged] = useState(false)
      var [q, setQ] = useState('')
      var [sel, setSel] = useState([])
      var [box, setBox] = useState(null)
      var [imp, setImp] = useState(false)
      var gridRef = React.useRef(null)
      var suppressRef = React.useRef(false)
      var [mq, setMq] = useState(null)
      var selDownRef = React.useRef(false)

      function onGridDown(e) {
        if (e.button !== 0) return
        if (selDownRef.current) return
        selDownRef.current = true
        try { if (e.target && e.target.closest && e.target.closest('input,textarea,button,select,label,a,[data-sel-card]')) { selDownRef.current = false; return } } catch (e2) {}
        var sx = e.clientX, sy = e.clientY, moved = false
        function move(ev) {
          var dx = ev.clientX - sx, dy = ev.clientY - sy
          if (!moved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) moved = true
          if (moved) setMq({ x0: Math.min(sx, ev.clientX), y0: Math.min(sy, ev.clientY), x1: Math.max(sx, ev.clientX), y1: Math.max(sy, ev.clientY) })
        }
        function up(ev) {
          window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); setMq(null); selDownRef.current = false
          if (moved && gridRef.current) {
            suppressRef.current = true
            var r = { x0: Math.min(sx, ev.clientX), y0: Math.min(sy, ev.clientY), x1: Math.max(sx, ev.clientX), y1: Math.max(sy, ev.clientY) }
            var hits = []
            Array.prototype.forEach.call(gridRef.current.children, function (el, i) {
              var b = el.getBoundingClientRect()
              var cx = b.left + b.width / 2, cy = b.top + b.height / 2
              if (cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1) { var it = items[i]; if (it) hits.push(it.id) }
            })
            if (hits.length) setSel(function (s) { return ev.shiftKey ? Array.from(new Set(s.concat(hits))) : hits })
            setTimeout(function () { suppressRef.current = false }, 80)
          }
        }
        window.addEventListener('mousemove', move); window.addEventListener('mouseup', up)
      }
      var [msg, setMsg] = useState('')

      function load(quiet) {
        // 回收站层必须带 includeTrash=1, 否则 queryAll 默认滤掉 trash(既有坑: 回收站一直显示空)
        var url = API_LIST + '?layer=' + encodeURIComponent(layer) + (layer === 'trash' ? '&includeTrash=1' : '') + (untagged ? '&untagged=1' : '') + '&q=' + encodeURIComponent(q) + (DD ? '&dataDir=' + encodeURIComponent(DD) : '')
        fetch(url).then(function (r) { return r.json() }).then(function (d) {
          if (d && Array.isArray(d.items)) {
            setItems(d.items)
            if (!quiet) setSel([])
          }
        }).catch(function (e) { if (!quiet) setMsg('加载失败:' + e.message) })
      }
      useEffect(function () { load(true) }, [layer, untagged, q])
      // 自动刷新: 后台机器人持续收藏/改动时, 页面每 6 秒同步一次(不打断勾选)
      useEffect(function () {
        var t = setInterval(function () { load(true) }, 6000)
        return function () { clearInterval(t) }
      }, [layer, untagged, q])

      function toggle(id) { setSel(function (s) { return s.includes(id) ? s.filter(function (x) { return x !== id }) : s.concat(id) }) }
      function batch(op, extra) {
        if (!sel.length) return
        fetch(API_BATCH, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Object.assign({ op: op, ids: sel, dataDir: DD || undefined }, extra || {})),
        }).then(function (r) { return r.json() }).then(function (d) {
          setMsg((d && d.total !== undefined ? '已处理 ' + d.ok + '/' + d.total : '完成') + ' ✓')
          load()
        }).catch(function (e) { setMsg('操作失败:' + e.message) })
      }

      var pills = [['', '全部'], ['candidate', '待整理'], ['library', '收藏'], ['trash', '回收站']]
      return h('div', { className: 'qqs-panel', onMouseDown: onGridDown, style: { maxWidth: 1080, width: '100%', userSelect: 'none' } },
        h('h2', null, '表情包图库'),
        h('div', { className: 'qqs-toolbar', style: {} },
          pills.map(function (p) {
            return h('button', { className: 'qqs-btn', key: p[0], style: { padding: '3px 10px', fontWeight: layer === p[0] ? 700 : 400 }, onClick: function () { setLayer(p[0]) } }, p[1])
          }),
          h('input', { className: 'qqs-inp', placeholder: '搜标签/描述…', value: q, style: { flex: 1, minWidth: 140 }, onChange: function (e) { setQ(e.target.value) } }),
          h('label', { style: { fontSize: 13, whiteSpace: 'nowrap' } }, h('input', { type: 'checkbox', className: 'qqs-cb', checked: untagged, onChange: function (e) { setUntagged(e.target.checked) } }), ' 只看没打标的'),
          h('button', { className: 'qqs-btn', onClick: function () { setImp(true) } }, '导入'),
          h('button', { className: 'qqs-btn', onClick: load }, '刷新'),
          // [qqbot-mod] sticker-purge
          layer === 'trash' ? h('button', {
            className: 'qqs-btn',
            style: { color: '#c92a2a', borderColor: '#c92a2a66', fontWeight: 700 },
            title: '把回收站里的图彻底删掉（不可恢复）',
            onClick: function () {
              var _n = items.length
              if (!_n) { setMsg('回收站已经是空的'); return }
              if (!confirm('⚠️ 将彻底删除回收站里的 ' + _n + ' 张图（含索引与文件），不可恢复。\n确定清空？')) return
              fetch('/api/qqbot-settings/stickers/trash-purge', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ dataDir: DD || undefined }),
              }).then(function (r) { return r.json() }).then(function (d) {
                setMsg(d && d.ok ? ('回收站已清空，删除 ' + (d.purged !== undefined ? d.purged : _n) + ' 张 ✓') : ('清空失败：' + ((d && d.error) || '未知错误')))
                load()
              }).catch(function (e) { setMsg('清空失败：' + e.message) })
            },
          }, '🧹 清空回收站') : null),
        h('p', { style: { fontSize: 12, color: 'var(--qqs-text2,#888)' } }, '共 ' + items.length + ' 张。点图看大图并编辑标签/描述;勾选后底部批量操作。'),
        items.length === 0 ? h('p', { style: { color: 'var(--qqs-text2,#888)', padding: 20, textAlign: 'center' } }, '这里还没有图' + (untagged ? '(没有未打标的图了 🎉)' : '，点右上角「导入」或等群里发图自动收藏')) : null,
        h('div', { ref: gridRef, onMouseDown: onGridDown, style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(104px,1fr))', gap: 14, padding: 14, userSelect: 'none', cursor: 'crosshair', minHeight: 120 } },
          items.map(function (it) {
            var on = sel.includes(it.id)
            return h('div', { key: it.id, 'data-sel-card': true, className: 'qqs-card', style: { position: 'relative', border: '1px solid ' + (on ? '#2f9e44' : '#8883'), borderRadius: 8, overflow: 'hidden', cursor: 'pointer' }, onClick: function () { if (suppressRef.current) return; setBox(it) } },
              h('img', { src: API_IMG + encodeURIComponent(it.id) + (DD ? '&dataDir=' + encodeURIComponent(DD) : ''), style: { width: '100%', height: 104, objectFit: 'cover', display: 'block' } }),
              h('input', { type: 'checkbox', className: 'qqs-cb', checked: on, style: { position: 'absolute', left: 4, top: 4 }, onClick: function (e) { e.stopPropagation(); toggle(it.id) } }),
              it.tags && it.tags.length ? h('span', { style: { position: 'absolute', left: 4, bottom: 2, fontSize: 10, color: '#fff', background: '#0009', borderRadius: 4, padding: '0 4px', maxWidth: '80%', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, it.tags[0]) : null,
              it.layer === 'library' ? h('span', { style: { position: 'absolute', right: 4, bottom: 2, fontSize: 10, color: '#ffd43b' } }, '★') : null,
              it.layer === 'trash' ? h('span', { style: { position: 'absolute', right: 4, bottom: 2, fontSize: 10, color: '#ffa94d' } }, '回收站') : null)
          })),
        h('div', { style: { height: 120, cursor: 'crosshair', userSelect: 'none' } }),
        sel.length ? h('div', { style: { position: 'sticky', bottom: 8, marginTop: 10, background: 'rgba(255,255,255,.86)', border: '1px solid #00000030', borderRadius: 12, padding: '8px 12px', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', boxShadow: '0 6px 22px rgba(0,0,0,.18)', backdropFilter: 'blur(4px)' } },
          h('span', { style: { fontWeight: 800, color: 'var(--qqs-text,#171a21)' } }, '已选 ' + sel.length + ' 张'),
          layer !== 'trash' ? h('button', { onClick: function () { batch('promote') }, style: { font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: 9, border: '1px solid #2f9e4499', background: 'rgba(47,158,68,.12)', color: '#1d7a31', fontWeight: 700, fontSize: 13 } }, '移入收藏 ★') : null,
          layer !== 'trash' ? h('button', { onClick: function () { batch('trash') }, style: { font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: 9, border: '1px solid #e8590c99', background: 'rgba(232,89,12,.12)', color: '#c2450a', fontWeight: 700, fontSize: 13 } }, '送回收站') : null,
          layer === 'trash' ? h('button', { onClick: function () { batch('restore') }, style: { font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: 9, border: '1px solid #2f9e4499', background: 'rgba(47,158,68,.12)', color: '#1d7a31', fontWeight: 700, fontSize: 13 } }, '恢复') : null,
          h('button', { onClick: function () { setSel([]) }, style: { font: 'inherit', cursor: 'pointer', padding: '4px 12px', borderRadius: 9, border: '1px solid #00000030', background: 'rgba(255,255,255,.7)', color: 'var(--qqs-text,#444)', fontWeight: 600, fontSize: 13 } }, '取消')) : null,
        mq ? h('div', { style: { position: 'fixed', left: mq.x0, top: mq.y0, width: Math.max(0, mq.x1 - mq.x0), height: Math.max(0, mq.y1 - mq.y0), border: '1px dashed #5b9dff', background: '#5b9dff22', pointerEvents: 'none', zIndex: 500 } }) : null,
        msg ? h('p', { style: { fontSize: 13, color: '#2f9e44' } }, msg) : null,
        box ? h(Lightbox, { item: box, storeDir: DD || undefined, onClose: function () { setBox(null); load() }, onChanged: load }) : null,
        imp ? h(ImportPanel, { storeDir: DD || undefined, onClose: function () { setImp(false); load() } }) : null)
    }

    // ── 任务管理页(管理 AI 在 QQ 会话里建的任务: 定时/窗口/事件) ──
    var API_TIMERS = '/api/qqbot-settings/timers'
    function fmtWhen(job) {
      if (job.kind === 'daily') return '每天 ' + (job.atTime || '??:??')
      if (job.kind === 'once' && job.dueAt) {
        var d = new Date(job.dueAt)
        var p2 = function (n) { return n < 10 ? '0' + n : '' + n }
        return '一次性 · ' + d.getFullYear() + '/' + p2(d.getMonth() + 1) + '/' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
      }
      if (job.kind === 'window') return (job.from || '??') + '-' + (job.to || '??') + ' · 每天 ' + (job.perDay || 1) + ' 次'
      if (job.kind === 'any') return (job.from || '??') + '-' + (job.to || '??') + ' 或事件'
      if (job.kind === 'event') {
        var kws = job.event && Array.isArray(job.event.keywords) ? job.event.keywords.join('/') : ''
        return '等「' + (kws || '?') + '」出现'
      }
      return job.kind === 'once' ? '一次性' : '每天'
    }
    // ── 定时唤醒编辑(原设置页④区, 并入定时任务页): config.schedule.targets 分组 ──
    // 保存走 im-qqbot settings ns 全量 patch(与设置页同构, 防覆盖掉其它字段), live 热更新。
    // 聊天对象数据源(2026-09-05 统一): 群只列"活的"(host 已用官方 info 剔除注销群, 显示真群名);
    //   私聊用台账昵称, 缺名时用本地成员表(同 openid 在群里出现过的昵称)补 —— 不再露裸 id。
    function fetchChatTargets(acct) {
      var ns = acct && acct.ns && acct.ns !== 'im-qqbot' ? String(acct.ns) : ''
      var dd = acct && acct.dataDir ? String(acct.dataDir) : ''
      var qNs = ns ? '?ns=' + encodeURIComponent(ns) : ''
      var qDD = dd ? '?dataDir=' + encodeURIComponent(dd) : ''
      var qM = ns ? ('?ns=' + encodeURIComponent(ns)) : '' // members_local 不带 gid = 全部成员
      return Promise.all([
        fetch('/api/qqbot-settings/group/accounts' + qNs).then(function (r) { return r.json() }).catch(function () { return {} }),
        fetch('/api/qqbot-settings/known-chats' + qDD).then(function (r) { return r.json() }).catch(function () { return {} }),
        fetch('/api/qqbot-settings/group/members_local' + qM).then(function (r) { return r.json() }).catch(function () { return {} }),
      ]).then(function (rs) {
        var groups = ((rs[0] && rs[0].groups) || []).map(function (g) {
          return { scope: 'group', id: g.gid, name: g.name || '', lastSeen: g.lastAt || 0, count: 0 }
        })
        var known = ((rs[1] && rs[1].chats) || [])
        // 成员表: mid -> 最近昵称(给私聊/无台账名时补名)
        var nameByMid = {}
        ;((rs[2] && rs[2].members) || []).forEach(function (m) {
          if (m.mid && m.name) {
            var old = nameByMid[m.mid]
            if (!old || m.lastSeen > old.ts) nameByMid[m.mid] = { name: m.name, ts: m.lastSeen || 0 }
          }
        })
        var c2c = []
        var seen = {}
        known.forEach(function (c) {
          if (c.scope !== 'c2c' || !c.id || seen[c.id]) return
          seen[c.id] = 1
          var nm = c.name || (nameByMid[c.id] && nameByMid[c.id].name) || ''
          c2c.push({ scope: 'c2c', id: c.id, name: nm, lastSeen: c.lastSeen || 0, count: c.count || 0 })
        })
        // 只列真·私聊过的人(known-chats scope=c2c): 群成员没有可私聊会话(dsh 一会话一对象),
        // 且群 member_openid 与 c2c openid 不同域, 补进来定时发私聊必失败 —— 不混入。
        c2c.sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0) })
        return { group: groups, c2c: c2c }
      })
    }
    function WakeEditor(props) {
      // 多账号: 定时唤醒按当前账号 ns 读写; 表格=拍平行视图(行=对象×时刻), 存储仍是 targets 分组
      var _wkNs = props && props.acct && props.acct.ns && props.acct.ns !== 'im-qqbot' ? String(props.acct.ns) : ''
      var [cfg, setCfg] = useState(null)
      var [rev, setRev] = useState(undefined)
      var [knownChats, setKnownChats] = useState(null)
      var [msg, setMsg] = useState('')
      // 视图态: 筛选 tab + 对象搜索词(纯视图过滤)
      var [filter, setFilter] = useState('all') // all|group|c2c
      var [search, setSearch] = useState('')

      function load() {
        fetch(READ + (_wkNs ? '?ns=' + encodeURIComponent(_wkNs) : '')).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.value) { setCfg(d.value); setRev(d.revision); setMsg('') }
          else { setMsg('读取失败: ' + JSON.stringify(d)) }
        }).catch(function (e) { setMsg('读取异常: ' + e.message) })
      }
      useEffect(function () { load() }, [])
      useEffect(function () {
        fetchChatTargets(props.acct).then(function (t) {
          var list = (t.group || []).concat(t.c2c || [])
          setKnownChats(list)
        }).catch(function () {})
      }, [])
      function targets() { return (cfg && cfg.schedule && Array.isArray(cfg.schedule.targets)) ? cfg.schedule.targets : [] }
      function setTargets(list) {
        setCfg(function (c) {
          var base = c || {}
          var s = (base.schedule && typeof base.schedule === 'object') ? base.schedule : {}
          return { ...base, schedule: Object.assign({}, s, { targets: list }) }
        })
      }

      // ── 拍平行行模型: [{tgIndex, tg, task}] ──
      function rows() {
        var out = []
        targets().forEach(function (tg, ti) {
          ;(tg.tasks || []).forEach(function (tt) {
            out.push({ ti: ti, tg: tg, task: tt })
          })
        })
        return out
      }
      function chatLabelOf(scope, id) {
        var hit = null
        ;(knownChats || []).forEach(function (c) { if (c.scope === scope && c.id === id) hit = c })
        if (hit && hit.name) return hit.name
        return id ? (id.length > 14 ? id.slice(0, 6) + '…' + id.slice(-4) : id) : ''
      }
      // 行操作 → 直接改 targets 分组(保持存储模型)
      function patchTask(ti, taskId, patch) {
        var list = targets().slice()
        var tg = { ...list[ti], tasks: (list[ti].tasks || []).map(function (t) { return t.id === taskId ? { ...t, ...patch } : t }) }
        list[ti] = tg
        setTargets(list)
      }
      // 行内改对象: 若该行所在组还挂着其它行(旧数据同组多时刻), 先拆成独立组再改, 保证只影响本行
      function pickObject(r, c) {
        var list = targets().slice()
        var tg = list[r.ti]
        if (!tg) return
        var tasks = (tg.tasks || []).slice()
        var patch = { scope: c.scope, targetId: c.id, name: c.name || '' }
        if (tasks.length <= 1) {
          list[r.ti] = { ...tg, ...patch }
        } else {
          var keep = tasks.filter(function (t) { return t.id !== r.task.id })
          var lone = tasks.filter(function (t) { return t.id === r.task.id })
          var ntg = { ...tg, ...patch, id: 'tg-' + Date.now().toString(36), tasks: lone }
          list.splice(r.ti, 1, { ...tg, tasks: keep }, ntg)
          list = list.filter(function (g) { return (g.tasks || []).length > 0 })
        }
        setTargets(list)
      }
      function rmRow(ti, taskId) {
        var list = targets().slice()
        var tg = { ...list[ti], tasks: (list[ti].tasks || []).filter(function (t) { return t.id !== taskId }) }
        if (tg.tasks.length === 0) list = list.filter(function (_, i) { return i !== ti }) // 空目标组一并删
        else list[ti] = tg
        setTargets(list)
      }
      function addRow() {
        var list = targets().slice()
        // 每行 = 独立目标组(对象列改起来互不牵连); 默认挂"全部"视图, scope 跟随当前筛选类型
        var nt = { id: 't-' + Date.now().toString(36), time: '09:00', enabled: true, prompt: '' }
        var scope = filter === 'c2c' ? 'c2c' : filter === 'group' ? 'group' : 'group'
        var ntg = { id: 'tg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6), name: '', scope: scope, targetId: '', tasks: [nt] }
        list.push(ntg)
        setTargets(list)
      }
      // 保存: 整表(行→分组已实时同步)全量 patch
      function save(listOverride) {
        setMsg('保存中…')
        var v = cfg || {}
        var patch = {
          behavior: v.behavior || {},
          sticker: {
            gates: (v.sticker && v.sticker.gates) || {},
            autoTagEnabled: !!(v.sticker && v.sticker.autoTagEnabled),
            visionCli: (v.sticker && typeof v.sticker.visionCli === 'string') ? v.sticker.visionCli : '',
          },
          injectRules: Array.isArray(v.injectRules) ? v.injectRules : [],
          imageHint: typeof v.imageHint === 'boolean' ? v.imageHint : undefined,
          messageReference: v.messageReference !== false,
              diagLog: v.diagLog === true,
          schedule: { targets: targets() },
          groupPrompt: typeof v.groupPrompt === 'string' ? v.groupPrompt : DEFAULT_GROUP_PROMPT,
        }
        fetch(UPDATE, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ patch: patch, expectedRevision: rev, ns: _wkNs || undefined }),
        }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
          if (d && d.value) { setCfg(d.value); setRev(d.revision); setMsg('已保存 ✓(live 生效)') }
          else if (d && d.error) { setMsg('保存失败: ' + d.error) }
          else { setMsg('保存失败(未知响应)') }
        }).catch(function (e) { setMsg('保存异常: ' + e.message) })
      }
      if (!cfg) return h('p', null, msg || '加载中…')

      // 筛选行
      var allRows = rows()
      var shown = allRows.filter(function (r) {
        if (filter !== 'all' && r.tg.scope !== filter) return false
        if (search) {
          var q = search.toLowerCase()
          var nm = (chatLabelOf(r.tg.scope, r.tg.targetId) || '').toLowerCase()
          if (nm.indexOf(q) < 0 && String(r.task.prompt || '').toLowerCase().indexOf(q) < 0 && String(r.task.time).indexOf(q) < 0) return false
        }
        return true
      })

      // 渲染: 表格
      return h('div', null,
        h('p', { style: { fontSize: T.fsSm, color: T.warn, margin: '4px 0 6px' } }, '⚠️ QQ 平台: 主动发私聊需对方 48h 内跟机器人说过话, 超时会拒收(自动降级); 群一般没问题。想验证: 时间设成 1~2 分钟后保存等着看。'),
        // 工具条: 筛选 + 搜索 + 添加行
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '6px 0' } },
          h(TabBar, {
            items: [
              { key: 'all', label: '全部(' + allRows.length + ')' },
              { key: 'group', label: '群' },
              { key: 'c2c', label: '私聊' },
            ], value: filter, onChange: function (k) { setFilter(k); setMsg('') },
          }),
          h('input', { className: 'qqs-inp', style: { flex: 1, minWidth: 120, padding: '3px 8px', border: '1px solid ' + T.border, borderRadius: T.radius }, placeholder: '搜对象 / 描述 / 时间…', value: search, onChange: function (e) { setSearch(e.target.value) } }),
          h(SButton, { variant: 'primary', size: 'sm', onClick: addRow }, '+ 添加一行')),
        // 表格头
        h('div', { style: { display: 'flex', alignItems: 'center', background: T.cardHi, border: '1px solid #dde1e7', borderRadius: T.radius + ' ' + T.radius + ' 0 0', fontWeight: 700, fontSize: T.fsSm, color: T.text2 } },
          h('div', { style: { width: 90, padding: '8px 10px' } }, '时间'),
          h('div', { style: { flex: '1 1 26%', minWidth: 140, padding: '8px 10px' } }, '对象'),
          h('div', { style: { flex: '2 1 38%', minWidth: 160, padding: '8px 10px' } }, '任务描述'),
          h('div', { style: { width: 80, padding: '8px 10px', textAlign: 'center' } }, '每天'),
          h('div', { style: { width: 56, padding: '8px 10px', textAlign: 'center' } }, '')),
        // 行
        shown.length === 0 ? h('div', { style: { border: '1px solid ' + T.border, borderTop: 'none', borderRadius: '0 0 ' + T.radius + ' ' + T.radius, padding: 22, textAlign: 'center', color: T.text3, fontSize: T.fsSm } }, '还没有任务行 —— 点「+ 添加一行」开始配置')
          : shown.map(function (r, idx) {
            var tg = r.tg, tt = r.task
            var nm = chatLabelOf(tg.scope, tg.targetId)
            return h('div', { key: tg.id + ':' + tt.id, style: { display: 'flex', alignItems: 'center', background: idx % 2 ? T.cardHi : '#ffffff', borderBottom: '1px solid #dde1e7', borderLeft: '1px solid #dde1e7', borderRight: '1px solid #dde1e7', fontSize: T.fsSm } },
              // 时间
              h('div', { style: { width: 90, padding: '6px 8px' } },
                h('input', { className: 'qqs-inp', style: { width: 62, padding: '2px 6px', border: '1px solid ' + T.border, borderRadius: T.radius }, value: sv(tt.time), placeholder: '09:00', onChange: function (e) { patchTask(r.ti, tt.id, { time: e.target.value }) } })),
              // 对象: 类型小标 + 可搜索选择器(点击弹出, 输入过滤; 每行独立, 互不牵连)
              h('div', { style: { flex: '1 1 26%', minWidth: 150, padding: '6px 8px', display: 'flex', gap: 4, alignItems: 'center' } },
                h('span', { style: { flexShrink: 0, fontSize: 10, padding: '0 5px', borderRadius: 4, color: '#fff', background: tg.scope === 'c2c' ? T.primary : T.primary2 } }, tg.scope === 'c2c' ? '私' : '群'),
                h(TargetPicker, { value: { scope: tg.scope, targetId: tg.targetId, name: nm }, options: knownChats || [], onPick: function (c) { pickObject(r, c) } })),
              // 描述
              h('div', { style: { flex: '2 1 38%', minWidth: 160, padding: '6px 8px' } },
                h('input', { className: 'qqs-inp', style: { width: '100%', padding: '2px 6px', border: '1px solid ' + T.border, borderRadius: T.radius, fontSize: T.fsSm }, value: sv(tt.prompt), placeholder: '例: 早上好, 提醒大家吃早饭(留空=自由发挥)', onChange: function (e) { patchTask(r.ti, tt.id, { prompt: e.target.value }) } })),
              // 每天 toggle = 启停
              h('div', { style: { width: 80, padding: '6px 8px', textAlign: 'center' } },
                h('input', { type: 'checkbox', checked: !!tt.enabled, onChange: function (e) { patchTask(r.ti, tt.id, { enabled: e.target.checked }) } })),
              // 删除
              h('div', { style: { width: 56, padding: '6px 8px', textAlign: 'center' } },
                h('button', { className: 'qqs-btn', style: { padding: '1px 8px', fontSize: 11, color: T.danger, background: 'transparent', border: 'none', cursor: 'pointer' }, onClick: function () { if (window.confirm('删除这一行?')) rmRow(r.ti, tt.id) } }, '✕')),
            )
          }),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '10px 0 2px' } },
          h(SButton, { variant: 'primary', size: 'sm', onClick: save }, '保存定时唤醒'),
          h(SButton, { variant: 'ghost', size: 'sm', onClick: load }, '放弃修改'),
          msg ? h('span', { style: { fontSize: T.fsSm, color: T.success } }, msg) : null))
    }

    function TimersPage(props) {
      // 多账号: 定时任务按当前账号 schedDir(={cwd}/.qqbot)
      var _tmSD = props && props.acct && props.acct.schedDir ? String(props.acct.schedDir) : ''
      var _tmQ = _tmSD ? '?schedDir=' + encodeURIComponent(_tmSD) : ''
      var [jobs, setJobs] = useState(null)
      var [msg, setMsg] = useState('')
      var [busyId, setBusyId] = useState('')
      // 名称解析(2026-09-05): 群=活群真名(accounts 已剔除注销群), 私聊=台账昵称+成员表补名
      var [chatTg, setChatTg] = useState(null) // 活群/昵称台账: null=加载中(不判失效), 数组=已加载
      function load() {
        fetch(API_TIMERS + _tmQ).then(function (r) { return r.json() }).then(function (d) {
          if (d && Array.isArray(d.jobs)) setJobs(d.jobs.slice().reverse())
          else setMsg('读取失败: ' + JSON.stringify(d))
        }).catch(function (e) { setMsg('读取异常: ' + e.message) })
      }
      useEffect(function () {
        load()
        fetchChatTargets(props.acct).then(function (t) { setChatTg(t && t.group ? t : { group: [], c2c: [] }) }).catch(function () { setChatTg({ group: [], c2c: [] }) })
      }, [])
      function nameOf(scope, id) {
        if (!chatTg) return ''
        var nm = ''
        ;(chatTg[scope] || []).forEach(function (x) { if (x.id === id) nm = x.name || nm })
        return nm
      }
      function isGroupAlive(gid) {
        // 台账未加载(null)时不判失效——避免每次进页面先闪"群已失效"; 加载完成后按真实台账判定
        if (!chatTg) return true
        return (chatTg.group || []).some(function (g) { return g.id === gid })
      }
      function act(job, body, okMsg) {
        if (busyId) return
        setBusyId(job.id)
        fetch(API_TIMERS, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.assign({ id: job.id, schedDir: _tmSD || undefined }, body || {})) })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (d && d.error) setMsg('失败: ' + d.error)
            else { setMsg(okMsg + ' ✓'); load() }
          })
          .catch(function (e) { setMsg('操作失败: ' + e.message) })
          .then(function () { setBusyId('') })
      }
      // 补发：清失败标记 + 把下一次触发提到现在（面板「重试」）
      function retry(j) {
        if (busyId) return
        if (!window.confirm('现在补发这条任务？（下一轮巡检 30 秒内会去发）')) return
        setBusyId(j.id)
        fetch('/api/qqbot-settings/timers/retry', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: j.id, schedDir: _tmSD || undefined }) })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (d && d.error) setMsg('没补成: ' + d.error)
            else { setMsg('已排上，等下一轮去发 ✓'); load() }
          })
          .catch(function (e) { setMsg('补发失败: ' + e.message) })
          .then(function () { setBusyId('') })
      }
      function who(job) {
        var scope = job.scope === 'c2c' ? 'c2c' : 'group'
        var nm = nameOf(scope, job.peerId)
        if (!nm) return (scope === 'c2c' ? '私聊' : '群聊') + ' · ' + String(job.peerId || '').slice(0, 8)
        return (scope === 'c2c' ? '私聊 · ' : '群聊 · ') + nm
      }
      function chip(kind) {
        var label = kind === 'daily' ? '每天' : kind === 'once' ? '一次性' : kind === 'window' ? '时间窗' : kind === 'event' ? '事件' : '窗口或事件'
        var color = kind === 'daily' ? '#2f9e44' : kind === 'once' ? '#4d7cfe' : kind === 'event' ? '#e8590c' : '#7048e8'
        return h('span', { style: { fontSize: 11, padding: '1px 8px', borderRadius: 999, color: '#fff', background: color, whiteSpace: 'nowrap' } }, label)
      }
      // ── 改时间和内容（对话里建的任务，人也能在面板改；只改内容/时间，不改对象和类型）──
      var [editId, setEditId] = useState('')
      var [draft, setDraft] = useState(null)
      var [saving, setSaving] = useState(false)
      var inpStyle = { font: 'inherit', fontSize: T.fsSm, padding: '3px 6px', borderRadius: 6, border: '1px solid ' + T.border, background: 'var(--qqs-card,#fff)', color: 'var(--qqs-text,#1f2329)', width: 104 }
      function toLocalInput(ts) {
        if (!ts) return ''
        var d = new Date(Number(ts))
        if (isNaN(d.getTime())) return ''
        var p2 = function (n) { return n < 10 ? '0' + n : '' + n }
        return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + 'T' + p2(d.getHours()) + ':' + p2(d.getMinutes())
      }
      function openEdit(j) {
        var ev = j.event || {}
        setDraft({
          prompt: j.prompt || '',
          atTime: j.atTime || '09:00',
          dueLocal: toLocalInput(j.dueAt),
          from: j.from || '19:00',
          to: j.to || '22:00',
          perDay: j.perDay || 1,
          minGapMin: j.minGapMin || 0,
          keywords: (ev.keywords || []).join(','),
          match: ev.match === 'all' ? 'all' : 'any',
          withinMin: ev.withinMin || 720,
          cooldownMin: ev.cooldownMin || 180,
        })
        setEditId(j.id)
      }
      function put(k, v) { setDraft(function (d) { var n = Object.assign({}, d || {}); n[k] = v; return n }) }
      function saveEdit(j) {
        var b = { id: j.id, schedDir: _tmSD || undefined, prompt: draft.prompt }
        if (j.kind === 'daily') b.atTime = draft.atTime
        if (j.kind === 'once') {
          var ts = new Date(draft.dueLocal).getTime()
          if (!isFinite(ts)) { setMsg('时间填错了，重新选一下'); return }
          b.dueAt = ts
        }
        if (j.kind === 'window' || j.kind === 'any') {
          b.from = draft.from; b.to = draft.to
          b.perDay = Number(draft.perDay); b.minGapMin = Number(draft.minGapMin)
        }
        if (j.kind === 'event' || j.kind === 'any') {
          b.keywords = draft.keywords; b.match = draft.match
          b.withinMin = Number(draft.withinMin); b.cooldownMin = Number(draft.cooldownMin)
        }
        setSaving(true)
        fetch('/api/qqbot-settings/timers/update', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
          .then(function (r) { return r.json() })
          .then(function (d) {
            setSaving(false)
            if (d && d.error) { setMsg('没改成：' + d.error); return }
            setMsg('改好了 ✓'); setEditId(''); setDraft(null); load()
          })
          .catch(function (e) { setSaving(false); setMsg('没改成：' + e.message) })
      }
      function editForm(j) {
        var d = draft || {}
        var inp = function (k, props) { return h('input', Object.assign({ value: d[k], style: inpStyle, onChange: function (e) { put(k, e.target.value) } }, props || {})) }
        var line = function (label, node) {
          return h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '5px 0', fontSize: T.fsSm } },
            h('span', { style: { minWidth: 62, color: T.text3 } }, label), node)
        }
        var rows = [
          h('div', { style: { fontSize: T.fsSm, color: T.text3, margin: '2px 0 3px' } }, '内容（到点她会对你说的话）'),
          h('textarea', { value: d.prompt || '', rows: 3, style: Object.assign({}, inpStyle, { width: '100%', resize: 'vertical', lineHeight: 1.5 }), onChange: function (e) { put('prompt', e.target.value) } }),
        ]
        if (j.kind === 'daily') rows.push(line('每天', inp('atTime', { type: 'time' })))
        if (j.kind === 'once') rows.push(line('时间', inp('dueLocal', { type: 'datetime-local', style: Object.assign({}, inpStyle, { width: 180 }) })))
        if (j.kind === 'window' || j.kind === 'any') {
          rows.push(line('时间窗', h('span', { style: { display: 'flex', gap: 4, alignItems: 'center' } }, inp('from', { type: 'time' }), '→', inp('to', { type: 'time' }))))
          rows.push(line('次数间隔', h('span', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
            inp('perDay', { type: 'number', min: 1, max: 6, style: Object.assign({}, inpStyle, { width: 56 }) }), '次/天 · 至少隔',
            inp('minGapMin', { type: 'number', min: 0, max: 720, style: Object.assign({}, inpStyle, { width: 56 }) }), '分')))
        }
        if (j.kind === 'event' || j.kind === 'any') {
          rows.push(line('触发词', inp('keywords', { style: Object.assign({}, inpStyle, { width: '100%' }) })))
          rows.push(line('命中冷却', h('span', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
            h('select', { value: d.match, style: inpStyle, onChange: function (e) { put('match', e.target.value) } },
              h('option', { value: 'any' }, '任一'), h('option', { value: 'all' }, '全中')),
            '冷却', inp('cooldownMin', { type: 'number', min: 5, max: 10080, style: Object.assign({}, inpStyle, { width: 64 }) }), '分')))
        }
        rows.push(h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
          h('button', { className: 'qqs-btn', disabled: saving, style: { padding: '2px 10px', fontSize: T.fsSm }, onClick: function () { saveEdit(j) } }, saving ? '保存中…' : '保存'),
          h('button', { className: 'qqs-btn', disabled: saving, style: { padding: '2px 10px', fontSize: T.fsSm }, onClick: function () { setEditId(''); setDraft(null) } }, '取消')))
        return h('div', { style: { border: '1px solid ' + T.border, borderRadius: T.radius, padding: '8px 10px', marginTop: 6, background: 'rgba(127,127,127,.06)' } }, rows)
      }
      // 左右分栏: 左=定时唤醒(编辑), 右=她答应你的任务(改时间/内容/开关/删除)——有效利用横向空间
      var leftCol = h('div', { style: { flex: '1 1 44%', minWidth: 280, maxWidth: 560 } },
        h('div', { style: { ...card, padding: '10px 14px' } },
          h('div', { style: { fontWeight: 700, fontSize: 13 } }, '① 定时开口（到点/每天，让她主动去群或私聊说一句）'),
          h('p', { style: { fontSize: T.fsSm, color: T.text3 } }, '每个群/人一组,下面可加多个时刻。不用记号码——点「选聊天对象」挑见过的就行(群显示真名/人显示昵称)。改完点「保存」。'),
          h(WakeEditor, { acct: props.acct })))
      var rightCol = h('div', { style: { flex: '1 1 44%', minWidth: 280 } },
        h('div', { style: { ...card, padding: '10px 14px' } },
          h('div', { style: { fontWeight: 700, fontSize: 13 } }, '② 她答应你的任务（在 QQ 里说一声就能建：定时、时间窗、或聊天里出现某件事）'),
          h('p', { style: { fontSize: T.fsSm, color: T.text3 } }, '这些是她在 QQ 里应你要求安排的任务。触发方式有三类：到点、时间窗里随机、聊天里出现关键词（可组合成“时间窗或事件，任一触发”）。时间不对、内容想改，点「编辑」直接改，不用再让她重建。'),
          jobs === null ? h('p', { style: { fontSize: T.fsSm, color: T.text3 }, padding: 10 }, '加载中…') : null,
          jobs !== null && jobs.length === 0 ? h('p', { style: { color: 'var(--qqs-text2,#888)', padding: 14, textAlign: 'center', fontSize: T.fsSm } }, '还没有这类提醒。去 QQ 里让她安排一个,就会出现在这里。') : null,
          (jobs || []).map(function (j) {
            var disabled = busyId === j.id
            // 2026-10-22 修：台账（groups.json / known-chats）只是本地缓存，可能为空或滞后，
            //   查不到 openid ≠ 群不存在（实测：群正常、定时任务照发，却被标红“群已失效”）。
            //   故不再据此标失效；真要判定需调 QQ API 探测。
            var deadGroup = false
            return h('div', { key: j.id, style: { border: '1px solid ' + (deadGroup ? T.dangerSoft : (j.enabled ? T.border : '#ffa94d66')), borderRadius: T.radius, padding: '8px 10px', margin: '6px 0', background: 'var(--qqs-card,#fff)', opacity: j.enabled ? 1 : 0.72 } },
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                chip(j.kind),
                h('span', { style: { fontWeight: 600, fontSize: T.fsSm } }, fmtWhen(j)),
                h('span', { style: { fontSize: T.fsSm, color: deadGroup ? T.danger : T.text2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 150 } }, deadGroup ? (who(j) + '(群已失效)') : who(j)),
                h('span', { style: { flex: 1 } }),
                h('label', { style: { fontSize: T.fsSm, whiteSpace: 'nowrap', color: j.enabled ? T.primary : '#ffa94d' } },
                  h('input', { className: 'qqs-cb', type: 'checkbox', checked: !!j.enabled, disabled: disabled, onChange: function (e) { act(j, { enabled: e.target.checked }, e.target.checked ? '已启用' : '已停用') } }),
                  ' ' + (j.enabled ? '启用中' : '已停用')),
                h('button', { className: 'qqs-btn', disabled: disabled, style: { padding: '2px 8px', fontSize: T.fsSm }, onClick: function () { if (editId === j.id) { setEditId(''); setDraft(null) } else openEdit(j) } }, editId === j.id ? '收起' : '编辑'),
                h('button', { className: 'qqs-btn', disabled: disabled, style: { padding: '2px 8px', fontSize: T.fsSm }, onClick: function () { if (window.confirm('删除这条定时任务?')) act(j, {}, '已删除') } }, '删除'),
                (j.lastError || !j.enabled || j.failCount > 0)
                  ? h('button', { className: 'qqs-btn', disabled: disabled, style: { padding: '2px 8px', fontSize: T.fsSm, color: T.danger }, onClick: function () { retry(j) } }, '重试')
                  : null),
              j.prompt ? h('div', { style: { fontSize: T.fsSm, color: 'var(--qqs-text2,#888)', background: 'rgba(127,127,127,.07)', border: '1px solid ' + T.border, borderRadius: T.radius, padding: '4px 8px', marginTop: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, j.prompt) : null,
              (j.lastError || j.firedCount > 0)
                ? h('div', { style: { fontSize: 11, marginTop: 3, color: j.lastError ? T.danger : T.text3 } },
                  j.lastError
                    ? ('上次没发出去：' + j.lastError)
                    : ('已发 ' + j.firedCount + ' 次' + (j.lastFiredAt ? '（最近 ' + new Date(j.lastFiredAt).toLocaleString() + '）' : '')))
                : null,
              editId === j.id ? editForm(j) : null)
          }),
          msg ? h('p', { style: { fontSize: T.fsSm, color: T.success } }, msg) : null))
      return h('div', { style: { width: '100%', color: 'var(--qqs-text,#1f2329)' } },
        h('div', { style: { display: 'flex', gap: 14, alignItems: 'flex-start', flexWrap: 'wrap' } }, leftCol, rightCol),
        props && props.close ? h('button', { className: 'qqs-btn', onClick: props.close, style: { float: 'right', marginTop: 6 } }, '完成') : null)
    }

    // ── 单入口壳: 设置 / 表情包图库 / 定时任务 三个胶囊 tab 页内切换 ──
    var TAB_KEY = 'qqs-home-tab'
    var ACCT_KEY = 'qqs-acct'
    function QqbotHome(props) {
      var [tab, setTab] = useState(null)
      var [accts, setAccts] = useState(null)
      var [acctId, setAcctId] = useState('')
      var [badges, setBadges] = useState({})
      // 当前操作账号(缺省=第一个启用的实例, 兼容单账号)
      function currentAcct() {
        var list = accts || []
        if (acctId) { var p = null; list.forEach(function (a) { if (a.id === acctId) p = a }); if (p) return p }
        var first = null
        list.forEach(function (a) { if (!first && !a.disabled) first = a })
        return first || list[0] || null
      }
      useEffect(function () {
        var saved = ''
        try { saved = localStorage.getItem(TAB_KEY) || '' } catch (e) {}
        setTab(saved === 'gallery' || saved === 'timers' || saved === 'accounts' ? saved : 'settings')
        fetch('/api/qqbot-settings/accounts').then(function (r) { return r.json() }).then(function (d) {
          if (d && Array.isArray(d.instances)) {
            setAccts(d.instances)
            var want = ''
            try { want = localStorage.getItem(ACCT_KEY) || '' } catch (e) {}
            var found = null
            d.instances.forEach(function (a) { if (a.id === want) found = a.id })
            setAcctId(found || '')
          }
        }).catch(function () {})
      }, [])
      // 角标按当前账号
      useEffect(function () {
        var ac = currentAcct()
        var alive = true
        var ddq = ac && ac.dataDir ? '&dataDir=' + encodeURIComponent(ac.dataDir) : ''
        var sdq = ac && ac.schedDir ? '?schedDir=' + encodeURIComponent(ac.schedDir) : ''
        Promise.all([
          fetch('/api/qqbot-settings/stickers?untagged=1&layer=candidate' + ddq).then(function (r) { return r.json() }).catch(function () { return {} }),
          fetch(API_TIMERS + sdq).then(function (r) { return r.json() }).catch(function () { return {} }),
        ]).then(function (rs) {
          if (!alive) return
          var unt = rs[0] && typeof rs[0].total === 'number' ? rs[0].total : 0
          var on = 0
          var list = (rs[1] && rs[1].jobs) || []
          list.forEach(function (j) { if (j.enabled) on += 1 })
          setBadges({ untagged: unt, timers: on })
        })
        return function () { alive = false }
      }, [accts, acctId])
      if (!tab) return h('div', null, '…')
      function choose(t) { setTab(t); try { localStorage.setItem(TAB_KEY, t) } catch (e) {} }
      function chooseAcct(id) { setAcctId(id); try { localStorage.setItem(ACCT_KEY, id) } catch (e) {} }
      function badge(n) {
        return n > 0 ? h('span', { style: { background: '#ff6b6b', color: '#fff', borderRadius: 9, padding: '0 6px', fontSize: 11, lineHeight: '16px', display: 'inline-block', fontWeight: 700, flexShrink: 0 } }, n) : null
      }
      var ac = currentAcct()
      // 传给按账号视图的上下文: 设置按 ns, 图库按 dataDir, 定时按 schedDir
      var acctx = ac ? { id: ac.id, ns: ac.ns, dataDir: ac.dataDir, schedDir: ac.schedDir } : null
      // key=账号: 切号即强制子页整页重挂(清掉旧账号 state, 全部重新拉取)
      var subKey = ac ? ac.id : 'main'
      var sub = tab === 'gallery' ? h(GalleryPage, { key: subKey, close: props && props.close, acct: acctx })
        : tab === 'timers' ? h(TimersPage, { key: subKey, close: props && props.close, acct: acctx })
        : tab === 'accounts' ? h(AccountsPage, { close: props && props.close })
        : h(SettingsPage, { key: subKey, close: props && props.close, acct: acctx })
      var acctLine = (accts && accts.length > 1) || (accts && accts.length === 1)
      return h('div', { style: { width: '100%' } },
        // ── 一级: 账号选择条(身份带) ──
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', margin: '2px 0 10px', padding: '6px 10px', border: '1px solid #b197fc55', borderRadius: 12, background: 'linear-gradient(90deg,#b197fc22,#b197fc0a)', color: 'var(--qqs-text,#1f2329)' } },
          h('span', { style: { fontSize: 13, fontWeight: 800, color: 'var(--qqs-text,#171a21)', whiteSpace: 'nowrap' } }, '🤖 正在查看:'),
          accts && accts.length > 0
            ? h('select', { className: 'qqs-inp', style: { padding: '4px 8px', fontWeight: 700 }, value: ac ? ac.id : '', onChange: function (e) { chooseAcct(e.target.value) } },
              accts.map(function (a) {
                return h('option', { key: a.id, value: a.id }, a.id + (a.appId ? ' (AppID ' + a.appId + ')' : '') + (a.disabled ? ' [停用]' : ''))
              }))
            : h('span', { style: { fontSize: 13, color: 'var(--qqs-text2,#888)' } }, '无账号… 去「账号与预设」添加'),
          ac ? h('span', { style: { fontSize: 12, color: '#6d28d9', whiteSpace: 'nowrap' } }, ac.dataDir ? '数据目录: ' + ac.dataDir : '') : null,
          h('span', { style: { flex: 1 } }),
          h('span', { style: { fontSize: 12, color: '#8a97ad' } }, '设置/图库/任务 都跟随上面选的机器人')),
        h('div', { style: { position: 'sticky', top: 0, zIndex: 30, background: 'transparent', padding: '10px 4px 12px', display: 'flex', gap: 10, flexWrap: 'nowrap', alignItems: 'stretch', marginBottom: 12 } },
          [['settings', '设置', '#ff5d5d'], ['gallery', '表情包图库', '#ffd97a'], ['timers', '任务管理', '#5b9dff'], ['accounts', '账号与预设', '#b197fc']].map(function (t) {
            var on = tab === t[0]
            var n = t[0] === 'gallery' ? badges.untagged : t[0] === 'timers' ? badges.timers : 0
            var col = t[2]
            return h('button', { key: t[0], onClick: function () { choose(t[0]) },
              style: {
                flex: 1, minWidth: 0, cursor: 'pointer', font: 'inherit',
                color: 'var(--qqs-text,#171a21)', fontSize: 14, textAlign: 'center',
                whiteSpace: 'nowrap', padding: '9px 8px', borderRadius: 14,
                border: '1px solid ' + (on ? col : col + 'a6'),
                background: 'linear-gradient(165deg,' + col + (on ? '66' : '40') + ',' + col + (on ? '1f' : '14') + ')',
                boxShadow: on
                  ? '0 0 18px ' + col + 'cc, inset 0 0 16px ' + col + '66'
                  : '0 0 10px ' + col + '73, inset 0 0 12px ' + col + '47',
                fontWeight: on ? 800 : 600,
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7,
                transition: 'all .15s', outline: 'none',
              } },
              t[1], badge(n))
          })),
        sub)
    }

    // ── 账号与预设(第4 tab): 多机器人账号(appId/secret/预设/cwd) + agent 预设复制管理 ──
    var API_ACCOUNTS = '/api/qqbot-settings/accounts'
    var API_PRESETS = '/api/qqbot-settings/presets'
    var API_BIND = '/api/qqbot-settings/bind'
    var API_WORKSPACES = '/api/qqbot-settings/workspaces'
    // appSecret 掩码(借鉴 dsh-qqbot-panel): host 只回显掩码, 留空/掩码保存=保留原值
    var SECRET_MASK = '********'
    var PRESET_HINT = '想改人设：点预设卡片「打开文件夹」，编辑里面 agent.cordis.yml —— persona 插件 config.text 那段就是人设正文(改完保存并重启 dsh 生效)；preset.yml 的 name 是预设显示名。做新人格：选一个预设点「复制」，填「预设 id」(=文件夹名,字母/数字开头,可含 - _) 和「人设名」(中文随意)，保存后自动生成新预设文件夹。'
    function inputRow(label, node) {
      return h('label', { style: { display: 'block', margin: '5px 0', fontSize: 13 } }, label, node)
    }
    function AccountsPage(props) {
      var [insts, setInsts] = useState(null)
      var [presets, setPresets] = useState([])
      var [root, setRoot] = useState('')
      var [workspaces, setWorkspaces] = useState([])
      var [msg, setMsg] = useState('')
      var [busy, setBusy] = useState('')
      var [bind, setBind] = useState(null) // {id,url,status,error,iframeUrl}
      var [copy, setCopy] = useState(null) // 复制弹层: {sourceId}
      var [copyId, setCopyId] = useState('')
      var [copyName, setCopyName] = useState('')
      var [collapsed, setCollapsed] = useState({})
      var [addMenu, setAddMenu] = useState(false)
      var [editP, setEditP] = useState(null)
      var [editFiles, setEditFiles] = useState([])
      var [editFile, setEditFile] = useState('')
      var [editContent, setEditContent] = useState('')
      var [editMsg, setEditMsg] = useState('')
      var [editBusy, setEditBusy] = useState(false)
      var pollRef = React.useRef(null)
      function load(quiet) {
        Promise.all([
          fetch(API_ACCOUNTS).then(function (r) { return r.json() }).catch(function () { return {} }),
          fetch(API_PRESETS).then(function (r) { return r.json() }).catch(function () { return {} }),
          fetch(API_WORKSPACES).then(function (r) { return r.json() }).catch(function () { return {} }),
        ]).then(function (rs) {
          var a = rs[0] || {}
          if (Array.isArray(a.instances)) setInsts(a.instances)
          var p = rs[1] || {}
          if (Array.isArray(p.presets)) { setPresets(p.presets); if (p.root) setRoot(p.root) }
          var w = rs[2] || {}
          if (Array.isArray(w.workspaces)) setWorkspaces(w.workspaces)
          if (!quiet) setMsg('')
        })
      }
      useEffect(function () { load(true) }, [])
      // 自动填充: 账号没选 preset 时自动带上候选中的第一个(浏览器 select 默认显示 ≠ state 值,
      // 不真正写入 state 的话保存会丢 preset——主人实测: 不手动切换选择就保存不了)。
      // 与渲染处同规则算候选(host 没给 hasChannelTools 字段时视全部为候选, 不锁死)。
      // 候选数量不限: 有候选就把空缺账号填上第一个, 用户仍可手动改选。
      useEffect(function () {
        if (!Array.isArray(presets) || presets.length === 0) return
        if (!Array.isArray(insts) || insts.length === 0) return
        // QQ 工具由会话自动挂载(2026-09-06) → 预设不再需要带标, 全部可作候选
        var only = presets
        if (only.length === 0) return
        var changed = false
        var next = insts.map(function (x) {
          if (x.preset) return x
          changed = true
          return Object.assign({}, x, { preset: only[0].id })
        })
        if (changed) setInsts(next)
      }, [insts, presets])
      useEffect(function () { return function () { if (pollRef.current) clearInterval(pollRef.current) } }, [])
      function upd(i, patch) { setInsts(function (list) { var n = list.slice(); n[i] = Object.assign({}, n[i], patch); return n }) }
      function toggleCollapse(id) { setCollapsed(function (m) { var n = Object.assign({}, m); n[id] = !n[id]; return n }) }
      function addBlank() {
        var base = 'im-qqbot'
        var used = new Set((insts || []).map(function (x) { return x.id }))
        var n = 2
        while (used.has(base + '-' + n)) n += 1
        setInsts(function (list) { return (list || []).concat([{ id: base + '-' + n, appId: '', appSecret: '', preset: '', cwd: '', disabled: false, _new: true }]) })
      }
      function addBound(cred) {
        var base = 'im-qqbot'
        var used = new Set((insts || []).map(function (x) { return x.id }))
        var n = 2
        while (used.has(base + '-' + n)) n += 1
        var next = (insts || []).concat([{ id: base + '-' + n, appId: cred.appId, appSecret: cred.appSecret, preset: '', cwd: '', disabled: false, _bound: true }])
        setInsts(next)
        return next
      }
      function save(listOverride, force) {
        if (busy && force !== true) return
        setBusy('save'); setMsg('保存中…')
        // ⚠️ 2026-10-22 修(卡在「保存中」的根因)：保存按钮写的是 onClick: save，React 会把
        //   MouseEvent 当第一个参数传进来；如果直接当列表用，.filter 会抛 TypeError，
        //   busy 永远停在 save ⇒ 界面一直转圈。只接受数组，其余一律回落到当前 insts。
        if (!Array.isArray(listOverride)) listOverride = null
        var list = (listOverride || insts || []).filter(function (x) { return x.id && (x.appId || x.appSecret || x.hasSecret || !x._new || x._bound) })
        // 空账号(全空且没绑定)不保存; 全新手动号若两凭据都空则提示(hasSecret=已保存的账号不算空)
        var blanks = list.filter(function (x) { return !x.appSecret && !x.hasSecret && !x._bound })
        if (blanks.length && !window.confirm('有 ' + blanks.length + ' 个账号没填 appSecret(不填的会被保存为只有骨架的实例, 可能启动就弹扫码)。继续?')) { setBusy(''); return }
        // 保存兜底: preset 仍为空的账号自动填第一个候选(防 effect 未触发/用户未手动选导致保存丢 preset)
        var candNow = presets
        if (candNow.length > 0) {
          var autoId = candNow[0].id
          list = list.map(function (x) { return x.preset ? x : Object.assign({}, x, { preset: autoId }) })
        }
        fetch(API_ACCOUNTS + '/save', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ instances: list.map(function (x) { return { id: x.id, appId: x.appId, appSecret: x.appSecret, preset: x.preset, cwd: x.cwd, disabled: !!x.disabled } }) }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          if (d && d.error) setMsg('保存失败: ' + d.error)
          else setMsg('已保存到 cordis.patch.yml ✓ —— 重启 dsh(web) 后生效')
          load(true)
        }).catch(function (e) { setBusy(''); setMsg('保存异常: ' + e.message) })
      }
      // 2026-10-22（主人定）：扫码拿到凭据后自动保存，用户不用再手动点「保存」
      function autoSaveAfterBind(list) {
        setMsg('💾 自动保存中…')
        setTimeout(function () {
          try {
            setBusy('')
            save(list, true)
          } catch (e) {
            setMsg('扫码成功但自动保存失败: ' + (e && e.message ? e.message : e) + ' —— 请手动点保存')
          }
        }, 150)
      }
      function removeInst(i) {
        var list = (insts || []).slice()
        var one = list[i]
        if (!window.confirm('删除账号实例 ' + one.id + '? (它的配置会从 cordis.patch.yml 移除)')) return
        list.splice(i, 1)
        setInsts(list)
      }
      // ── 扫码绑定 ──
      function startBind() {
        setBind({ id: '', url: '', status: 'start', error: '' })
        fetch(API_BIND + '/start', { method: 'POST' }).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.error) { setBind({ id: '', url: '', status: 'error', error: d.error }); return }
          var b = { id: d.id, url: d.url, status: 'wait', error: '', iframeUrl: d.url }
          setBind(b)
          if (pollRef.current) clearInterval(pollRef.current)
          pollRef.current = setInterval(function () {
            fetch(API_BIND + '/poll?id=' + encodeURIComponent(b.id)).then(function (r) { return r.json() }).then(function (p) {
              if (p.status === 'done') {
                clearInterval(pollRef.current); pollRef.current = null
                var nextList = addBound({ appId: p.appId, appSecret: p.appSecret })
                setTimeout(function () { autoSaveAfterBind(nextList) }, 200)
                setMsg('🎉 扫码成功, 正在自动保存…')
                setBind(null)
              } else if (p.status === 'error') {
                clearInterval(pollRef.current); pollRef.current = null
                setBind({ id: b.id, url: p.url || b.url, status: 'error', error: p.error || '绑定失败', iframeUrl: p.url || b.url })
              } else {
                setBind(function (old) { return old && old.id === b.id ? Object.assign({}, old, { url: p.url || old.url, iframeUrl: (p.url && p.url !== old.url) ? p.url : old.iframeUrl }) : old })
              }
            }).catch(function () {})
          }, 2500)
        }).catch(function (e) { setBind({ id: '', url: '', status: 'error', error: e.message }) })
      }
      function cancelBind() {
        if (bind && bind.id) { try { fetch(API_BIND + '/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: bind.id }) }) } catch (e) {} }
        if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
        setBind(null)
      }
      // ── 预设复制 ──
      function doCopy() {
        if (!copy) return
        setBusy('copy')
        var url = copy.fromStandard ? API_PRESETS + '/new' : API_PRESETS + '/copy'
        var payload = copy.fromStandard
          ? { id: copyId.trim(), name: copyName.trim() }
          : { sourceId: copy.sourceId, newId: copyId.trim(), newName: copyName.trim() }
        fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).then(function (r) { return r.json() }).then(function (d) {
          setBusy('')
          if (d && d.error) { setMsg('复制失败: ' + d.error); return }
          setMsg('✅ 新预设已生成: ' + d.newId + (copy.fromStandard ? ' (复制自标准模式)' : '') + '。稍等片刻即可在列表看到；要改人设点「人格」。')
          setCopy(null); setCopyId(''); setCopyName('')
          load(true)
          // dsh 0.1.7：预设写在 profile patch 里，由宿主 HMR 重载后才出现在列表中 → 稍后再拉一次
          setTimeout(function () { load(true) }, 1200)
        }).catch(function (e) { setBusy(''); setMsg('复制异常: ' + e.message) })
      }
      function openPreset(id) {
        fetch(API_PRESETS + '/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: id }) })
          .then(function (r) { return r.json() }).then(function (d) { if (d && d.ok) setMsg('已在本机打开文件夹'); else if (d && d.error) setMsg(d.error) })
          .catch(function (e) { setMsg('打开失败: ' + e.message) })
      }
      // ── 人格编辑器(2026-09-07): 展开/改写预设人格文件(仅带QQ工具标记的副本可写, host 端二次校验) ──
      function loadEditFile(id, name) {
        fetch(API_PRESETS + '/file?id=' + encodeURIComponent(id) + '&name=' + encodeURIComponent(name))
          .then(function (r) { return r.json() }).then(function (d) {
            if (d && typeof d.content === 'string') { setEditContent(d.content); setEditMsg('') }
            else { setEditContent(''); setEditMsg('读取失败: ' + ((d && d.error) || '未知')) }
          }).catch(function (e) { setEditMsg('读取异常: ' + e.message) })
      }
      function openPresetEditor(p) {
        setEditP(p); setEditFiles([]); setEditFile(''); setEditContent(''); setEditMsg('')
        fetch(API_PRESETS + '/files?id=' + encodeURIComponent(p.id))
          .then(function (r) { return r.json() }).then(function (d) {
            if (d && Array.isArray(d.files)) {
              setEditP(function (prev) { return prev ? Object.assign({}, prev, { writable: !!d.writable }) : prev })
              setEditFiles(d.files)
              var def = d.files[0] ? d.files[0].name : ''
              setEditFile(def)
              if (def) loadEditFile(p.id, def)
              else setEditMsg('该预设没有可编辑文本文件')
            } else setEditMsg('读取失败: ' + ((d && d.error) || '未知'))
          }).catch(function (e) { setEditMsg('读取异常: ' + e.message) })
      }
      function pickEditFile(name) {
        setEditFile(name); setEditContent(''); setEditMsg('')
        if (editP) loadEditFile(editP.id, name)
      }
      function saveEditFile() {
        if (!editP || editBusy) return
        setEditBusy(true); setEditMsg('')
        fetch(API_PRESETS + '/file', {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: editP.id, name: editFile, content: editContent }),
        }).then(function (r) { return r.json() }).then(function (d) {
          setEditBusy(false)
          if (d && d.ok) setEditMsg('✅ 已保存 ' + d.name + ' —— 新会话生效')
          else setEditMsg('保存失败: ' + ((d && d.error) || '未知'))
        }).catch(function (e) { setEditBusy(false); setEditMsg('保存异常: ' + e.message) })
      }
      var st = { width: '100%', padding: '5px 8px', boxSizing: 'border-box' }
      return h('div', { style: { maxWidth: 860, background: 'var(--qqs-card,#fff)', border: '1px solid var(--qqs-border,#e2e5ea)', borderRadius: 12, padding: '14px 16px', color: 'var(--qqs-text,#1f2329)' } },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 } },
          h('h2', { style: { margin: 0 } }, '账号与预设'),
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            h('button', { className: 'qqs-btn', title: '保存账号配置(保存后重启生效)', onClick: save, disabled: busy === 'save', style: { fontSize: 16, padding: '4px 12px', lineHeight: '20px' } }, '💾'),
            h('button', { className: 'qqs-btn', title: '重新读取(放弃未保存的修改)', onClick: function () { load() }, style: { fontSize: 16, padding: '4px 12px', lineHeight: '20px' } }, '🔄'))),
        h('p', { style: { fontSize: 12, color: 'var(--qqs-text2,#888)' } }, '一个 QQ 机器人 = 一个账号实例(AppID/AppSecret)。想同时开几个机器人就加几个实例，每个可以配不同的 agent 预设(人格)与工作目录(各人各数据,不串)。⚠️ appSecret 会明文存在本机 cordis.patch.yml(改前自动备份 .bak)，别把配置文件传上网。'),
        h('div', { style: sectionTitle }, '① 机器人账号(改完点保存, 重启生效)'),
        (insts === null ? h('p', null, '加载中…') : null),
        (insts || []).map(function (it, i) {
          // QQ 工具由机器人会话自动挂载(2026-09-06) → 预设全列可选, 不再限定"带QQ工具"标记
          var usable = presets.slice()
          var selInvalid = it.preset && !usable.some(function (p) { return p.id === it.preset })
          var opts = usable.map(function (p) { return { id: p.id, label: p.name + ' (' + p.id + ')' } })
          if (selInvalid) opts.unshift({ id: it.preset, label: '⚠️ ' + it.preset + '(预设不存在, 请重选)' })
          // 默认收起: 老账号折叠, 新建(_new/_bound)展开待填; 用户手动切换后以 collapsed 为准
          var folded = collapsed[it.id] !== undefined ? !!collapsed[it.id] : (!it._new && !it._bound)
          return h('div', { key: it.id, style: { border: '1px solid ' + (it.disabled ? '#ffa94d66' : '#00000026'), borderRadius: 10, padding: '8px 12px', margin: '8px 0', background: 'var(--qqs-card-hi,#fafafa)', color: 'var(--qqs-text,#1f2329)' } },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h('button', { className: 'qqs-btn', title: folded ? '展开设置' : '收起设置', onClick: function () { toggleCollapse(it.id) }, style: { padding: '1px 7px', fontSize: 13, lineHeight: '16px', background: '#0000000d', borderColor: '#00000026' } }, folded ? '▸' : '▾'),
              h('span', { style: { fontWeight: 800, color: 'var(--qqs-text,#171a21)', cursor: 'pointer', userSelect: 'none' }, onClick: function () { toggleCollapse(it.id) } }, it._bound ? '📱 扫码绑定' : (it._new ? '🆕 新账号' : '🤖 账号')),
              h('input', { className: 'qqs-inp', style: Object.assign({ width: 170 }, st), value: it.id, disabled: !it._new && !it._bound, onChange: function (e) { upd(i, { id: e.target.value }) }, placeholder: '实例 id(如 im-qqbot-2)' }),
              h('label', { style: { fontSize: 13, whiteSpace: 'nowrap' } },
                h('input', { className: 'qqs-cb', type: 'checkbox', checked: !it.disabled, onChange: function (e) { upd(i, { disabled: !e.target.checked }) } }), ' 启用'),
              h('span', { title: it.disabled ? '已停用' : (it.online ? '在线(绿点)' : '离线/未知(灰点)'), style: { width: 10, height: 10, borderRadius: '50%', display: 'inline-block', background: it.disabled ? '#adb5bd' : (it.online ? '#2f9e44' : '#ced4da'), boxShadow: it.online ? '0 0 0 3px rgba(47,158,68,.18)' : 'none', flex: '0 0 auto', marginLeft: 2 } }),
              h('button', { className: 'qqs-btn', onClick: function () { removeInst(i) }, style: { marginLeft: 'auto' } }, '删除')),
            (folded ? null : h('div', { style: { marginTop: 4 } },
              inputRow('AppID: ', h('input', { className: 'qqs-inp', style: Object.assign({ width: 220 }, st), value: it.appId || '', onChange: function (e) { upd(i, { appId: e.target.value }) }, placeholder: '如 1234567890' })),
            inputRow('AppSecret: ', h('input', { className: 'qqs-inp', type: 'password', style: Object.assign({ width: 320 }, st), value: (it.appSecret === SECRET_MASK || (!it.appSecret && it.hasSecret)) ? '' : (it.appSecret || ''), onChange: function (e) { upd(i, { appSecret: e.target.value }) }, placeholder: (it.hasSecret && !it._new) ? '已保存(留空/掩码=保留原值; 填新值=更换)' : '扫码绑定会自动填; 也可手动填(两个都要填全才不弹码)' })),
            inputRow('Agent 预设(人格): ', (function () { if (presets.length === 0 && !selInvalid) {
                return h('span', { className: 'qqs-inp', style: { display: 'inline-block', verticalAlign: 'middle', padding: '5px 10px', fontSize: 12, color: '#e8590c', background: 'var(--qqs-warn-bg,#fff5f0)', borderRadius: 6 } }, '⚠️ 还没有任何 Agent 预设——请在下方②新建/复制一个')
              } return h('select', { className: 'qqs-inp', style: { width: 320, padding: '4px 8px' }, value: it.preset || '', onChange: function (e) { upd(i, { preset: e.target.value }) } }, opts.map(function (o) { return h('option', { key: o.id, value: o.id, style: selInvalid && o.id === it.preset ? { color: '#e03131' } : null }, o.label) })) })()),
            inputRow('工作目录(账号+记忆+好感度等数据都存这; 留空=默认; 首装想避开C盘可填, 如 D:\\bots\\二号机): ', h('input', { className: 'qqs-inp', style: Object.assign({ width: '90%' }, st), value: it.cwd || '', onChange: function (e) { upd(i, { cwd: e.target.value }) }, placeholder: '如 D:\\bots\\二号机' })),
            (function () {
              var ws = (workspaces || []).filter(function (w) { return w.path && w.count > 0 })
              if (ws.length === 0) return null
              return h('div', { style: { margin: '2px 0 4px', fontSize: 12, color: 'var(--qqs-text,#555)' } },
                '📁 已有 dsh 会话的工作区(点选填入上方): ',
                ws.map(function (w) {
                  return h('button', { key: w.dir, className: 'qqs-btn', style: { fontSize: 11, padding: '1px 8px', margin: '2px 4px 2px 0' }, onClick: function () { upd(i, { cwd: w.path }) } },
                    (w.path.length > 46 ? w.path.slice(0, 43) + '…' : w.path) + ' (' + w.count + ')')
                }))
           })())))
        }),
        h('div', { style: { position: 'relative', display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' } },
          h('button', { className: 'qqs-btn', onClick: function () { setAddMenu(!addMenu) }, style: { borderColor: '#b197fc99', color: 'var(--qqs-text,#171a21)', fontWeight: 700 } }, addMenu ? '✕ 关闭' : '➕ 添加账号'),
          h('span', { style: { fontSize: 12, color: 'var(--qqs-text2,#888)' } }, '点加号选: 扫码绑定 或 手动填凭据'),
          (addMenu
            ? h('div', { style: { position: 'absolute', top: '100%', left: 0, marginTop: 6, zIndex: 60, minWidth: 280, background: 'var(--qqs-card,#fff)', border: '1px solid var(--qqs-border,#d9c6ff)', borderRadius: 10, boxShadow: '0 10px 28px rgba(60,40,140,.18)', padding: 6, display: 'flex', flexDirection: 'column', gap: 4 } },
                h('button', { className: 'qqs-btn', style: { display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left', padding: '8px 10px', justifyContent: 'flex-start', background: 'var(--qqs-card-hi,#f3f0ff)', borderColor: 'var(--qqs-border,#d0bfff)' }, onClick: function () { setAddMenu(false); startBind() } },
                  h('span', { style: { fontSize: 20 } }, '📱'),
                  h('span', null,
                    h('b', { style: { color: 'var(--qqs-text,#171a21)' } }, '扫码绑定新机器人'),
                    h('div', { style: { fontSize: 11, color: 'var(--qqs-text2,#777)' } }, '推荐 — 手机 QQ 扫码自动填凭据'))),
                h('button', { className: 'qqs-btn', style: { display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left', padding: '8px 10px', justifyContent: 'flex-start' }, onClick: function () { setAddMenu(false); addBlank() } },
                  h('span', { style: { fontSize: 20 } }, '✍️'),
                  h('span', null,
                    h('b', { style: { color: 'var(--qqs-text,#171a21)' } }, '手动新建账号'),
                    h('div', { style: { fontSize: 11, color: 'var(--qqs-text2,#777)' } }, '自己填写 AppID / AppSecret'))))
            : null)),
        h('div', { style: { ...sectionTitle, marginTop: 16, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          '② Agent 预设(人格库)',
          h('button', { className: 'qqs-btn', style: { fontSize: 12, padding: '2px 10px', borderColor: '#2b8a3e99', color: 'var(--qqs-text,#171a21)' }, onClick: function () { setCopy({ fromStandard: true, sourceId: 'standard' }); setCopyId(''); setCopyName('') } }, '➕ 从标准模式新建(带QQ工具)')),
        h('p', { style: { fontSize: 12, color: 'var(--qqs-text2,#888)' } }, PRESET_HINT),
        h('p', { style: { fontSize: 12, color: 'var(--qqs-text,#364fc7)', background: 'var(--qqs-preset-bg,#edf2ff)', borderRadius: 6, padding: '6px 10px' } }, '💡 QQ 工具(send_media/发图等)现在由机器人会话自动挂载(2026-09-06 起), 不再依赖预设是否带标记——任意预设都能在 QQ 用; 「从标准模式新建」的副本仍会自带标记供识别。'),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(190px,1fr))', gap: 10, margin: '8px 0' } },
          presets.map(function (p) {
            return h('div', { key: p.id, style: { border: '1px solid var(--qqs-preset-border,#c7dbff)', borderRadius: 10, padding: '10px 12px', background: 'var(--qqs-preset-bg,#eef4ff)' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('span', { style: { fontWeight: 800, color: 'var(--qqs-text,#171a21)' } }, p.name),
                h('span', { style: { fontSize: 10, padding: '1px 6px', borderRadius: 8, color: '#fff', background: p.hasChannelTools ? '#2b8a3e' : '#5b9dff' } }, p.hasChannelTools ? 'QQ工具' : '会话自动挂载')),
              h('div', { style: { fontSize: 12, color: 'var(--qqs-text2,#666)', margin: '4px 0' } }, 'id=' + p.id),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h('button', { className: 'qqs-btn', style: { padding: '2px 10px', fontSize: 12 }, onClick: function () { setCopy({ sourceId: p.id }); setCopyId(''); setCopyName('') } }, '复制'),
                h('button', { className: 'qqs-btn', style: { padding: '2px 10px', fontSize: 12, borderColor: '#1971c299' }, onClick: function () { openPresetEditor(p) } }, '✏️ 人格'),
                h('button', { className: 'qqs-btn', style: { padding: '2px 10px', fontSize: 12 }, onClick: function () { openPreset(p.id) } }, '📂 打开文件夹')))
          })),
        copy ? h('div', { style: { position: 'fixed', inset: 0, background: '#000c', zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { if (!busy) setCopy(null) } },
          h('div', { className: 'qqs-modal', style: { background: '#22252e', color: '#e8e8e8', borderRadius: 12, padding: 14, maxWidth: 460, width: '92%' }, onClick: function (e) { e.stopPropagation() } },
            h('h3', { style: { marginTop: 0 } }, copy.fromStandard ? '从标准模式新建预设' : '复制预设: ' + copy.sourceId),
            inputRow('预设 id(=新文件夹名, 字母/数字开头, 可含 - _): ', h('input', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box' }, value: copyId, onChange: function (e) { setCopyId(e.target.value) }, placeholder: '如 my-girl-2' })),
            inputRow('人设名(显示用, 中文随意): ', h('input', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box' }, value: copyName, onChange: function (e) { setCopyName(e.target.value) }, placeholder: '如 我的二号人格' })),
            h('div', { style: { textAlign: 'right', marginTop: 10 } },
              h('button', { className: 'qqs-btn', onClick: function () { if (!busy) setCopy(null) }, style: { marginRight: 8 } }, '取消'),
              h('button', { className: 'qqs-btn', onClick: doCopy, disabled: busy === 'copy' }, '生成新预设')))) : null,
        editP ? h('div', { style: { position: 'fixed', inset: 0, background: '#000c', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }, onClick: function () { if (!editBusy) setEditP(null) } },
          h('div', { className: 'qqs-modal', style: { background: '#1f232b', color: '#e8e8e8', borderRadius: 12, padding: 14, maxWidth: 760, width: '94%', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }, onClick: function (e) { e.stopPropagation() } },
            h('h3', { style: { marginTop: 0 } }, '✏️ 人格编辑器 — ' + editP.name + ' (' + editP.id + ')'),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', margin: '2px 0 6px', flexWrap: 'wrap' } },
              h('label', { style: { fontSize: 13 } }, '文件: '),
              h('select', { className: 'qqs-inp', style: { padding: '4px 8px', color: 'var(--qqs-text,#1f2329)', maxWidth: 360 }, value: editFile, onChange: function (e) { pickEditFile(e.target.value) } },
                editFiles.map(function (fl) { return h('option', { key: fl.name, value: fl.name }, fl.name + ' (' + Math.max(1, Math.ceil(fl.size / 1024)) + 'KB)') })),
              h('span', { style: { fontSize: 12, color: editP.writable === false ? '#ffa94d' : '#7fd8a8' } }, editP.writable === false ? '🔒 只读(内置预设, 请先复制一份再改)' : (editP.writable ? '✅ 可编辑(你的副本)' : '⏳ 读取权限中…'))),
            h('p', { style: { fontSize: 12, color: '#9fb0c9', margin: '2px 0 6px' } }, '提示: agent.cordis.yml 里 persona 插件 config.text 就是人设正文; 直接整文件编辑, 保存后新会话生效。'),
            h('textarea', { className: 'qqs-inp', style: { width: '100%', boxSizing: 'border-box', flex: 1, minHeight: 300, fontFamily: 'ui-monospace,Consolas,monospace', fontSize: 12, lineHeight: 1.5, color: 'var(--qqs-text,#1f2329)', whiteSpace: 'pre', resize: 'vertical', background: '#fff' }, value: editContent, readOnly: editP.writable === false, spellCheck: false, onChange: function (e) { setEditContent(e.target.value) } }),
            (editMsg ? h('p', { style: { fontSize: 12, color: '#ffa94d', margin: '4px 0' } }, editMsg) : null),
            h('div', { style: { textAlign: 'right', marginTop: 8 } },
              h('button', { className: 'qqs-btn', onClick: function () { if (!editBusy) setEditP(null) }, style: { marginRight: 8 } }, '关闭'),
              (editP.writable === false ? null : h('button', { className: 'qqs-btn', onClick: saveEditFile, disabled: editBusy || editP.writable === undefined, style: { borderColor: '#2f9e4499', color: 'var(--qqs-text,#171a21)' } }, editBusy ? '保存中…' : '💾 保存')))))
        : null,
        bind ? h('div', { style: { position: 'fixed', inset: 0, background: '#000c', zIndex: 999, display: 'flex', alignItems: 'center', justifyContent: 'center' } },
          h('div', { className: 'qqs-modal', style: { background: '#22252e', color: '#e8e8e8', borderRadius: 12, padding: 14, maxWidth: 620, width: '94%' }, onClick: function (e) { e.stopPropagation() } },
            h('h3', { style: { marginTop: 0 } }, bind.status === 'error' ? '绑定失败' : '扫码绑定 QQ 机器人'),
            bind.status === 'error'
              ? h('p', { style: { color: '#ffa94d' } }, '失败: ' + (bind.error || '未知'))
              : h('div', null,
                h('p', { style: { fontSize: 13, color: '#cfd3dc' } }, '这个授权页只认「手机 QQ」打开(终端启动时是拿手机扫屏幕上的码 = 同一个链接)。请照做:'),
                h('ol', { style: { fontSize: 13, color: '#cfd3dc', margin: '4px 0 8px', paddingLeft: 20 } },
                  h('li', null, '点「复制链接」，把链接发到手机 QQ(如发给"文件传输助手")'),
                  h('li', null, '在手机 QQ 里点开链接，按页面提示完成机器人绑定(没有第二个机器人，就在页面里选/建一个)'),
                  h('li', null, '完成后本页自动收到并填好 AppID/AppSecret')),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', background: '#ffffff12', border: '1px solid #ffffff26', borderRadius: 8, padding: '6px 8px' } },
                  h('span', { style: { flex: 1, fontSize: 11, color: '#9fb0c9', wordBreak: 'break-all', maxHeight: 60, overflow: 'auto' } }, bind.url),
                  h('button', { className: 'qqs-btn', onClick: function () { try { navigator.clipboard.writeText(bind.url).then(function () { setBind(function (o) { return o ? Object.assign({}, o, { copied: true }) : o }) }).catch(function () {}) } catch (e) {} } }, bind.copied ? '已复制 ✓' : '复制链接')),
                h('p', { style: { fontSize: 11, color: '#8a97ad' } }, '提示: 二维码内容就是这个链接——手机 QQ 扫电脑屏的码 = 在手机 QQ 里点开它, 效果相同。等待中…(过期会自动刷新, 重新复制最新链接即可)')),
            h('div', { style: { textAlign: 'right', marginTop: 8 } },
              h('button', { className: 'qqs-btn', onClick: cancelBind }, '取消绑定')))) : null,
        msg ? h('p', { style: { fontSize: 13, color: '#1d7a31', fontWeight: 600 } }, msg) : null,
        props && props.close ? h('button', { className: 'qqs-btn', onClick: props.close, style: { float: 'right', marginTop: 6 } }, '完成') : null)
    }

var QQS_CSS = ".qqs-btn{font:inherit;color:var(--qqs-text,#1f2329);background:var(--qqs-card,#fff);border:1px solid var(--qqs-border,#d0d5dd);border-radius:9px;padding:5px 13px;cursor:pointer;transition:all .15s}.qqs-btn:hover{background:var(--qqs-card-hi,#fafafa);border-color:#7c6cf0;color:#7c6cf0}.qqs-btn:active{transform:translateY(1px)}.qqs-inp,.qqs-area{font:inherit;color:var(--qqs-text,#1f2329);background:var(--qqs-input,#fff);border:1px solid var(--qqs-border,#d0d5dd);border-radius:9px;padding:5px 10px;outline:none;transition:border-color .15s}.qqs-inp::placeholder,.qqs-area::placeholder{color:var(--qqs-text3,#9aa1ab)}.qqs-inp:focus,.qqs-area:focus{border-color:#7c6cf0;box-shadow:0 0 0 2px #7c6cf033}.qqs-cb{accent-color:#7c6cf0;width:15px;height:15px}.qqs-card{transition:box-shadow .15s,border-color .15s}.qqs-card:hover{box-shadow:0 2px 10px #0002}.qqs-panel{background:var(--qqs-panel,#fff);border:1px solid var(--qqs-border,#e2e5ea);border-radius:16px;padding:16px;box-shadow:0 10px 34px #0002;color:var(--qqs-text,#1f2329)}.qqs-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;background:var(--qqs-toolbar,#f7f8fa);border:1px solid var(--qqs-border,#e2e5ea);border-radius:12px;padding:8px 10px;margin-bottom:10px}.qqs-modal{background:var(--qqs-panel,#fff);color:var(--qqs-text,#1f2329)}"
var QQS_THEME_CSS = [
  // ① 亮色 token（默认）
  'body{',
  '--qqs-card:#ffffff;--qqs-card-hi:#fafafa;--qqs-card-solid:#f4f5f8;',
  '--qqs-border:#e2e5ea;--qqs-border-light:#eef0f3;',
  '--qqs-text:#1f2329;--qqs-text2:#4e5560;--qqs-text3:#8a919c;',
  '--qqs-panel:#ffffff;--qqs-toolbar:#f7f8fa;--qqs-input:#ffffff;',
  '--qqs-dock-panel:#ffffff;--qqs-dock-body:#f5f6f8;--qqs-bubble-in:#ffffff;',
  '--qqs-primary-bg:#7c6cf01a;--qqs-primary-border:#7c6cf04d;--qqs-primary-fg:#6b5ae6;--qqs-warn-bg:#fff5f0;',
  '--qqs-preset-bg:#eef4ff;--qqs-preset-border:#c7dbff;',
  '}',
  // ② 暗色 token（宿主 ThemePresenter 在 scheme===dark 时给 body 加属性）
  'body[data-ds-dark-theme]{',
  '--qqs-card:#232834;--qqs-card-hi:#2b3140;--qqs-card-solid:#2a3040;',
  '--qqs-border:#3a4152;--qqs-border-light:#333a49;',
  '--qqs-text:#e8eaf0;--qqs-text2:#c3cad6;--qqs-text3:#a3abb9;',
  '--qqs-panel:#232834;--qqs-toolbar:#272d3a;--qqs-input:#2b3140;',
  '--qqs-dock-panel:#232834;--qqs-dock-body:#1e232e;--qqs-bubble-in:#2b3140;',
  '--qqs-primary-bg:#7c6cf033;--qqs-primary-border:#7c6cf080;--qqs-primary-fg:#ffffff;--qqs-warn-bg:#3a2a20;',
  '--qqs-preset-bg:#1e2b3f;--qqs-preset-border:#2f4463;',
  '}',
  // ③ 独立规则（★不能写进上面的 body{} 里，否则整块 CSS 解析失败）
  '.qqs-panel,.qqs-toolbar,.qqs-modal,.qqs-card{color:var(--qqs-text,#1f2329)}',
  'body[data-ds-dark-theme] .qqs-panel,body[data-ds-dark-theme] .qqs-toolbar,body[data-ds-dark-theme] .qqs-modal,body[data-ds-dark-theme] .qqs-card{color:var(--qqs-text,#e8eaf0)}',
].join('')
    function ensureCss() { try { if (!document.getElementById('qqs-css')) { var st = document.createElement('style'); st.id = 'qqs-css'; st.textContent = QQS_CSS + QQS_THEME_CSS; document.head.appendChild(st) } } catch (e) {} }

    // ── 审批双通道 · Web 浮层(右下角小卡片) ──
    // 轮询 host 待办池(与 QQ 按钮/文本码共用同一 pending), 有点击即 POST 结算。
    // 原生 DOM 手写(不依赖 composer slot, 不与宿主原生审批面板打架), 2s 轮询够轻。
    var AP_FLOAT_CSS = "#qqs-ap-float{position:fixed;right:18px;bottom:84px;z-index:9999;width:min(340px,92vw);background:#fff;border:1px solid #d9c6ff;border-radius:14px;box-shadow:0 10px 34px rgba(80,40,140,.22);padding:0;overflow:hidden;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif}#qqs-ap-float .ap-h{display:flex;align-items:center;gap:8px;padding:10px 14px;background:linear-gradient(90deg,#7c6cf01f,#7c6cf008);font-size:13px;font-weight:700;color:#4a3a9f;border-bottom:1px solid #efe8ff}#qqs-ap-float .ap-b{padding:10px 14px;font-size:13px;color:#1f2329}#qqs-ap-float .ap-b .ap-t{font-weight:600;margin-bottom:4px;word-break:break-all}#qqs-ap-float .ap-b .ap-r{color:#666;font-size:12px;margin-bottom:6px;word-break:break-all;max-height:60px;overflow:auto}#qqs-ap-float .ap-a{display:flex;gap:8px;padding:0 14px 12px}#qqs-ap-float .ap-a button{font:inherit;font-size:13px;font-weight:700;padding:7px 0;border-radius:9px;cursor:pointer;border:1px solid transparent;transition:opacity .15s}#qqs-ap-float .ap-a button:disabled{opacity:.5;cursor:default}#qqs-ap-float .ap-ok,.qqs-ap-float .ap-ok{background:#e6f7ec;color:#187a3d;border-color:#b8e6c8!important;flex:1}#qqs-ap-float .ap-no{background:#fdeeee;color:#c23131;border-color:#f3c4c4!important;flex:1}#qqs-ap-float .qs-opt{background:#f1ecff;color:#4a3a9f;border-color:#d9c6ff!important;text-align:left;padding:7px 12px;margin:2px 0;border-radius:9px;width:100%}#qqs-ap-float .ap-c{position:absolute;top:6px;right:10px;font-size:16px;color:#999;cursor:pointer;line-height:1}#qqs-ap-float .ap-done{color:#888;font-size:12px;padding:4px 14px 10px}";
    function ensureFloatCss() { try { if (!document.getElementById('qqs-ap-float-css')) { var st = document.createElement('style'); st.id = 'qqs-ap-float-css'; st.textContent = AP_FLOAT_CSS; document.head.appendChild(st) } } catch (e) {} }
    function fmtDeadline(ts) {
      var left = Math.max(0, Math.ceil((ts - Date.now()) / 1000))
      return left > 60 ? Math.ceil(left / 60) + ' 分钟' : left + ' 秒'
    }
    function startApprovalFloat() {
      try { ensureFloatCss() } catch (e) { return }
      var lastKey = ''
      var busy = false
      var hidden = false
      var root = null
      var itemType = '' // 'ap' 审批 | 'qs' 提问

      function show(kind, titleHtml, bodyHtml, actionHtml) {
        if (!root) {
          root = document.createElement('div')
          root.id = 'qqs-ap-float'
          document.body.appendChild(root)
        }
        root.style.display = hidden ? 'none' : 'block'
        itemType = kind
        lastKey = kind + ':' + keyOf(kind)
        root.innerHTML =
          '<div class="ap-h"><span>' + titleHtml + '</span><span style="flex:1"></span><span class="ap-c" title="关闭">✕</span></div>'
          + bodyHtml + actionHtml
          + '<div class="ap-done" style="display:none">已处理 ✓</div>'
        root.querySelector('.ap-c').onclick = function () { root.style.display = 'none'; hidden = true }
      }
      function keyOf(kind) {
        if (kind === 'ap') return (curAp && (curAp.ns + ':' + curAp.code)) || ''
        return (curQs && (curQs.ns + ':' + curQs.key)) || ''
      }
      function doneMsg(m) {
        if (!root) return
        var a = root.querySelector('.ap-a'); if (a) a.style.display = 'none'
        var d = root.querySelector('.ap-done')
        if (d) { d.style.display = 'block'; d.textContent = m || '已处理 ✓' }
        setTimeout(function () { if (root) root.style.display = 'none' }, 1800)
      }

      // ── 审批卡片渲染 ──
      var curAp = null
      function renderAp(list) {
        if (itemType && itemType !== 'ap' && !list.length) return
        var ap = list[0]
        if (!ap) { if (itemType === 'ap') { if (root) root.style.display = 'none' }; curAp = null; return }
        curAp = ap
        var k = ap.ns + ':' + ap.code
        if (itemType === 'ap' && k === lastKey) return
        hidden = false
        show('ap', '⚠️ DSH 权限申请',
          '<div class="ap-b"><div class="ap-t">工具：' + esc(ap.toolName || '?')
          + '</div>' + (ap.reason ? '<div class="ap-r">' + esc(ap.reason) + '</div>' : '')
          + '<div style="font-size:11px;color:#999">' + esc(ap.ownerHint || '') + ' · ' + fmtDeadline(ap.deadlineAt) + ' 后自动拒绝 · 共 ' + list.length + ' 条</div></div>',
          '<div class="ap-a">'
          + '<button class="ap-ok" data-act="allow">✅ 允许</button>'
          + '<button class="ap-no" data-act="deny">❌ 拒绝</button>'
          + '</div>')
        bindApButtons(ap)
      }
      function bindApButtons(ap) {
        if (!root) return
        root.querySelectorAll('.ap-a button').forEach(function (btn) {
          btn.onclick = function () {
            if (busy) return
            busy = true
            var act = btn.getAttribute('data-act')
            btn.disabled = true
            fetch('/api/qqbot-settings/approval/decide', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ code: ap.code, act: act }),
            }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
              busy = false; lastKey = ''
              doneMsg((d && d.msg) || (act === 'allow' ? '已允许 ✓' : '已拒绝 ✓'))
            }).catch(function () { busy = false; btn.disabled = false })
          }
        })
      }

      // ── 提问卡片渲染(选项逐个列出, 点击即答) ──
      var curQs = null
      function renderQs(list) {
        if (itemType && itemType !== 'qs' && !list.length) return
        var q = list[0]
        if (!q) { if (itemType === 'qs') { if (root) root.style.display = 'none' }; curQs = null; return }
        curQs = q
        var k = q.ns + ':' + q.key
        if (itemType === 'qs' && k === lastKey) return
        hidden = false
        var optBtns = (q.options || []).map(function (o, i) {
          return '<button class="qs-opt" data-i="' + i + '">' + esc(String(o.label || '').slice(0, 40)) + '</button>'
        }).join('')
        show('qs', '❓ 远程提问',
          '<div class="ap-b">' + (q.header ? '<div class="ap-t">' + esc(q.header) + '</div>' : '')
          + '<div class="ap-t">' + esc(q.question || '') + '</div>'
          + (q.detail ? '<div class="ap-r">' + esc(q.detail) + '</div>' : '')
          + '<div style="font-size:11px;color:#999">' + fmtDeadline(q.deadlineAt) + ' 后失效 · 共 ' + list.length + ' 条</div></div>',
          '<div class="ap-a" style="flex-direction:column;align-items:stretch">' + optBtns + '</div>')
        bindQsButtons(q)
      }
      function bindQsButtons(q) {
        if (!root) return
        root.querySelectorAll('.qs-opt').forEach(function (btn) {
          btn.onclick = function () {
            if (busy) return
            busy = true
            var i = Number(btn.getAttribute('data-i'))
            btn.disabled = true
            fetch('/api/qqbot-settings/questions/decide', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ key: q.key, optIdx: i }),
            }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
              busy = false; lastKey = ''
              doneMsg((d && d.msg) || '已选择 ✓')
            }).catch(function () { busy = false; btn.disabled = false })
          }
        })
      }

      function poll() {
        if (busy) return
        try {
          fetch('/api/qqbot-settings/approval/pending').then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
            if (d && Array.isArray(d.pending)) renderAp(d.pending)
            else if (itemType === 'ap' && d && !d.ok) { if (root) root.style.display = 'none'; itemType = '' }
          }).catch(function () {})
          fetch('/api/qqbot-settings/questions/pending').then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
            if (d && Array.isArray(d.pending)) renderQs(d.pending)
            else if (itemType === 'qs' && d && !d.ok) { if (root) root.style.display = 'none'; itemType = '' }
          }).catch(function () {})
        } catch (e) {}
      }
      poll()
      setInterval(poll, 2000)
    }

    // ══ 群管理悬浮球 dock(可拖拽; 点开=群管理悬浮台; 关闭收回成球) ══
    // 与审批浮层同款: 原生 DOM 手写挂 body, 全页面可用, 不与宿主 slots 打架。
    // 三类提示的分工(主人 2026-09-06 定):
    //   · 审批/提问 → 打断式弹出(#qqs-ap-float 保持)
    //   · 入群申请 → 悬浮球上安静红点(不弹窗)
    //   · 群管理(发消息/审批入群/禁言) → 悬浮球点开成操作台
    // [qqbot-mod] dock-whale 2026-10-27：大肥鱼悬浮球/头部图标（64px 内嵌 data URI）
    var QQS_WHALE_B64 = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAVMklEQVR4AbXBC5yddX3n8c/3f87MZIaQKxBEIAkkCAS5iIiAyAlohBJeaEW8tYVlQauRstVVsKiZiC0KtvBCWrS4LlZR8YZLV7ysZAZELgFBBBQCuZMQAsnkMvdznt9358nD5MxkJpOA9v2WbXLG5IQoGJMTYECAATE6AwIMiEHCGJETYAaZggAjwIiCAQFGCJMzBQEGRMEIMciAyBkQBkTODGVAQBkMCCGGEyJnQBgjcgbEIGOEAFEQg4wBIepEzoAYZArCgMgZI8AYIUDUCWNyQhiTE0IMEjlhQBgQAgwIMCDKIMCAAGNGY3JmkAExyBgQYHZmDAgww5mhzCAzyBSMKQgwIAYZU2eMGCQMCDA5YwqmYMoGRMG8EmbPmT8PUzCjMaJgBhkzlsQAkzPiT2EKoiCGE//1DJhBZtdETiRRZ/aUKIg6AQJMnagzBfFfSewZkzPJFAyIsQgQIOrMSKJg6kSdGU7sTIhXRhSEASHE2EQhMYTZFVEwdaIg6gyY4cRIos7szBgQw4ldMwWTM8aMzRQSuyUKpmDqRJ3ZWZYF37l3Rett9y5txQZEwYAYmxnO7JoQOTGU2L0yYxJgxmZG84XvPtB237JtlWNnTOQPz23mew+sW3j7J04TEhHBv/ziSf/Ps+YIBJjRiTpTEGCGMyZnBJiC2b3EGMTORMGAAbMrS5Ztq3zh4pNoPf84fe6itzJ73wY+9u+/NgP+4+6n25qoEsHLREEMZwqmzozFvDKJEcQgY0DUmZHEztp/t6y1uaWR/cal9jVb+9qI4G/OfgPPdfTR/ujy1gsrh89d8I6jtXRDZ+XKHz5qdjDDiYIAAaIg/lzK7CDAgKkTYMZmBtnm3KvvcnM5oxaJDX2pAkKCb9zxEHKNmxavWHjzvesW3nrpKbr+539sG1cyYHJCGFNnQIABAaZg/lzK7GBGMiMJMCDA1Ilb717advKRU/nEX8zR4x2ZbTAgwV/NP4HEgCSu+faD9PdnlZv+5gSRDIiCEcKYOgMCTEGA+VOJQpndEGCGMgUznElKd69ev6XyeEc4DMbkhIgwlBIbtvZT669SKqm99Y4nPLmlgdftt9eis449qBVEToARBVMnwIwkwIAAsycMCCgzJmHMSALMzj5w2qzWHzywcuE/fes+UqnEwdMm8f4zXoeBJ57fwo9//hiNjQ0cftBkSqXE2o4eZu7XwnObe09jOwOizoAAUzAgCqbOFMwgAWbXRE4obMDsniiYXRFghAmw+cCNS/zJ846CcpnP3/wbrr/oDXOnT5vUnpTI2cFvnt3YesrsfVvZzggwuyMKBgSYV0NAYgRRJ4YzYzEil0gklfj42w9e9NtnXuLhx1dw/KET2mfsP6U9KTFISrxl9r6toiCEEcOJkQwYEGD2nBhOlBnB1Jk6MzoBJtfT3V350o3fXviV//XdSl9/BpjTzz2bs849j2s/c0Xlms8kM2BcY5nzzjyp/YpLL1g0fcb0dhA5kzMFAQbMcAJMwYxOgBnJDGfK7BEBZjR28KG/X9R260/aKxCkrMrsOadw8PQ5NI1r5mc/vZn2ny3m6KMqvObgOTQ1wh+eeJhbf7i48u3b766YYPq+e/H7e//P3FJDuR0EGDCjMwUBZnRmzwiFDZhX46IFl7d99//eX5GD4954NpOnHUKpVAKJFzZtoqu7k44tW3ESSYmUEjggJbBQgn3HN7P80TvpqfXRSC+bVzwoJApm1wQYEGBeDQEKGzCvRGRZZfyhp7dl1X5OOPk8Jk09mL5aH0tXryQXYZJEOBACATYIkMgJYQsIUMISW5/9Ff21fq751IXtly64ZC7bmeEEGBBgQIB5NYQoLWxtZXSiIIbq7u6uTDxsXltzuczcsy6l1NDEkyuXsWnLZnBgGwG2wSYnwNQlibARxgZsiKBx0nQaW/bhpz/72Yzf3P9Q6wffM38RiF0TdQJEQYDYHSFKC1tb2VOOYNKsM1ZMGj+FN1cu4JnnVrHupZdIMrYZKgkiDBgbhDAgg812YoADMDkBqTSOcfsewlOPP8B99z/c+sH3nL0IxFAf+din2s7/29Zb5p445+6DDjpwJQgwoxMgRiMgMSoBYmfNB5/iyROncOxJ5/HkquV09fUiwGYH20QEgUG8zECAA2GwIYxtbAECm4hAMgoz6ZC3svj+R1n0hWvaGMIRfPMnd1cOm30sb//AJ9qillXAgAAxkgGzK4lRGTBDzXvXJXZkHPPm97L8+XVUq/04C4xxGNsMEuAwtskFJiIAYwcSIMBG1AkTEWCTUgPjph3JF//9R5Wo1SoMEOKqa7/a5qxGy7QjmLbvgew9a27b+Jmn+sEHH66wnQBRECBy/3z9zW37HnqS2UlpYWsrw4mdRRZ8+PIvt1bOXEBnTzcbNr0EmCRhg5JQEraxjW0QIDAiMLLBYAYYBNhGSWwnIUASGAw0tkygtm09V19304VX/v0li0Ccff7Ft7zuqLeyvrNG86TpnHLy2YxrbODaG2+68JjXTddhs2e216o1Pn3VdW3vu+Cjt1x93c2tn7/uf7e2P/jYjCxgzapVlflnnv5NUSgzgtnZAUdUvFdjA1kWLFuzAkkklTBGEmKAwTY5SUQEkEBBSUJA2CQJMGEKNoNEwphUEpEFBDTsdwS96x7jsUd/XznmuGPaS+UWUAkMPT3dPPTE77GaOP5N5/Dej3x2YeXEHyxse+BxlNU49MhTaWxsoiGNo2nydH73yJ3cdscvKjddfxWDEiOIYQzb+sWxp17A8xtfQALLWAwQCGwTEQiQRE5iQCAKZkASNhgQRmKAEWAzwEjCYZRAQFNDC43Nkzj5nZe0MeCD757X/sxTv8ERRGREZBAZqzb3IKD9/t8xb/7f8fpTL6SDfdjQP4G1vWVWPLcWLGr9vQyVGIMQX77u31qzah/lUpmOrVsJ4Fffv5K7fnglKGFTJ2EbG6RESqIkIUTb9y9n8Y8+w/Fz9gFEICSBwQywMWAMAswAkRqa0aQZWM3YwQ1f+uwiq0RjOWEbO7ADBwPEvPmX8cgzS3l+44sojJxBBLXopbr1eT72oQvbGSIxghmq9ctfXzhr1nH09/cimQv/8k189PKv87b3XE1kNYQxJmcbklBiO9sYkMzbPnAt73j/F/mXqy4hlwCHQYntJMwAAxIkEYBUQkkQGYu+eGNbQ2NDexM1Xnj6Vxhhm5xtJs96G7995mmIDEcQDiIzRvT2dYHEoisWLGKIxJhMlJo55PCTWPPiehzBN3/8IM+u2EA4kIwxOQEGHAYzwEhgB9hgk9Uy5p5/DQJsUzAYJBADBJmNLUAIKKVGGqZO50s3fafCgE2rlsgyW1bcgzERATaycQR2EBEgoJTo6txA7cU/Imo0NDa1M0RiBDFMKVGNEtu6urFAiK1r7mfzynvZzoBN2ODANnaQcxhJWKJj5T10rPw1zoKcJEDYxhjzMouEEJAEYWhqnkjD+H1AwhGA6F79gOR+tq76NUklIjIiMhyBbRDUan10db1E34vPUuvvYtvK+8V2ZlBiBDMoIgDhMMIQ0N+xlC1Lf6Wy++lccx85AQkjDBhsHIHEdluevYutz7ZJUaPzufsAEzZBsIMpCGxjDAgEtklKNDQ0M/mQN1mAENtWPyBnGUaghJTIXKWrt4Ou7k10v/gsvesexbVtvPDkL+emVGKQKShswIzm7va7W8/8639Y+NZ5H+bxpU8hmc61S6jV+hCmVGpiwoy3YBsBtgmDMJIAoSQ2Lv0lpEROmIkzz6BUKmMHIDKDlBCBEQgEGFASKQkBPd0ddK15kHIylRPm8Kv7/0BTqUzLzAoJQ4JtG5fTv3kN2MgZ//Cxv2q/8lML5oo6Y3ICyuyCgHvvfwQJyqWEZBBMnnkKG55ZjB1MnnEqwgjIHGAhGQHVni2M22simcXk6W+iY/UjILPPIadRQziCwEiQJFAghAFjkMjJgAGJ5paJMP1kaptX8cgTaznm2LfT3ziV9ZteAgnZ9L+0is998r8vuuKyi1rFSMYMVWYHAWYolZsRorOrE1W7WfbpeaRSI7NvaCKyGhhSEhtX3E3zhP0pj5tKrbeTvs51ZLU+GlveimXSuKlMOWweihr/fPZMzpkxhe+v2MIVdy4HAmMwWAIbATIgkIwQMgMSezVPws0TcDVY0y3UvYkkEKK/1oNKYpy7ECMZs7PEDmaQAAPKekCJ3v4eLp97JAKi2kdTrReb7cImucapr53ItGwtB2kjZxzxOiKqBAaEARGkhibmHzoVNYj3zpqMbHJCJIQQshG5AIwNhLGNDRGBA0gJYbCxjQW1/l5IiUsX/G0rOzGjKzMKkxOzZr6WsBnXNI5rH1jHXeu2svzFLrqdEAYZLMYfeCKPrHyMx69aQIMS5950G+OnvZHtJMIZQuAaVy95nv92/P78j58uRUnIIEFmozAmYQcCJAYYGxDIYIMEtsEGGykhREbC0U+poYGhTM6MpswOAkydmbrfAYCYPHECy9au47ertmKznQWyUBIqNdO79yz2//h1EDB+/2NobJlIOFAE5VTCmMiCbzz0At9Y8gLCCBMYDMKgQEr0daykaeIMMEggARbhQAJbSMJhJAFiW1cHWed6MK9ImR3MUHfcubjt/Qs+XylJZNUMRxARKCUMCGEGZDUQlJqmMHnGqaCEI7CD7QxZFoCRwJEhwBgM2CCQBAZjsp5NdGxayYTXHE25eQqFjO0MknCYXNjYGaVUpm/LWi67+Px29pCBxCg2vPBC5X0f/mzluGPOgCTKpQxHoCTswDa1ai/V2ja6Op+na9t6OjvXsXnzarq2rqO/to3+vk5IJYywGGBsgwM7GNS3eTlhcAThwATjD3gjEw98A1uf/x3Vng5sA0bkTJbViMgwRirRX+0mZEjiHz9z2VyGMDkzGgFlRnHom9/TNm3q/myslnAEq5b9DlILSomtm1cjiX2aMk465x2cdtIxHHDYYdSyYPPz61hy32/pjcRvbv8J6zdvIshIqZHmln1IqREhtrNJSfRseY63nHg6S55aTkpChkxBqWkCkw98Ax1rHmHqoWcgTBYZUiKlhG1Qoqe3AzC1jc8g95NKJcRQZixldmKbMBx5wnx+v/xZxk2ZzlNLH+Gw17+DZc89xZWL/o6DjjqWJAo2W/oYUKa870Gc8s6DwWLeee8ERC2CjU//ns9++npQiQkTD8I2uQjRtPdruGfxt5k2+wy2dHeTVCLZGFDTJEoSnWsfYPyBJyIJyYBA0NfXiSQiy8h6t/Dwz26ZyxDGFETB7CzxMpETN1x/YyuYP6xeTVat0rT3ASRg1ZrH+NfbvsoBh8/BkWEHjsCAAGEcQWRBREatlpFVaySbqbOP4t9+9A0+tfAjbNm8HGd9YCNE8z6z6O2vMqVZEIFt7ACMMFNmn05fXzfY5CTRV+umr68TEeCM6oYnIaocMefIdpEzI5mhRCExhDDnnnt2OynhMHJA1kMqJapb1hEhDGRZhsOAyTkCR5AkJEDGNiGICHKymT7nWL72/Zvo3LaWyPrIokYyNE49lIcf+ikzp01gfEsLZoANNg4jmZ6+bfT0ddLd20lkGQj6az30b1tPtdpD1+olEoOEMWMxOZF4mSnMOOSQ9r3LwUvLFrNl7RK2rn2Ed73tje2UGlhyz2IkUBJgIgI7QGDANtg4MzlhbHCYiACbmpq44VvXs7VzPVnWi21aJr6W5v1m89sH72T907/k+CMOZ9rUfcnVujcCIqvVwIEjQKavZxNHzJxM/6bVXHPFJe1I1JnhzOiMwgZMTuRELmzsIKUSAr5z24/bLr7iusqVt/2QAye3kFIJR1AQtskJEZicGCS2EwNEGJoa4JJ3XUxjUwvj95pGd18nKNH/wpPU+nshGQyKoHmfQ4imySglatVtEFU++o9Xct1FF3DS8YfTfsctYghj9oSA0sLWVgaJnMhJIikhCq8/6ohv/uKXi1u/e+PXOHL+u6lGML6pAUgYY0BiB0kYSCkhhAS2kRggwuLs97+Lbaue4qlnlxKukpQo7X0AjZMOpjTptTRMOIDy3vuTCbJqN1m1i3dd/NccfdKJ3PzxS3nD62dyz0+/JbEzsTuioLABkxMCDAgDImdA5AxMn3OaX+zOuOwrNzBu2sFMHldm0rgGwiYnBhmRsA0StgGDEkiAkYSUCEznsj9w5/f/k/seW4GjBgglsd/EFo6onMasytshg7uuX8TTDz/Cmacc2X77974+V9SZnKkTYEYjCgobMEMJMZQxOSEMnHP+xW13Pby0cvhxRzH/kwspKVEqJaa2lGguNyCJiECAknAYCcIgwIAkQCBISRgQAomXunrZ1FmlFgYHmRMbnn6c2676HIqMB/7za3OPPfbodnZizCshQGEDZjghhjJDGfHUH/9YOf7sj7TZGae/+5288fwLkIwQSQljJjY3EbUqLY1lGssljKnVglRKhEVPtZ/MJbr6qvRmgbPANnZglQmbJ37+E9pu/TZEjfPPOqX9m1+9Zq4QOzPmlRKgsAEzFpETYApi0Le++8PWD1/5lYUMkINT3/8+jj/3fTQkIAJJ2EGEwSIMEiC2ExCYWphARAQP3/EDHrr9diIMzrj8Q+e3L/z0x+YKMZIxOQHmlRCgsAEzlABTEMKYnMiJnDEiJwxElnHhgk/7x/9vCaiEUgJDQ/Ryyjl/gSdOo6fjJVCZVCpTq/bSOGES1Y3P89AvF+NUxjY5RZWLzj+r/fp/unxuqVRidMYMEsOZPSFAYQNmT4icKBgQBsRIHZs2Vb5+6+2VW793+8KVL2ylRgO2MS+TKJcSqX8r75w/j9cfesCiyxZc3F5qaGgXdaYghjM5M5womIIAsysCFDZgXimREzkDYs8YEHvGFETBmJwQxoAAAwJMQYApCDC7IiCxS2L3DBiRM2B2R4zO1JmCAGGMMWaQMSDAFIwQBbPnRGKXzFgMGDBgDIiCeTVEnSgYY3YmCmYoY16NxG6JPWGMAZMzZjSmYAomZ8AYkzPGmF0xr4wAAWIokTNldssURMHsjhE5kzPDmYIpmIIAY3ICzJ/OFAQYEGCGKrNbomDqBBgQBVMnwIAYToDZNQOiToABAaZOgKkTBQMCzHBC5ERB1JnEADEWM5IpmDoBAkzBgKkzIHZNgKkzBTOcGc6AKZiCqDNjSQwwYxFgds3UmbGZXTMFA6ZODCdGJ+pMncgZY0zOGGNyiR1EnQBRMCAKoiBAgAABAgwIEAVRJ3ZPgAABos4MZwoCBIiCKYiCGE6M5v8D993Lubx9BlYAAAAASUVORK5CYII="
    var DOCK_CSS = "#qqs-dock-wrap{position:fixed;right:18px;bottom:190px;z-index:9997;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif}#qqs-dock-ball{width:52px;height:52px;border-radius:50%;background:linear-gradient(160deg,#7c6cf0,#5b4fd8);color:#fff;font-size:24px;line-height:52px;text-align:center;cursor:pointer;box-shadow:0 6px 20px rgba(90,70,220,.4);user-select:none;transition:transform .12s,box-shadow .12s;position:relative}#qqs-dock-ball:hover{transform:scale(1.06)}#qqs-dock-badge{position:absolute;top:-4px;right:-4px;min-width:18px;height:18px;border-radius:9px;background:#ff4d4f;color:#fff;font-size:11px;font-weight:700;line-height:18px;padding:0 4px;box-sizing:border-box;text-align:center;display:none}#qqs-dock-panel{position:fixed;right:18px;bottom:190px;z-index:9998;width:min(720px,94vw);max-height:68vh;display:none;flex-direction:column;background:#fff;border:1px solid #d9c6ff;border-radius:16px;box-shadow:0 12px 40px rgba(60,40,140,.25);overflow:hidden;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif}#qqs-dock-panel .dk-h{display:flex;align-items:center;gap:8px;padding:10px 14px;background:linear-gradient(90deg,#7c6cf01f,#7c6cf008);font-size:14px;font-weight:700;color:#4a3a9f;border-bottom:1px solid #efe8ff}#qqs-dock-panel .dk-b{padding:10px 14px;overflow:auto;font-size:13px;color:#1f2329}#qqs-dock-panel .dk-tab{display:flex;gap:4px;border-bottom:1px solid #eee;margin-bottom:10px}#qqs-dock-panel .dk-tab button{font:inherit;font-size:13px;padding:6px 14px;border:none;background:none;cursor:pointer;color:#666;border-bottom:2px solid transparent}#qqs-dock-panel .dk-tab button.on{color:#4a3a9f;font-weight:700;border-bottom-color:#7c6cf0}#qqs-dock-panel select.qqs-sel,#qqs-dock-panel input.qqs-txt,#qqs-dock-panel textarea.qqs-txt{font:inherit;color:#1f2329;background:#fff;border:1px solid #d0d5dd;border-radius:8px;padding:5px 8px;outline:none}#qqs-dock-panel .dk-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0}#qqs-dock-panel .dk-btn{font:inherit;font-size:13px;padding:5px 12px;border-radius:8px;cursor:pointer;border:1px solid #d9c6ff;background:#f1ecff;color:#4a3a9f}#qqs-dock-panel .dk-btn.ok{background:#e6f7ec;color:#187a3d;border-color:#b8e6c8}#qqs-dock-panel .dk-btn.no{background:#fdeeee;color:#c23131;border-color:#f3c4c4}#qqs-dock-panel .dk-btn:disabled{opacity:.5;cursor:default}#qqs-dock-panel .dk-msg{color:#888;font-size:12px;padding:2px 0}#qqs-dock-panel .dk-list{max-height:34vh;overflow:auto;border:1px solid #f0ecff;border-radius:10px;padding:4px}#qqs-dock-panel .dk-item{display:flex;align-items:center;gap:8px;padding:6px 8px;border-bottom:1px solid #f5f2ff;flex-wrap:wrap;font-size:13px}#qqs-dock-panel .dk-item:last-child{border-bottom:none}#qqs-dock-panel .dk-empty{color:#aaa;text-align:center;padding:18px 0;font-size:12px}"
    // ── 💬 聊天视图样式(dock 追加段, 2026-09-07): QQ 风格气泡, 群友左(bot)右 ──
    var DOCK_CSS2 = "#qqs-dock-panel .dk-chat-head{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:0 0 6px}#qqs-dock-panel .dk-chat-box{overflow-y:auto;overscroll-behavior:contain;background:#f5f6f8;border:1px solid #e6e8ec;border-radius:10px;padding:10px 12px;box-sizing:border-box;height:min(36vh,300px);min-height:140px;scroll-behavior:auto}#qqs-dock-panel .dk-chat-box::-webkit-scrollbar{width:6px}#qqs-dock-panel .dk-chat-box::-webkit-scrollbar-thumb{background:#d3d7dd;border-radius:3px}#qqs-dock-panel .dk-crow{display:flex;gap:8px;align-items:flex-start;margin:0 0 12px}#qqs-dock-panel .dk-crow.out{flex-direction:row-reverse}#qqs-dock-panel .dk-ava{width:32px;height:32px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:600;color:#fff;overflow:hidden;user-select:none;background:linear-gradient(150deg,#8fb3e8,#5f8fd9)}#qqs-dock-panel .dk-crow.out .dk-ava{background:linear-gradient(150deg,#5ec7f2,#3b8fe0)}#qqs-dock-panel .dk-cmain{display:flex;flex-direction:column;max-width:calc(100% - 40px);min-width:0}#qqs-dock-panel .dk-crow.in .dk-cmain{align-items:flex-start}#qqs-dock-panel .dk-crow.out .dk-cmain{align-items:flex-end}#qqs-dock-panel .dk-cmeta{font-size:11px;color:#9aa0a8;margin:0 6px 2px;max-width:100%;display:flex;align-items:center;gap:5px;flex-wrap:wrap}#qqs-dock-panel .dk-crow.out .dk-cmeta{flex-direction:row-reverse}#qqs-dock-panel .dk-cbubble{padding:7px 11px;font-size:13px;line-height:1.55;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;box-shadow:0 1px 2px rgba(20,30,60,.06);max-width:100%}#qqs-dock-panel .dk-cbubble a.dk-link{color:#1a66d6;text-decoration:underline;word-break:break-all;cursor:pointer}#qqs-dock-panel .dk-crow.out .dk-cbubble a.dk-link{color:#eaf3ff}#qqs-dock-panel .dk-crow.in .dk-cbubble{background:#fff;border:1px solid #e3e6ea;color:#1f2329;border-radius:3px 10px 10px 10px}#qqs-dock-panel .dk-crow.out .dk-cbubble{background:linear-gradient(180deg,#69a6ff,#3d7df5);color:#fff;border-radius:10px 3px 10px 10px}#qqs-dock-panel .dk-img{display:block;max-width:min(230px,52vw);max-height:200px;border-radius:6px;margin:0 0 3px;object-fit:cover;cursor:zoom-in}#qqs-dock-panel .dk-audio{display:block;max-width:min(260px,60vw);width:100%;height:34px;margin:0 0 2px}#qqs-dock-panel .dk-file{display:inline-flex;align-items:center;gap:5px;max-width:100%;padding:6px 12px;border-radius:8px;background:#f0f6ff;border:1px solid #cfe0fa;color:#2b6bd8;font-size:13px;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#qqs-dock-panel .dk-file:hover{background:#e2edff}#qqs-dock-panel .dk-video{display:block;max-width:min(260px,60vw);max-height:180px;border-radius:6px;margin:0 0 2px}#qqs-dock-panel .dk-ctag{display:inline-block;font-size:10px;color:#5b8ff0;background:#eaf2ff;border:1px solid #d4e3fd;border-radius:8px;padding:0 6px}#qqs-dock-panel .dk-chat-top{text-align:center;color:#b0b4bb;font-size:11px;padding:2px 0 6px;user-select:none}#qqs-dock-panel .dk-chat-bottom{text-align:center;color:#c3c7cd;font-size:11px;padding:6px 0 0}#qqs-dock-panel .dk-composer{margin-top:8px;border:1px solid #e3e6ea;border-radius:10px;background:#fff;overflow:visible}#qqs-dock-panel .dk-composer textarea{width:100%;box-sizing:border-box;border:none;outline:none;resize:none;font:inherit;font-size:13px;color:#1f2329;background:transparent;padding:8px 10px 4px;line-height:1.5;max-height:120px}#qqs-dock-panel .dk-cbar{display:flex;align-items:center;gap:4px;padding:4px 8px 6px;flex-wrap:wrap}#qqs-dock-panel .dk-cbar .dk-btn{padding:3px 10px;font-size:12px;border-radius:7px}#qqs-dock-panel .dk-cbar .dk-send{background:linear-gradient(180deg,#69a6ff,#3d7df5);color:#fff;border:none;border-radius:8px;padding:5px 18px;font-size:13px;font-weight:600;cursor:pointer}#qqs-dock-panel .dk-cbar .dk-send:disabled{opacity:.5;cursor:default}#qqs-lightbox{position:fixed;inset:0;z-index:2147483000;background:rgba(8,10,18,.82);display:flex;align-items:center;justify-content:center;cursor:zoom-out}#qqs-lightbox img{max-width:92vw;max-height:92vh;border-radius:8px;box-shadow:0 10px 60px rgba(0,0,0,.6)}#qqs-dock-panel .dk-composer{position:relative}#qqs-dock-panel .dk-at-pop{position:absolute;left:6px;bottom:calc(100% - 4px);z-index:30;min-width:200px;max-width:90%;max-height:190px;overflow-y:auto;background:#fff;border:1px solid #e0e4ea;border-radius:10px;box-shadow:0 8px 24px rgba(30,40,80,.16);padding:4px;display:none}#qqs-dock-panel .dk-at-item{display:flex;align-items:center;gap:6px;padding:5px 9px;border-radius:7px;cursor:pointer;font-size:12px;color:#1f2329;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}#qqs-dock-panel .dk-at-item.on,#qqs-dock-panel .dk-at-item:hover{background:#eef3ff;color:#2b5fd0}#qqs-dock-panel .dk-at-empty{color:#aaa;font-size:12px;padding:6px 9px}#qqs-lightbox .lb-x{position:fixed;right:16px;top:10px;color:#fff;font-size:30px;cursor:pointer;line-height:1;padding:6px}#qqs-dock-panel.dk-full{left:0!important;top:0!important;right:0!important;bottom:0!important;width:100vw!important;max-width:100vw!important;height:100vh!important;max-height:100vh!important;border-radius:0;z-index:2147482000;display:flex;flex-direction:column}#qqs-dock-panel.dk-full .dk-h,#qqs-dock-panel.dk-full .dk-detect{flex:none}#qqs-dock-panel.dk-full .dk-b{flex:1;min-height:0;overflow:hidden;display:flex;flex-direction:column;padding:8px 14px 6px}#qqs-dock-panel.dk-full .dk-chat-wrap{display:flex;flex-direction:column;flex:1;min-height:0}#qqs-dock-panel.dk-full .dk-chat-head{flex:none}#qqs-dock-panel.dk-full .dk-chat-box{flex:1;height:auto!important;min-height:0!important;max-height:none!important;overflow-y:auto;overscroll-behavior:contain}#qqs-dock-panel.dk-full .dk-composer{flex:none;margin-top:6px}#qqs-dock-panel .dk-tab{overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch;scrollbar-width:none}#qqs-dock-panel .dk-tab::-webkit-scrollbar{display:none}#qqs-dock-panel .dk-tab button{white-space:nowrap;flex:0 0 auto}@media (max-width:560px){#qqs-dock-panel:not(.dk-full){left:8px!important;right:8px!important;width:auto!important;max-width:calc(100vw - 16px)!important;bottom:96px!important}#qqs-dock-panel .dk-h{font-size:13px;padding:8px 10px;gap:6px}#qqs-dock-panel .dk-b{padding:8px 10px;font-size:13px}#qqs-dock-panel .dk-tab button{font-size:12px;padding:7px 10px}#qqs-dock-panel .dk-btn{font-size:12px;padding:6px 10px}#qqs-dock-panel .dk-row{gap:6px;margin:5px 0}#qqs-dock-panel select.qqs-sel,#qqs-dock-panel input.qqs-txt,#qqs-dock-panel textarea.qqs-txt{padding:7px 9px;font-size:16px}#qqs-dock-panel .dk-list{max-height:46vh}#qqs-dock-panel .dk-item{padding:8px 6px;gap:6px}}@media (max-width:560px){#qqs-dock-panel.dk-full{border-radius:0}#qqs-dock-panel.dk-full .dk-b{padding-bottom:calc(8px + env(safe-area-inset-bottom,0px))}#qqs-dock-panel.dk-full .dk-tab{position:sticky;top:0;background:#fff;z-index:2}}@media (max-width:560px){#qqs-dock-ball{width:46px;height:46px;line-height:46px;font-size:21px}}#qqs-dock-panel .dk-chat-wrap{position:relative}#qqs-dock-panel .dk-jump-latest{display:none;position:absolute;right:12px;bottom:76px;z-index:6;align-items:center;gap:4px;padding:5px 13px;font-size:12px;font-weight:600;color:#fff;cursor:pointer;border:none;border-radius:15px;background:linear-gradient(180deg,#69a6ff,#3d7df5);box-shadow:0 3px 12px rgba(30,60,140,.32);transition:transform .12s,box-shadow .12s}#qqs-dock-panel .dk-jump-latest.on{display:inline-flex}#qqs-dock-panel .dk-jump-latest:hover{background:linear-gradient(180deg,#5c9bfa,#2f6fe6);box-shadow:0 4px 16px rgba(30,60,140,.4)}#qqs-dock-panel .dk-jump-latest:active{transform:scale(.95)}"
    var DOCK_CSS3 = "\n#qqs-dock-panel{\n  border-radius:18px;\n  border:1px solid rgba(124,108,240,.20);\n  background:linear-gradient(180deg,#ffffff 0%,#fcfbff 100%);\n  box-shadow:0 18px 50px rgba(64,48,140,.18),0 3px 10px rgba(64,48,140,.07);\n  animation:qqs-dock-in .16s ease-out;\n}\n@keyframes qqs-dock-in{from{opacity:0;transform:translateY(8px) scale(.985)}to{opacity:1;transform:none}}\n#qqs-dock-panel .dk-h{\n  position:sticky;top:0;z-index:6;\n  padding:11px 16px;\n  background:linear-gradient(90deg,rgba(124,108,240,.14),rgba(255,255,255,.82) 52%,rgba(94,199,242,.12));\n  border-bottom:1px solid rgba(124,108,240,.15);\n  backdrop-filter:blur(10px);\n  cursor:grab;\n}\n#qqs-dock-panel .dk-h:active{cursor:grabbing}\n#qqs-dock-panel .dk-b{scrollbar-width:thin;scrollbar-color:#d5d9e3 transparent}\n#qqs-dock-panel .dk-b::-webkit-scrollbar{width:8px;height:8px}\n#qqs-dock-panel .dk-b::-webkit-scrollbar-thumb{background:#d5d9e3;border-radius:8px;border:2px solid transparent;background-clip:content-box}\n#qqs-dock-panel .dk-b::-webkit-scrollbar-thumb:hover{background:#bcc3d0;background-clip:content-box}\n#qqs-dock-panel .dk-tab{\n  gap:4px;padding:3px;margin:0 0 12px;\n  background:#f4f1ff;border:1px solid #ece7ff;border-radius:11px;\n}\n#qqs-dock-panel .dk-tab button{\n  border:0;border-radius:8px;padding:6px 14px;color:#6b6480;\n  transition:background .15s,color .15s,box-shadow .15s;\n}\n#qqs-dock-panel .dk-tab button:hover{background:rgba(255,255,255,.65);color:#4a3a9f}\n#qqs-dock-panel .dk-tab button.on{\n  background:#fff;color:#4a3a9f;border-bottom-color:transparent;\n  box-shadow:0 1px 4px rgba(74,58,159,.16);\n}\n#qqs-dock-panel .dk-chat-box{\n  border-radius:14px;border-color:#e6e9f2;\n  background:linear-gradient(180deg,#f7f8fb,#f1f3f8);\n  box-shadow:inset 0 1px 2px rgba(30,40,80,.05);\n  padding-bottom:36px;\n}\n#qqs-dock-panel .dk-cbubble{box-shadow:0 1px 3px rgba(20,30,60,.09)}\n#qqs-dock-panel .dk-crow.in .dk-cbubble{border-radius:4px 12px 12px 12px}\n#qqs-dock-panel .dk-crow.out .dk-cbubble{border-radius:12px 4px 12px 12px;box-shadow:0 2px 8px rgba(61,125,245,.22)}\n#qqs-dock-panel .dk-composer{border-radius:12px;transition:border-color .15s,box-shadow .15s}\n#qqs-dock-panel .dk-composer:focus-within{\n  border-color:#a99bf5;box-shadow:0 0 0 3px rgba(124,108,240,.14);\n}\n#qqs-dock-panel .dk-btn{transition:background .15s,border-color .15s,transform .08s,box-shadow .15s}\n#qqs-dock-panel .dk-btn:hover{background:#e9e2ff;border-color:#c9b8ff}\n#qqs-dock-panel .dk-btn:active{transform:translateY(1px)}\n#qqs-dock-panel .dk-btn:focus-visible,\n#qqs-dock-panel .dk-send:focus-visible,\n#qqs-dock-panel input:focus-visible,\n#qqs-dock-panel select:focus-visible,\n#qqs-dock-panel textarea:focus-visible{outline:2px solid #8f7cf4;outline-offset:1px}\n#qqs-dock-panel .dk-cbar .dk-send{\n  box-shadow:0 3px 10px rgba(61,125,245,.28);\n  transition:filter .15s,box-shadow .15s,transform .08s;\n}\n#qqs-dock-panel .dk-cbar .dk-send:hover{filter:brightness(1.04);box-shadow:0 4px 14px rgba(61,125,245,.36)}\n#qqs-dock-panel .dk-cbar .dk-send:active{transform:translateY(1px)}\n#qqs-dock-ball{box-shadow:0 8px 24px rgba(90,70,220,.42)}\n#qqs-dock-ball:hover{box-shadow:0 10px 28px rgba(90,70,220,.5)}\n#qqs-dock-panel .dk-list{border-radius:12px;border-color:#eee9ff}\n#qqs-dock-panel .dk-item:hover{background:#faf8ff}\n#qqs-dock-panel .dk-jump-latest{\n  bottom:100px;padding:4px 11px;font-size:11px;border-radius:13px;\n  box-shadow:0 4px 14px rgba(30,60,140,.28);\n}\n@media (prefers-reduced-motion: reduce){\n  #qqs-dock-panel{animation:none}\n  #qqs-dock-panel .dk-btn,#qqs-dock-panel .dk-cbar .dk-send{transition:none}\n}\n";
function ensureDockCss3() { try { if (!document.getElementById('qqs-dock-css3')) { var st = document.createElement('style'); st.id = 'qqs-dock-css3'; st.textContent = DOCK_CSS3; document.head.appendChild(st) } } catch (e) {} };
function ensureDockCss2() { try { if (!document.getElementById('qqs-dock-css2')) { var st = document.createElement('style'); st.id = 'qqs-dock-css2'; st.textContent = DOCK_CSS2; document.head.appendChild(st) } } catch (e) {} };
    function ensureDockCss() { try { if (!document.getElementById('qqs-dock-css')) { var st = document.createElement('style'); st.id = 'qqs-dock-css'; st.textContent = DOCK_CSS; document.head.appendChild(st) } } catch (e) {} }

/* >>> ui-theme-v2 >>> */
function ensureDockCss4() { try { if (!document.getElementById('qqs-dock-css4')) { var st = document.createElement('style'); st.id = 'qqs-dock-css4'; st.textContent = DOCK_CSS4; document.head.appendChild(st) } } catch (e) {} };
var DOCK_CSS4 = "\n/* ========== 设计令牌 ========== */\n#qqs-dock-panel{\n  --q-font:-apple-system,BlinkMacSystemFont,'Segoe UI Variable','Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;\n  --q-bg:#fbfbfd;\n  --q-surface:#ffffff;\n  --q-surface-2:#f3f4f7;\n  --q-sunken:#eff1f5;\n  --q-line:#e5e8ee;\n  --q-line-soft:#eef0f4;\n  --q-text:#14161b;\n  --q-text-2:#586070;\n  --q-dim:#8b919f;\n  --q-accent:#2f6ef0;\n  --q-accent-2:#17b0c4;\n  --q-accent-soft:rgba(47,110,240,.10);\n  --q-ok:#12854c;   --q-ok-soft:rgba(18,133,76,.12);\n  --q-warn:#ad6f00; --q-warn-soft:rgba(173,111,0,.13);\n  --q-bad:#cf3b34;  --q-bad-soft:rgba(207,59,52,.12);\n  --q-r:18px; --q-r2:12px; --q-r3:9px;\n  --q-sh:0 24px 56px -18px rgba(16,20,32,.26),0 1px 3px rgba(16,20,32,.05);\n  --q-ring:0 0 0 3px rgba(47,110,240,.16);\n}\n@media (prefers-color-scheme:dark){\n  #qqs-dock-panel{\n    --q-bg:#15171d; --q-surface:#1c1f27; --q-surface-2:#23262f; --q-sunken:#191c23;\n    --q-line:#2c3039; --q-line-soft:#24272f;\n    --q-text:#e9ebf0; --q-text-2:#a7aebc; --q-dim:#787f8d;\n    --q-accent:#6b9dff; --q-accent-2:#37c8d6; --q-accent-soft:rgba(107,157,255,.14);\n    --q-ok:#45d193; --q-ok-soft:rgba(69,209,147,.15);\n    --q-warn:#e0a53c; --q-warn-soft:rgba(224,165,60,.16);\n    --q-bad:#f0736c; --q-bad-soft:rgba(240,115,108,.15);\n    --q-sh:0 28px 64px -22px rgba(0,0,0,.72),0 1px 3px rgba(0,0,0,.4);\n    --q-ring:0 0 0 3px rgba(107,157,255,.26);\n  }\n}\n\n/* ========== 面板壳 ========== */\n#qqs-dock-panel{\n  font-family:var(--q-font);\n  color:var(--q-text);\n  background:var(--q-bg);\n  border:1px solid var(--q-line);\n  border-radius:var(--q-r);\n  box-shadow:var(--q-sh);\n  -webkit-font-smoothing:antialiased;\n  text-rendering:optimizeLegibility;\n}\n#qqs-dock-panel .dk-h{\n  padding:12px 16px;\n  gap:9px;\n  font-size:13.5px;\n  font-weight:650;\n  letter-spacing:.2px;\n  color:var(--q-text);\n  background:linear-gradient(180deg,var(--q-surface),var(--q-bg));\n  border-bottom:1px solid var(--q-line);\n  backdrop-filter:none;\n}\n#qqs-dock-panel .dk-h::before{\n  content:\"\";\n  width:3px;height:15px;border-radius:2px;\n  background:linear-gradient(180deg,var(--q-accent),var(--q-accent-2));\n  flex:none;\n}\n#qqs-dock-panel .dk-b{padding:12px 14px;font-size:13px;color:var(--q-text)}\n#qqs-dock-panel .dk-b{scrollbar-width:thin;scrollbar-color:var(--q-line) transparent}\n#qqs-dock-panel .dk-b::-webkit-scrollbar{width:8px;height:8px}\n#qqs-dock-panel .dk-b::-webkit-scrollbar-thumb{\n  background:var(--q-line);border-radius:8px;border:2px solid transparent;background-clip:content-box;\n}\n#qqs-dock-panel .dk-b::-webkit-scrollbar-thumb:hover{background:var(--q-dim);background-clip:content-box}\n\n/* ========== 分段式 tab ========== */\n#qqs-dock-panel .dk-tab{\n  display:inline-flex;gap:2px;padding:3px;margin:0 0 12px;\n  background:var(--q-surface-2);border:1px solid var(--q-line-soft);border-radius:var(--q-r2);\n}\n#qqs-dock-panel .dk-tab button{\n  border:0;border-radius:var(--q-r3);padding:6px 13px;\n  color:var(--q-text-2);font-weight:500;font-size:13px;\n  transition:background .14s,color .14s,box-shadow .14s;\n}\n#qqs-dock-panel .dk-tab button:hover{background:rgba(128,140,166,.12);color:var(--q-text)}\n#qqs-dock-panel .dk-tab button.on{\n  background:var(--q-surface);color:var(--q-text);font-weight:650;\n  border-bottom-color:transparent;\n  box-shadow:0 1px 2px rgba(16,20,32,.10),0 0 0 1px var(--q-line);\n}\n\n/* ========== 按钮：一档实心 + 两档语义 ========== */\n#qqs-dock-panel .dk-btn{\n  border:1px solid var(--q-line);\n  background:var(--q-surface);\n  color:var(--q-text);\n  border-radius:var(--q-r3);\n  padding:6px 12px;font-weight:550;\n  transition:background .14s,border-color .14s,box-shadow .14s,transform .08s;\n}\n#qqs-dock-panel .dk-btn:hover{background:var(--q-surface-2)}\n#qqs-dock-panel .dk-btn:active{transform:translateY(1px)}\n#qqs-dock-panel .dk-btn:disabled{opacity:.45;background:var(--q-surface)}\n#qqs-dock-panel .dk-btn.ok{background:var(--q-ok-soft);color:var(--q-ok);border-color:var(--q-ok-soft)}\n#qqs-dock-panel .dk-btn.no{background:var(--q-bad-soft);color:var(--q-bad);border-color:var(--q-bad-soft)}\n#qqs-dock-panel .dk-btn:focus-visible,\n#qqs-dock-panel .dk-send:focus-visible,\n#qqs-dock-panel input:focus-visible,\n#qqs-dock-panel select:focus-visible,\n#qqs-dock-panel textarea:focus-visible{outline:none;box-shadow:var(--q-ring)}\n\n/* ========== 输入 ========== */\n#qqs-dock-panel select.qqs-sel,\n#qqs-dock-panel input.qqs-txt,\n#qqs-dock-panel textarea.qqs-txt{\n  color:var(--q-text);background:var(--q-surface);\n  border:1px solid var(--q-line);border-radius:var(--q-r3);\n  padding:6px 9px;\n}\n#qqs-dock-panel .dk-composer{\n  border:1px solid var(--q-line);border-radius:var(--q-r2);\n  background:var(--q-surface);box-shadow:none;\n}\n#qqs-dock-panel .dk-composer:focus-within{border-color:var(--q-accent);box-shadow:var(--q-ring)}\n#qqs-dock-panel .dk-composer textarea{color:var(--q-text)}\n#qqs-dock-panel .dk-cbar .dk-send{\n  background:linear-gradient(180deg,var(--q-accent),var(--q-accent));\n  color:#fff;border:none;border-radius:var(--q-r3);\n  padding:5px 16px;font-weight:600;\n  box-shadow:0 2px 8px var(--q-accent-soft);\n}\n#qqs-dock-panel .dk-cbar .dk-send:hover{filter:brightness(1.05)}\n\n/* ========== 聊天区 ========== */\n#qqs-dock-panel .dk-chat-box{\n  border-radius:var(--q-r2);border-color:var(--q-line-soft);\n  background:var(--q-sunken);box-shadow:inset 0 1px 2px rgba(16,20,32,.04);\n}\n#qqs-dock-panel .dk-crow.in .dk-cbubble{\n  background:var(--q-surface);border:1px solid var(--q-line-soft);color:var(--q-text);\n  border-radius:4px var(--q-r2) var(--q-r2) var(--q-r2);\n  box-shadow:0 1px 2px rgba(16,20,32,.05);\n}\n#qqs-dock-panel .dk-crow.out .dk-cbubble{\n  background:linear-gradient(180deg,var(--q-accent),var(--q-accent));\n  color:#fff;border-radius:var(--q-r2) 4px var(--q-r2) var(--q-r2);\n  box-shadow:0 2px 8px var(--q-accent-soft);\n}\n#qqs-dock-panel .dk-cmeta{color:var(--q-dim)}\n#qqs-dock-panel .dk-chat-top,\n#qqs-dock-panel .dk-chat-bottom{color:var(--q-dim)}\n#qqs-dock-panel .dk-msg{color:var(--q-text-2);font-size:12px}\n#qqs-dock-panel .dk-empty{color:var(--q-dim);font-size:12px;padding:22px 0}\n#qqs-dock-panel .dk-list{border:1px solid var(--q-line-soft);border-radius:var(--q-r2);padding:4px;background:var(--q-surface)}\n#qqs-dock-panel .dk-item{border-bottom:1px solid var(--q-line-soft);color:var(--q-text)}\n#qqs-dock-panel .dk-item:hover{background:var(--q-surface-2)}\n#qqs-dock-panel .dk-at-pop{background:var(--q-surface);border-color:var(--q-line);box-shadow:0 10px 28px rgba(16,20,32,.18)}\n#qqs-dock-panel .dk-at-item{color:var(--q-text)}\n#qqs-dock-panel .dk-at-item.on,\n#qqs-dock-panel .dk-at-item:hover{background:var(--q-accent-soft);color:var(--q-accent)}\n#qqs-dock-panel .dk-jump-latest{background:var(--q-surface);color:var(--q-text);border:1px solid var(--q-line);box-shadow:var(--q-sh)}\n\n/* ========== 记忆页：卡片 / 栏目 / 指标 ========== */\n#qqs-dock-panel .q-cards{display:flex;gap:8px;flex-wrap:wrap;margin:2px 0 8px}\n#qqs-dock-panel .q-card{\n  flex:1;min-width:78px;\n  background:var(--q-surface);border:1px solid var(--q-line-soft);\n  border-radius:var(--q-r2);padding:8px 10px;\n}\n#qqs-dock-panel .q-card .q-num{display:block;font-size:19px;font-weight:700;line-height:1.2;letter-spacing:-.2px}\n#qqs-dock-panel .q-card .q-cap{display:block;font-size:11px;font-style:normal;color:var(--q-dim);margin-top:2px}\n#qqs-dock-panel .q-sec{\n  background:var(--q-surface);border:1px solid var(--q-line-soft);\n  border-radius:var(--q-r2);padding:8px 11px;margin:7px 0;\n}\n#qqs-dock-panel .q-sec > summary{\n  cursor:pointer;font-size:12.5px;font-weight:650;color:var(--q-text);\n  list-style:none;display:flex;align-items:center;gap:6px;\n}\n#qqs-dock-panel .q-sec > summary::-webkit-details-marker{display:none}\n#qqs-dock-panel .q-sec > summary::before{\n  content:\"\";width:5px;height:5px;border-right:1.5px solid var(--q-dim);border-bottom:1.5px solid var(--q-dim);\n  transform:rotate(-45deg);transition:transform .15s;flex:none;\n}\n#qqs-dock-panel .q-sec[open] > summary::before{transform:rotate(45deg)}\n#qqs-dock-panel .q-sec .q-note{font-weight:400;color:var(--q-dim);font-size:11px}\n#qqs-dock-panel .q-meter{margin:2px 0 8px}\n#qqs-dock-panel .q-meter-t{display:flex;align-items:center;justify-content:space-between;font-size:11.5px;color:var(--q-text-2);margin:0 0 5px}\n#qqs-dock-panel .q-track{height:7px;border-radius:7px;background:var(--q-sunken);overflow:hidden}\n#qqs-dock-panel .q-track > i{display:block;height:100%;border-radius:7px;background:var(--q-accent);transition:width .3s}\n#qqs-dock-panel .q-track > i.ok{background:var(--q-ok)}\n#qqs-dock-panel .q-track > i.warn{background:var(--q-warn)}\n#qqs-dock-panel .q-track > i.bad{background:var(--q-bad)}\n#qqs-dock-panel .q-pill{\n  display:inline-flex;align-items:center;gap:4px;\n  font-size:11px;font-weight:600;padding:1px 8px;border-radius:20px;\n  background:var(--q-sunken);color:var(--q-text-2);\n}\n#qqs-dock-panel .q-pill.ok{background:var(--q-ok-soft);color:var(--q-ok)}\n#qqs-dock-panel .q-pill.warn{background:var(--q-warn-soft);color:var(--q-warn)}\n#qqs-dock-panel .q-pill.bad{background:var(--q-bad-soft);color:var(--q-bad)}\n#qqs-dock-panel .q-list{display:flex;flex-direction:column;gap:3px;margin:6px 0 2px}\n#qqs-dock-panel .q-row{\n  display:flex;align-items:center;gap:8px;font-size:11.5px;\n  padding:4px 7px;border-radius:var(--q-r3);background:var(--q-sunken);\n}\n#qqs-dock-panel .q-row .q-k{flex:1;color:var(--q-text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n#qqs-dock-panel .q-row .q-v{font-weight:650;color:var(--q-text);font-variant-numeric:tabular-nums}\n#qqs-dock-panel .q-row .q-d{font-weight:600;font-variant-numeric:tabular-nums}\n#qqs-dock-panel .q-row .q-d.ok{color:var(--q-ok)}\n#qqs-dock-panel .q-row .q-d.warn{color:var(--q-warn)}\n#qqs-dock-panel .q-row .q-d.bad{color:var(--q-bad)}\n#qqs-dock-panel .q-hint{font-size:11px;color:var(--q-dim);line-height:1.6;margin:4px 0 0}\n\n@media (prefers-reduced-motion:reduce){\n  #qqs-dock-panel, #qqs-dock-panel *{animation:none!important;transition:none!important}\n}\n";
/* <<< ui-theme-v2 <<< */
/* >>> 深海配色 v5：去掉紫色调，统一蓝绿；只作用于 dock，不影响宿主 UI >>> */
function ensureDockCss5() {
  try {
    if (document.getElementById('qqs-dock-css5')) return
    var css = [
      '#qqs-dock-panel{--q-accent:#0b7285;--q-accent-2:#12b886;--q-bg:#f5fbfc;--q-surface:#ffffff;--q-surface-2:#eef8fa;--q-sunken:#e6f4f7;--q-line:#d3e7ec;--q-line-soft:#e4f1f4;--q-text:#102a33;--q-text-2:#4c6b73;--q-dim:#7f9aa1;--q-accent-soft:rgba(11,114,133,.10);--q-ok:#0f8a5f;--q-warn:#a86a00;--q-bad:#c0392b;--q-ring:0 0 0 3px rgba(11,114,133,.16)}',
      '#qqs-dock-panel{background:linear-gradient(180deg,#fbfeff,#f2fafb)!important;border-color:#d3e7ec!important;box-shadow:0 24px 56px -18px rgba(10,50,60,.22),0 1px 3px rgba(10,50,60,.06)!important}',
      '#qqs-dock-panel .dk-h{background:linear-gradient(180deg,#ffffff,#eaf7f9)!important;color:#0b4f5c!important;border-bottom-color:#d3e7ec!important}',
      '#qqs-dock-panel .dk-tab{background:#eaf7f9!important;border-color:#d3e7ec!important}',
      '#qqs-dock-panel .dk-tab button{color:#5b7a82!important}',
      '#qqs-dock-panel .dk-tab button.on{background:#ffffff!important;color:#0b7285!important;box-shadow:0 1px 4px rgba(11,114,133,.18)!important}',
      '#qqs-dock-ball{background:linear-gradient(160deg,#2ec4b6,#0b7285)!important;box-shadow:0 8px 24px rgba(11,114,133,.38)!important}',
      '#qqs-dock-panel [style*="color:#4a3a9f"]{color:#0b4f5c!important}',
      '#qqs-dock-panel [style*="color:#7c6cf0"]{color:#0b7285!important}',
      '#qqs-dock-panel [style*="background:#f4f0ff"]{background:#eaf7f9!important}',
      '#qqs-dock-panel [style*="background:#fbf7ff"]{background:#f2fafb!important}',
      '#qqs-dock-panel [style*="background:#f8f5ff"]{background:#f2fafb!important}',
      '#qqs-dock-panel [style*="border:1px solid #e3d9ff"]{border-color:#d3e7ec!important}',
      '#qqs-dock-panel [style*="border-color:#e3d9ff"]{border-color:#d3e7ec!important}',
      '#qqs-dock-panel [style*="background:#7c6cf0"]{background:#0b7285!important}'
    ].join('')
    var st = document.createElement('style')
    st.id = 'qqs-dock-css5'
    st.textContent = css
    document.head.appendChild(st)
  } catch (e) {}
};
var DOCK_CSS6 = "#qqs-dock-panel{display:flex;flex-direction:column;box-sizing:border-box;overflow:hidden}\n#qqs-dock-panel .dk-h,#qqs-dock-panel .dk-detect{flex:none}\n#qqs-dock-panel .dk-b{flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain}\n#qqs-dock-panel .dk-b.dk-b-chat{display:flex;flex-direction:column;overflow:hidden}\n#qqs-dock-panel .dk-b.dk-b-chat .dk-chat-wrap{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}\n#qqs-dock-panel .dk-b.dk-b-chat .dk-chat-head{flex:none}\n#qqs-dock-panel .dk-b.dk-b-chat .dk-chat-box{flex:1 1 auto !important;height:auto !important;min-height:120px;max-height:none !important;overflow-y:auto;overscroll-behavior:contain}\n#qqs-dock-panel .dk-b.dk-b-chat .dk-composer{flex:none;margin-top:8px}\n#qqs-dock-panel .dk-grip{position:absolute;right:3px;bottom:3px;width:18px;height:18px;z-index:31;cursor:nwse-resize;opacity:.5;border-radius:0 0 6px 0;background:repeating-linear-gradient(135deg,var(--q-dim,#9aa0a8) 0 1.5px,transparent 1.5px 4.5px)}\n#qqs-dock-panel .dk-grip:hover{opacity:.95}\n@media (max-width:560px){#qqs-dock-panel .dk-grip{display:none}}"
function ensureDockCss6() {
  try {
    if (document.getElementById('qqs-dock-css6')) return
    var st = document.createElement('style')
    st.id = 'qqs-dock-css6'
    st.textContent = DOCK_CSS6
    document.head.appendChild(st)
  } catch (e) {}
};
// [qqbot-mod] dock-css7（2026-10-25 主人: 按钮太多挤占 / 聊天板块挤占）
//   tab 从"横向滚动"改成"换行排"，按钮小一号；聊天区严格在面板内部滚动。
var DOCK_CSS7 = "#qqs-dock-panel .dk-tab{display:flex;flex-wrap:wrap;overflow:visible;gap:4px;padding:4px;row-gap:4px}\n#qqs-dock-panel .dk-tab button{padding:5px 10px;font-size:12px;flex:0 0 auto}\n#qqs-dock-panel .dk-b{min-height:0}\n#qqs-dock-panel.dk-full .dk-b{min-height:0}\n#qqs-dock-panel .dk-chat-wrap{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}\n#qqs-dock-panel .dk-chat-box{flex:1 1 auto;min-height:90px;overflow-y:auto;overscroll-behavior:contain}\n#qqs-dock-panel .dk-composer{flex:none}"
function ensureDockCss7() {
  try {
    if (document.getElementById('qqs-dock-css7')) return
    var st = document.createElement('style')
    st.id = 'qqs-dock-css7'
    st.textContent = DOCK_CSS7
    document.head.appendChild(st)
  } catch (e) {}
};
    function startQqDock(sessionsSvc) {
      try { ensureDockCss() } catch (e) { return }
      try { ensureDockCss2() } catch (e) {}
try { ensureDockCss3() } catch (e) {}
try { ensureDockCss4() } catch (e) {}
try { ensureDockCss5() } catch (e) {}
try { ensureDockCss6() } catch (e) {}
try { ensureDockCss7() } catch (e) {}
// [qqbot-mod] tier-v2：聊天板块密度 + 特别关心 ⭐ / 候选 chip（主人：按钮太多把内容挤没了）
var DOCK_CSS8 = "#qqs-dock-panel .dk-crow{padding:5px 8px;gap:6px}\n" +
  "#qqs-dock-panel .dk-cbubble{font-size:12.5px;line-height:1.55}\n" +
  "#qqs-dock-panel .dk-cmeta{font-size:10px;gap:4px;flex-wrap:wrap}\n" +
  "#qqs-dock-panel .dk-ava{width:26px;height:26px;line-height:26px;font-size:15px}\n" +
  "#qqs-dock-panel .dk-star{cursor:pointer;text-decoration:none;color:#adb5bd;font-size:12px;margin-left:2px;user-select:none}\n" +
  "#qqs-dock-panel .dk-star.on{color:#f08c00}\n" +
  "#qqs-dock-panel .dk-tier-chip{display:inline-block;margin:2px 4px 2px 0;font-size:10px;border:1px solid #ffd8a8;background:#fff8f0;border-radius:8px;padding:1px 6px}\n" +
  "#qqs-dock-panel .dk-tier-chip a{text-decoration:none;cursor:pointer}\n" +
  "#qqs-dock-panel .dk-tier-cand{display:inline-block;margin:2px 4px 2px 0;font-size:10px;border:1px dashed #ffe0b2;border-radius:8px;padding:1px 6px;cursor:pointer;user-select:none}\n" +
  "#qqs-dock-panel .dk-tier-cand.on{border-style:solid;border-color:#ffc078;background:#fff4e6;color:#e8590c}"
function ensureDockCss8() {
  if (document.getElementById('qqs-dock-css8')) return
  var st = document.createElement('style')
  st.id = 'qqs-dock-css8'
  st.textContent = DOCK_CSS8
  ;(document.head || document.documentElement).appendChild(st)
}
try { ensureDockCss8() } catch (e) {}
// [qqbot-mod] chatfit：聊天板块压缩顶部行与输入区，把高度还给消息列表（主人：按钮太多挤占内容）
var DOCK_CSS9 = "#qqs-dock-panel .dk-chat-head{margin:0 0 4px;gap:4px}\n" +
  "#qqs-dock-panel .dk-chat-head .dk-btn{height:22px;padding:0 8px;font-size:11px;line-height:22px}\n" +
  "#qqs-dock-panel .dk-chat-head .dk-msg{font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n" +
  "#qqs-dock-panel #dk-target-row{margin:0 0 4px}\n" +
  "#qqs-dock-panel #dk-target-row .qqs-sel{height:24px;font-size:11px}\n" +
  "#qqs-dock-panel .dk-composer{padding:4px 6px 6px}\n" +
  "#qqs-dock-panel .dk-composer textarea{min-height:40px;max-height:88px;font-size:12px;line-height:1.5}\n" +
  "#qqs-dock-panel .dk-cbar{gap:4px;flex-wrap:nowrap;overflow-x:auto;padding-top:3px}\n" +
  "#qqs-dock-panel .dk-cbar .dk-btn{height:22px;padding:0 6px;font-size:11px;line-height:22px;flex:0 0 auto}\n" +
  "#qqs-dock-panel .dk-cbar .dk-msg{font-size:10px;flex:0 0 auto}\n" +
  "#qqs-dock-panel .dk-cbar .dk-send{height:24px;padding:0 10px;font-size:11px;flex:0 0 auto}\n" +
  "#qqs-dock-panel .dk-chat-box{padding-right:2px}\n" +
  "#qqs-dock-panel .dk-jump-latest{bottom:6px}"
function ensureDockCss9() {
  if (document.getElementById('qqs-dock-css9')) return
  var st = document.createElement('style')
  st.id = 'qqs-dock-css9'
  st.textContent = DOCK_CSS9
  ;(document.head || document.documentElement).appendChild(st)
}
try { ensureDockCss9() } catch (e) {}
// [qqbot-mod] dock-theme-unify（2026-11-28）：
//   浮窗与设置页原来各有一套色板（浮窗深海蓝绿、设置页紫色 token），切暗色主题时浮窗不变色。
//   这里把浮窗的 --q-* 令牌**映射到设置页同一份 --qqs-***（QQS_THEME_CSS），
//   以后再调主题只改一处，两边同时变；球面（大肥鱼）不动，保留辨识度。
var DOCK_CSS10 = "#qqs-dock-panel{"
  + "--q-bg:var(--qqs-dock-body,#f5f6f8);--q-surface:var(--qqs-dock-panel,#ffffff);"
  + "--q-surface-2:var(--qqs-card-hi,#fafafa);--q-sunken:var(--qqs-card-solid,#f4f5f8);"
  + "--q-line:var(--qqs-border,#e2e5ea);--q-line-soft:var(--qqs-border-light,#eef0f3);"
  + "--q-text:var(--qqs-text,#1f2329);--q-text-2:var(--qqs-text2,#4e5560);--q-dim:var(--qqs-text3,#8a919c);"
  + "--q-accent:var(--qqs-primary-fg,#6b5ae6);--q-accent-soft:var(--qqs-primary-bg,#7c6cf01a);"
  + "background:var(--qqs-dock-panel,#ffffff)!important;border-color:var(--qqs-border,#e2e5ea)!important}"
  + "#qqs-dock-panel .dk-h{background:var(--qqs-card,#ffffff)!important;color:var(--qqs-text,#1f2329)!important;border-bottom-color:var(--qqs-border,#e2e5ea)!important}"
  + "#qqs-dock-panel .dk-tab{background:var(--qqs-toolbar,#f7f8fa)!important;border-color:var(--qqs-border,#e2e5ea)!important}"
  + "#qqs-dock-panel .dk-tab button{color:var(--qqs-text2,#4e5560)!important}"
  + "#qqs-dock-panel .dk-tab button.on{background:var(--qqs-card,#ffffff)!important;color:var(--qqs-primary-fg,#6b5ae6)!important;box-shadow:0 1px 4px rgba(16,20,32,.10)!important}"
  + "#qqs-dock-panel .dk-msg{color:var(--qqs-text3,#8a919c)!important}"
function ensureDockCss10() {
  try {
    if (document.getElementById('qqs-dock-css10')) return
    var st = document.createElement('style')
    st.id = 'qqs-dock-css10'
    st.textContent = DOCK_CSS10
    document.head.appendChild(st)
  } catch (e) {}
}
try { ensureDockCss10() } catch (e) {}
      // 幂等(2026-09-07): 宿主重启/client 重连若触发重复初始化, 先移除旧 dock 再建, 保证始终只有一个悬浮球
      var oldWrap = document.getElementById('qqs-dock-wrap')
      if (oldWrap) { try { oldWrap.remove() } catch (e) { if (oldWrap.parentNode) oldWrap.parentNode.removeChild(oldWrap) } }
      // 位置记忆(可拖拽)
      var pos = null; try { var raw = localStorage.getItem('qqs-dock-pos-v2'); if (raw) pos = JSON.parse(raw) } catch (e) {}
      // 修复(全新实例必崩): 没有历史坐标(或值损坏被上面的 catch 吞掉)时 pos 仍是 null,
      // 而紧跟着的 `Number(pos.x)` 会抛 TypeError: Cannot read properties of null (reading 'x')。
      // startQqDock 由 apply() 裸调 → 异常冒泡 → cordis 把这条 client fiber 判 FAILED →
      // dsh 0.1.7 的客户端启动审计视为致命 → 整个 Web UI 退化成 "Failed to load plugins"。
      // 作者机器上不炸只因为 localStorage 里早就有 qqs-dock-pos(拖过球)。
      if (!pos || typeof pos !== 'object') pos = {}
      var wrap = document.createElement('div')
      wrap.id = 'qqs-dock-wrap'
      wrap.innerHTML = '<div id="qqs-dock-ball" title="QQ 群管理(拖拽移动, 点开面板)"><span id="qqs-dock-badge">0</span></div>'
      document.body.appendChild(wrap)
      var ball = wrap.querySelector('#qqs-dock-ball')
      var badge = wrap.querySelector('#qqs-dock-badge')
      // [qqbot-mod] dock-whale：球面换成大肥鱼图（!important 压过 DOCK_CSS4/主题的渐变）
      try { ball.style.setProperty('background', 'url(data:image/png;base64,' + QQS_WHALE_B64 + ') center/86% 86% no-repeat, linear-gradient(160deg,#e3f4ff,#bfe6ff)', 'important') } catch (eW1) {}
      var panel = null
      var open = false
      // ⚠️ 2026-09-27 修复「拖到屏幕外后球永久消失」：拖拽时本来有 clamp(行1749)，
      //   但**读取上次位置时没有** —— 窗口变小/换显示器后，存的坐标会落在可视区外，
      //   球就再也点不到了（用户只能手动清 localStorage 才能找回）。这里读取时同样 clamp。
  // ★ 本机修复(2026-10-22)：没有可信历史坐标时，退回 CSS 本意的右下角；
  //   原来 Number(pos.x)||0 会把首装实例丢到 (0,0)，被顶栏盖住 ⇒ 看起来"没有悬浮球"。
  var _bw = 60, _bh = 60
  var _sx = Number(pos.x), _sy = Number(pos.y)
  var _useSaved = isFinite(_sx) && isFinite(_sy) && !(_sx === 0 && _sy === 0)
  var _defX = Math.max(0, (window.innerWidth || 1200) - _bw - 18)
  var _defY = Math.max(0, (window.innerHeight || 800) - _bh - 190)
  var _x = Math.max(0, Math.min(Math.max(0, window.innerWidth - _bw), _useSaved ? _sx : _defX))
  var _y = Math.max(0, Math.min(Math.max(0, window.innerHeight - _bh), _useSaved ? _sy : _defY))
      wrap.style.left = _x + 'px'; wrap.style.top = _y + 'px'; wrap.style.right = 'auto'; wrap.style.bottom = 'auto'
      var dragState = null
      // ⚠️ 2026-10-01 修（安卓上拖不动悬浮球）：原用 mousedown/mousemove/mouseup ——
      //   那是【鼠标事件】，触摸屏按住不会触发 move（浏览器只在 tap 时合成 click），
      //   所以在 dsh-mobile-apk 这类安卓 WebView 里球完全拖不动。
      //   改用 Pointer Events：鼠标 / 触摸 / 触控笔一套通吃。
      var lastDragEndedAt = 0   // 拖完的短暂屏蔽窗，避免"松手顺手把面板也打开"
      try { ball.style.touchAction = 'none' } catch (eT) {}   // 别让浏览器把触摸当滚动手势
      ball.addEventListener('pointerdown', function (e) {
        dragState = { sx: e.clientX, sy: e.clientY, ox: wrap.offsetLeft, oy: wrap.offsetTop, moved: false, pid: e.pointerId }
        try { ball.setPointerCapture(e.pointerId) } catch (eC) {}   // 手指移出球体也不丢事件
        e.preventDefault()
      })
      document.addEventListener('pointermove', function (e) {
        if (!dragState) return
        var dx = e.clientX - dragState.sx, dy = e.clientY - dragState.sy
        if (Math.abs(dx) + Math.abs(dy) > 3) dragState.moved = true
        if (!dragState.moved) return
        wrap.style.left = Math.max(0, Math.min(window.innerWidth - 60, dragState.ox + dx)) + 'px'
        wrap.style.top = Math.max(0, Math.min(window.innerHeight - 60, dragState.oy + dy)) + 'px'
        wrap.style.right = 'auto'; wrap.style.bottom = 'auto'
        syncPanelPos()
        e.preventDefault()
      })
      function endBallDrag() {
        if (!dragState) return
        var moved = dragState.moved
        var pid = dragState.pid
        dragState = null
        try { if (pid != null) ball.releasePointerCapture(pid) } catch (eR) {}
        if (moved) {
          lastDragEndedAt = Date.now()
          try { localStorage.setItem('qqs-dock-pos-v2', JSON.stringify({ x: wrap.offsetLeft, y: wrap.offsetTop })) } catch (eS) {}
        }
      }
      document.addEventListener('pointerup', endBallDrag)
      document.addEventListener('pointercancel', endBallDrag)   // 触摸被系统打断也要收尾
      function syncPanelPos() {
        if (!panel || !open) return
        panelAnchor = null // 拖动悬浮球 = 要跟着球走，解除钉住
        layoutPanel()
      }
      // ── 面板自适应定位: 按悬浮球屏幕位置翻转展开方向, 边缘 clamp 保证完整可见 ──
      var lastBallRect = null
      var manualPanelPos = null // 手动拖过面板后固定位置(不再自动贴球)
      var panelAnchor = null // 首次展开后钉住面板左上角，切 tab/重绘不再重新贴球
      // 面板尺寸：用户手动拖右下角缩放后记住；切 tab 不改宽高
      var manualPanelSize = null
      // [qqbot-mod] dock-top-safe（2026-10-25 主人: 浮窗会挤占最顶部按钮）
      //   面板 top 的下限 = 顶部工具条高度；高度上限也据此收窄，尺寸再怎么变都压不住按钮
      var DOCK_TOP_SAFE = 56
      try {
        var _psRaw = localStorage.getItem('qqs-dock-size-v1')
        if (_psRaw) {
          var _ps = JSON.parse(_psRaw)
          if (_ps && _ps.w >= 360 && _ps.h >= 300) manualPanelSize = { w: Math.round(_ps.w), h: Math.round(_ps.h) }
        }
      } catch (e) { /* ignore */ }
      function layoutPanel() {
        if (!panel || !open) return
        var vw = window.innerWidth, vh = window.innerHeight
        var pad = 10
        // 固定面板宽高：切 tab 时不因内容变化而改大小；用户拖右下角后记住尺寸
        try {
          var _pMaxH = Math.round(vh - DOCK_TOP_SAFE - pad)
          var _pW = Math.max(420, Math.min(900, Math.round((manualPanelSize && manualPanelSize.w) || Math.min(760, vw * 0.94))))
          var _pH = Math.min(_pMaxH, Math.max(300, Math.round((manualPanelSize && manualPanelSize.h) || Math.min(vh * 0.72, 760))))
          panel.style.width = _pW + 'px'
          panel.style.height = _pH + 'px'
          panel.style.minWidth = '420px'
          panel.style.minHeight = '360px'
          panel.style.maxHeight = _pMaxH + 'px'
          panel.style.resize = 'both'
          panel.style.overflow = 'hidden'
        } catch (eW) {}
        // 手动拖拽固定位置: 保持并 clamp
        if (manualPanelPos) {
          var pw2 = panel.offsetWidth || Math.min(720, vw * 0.94)
          var ph2 = panel.offsetHeight || Math.round(vh * 0.68)
          panel.style.left = Math.max(pad, Math.min(manualPanelPos.x, vw - pw2 - pad)) + 'px'
          panel.style.top = Math.max(DOCK_TOP_SAFE, Math.min(manualPanelPos.y, vh - ph2 - pad)) + 'px'
          panel.style.right = 'auto'
          panel.style.bottom = 'auto'
          panel.style.maxHeight = Math.round(vh - DOCK_TOP_SAFE - pad) + 'px'
          return
        }
        // 钉住：本次打开已经定位过一次，之后 tab 切换/内容重绘都保持原左上角
        if (panelAnchor) {
          var pwA = panel.offsetWidth || Math.min(720, vw * 0.94)
          panel.style.left = Math.max(pad, Math.min(panelAnchor.left, vw - pwA - pad)) + 'px'
          // 只钉左上角，不因内容变高而上下漂；超高交给 maxHeight + 内部滚动
          panel.style.top = Math.max(DOCK_TOP_SAFE, Math.min(panelAnchor.top, vh - 80)) + 'px'
          panel.style.right = 'auto'
          panel.style.bottom = 'auto'
          panel.style.maxHeight = Math.round(vh - DOCK_TOP_SAFE - pad) + 'px'
          return
        }
        if (!lastBallRect) { lastBallRect = { left: vw - 70, top: vh - 80, right: vw - 18, bottom: vh - 28, width: 52, height: 52 } }
        var pw = panel.offsetWidth || Math.min(720, vw * 0.94)
        var ph = Math.min(panel.offsetHeight || Math.round(vh * 0.68), vh - pad * 2)
        // 水平: 右侧放不下 → 向左展开; 左侧放不下 → 向右展开; 再整体 clamp
        var left
        if (lastBallRect.right + pad + pw <= vw - pad) left = lastBallRect.right + pad
        else if (lastBallRect.left - pad - pw >= pad) left = lastBallRect.left - pad - pw
        else left = (lastBallRect.left + lastBallRect.width / 2) > vw / 2 ? vw - pw - pad : pad
        left = Math.max(pad, Math.min(left, vw - pw - pad))
        // 垂直: 下方放不下 → 向上展开
        var top
        if (lastBallRect.bottom + pad + ph <= vh - pad) top = lastBallRect.bottom + pad
        else if (lastBallRect.top - pad - ph >= pad) top = lastBallRect.top - pad - ph
        else top = vh - ph - pad
        top = Math.max(DOCK_TOP_SAFE, Math.min(top, vh - ph - pad))
        panel.style.left = Math.round(left) + 'px'
        panel.style.top = Math.round(top) + 'px'
        panelAnchor = { left: Math.round(left), top: Math.round(top) }
        panel.style.right = 'auto'
        panel.style.bottom = 'auto'
        // 面板超高时内部滚动, 头/关闭按钮始终可见
        panel.style.maxHeight = Math.round(vh - DOCK_TOP_SAFE - pad) + 'px'
      }
      // 展开态拖拽: 按住面板头部(.dk-h 非控件区)移动整个 dock 面板
      function bindPanelDrag() {
        if (!panel || !open) return
        var h = panel.querySelector('.dk-h')
        if (!h) return
        // ⚠️ 2026-10-01 修：改 Pointer Events —— 触摸屏（安卓 WebView）也能拖动面板
        try { h.style.touchAction = 'none' } catch (eT) {}
        h.onpointerdown = function (e) {
          if (e.pointerType === 'mouse' && e.button !== 0) return
          var t = e.target
          if (t && t.closest && t.closest('button,select,input,textarea,a,.qqs-sel,.qqs-txt')) return
          e.preventDefault()
          var sx = e.clientX, sy = e.clientY
          var ox = panel.offsetLeft, oy = panel.offsetTop
          var moved = false
          var mm = function (ev) {
            var dx = ev.clientX - sx, dy = ev.clientY - sy
            if (Math.abs(dx) + Math.abs(dy) > 2) moved = true
            var _nx = Math.max(0, Math.min((window.innerWidth || 1200) - 120, ox + dx))
            var _ny = Math.max(DOCK_TOP_SAFE, Math.min((window.innerHeight || 800) - 80, oy + dy))
            panel.style.left = _nx + 'px'
            panel.style.top = _ny + 'px'
            panel.style.right = 'auto'
            panel.style.bottom = 'auto'
          }
          var mu = function () {
            document.removeEventListener('pointermove', mm)
            document.removeEventListener('pointerup', mu)
            document.removeEventListener('pointercancel', mu)
            if (moved) manualPanelPos = { x: panel.offsetLeft, y: panel.offsetTop }
          }
          document.addEventListener('pointermove', mm)
          document.addEventListener('pointerup', mu)
          document.addEventListener('pointercancel', mu)
        }
        // 双击头部 → 取消手动固定, 恢复自动贴球定位
        h.ondblclick = function (e) {
          var t = e.target
          if (t && t.closest && t.closest('button,select,input,textarea,a')) return
          manualPanelPos = null
          panelAnchor = null
          layoutPanel()
        }
      }
      // 面板右下角可拖拽缩放：ResizeObserver 记住用户改过的宽高，切 tab 不再变
      function bindPanelResize() {
        if (!panel || panel._qqsResizeBound) return
        panel._qqsResizeBound = true
        try {
          if (typeof ResizeObserver !== 'function') return
          var ro = new ResizeObserver(function (entries) {
            if (!open || !entries || !entries.length) return
            // [qqbot-mod] dock-ratchet（2026-10-25 主人: 切 tab 浮窗越变越小）
            //   原来记 contentRect（内容盒），而 layoutPanel 写的是 border-box 高度，
            //   每切一次 tab 就少 2px 边框，切十几次肉眼可见地缩水。
            //   改：读边框盒；且只在"用户自己拉大/拖手柄"时记，内容变化引起的缩小忽略。
            var _w = panel.offsetWidth, _h = panel.offsetHeight
            if (!_w || !_h || _w < 360 || _h < 300) return
            var _prev = manualPanelSize
            var _grew = !_prev || _w > _prev.w + 2 || _h > _prev.h + 2
            if (!_grew && !state._userResizing) return
            if (_prev && _prev.w === _w && _prev.h === _h) return
            manualPanelSize = { w: _w, h: _h }
            try { localStorage.setItem('qqs-dock-size-v1', JSON.stringify(manualPanelSize)) } catch (e) {}
          })
          ro.observe(panel)
        } catch (e) { /* 老 WebView 没有 ResizeObserver 就算了 */ }
      }
      // [qqbot-mod] dock-grip（2026-10-25 主人: 窗口大小最好能调）
      //   原生 resize:both 的角被 border-radius + overflow:hidden 遮住，几乎摸不到；
      //   这里给一个看得见的右下角手柄：拖动改宽高 → 写 localStorage qqs-dock-size-v1；
      //   双击恢复默认尺寸（并清掉记忆）。
      function ensureDockGrip() {
        try {
          if (!panel) return
          var grip = panel.querySelector('.dk-grip')
          if (!grip) {
            grip = document.createElement('div')
            grip.className = 'dk-grip'
            grip.title = '拖动调整窗口大小（双击恢复默认）'
            panel.appendChild(grip)
          }
          if (grip._qqsBound) return
          grip._qqsBound = true
          grip.addEventListener('pointerdown', function (e) {
            if (e.pointerType === 'mouse' && e.button !== 0) return
            e.preventDefault(); e.stopPropagation()
            var sx = e.clientX, sy = e.clientY
            var w0 = panel.offsetWidth, h0 = panel.offsetHeight
            try { grip.setPointerCapture(e.pointerId) } catch (eC) {}
            try { state._userResizing = true } catch (eU) {}
            var mv = function (ev) {
              var w = Math.max(420, Math.min((window.innerWidth || 1200) - 20, w0 + (ev.clientX - sx)))
              var _top0 = panel.offsetTop || DOCK_TOP_SAFE
              var _hMax = Math.max(300, (window.innerHeight || 800) - Math.max(DOCK_TOP_SAFE, _top0) - 24)
              var h = Math.min(_hMax, Math.max(300, h0 + (ev.clientY - sy)))
              panel.style.width = Math.round(w) + 'px'
              panel.style.height = Math.round(h) + 'px'
            }
            var up = function () {
              document.removeEventListener('pointermove', mv)
              document.removeEventListener('pointerup', up)
              document.removeEventListener('pointercancel', up)
              try { state._userResizing = false } catch (eU) {}
              manualPanelSize = { w: Math.round(panel.offsetWidth), h: Math.round(panel.offsetHeight) }
              try { panel.style.top = Math.max(DOCK_TOP_SAFE, panel.offsetTop) + 'px' } catch (eTop) {}
              try { localStorage.setItem('qqs-dock-size-v1', JSON.stringify(manualPanelSize)) } catch (eS) {}
            }
            document.addEventListener('pointermove', mv)
            document.addEventListener('pointerup', up)
            document.addEventListener('pointercancel', up)
          })
          grip.addEventListener('dblclick', function (e) {
            e.preventDefault(); e.stopPropagation()
            manualPanelSize = null
            try { localStorage.removeItem('qqs-dock-size-v1') } catch (eR) {}
            layoutPanel()
          })
        } catch (e) {}
      }
      function closePanel() {
        open = false
        // v39：关闭后让在途版本请求全部失效，旧响应不得回写
        state._panelGen = (state._panelGen || 0) + 1
        state._versionSeq = (state._versionSeq || 0) + 1
        if (panel) { panel.style.display = 'none'; panel.innerHTML = '' }
        ball.style.display = 'block'
      }
      function togglePanel() {
        // 刚拖拽过 → 这次 click 只是"松手"，不要顺手把面板打开
        if (Date.now() - (typeof lastDragEndedAt === 'number' ? lastDragEndedAt : 0) < 350) return
        if (dragState && dragState.moved) return
        if (open) { closePanel(); return }
        if (!panel) {
          panel = document.createElement('div')
          panel.id = 'qqs-dock-panel'
          document.body.appendChild(panel)
        }
        open = true
        // 2026-10-04 五次修复（主人实测："刷新后打开 dock 还是从 9/21 开始"）：
        //   关闭面板时 DOM 会清空（closePanel 里 innerHTML=''），但 **JS 里的 state.chatItems 还留着** ——
        //   重开时 paintBody 见 chatItems 非空就**不重新加载**（L3965 的条件），直接复用那批旧数据
        //   （含"上次翻到哪"，于是又停在最旧处）。
        //   这里每次打开都**丢弃聊天缓存**，强制走 loadChat(true) 拉最新一页 ⇒ 配合贴底逻辑，
        //   打开即停在最新（= 主人说的老行为）。
        try {
          state.chatItems = []
          state.chatOldest = 0
          state.chatNewest = 0
          state.chatErr = ''
        } catch (e) { /* ignore */ }
        // 先量球位置(隐藏前), 再隐藏球
        var wr = wrap.getBoundingClientRect()
        lastBallRect = { left: wr.left, top: wr.top, right: wr.right, bottom: wr.bottom, width: wr.width, height: wr.height }
        ball.style.display = 'none'
        panelAnchor = null // 每次重新打开按当前悬浮球位置重新定位一次
        panel.style.display = 'flex'
        bindPanelResize()
        panel.style.left = 'auto'; panel.style.top = 'auto'; panel.style.right = 'auto'; panel.style.bottom = 'auto'
        renderPanel()
        // 每次打开都刷一次模块开关（在设置页关掉某模块后，这里立刻少一个标签）
        try { if (typeof loadModules === 'function') loadModules() } catch (eLM2) {}
        // 等一帧内容渲染完再定位(offsetWidth/offsetHeight 才准确)
        setTimeout(layoutPanel, 0)
      }
      ball.addEventListener('click', togglePanel)
      // Esc 或点击面板外 → 收回成球
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && open && !document.querySelector('#qqs-companion-view[open]')) closePanel() })
      document.addEventListener('mousedown', function (e) {
        if (!open) return
        // 灯箱(#qqs-lightbox)是浮在 dock 外的全屏层: 点它(关闭放大)不能把 dock 也收走
        if (e.target && e.target.closest && e.target.closest('#qqs-lightbox,#qqs-companion-view')) return
        if (panel && (panel.contains(e.target) || panel === e.target)) return
        if (wrap && (wrap.contains(e.target) || wrap === e.target)) return
        closePanel()
      })
      function esc(v) { return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }
      // [qqbot-mod] arm-confirm 2026-10-27：两段式确认——第一次点变「确认」态，3.5 秒内再点才执行；
      //   替代 window.confirm（DSH webview 里 confirm 可能被禁/直接返回 false，表现为按钮点了没反应）
      function dkArmConfirm(btn, confirmText, fn) {
        if (!btn) return
        if (btn.getAttribute('data-armed') === '1') {
          btn.removeAttribute('data-armed'); btn.textContent = btn.getAttribute('data-label') || btn.textContent; fn(); return
        }
        btn.setAttribute('data-armed', '1'); btn.setAttribute('data-label', btn.textContent)
        btn.textContent = confirmText || '再点一次确认'
        setTimeout(function () {
          if (btn.getAttribute('data-armed') === '1') { btn.removeAttribute('data-armed'); btn.textContent = btn.getAttribute('data-label') || btn.textContent }
        }, 3500)
      }
      // ── 视图代次（view generation）────────────────────────────────────────
      // 2026-12-23 P0-B：切账号是异步的 —— 旧账号的 loadGroups/loadC2cs/loadChat 可能还在飞，
      //   等它回来时 state.ns 已经换成新账号了，于是旧账号的群列表/私聊列表/草稿被写进新账号的
      //   state，界面上就出现"B 的页面里全是 A 的群""私聊列表里混着 A 的对象"。
      //   修法：每次切账号就 +1，响应回来时对比代次，不等就丢弃。
      //   这不是防抖，是防"迟到的旧响应覆盖新视图"。
      //
      //   代次存 state 上而不是闭包变量：函数要能被单独抽出来跑（自检/复核脚本会切出
      //   loadGroups 单独执行），挂在 state 上才自包含，不依赖外部符号。
      //
      // ⚠️ 只 bump 代次还不够：任何直接改 state.ns 的地方都会绕开 bump。所以守卫同时比对
      //   **代次 + ns 快照** —— 只要账号变了，在飞的旧响应一律丢弃。这样即使某条切号路径
      //   忘了调用 bumpViewGen 也照样安全；bump 只是让"同账号重新加载"也能作废旧响应。
      function bumpViewGen() { state._viewGen = (state._viewGen || 0) + 1; return state._viewGen }
      function viewGenNow() { return (state._viewGen || 0) + '|' + (state.ns || '') }
      // stale(gen) 为真表示这次响应属于已被替换的视图，必须整个丢掉（连 state 都不许碰）
      function stale(gen) { return gen !== ((state._viewGen || 0) + '|' + (state.ns || '')) }

      function api(path, q, timeoutMs) {
        // [qqbot-mod] api-timeout 2026-10-27：默认 12 秒超时；账号总览(/platforms)带双平台在线核验，
        //   网络瞬断时重试链最长≈16s，所以调用方可传更长的超时，否则会出现"读取失败：空返回"
        var url = '/api/qqbot-settings/' + path + (q ? '?' + q : '')
        var ac = (typeof AbortController !== 'undefined') ? new AbortController() : null
        var tm = ac ? setTimeout(function () { try { ac.abort() } catch (eT) {} }, Number(timeoutMs) || 12000) : null
        var fetchOpts = ac ? { signal: ac.signal } : {}
        if (path === 'version') fetchOpts.cache = 'no-store'
        return fetch(url, fetchOpts)
          .then(function (r) { if (tm) clearTimeout(tm); return r.json().catch(function () { return null }) })
          .catch(function () { if (tm) clearTimeout(tm); return null })
      }
      function apiPost(path, body, timeoutMs) {
        // [qqbot-mod] api-timeout：POST 默认 20 秒超时（下载类操作给宽些）；
        //   2026-10-29 支持第三参 —— 评论发送类要 40~110 秒（拟人间隔+回读校验），
        //   巡检更久，以前 20s 一刀切 → 面板超时报「失败：?」，服务端其实已发出（实锤）
        var ac2 = (typeof AbortController !== 'undefined') ? new AbortController() : null
        var tm2 = ac2 ? setTimeout(function () { try { ac2.abort() } catch (eT2) {} }, timeoutMs || 20000) : null
        return fetch('/api/qqbot-settings/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: ac2 ? ac2.signal : undefined })
          .then(function (r) { if (tm2) clearTimeout(tm2); return r.json().catch(function () { return null }) })
          .catch(function () { if (tm2) clearTimeout(tm2); return null })
      }
      // ── 红点: 入群申请待审汇总(各实例 pending 数之和, 不弹窗) ──
      function refreshBadge() {
        api('group/join-summary').then(function (d) {
          if (!d || !d.ok || !Array.isArray(d.items)) return
          var n = 0
          d.items.forEach(function (it) { n += (it.pending || 0) })
          if (n > 0) { badge.style.display = 'block'; badge.textContent = n > 99 ? '99+' : String(n) }
          else badge.style.display = 'none'
          if (panel && open) { var b = panel.querySelector('.dk-join-badge'); if (b) b.style.display = n > 0 ? 'inline-block' : 'none'; if (b) b.textContent = n > 99 ? '99+' : String(n) }
        })
      }
      refreshBadge()
      setInterval(refreshBadge, 20000)

      // ── v39：版本标题自动刷新（展开/重新可见/恢复焦点/手动刷新/30s 本地兜底；不轮询 npm）──
      function scheduleVersionPoll() {
        try { if (typeof window !== 'undefined' && window.__qqsVersionWatchTimer) clearInterval(window.__qqsVersionWatchTimer) } catch (eVP1) {}
        var timer = setInterval(function () { if (open) loadVersion() }, 30000)
        try { if (typeof window !== 'undefined') window.__qqsVersionWatchTimer = timer } catch (eVP2) {}
      }
      function refreshVersionNow() { if (open) loadVersion() }
      function bindVersionEvents() {
        try {
          if (typeof window !== 'undefined') window.__qqsVersionRefresh = refreshVersionNow
          if (typeof window !== 'undefined' && !window.__qqsVersionEventsBound) {
            window.__qqsVersionEventsBound = 1
            if (typeof document !== 'undefined') {
              document.addEventListener('visibilitychange', function () {
                if (!document.hidden && open && window.__qqsVersionRefresh) window.__qqsVersionRefresh()
              })
            }
            window.addEventListener('focus', function () { if (open && window.__qqsVersionRefresh) window.__qqsVersionRefresh() })
            window.addEventListener('pageshow', function () { if (open && window.__qqsVersionRefresh) window.__qqsVersionRefresh() })
          }
        } catch (eVB) {}
      }
      bindVersionEvents()
      scheduleVersionPoll()

      // ── 面板状态(每个实例独立保存, 切回不丢) ──
      var state = { ns: '', pluginVersion: '', needRestart: false, runningVersion: '', accts: [], gid: '', groups: [], tab: 'chat', sendScope: 'group', sendTo: '', sendName: '', sendText: '', insertCtx: true, targetQ: '', c2cs: [], joins: null, mutes: null, members: null, muteSecs: '60', bindGid: '', bindName: '', msg: '', busy: '', wantPeer: null, lookedUp: false, detected: null, detectedHit: null, chatItems: [], chatMore: false, chatBusy: '', chatErr: '', chatOldest: 0, chatText: '', chatIns: true, outMode: '', outRev: undefined, bpEvents: [], bpSel: null, bpDraft: null, bpExt: null, bpExtBusy: '', bpReq: '', bpReqHint: '', bpSrcText: null, bpSrcPath: '', rosterSel: {}, rosterScope: 'all', rosterQ: '', hubSid: '', hubRev: undefined, hubBusy: '', hubMsg: '', gaEnabled: false, gaPoll: false, gaPollWake: true, gaHubNotify: true, gaNotifyGroup: true, gaInterval: 5, gaMinCount: 1, gaMsg: '', gaBusy: '', bcDraft: null, bcTasks: null, cardMd: '', cardBtns: '', cardGid: '', cardBusy: '', cardQ: '', tgGroups: [], tgCur: '', tgSyncErr: '', tgDirty: false, hammerSub: 'mute', arOn: false, arMode: 'keep', arKws: '', arKinds: [], arMute: 0, arDry: false, arMsg: '', qunLogged: null, qunUin: '', qunGroups: [], qunGc: '', qunKw: '', qunMembers: [], qunCount: 0, qunQr: false, qunMsg: '', qunBusy: false, qunLoading: false }
      // 🗂 自定义目标分组(仿 QQ 分组): 2026-09-12 起**host 持久化**({dataRoot}/.qqbot/target-groups.json),
      // localStorage 只当秒开缓存 —— 这样 **AI 与主人共用同一份分组**(agent 侧 broadcast_send 可直接写分组名群发),
      // 顺带修掉"换个浏览器分组就没了"的老毛病。
      // 结构: [{ id, name, members: ['group:xxx' | 'c2c:yyy', ...] }]
      try {
        var _tg = localStorage.getItem('qqs-target-groups')
        if (_tg) { var _tgo = JSON.parse(_tg); if (Array.isArray(_tgo)) state.tgGroups = _tgo }
      } catch (e) {}
      function saveTgGroups() {
        state.tgDirty = true
        try { localStorage.setItem('qqs-target-groups', JSON.stringify(state.tgGroups || [])) } catch (e) {}
        // 同步 host(与 AI 共用); 失败不影响本地缓存与当前操作
        // ★ U2-GROUP 2026-12-20：这里以前写的是 fetch(api('group/target-groups'), {...})。
        //   api() 返回的是 Promise，不是地址 —— fetch 会把它 String() 成 "[object Promise]"，
        //   于是保存一次实际发出的是：先 GET /api/qqbot-settings/group/target-groups（多读一次），
        //   再 POST 到一个叫 "[object Promise]" 的地址（服务端永远收不到，静默丢分组）。
        //   现在改成一次正确的 apiPost，和读一样带 ns。
        try {
          apiPost('group/target-groups', { ns: state.ns || undefined, groups: state.tgGroups || [] })
            .then(function (j) {
              if (!j || !j.ok) {
                // ★ 保存失败必须说出来：以前 POST 打到一个叫 "[object Promise]" 的地址，
                //   永远失败、永远静默，界面照旧显示"已保存"。
                state.tgSyncErr = '分组没同步到服务端（' + ((j && j.error) || '未知原因') + '）—— 只存在这台机器上'
                paintTgSyncErr()
              } else {
                state.tgSyncErr = ''
                state.tgDirty = false
                paintTgSyncErr()
              }
            })
            .catch(function (e) { state.tgSyncErr = String((e && e.message) || e); paintTgSyncErr() })
        } catch (e) { state.tgSyncErr = String((e && e.message) || e); paintTgSyncErr() }
      }
      /** 把同步状态画到浮窗上（没有节点就什么都不做，不抛） */
      function paintTgSyncErr() {
        try {
          var el = panel ? panel.querySelector('#dk-tg-sync') : null
          if (!el) return
          el.textContent = state.tgSyncErr || ''
          el.style.color = state.tgSyncErr ? '#e03131' : '#868e96'
          el.style.display = state.tgSyncErr ? '' : 'none'
        } catch (e) {}
      }
      function loadTgGroupsFromHost() {
        // ★ 读侧同一个坑：fetch(api(...)) 也是把 Promise 当地址，于是**永远读不到服务端**
        //   （localStorage 有旧缓存时才看不出问题）。api() 自己就会 fetch 并解析 JSON。
        api('group/target-groups' + (state.ns ? '?ns=' + encodeURIComponent(state.ns) : ''))
          .then(function (d) {
            if (!d || !d.ok) return
            var host = Array.isArray(d.groups) ? d.groups : []
            var local = Array.isArray(state.tgGroups) ? state.tgGroups : []
            // ★ U2-GROUP 2026-12-20（v4 第 41 行）：以前这里是"本地有、host 空 → 推上去"和
            //   "合并结果≠host → 推回"。两个都在**自动把本地缓存灌进当前账号**：
            //   localStorage 的 qqs-target-groups 是**改版前不分账号**留下的旧数据，
            //   照着推就等于把 A 账号的分组悄悄搬到 B 头上（B 的分组也会被并集复活，
            //   删掉的组下次启动又回来）。现在这类只会**只读地并入界面**，绝不回写。
            var legacyUnowned = !state.ns // 无账号归属的旧缓存：只显示，不落盘
            if (host.length === 0) {
              if (local.length > 0) {
                state.tgSyncErr = '本地有 ' + local.length + ' 个旧分组，但本账号还没有分组；已仅在本机显示，不会自动上传'
                paintTgSyncErr()
              }
            } else if (local.length === 0) {
              state.tgGroups = host
              try { localStorage.setItem('qqs-target-groups', JSON.stringify(host)) } catch (e) {}
            } else {
              // 两边都非空 → **按 id 合并并集**: host 打底(以它为准), 本地**独有的组保留**, 同 id 取成员多的一份。
              // 旧实现是"host 有数据就整体覆盖本地" → 会把本地刚建好、还没同步成功的分组凭空冲掉(2026-09-12 修)。
              var byId = {}, order = []
              var put = function (g, localWinsIfMore) {
                if (!g || !g.id) return
                var old = byId[g.id]
                if (!old) { byId[g.id] = g; order.push(g.id); return }
                var a = (old.members || []).length, b = (g.members || []).length
                if (localWinsIfMore ? b > a : b >= a) byId[g.id] = g
              }
              host.forEach(function (g) { put(g, false) })
              local.forEach(function (g) { put(g, true) })
              var merged = order.map(function (id) { return byId[id] })
              state.tgGroups = merged
              try { localStorage.setItem('qqs-target-groups', JSON.stringify(merged)) } catch (e) {}
              // ★ 只有"本账号自己的缓存"才允许回写；无归属旧缓存只并入界面。
              //   而且只在**本会话真的改过分组**后才推（state.tgDirty），
              //   否则每次打开浮窗都会把并集灌回去 —— 删掉的组会一直复活。
              if (!legacyUnowned && state.tgDirty && JSON.stringify(merged) !== JSON.stringify(host)) {
                state.tgDirty = false
                saveTgGroups()
              }
            }
            if (state.tab === 'roster' || state.tab === 'broadcast') paintBody()
          }).catch(function () {})
      }
      // 📇 群组管理 M1: 勾选集合本地持久化(刷新/重开不丢, 供后续群发/批量操作使用)
      // ⚠️ 必须按账号分键: 勾选对象的 key 是 group:<gid>/c2c:<openid>, 里面不含账号;
      //    只存一份的话, 在 A 号勾的群切到 B 号还是"勾着的", 一键群发就发到 B 的群去了。
      function rosterSelKey(ns) { return 'qqs-roster-sel:' + (ns || '~') }
      try { var _rs = localStorage.getItem(rosterSelKey(state.ns)); if (_rs) { var _rso = JSON.parse(_rs); if (_rso && typeof _rso === 'object') state.rosterSel = _rso } } catch (e) {}
      var chatFlash = '' // 发送结果/错误提示(短时展示, 不被列表计数覆盖)
      // @ mention(输入框敲 @ 弹成员候选): 群聊目标才启用
      var atM = { members: [], open: false, kw: '', idx: 0, range: null, key: '' }
      function loadAccts() {
        api('accounts').then(function (d) {
          var list = (d && Array.isArray(d.instances) ? d.instances : []).filter(function (a) { return !a.disabled })
          state.accts = list
          if (list.length && !state.ns) {
            // 优先跟随 web 当前会话绑定的 QQ 目标(session-lookup); 未命中才回落到第一个实例
            reDetectAndSelect()
          } else if (list.length && state.ns) { /* 保持 */ paintHead(); paintDetect() } else { state.ns = ''; paintHead(); paintDetect() }
        })
      }
      // 读 web 当前会话(sessionId)并反查它是否挂在某个 qqbot 的群/私聊上
      // 权威源优先: ctx.sessions.list.getSnapshot().current(宿主官方, agent id === session id);
      // 兜底: localStorage 'dsh.sessions.current'(宿主持久化镜像, 每次切换实时写)。
      function readCurrentSessionId() {
        try {
          if (sessionsSvc && sessionsSvc.list && typeof sessionsSvc.list.getSnapshot === 'function') {
            var snap = sessionsSvc.list.getSnapshot()
            if (snap && snap.current) { state.detected = { src: 'sessions.list', sid: snap.current, title: (snap.byId && snap.byId[snap.current] && (snap.byId[snap.current].displayTitle || snap.byId[snap.current].title)) || '' }; return snap.current }
          }
        } catch (e) {}
        try { var raw = localStorage.getItem('dsh.sessions.current'); if (raw) { var o = JSON.parse(raw); if (o && o.sessionId) { state.detected = { src: 'localStorage', sid: o.sessionId, title: '' }; return o.sessionId } } } catch (e) {}
        state.detected = { src: 'none', sid: '', title: '' }
        return ''
      }
      function lookupCurrentSession(cb) {
        var sid = readCurrentSessionId()
        if (!sid) { cb(null); return }
        api('session-lookup', 'sessionId=' + encodeURIComponent(sid)).then(function (d) {
          if (d && d.ok && Array.isArray(d.hits) && d.hits.length) {
            state.detectedHit = d.hits[0]
            cb(d.hits[0])
            return
          }
          state.detectedHit = null
          cb(null)
        }).catch(function () { state.detectedHit = null; cb(null) })
      }
      function curDataDir() {
        var ac = null; state.accts.forEach(function (a) { if (a.ns === state.ns) ac = a })
        return ac ? (ac.dataDir || '') : ''
      }
      function outNsQ() { return state.ns ? 'ns=' + encodeURIComponent(state.ns) : '' }
    // ── 无上下文模式（2026-09-27）：按会话保存；当前对象 = 选中的群/人 ──
    function ctxlessKey() {
      // sessionKey 格式与插件一致: qqbot:${appId}:${kind}:${peerId}
      // 目标群优先取【当前会话命中的那个】(单会话设置跟随当前会话)，回落面板里选中的群。
      var ac = null
      if (state.accts) state.accts.forEach(function (a) { if (a.ns === state.ns) ac = a })
      // appId 多字段兜底（state.accts 的字段名不同版本可能不同）
      var appId = ''
      if (ac) appId = String(ac.appId || ac.appid || ac.appID || ac.id || '')
      if (!appId) { try { appId = String(state.acctAppId || '') } catch (e) {} }
      // 兜底：从顶栏显示串里抠 6~12 位数字（形如 "im-qqbot-2 (1900000000)"）
      if (!appId && panel) {
        try {
          var m = String(panel.textContent || '').match(/\((\d{6,12})\)/)
          if (m) appId = m[1]
        } catch (e) {}
      }
      // ★ 优先用「顶栏命中的当前会话」—— 群/私聊通用（2026-10-01 修：原来只支持群，私聊保存会报未命中）
      var hit = state.detectedHit
      if (hit && hit.peerId && appId) {
        var kind = (hit.scope === 'c2c') ? 'c2c' : 'group'
        return 'qqbot:' + appId + ':' + kind + ':' + String(hit.peerId)
      }
      // 回落：面板里选中的群
      var gid = ''
      try { gid = curHitGid() || '' } catch (e) { gid = '' }
      if (!gid) gid = state.gid || ''
      if (!appId || !gid) return ''
      return 'qqbot:' + appId + ':group:' + gid
    }
    function loadCtxless() {
      var on = panel ? panel.querySelector('#dk-ctxless-on') : null
      // ⚠️ 绑定不在这里做 —— 面板每次重绘 DOM 都是新的，直接绑会"第二次按不动"。
      //    改由【面板级事件委托】统一处理（见 startQqDock 里的 installCtxlessDelegates）。
      var win = panel ? panel.querySelector('#dk-ctxless-win') : null
      var hint = panel ? panel.querySelector('#dk-ctxless-hint') : null
      var key = ctxlessKey()
      if (!key) { if (hint) hint.textContent = '先选一个群/私聊'; return }
      api('contextless?sessionKey=' + encodeURIComponent(key))
        .then(function (d) {
          state.ctxless = d || null
          if (on) on.checked = !!(d && d.enabled)
          if (win && d && typeof d.window === 'number') win.value = String(d.window)
          try { var _mmEl = document.getElementById('dk-ctxless-memomax'); if (_mmEl) _mmEl.value = String((d && typeof d.memoMax === 'number') ? d.memoMax : 20) } catch (e) { /* ignore */ }
          // 2026-10-01: 同步 radio（原来只更新了条数框 —— 面板先渲染后拉数据，radio 会停在默认的"按条数"）
          try {
            var _isSmart = !!(d && d.smart === true)
            var _rs = document.querySelectorAll('input[name="dk-ctxless-mode"]')
            Array.prototype.forEach.call(_rs, function (r) {
              r.checked = (r.value === 'smart') ? _isSmart : !_isSmart
            })
            if (win) win.disabled = _isSmart
          } catch (e) { /* ignore */ }
          if (hint) hint.textContent = (d && d.enabled) ? '已开启(本会话)' : ''
        })
        .catch(function () { if (hint) hint.textContent = '读取失败(面板需刷新/重启后重试)' })
    }
    function saveCtxless() {
      var on = panel ? panel.querySelector('#dk-ctxless-on') : null
      var win = panel ? panel.querySelector('#dk-ctxless-win') : null
      var hint = panel ? panel.querySelector('#dk-ctxless-hint') : null
      // ⚠️ 保存前先刷新"当前会话命中"（2026-09-27）：detectedHit 只在面板打开时刷过一次，
      //    切 web 会话后不更新 → 会把状态存到"上一个会话所在的群"上（表现为"换会话也显示勾选"）。
      if (hint) hint.textContent = '读取当前会话…'
      lookupCurrentSession(function () {
        var key = ctxlessKey()
        if (!key) { if (hint) hint.textContent = '未命中 QQ 会话 —— 先和 bot 在群里或私聊里聊一句（让它成为活跃会话），再回来保存'; return }
        // 2026-10-01: 模式单选 → smart；smart=true 时 window 不生效（互斥）
        var _modeEl = document.querySelector('input[name="dk-ctxless-mode"]:checked')
        var _mode = _modeEl ? String(_modeEl.value) : 'window'
        var _mmEl2 = document.getElementById('dk-ctxless-memomax')
        var body = { sessionKey: key, enabled: !!(on && on.checked), window: win ? (parseInt(win.value, 10) || 0) : 5, smart: _mode === 'smart', memoMax: _mmEl2 ? (parseInt(_mmEl2.value, 10) || 20) : 20 }
        // radio 切换：智能判断时条数框禁用（互斥的视觉提示）
        Array.prototype.forEach.call(document.querySelectorAll('input[name="dk-ctxless-mode"]'), function (r) {
          r.onchange = function () {
            var w = document.getElementById('dk-ctxless-win')
            if (w) w.disabled = (r.value === 'smart')
          }
        })
        if (hint) hint.textContent = '保存中…'
        apiPost('contextless', body).then(function (d) {
          if (!d || !d.ok) { if (hint) hint.textContent = '保存失败: ' + JSON.stringify(d); return }
          // ★ 保存后【回读】验证（这样"到底存进去没有"一眼可见，不用猜）
          api('contextless?sessionKey=' + encodeURIComponent(key)).then(function (back) {
            var same = back && back.enabled === body.enabled && Number(back.window) === Number(body.window)
              && (back.smart === true) === (body.smart === true)
              && Number(back.memoMax || 20) === Number(body.memoMax || 20)
            if (hint) {
              hint.textContent = same
                ? ('✅ 已保存并回读确认: ' + (back.enabled ? '开启' : '关闭') + ' / 带 ' + back.window + ' 条')
                : ('⚠️ 返回 ok 但回读不一致: ' + JSON.stringify(back) + ' (提交: ' + JSON.stringify(body) + ')')
            }
            if (same) { state.ctxless = back }
          }).catch(function () { if (hint) hint.textContent = '已保存, 但回读失败(不影响)' })
        }).catch(function () { if (hint) hint.textContent = '保存异常(网络/桥未加载?)' })
      })
    }
      // ⚙ 单会话设置 · 智能回复(本地小模型; 2026-09-13 主人定, 15:2x 改名)
      // 📊 评分列表 HTML(单独抽出: 供"局部刷新"只替换内容, 不整块重绘)
      function scoreListHtml(vs) {
        if (vs === undefined || vs === null) return '<div class="dk-empty" style="padding:8px 0">读取中…</div>'
        if (!vs.items || !vs.items.length) return '<div class="dk-empty" style="padding:8px 0">还没有记录 —— 群里有人说句话之后, 这里会列出每条消息的分数</div>'
        var out = '<div style="max-height:230px;overflow:auto;border:1px solid #eee;border-radius:6px">'
        vs.items.slice().reverse().forEach(function (it) {
          var tt = new Date(it.ts || 0)
          var hh = ('0' + tt.getHours()).slice(-2) + ':' + ('0' + tt.getMinutes()).slice(-2) + ':' + ('0' + tt.getSeconds()).slice(-2)
          var col = it.worth ? '#2f9e44' : '#c23131'
          out += '<div style="padding:4px 8px;border-bottom:1px solid #f5f5f5;font-size:12px">'
            + '<span style="color:#999">' + hh + '</span> '
            // 显示"判定真正用的那个分"：优先 scoreAdj（好感偏移 / 加权综合后的结果），没有才退回原始分；
            // 两者都没有（纯图、且窗口里也没人说过话）才显示 📷
            // —— 2026-09-14 修：原来只看 it.score，导致"📷"和"[合·加权]"同时出现
            + '<b style="color:' + col + '">' + (function () {
                var shown = typeof it.scoreAdj === 'number' ? it.scoreAdj : (typeof it.score === 'number' ? it.score : undefined)
                return shown === undefined ? (it.img ? '📷' : '-') : Number(shown).toFixed(2)
              })() + '</b>'
            // 好感偏移标记（2026-09-14：**偏移加在分数上，门槛不动**）—— 文案给普通用户看，写成"基础评分＋好感偏移"
            + (it.aggWeighted && Array.isArray(it.aggParts) && it.aggParts.length
              // 聚合加权（2026-09-14 主人定）：判定分是**加权平均**，这里把每一票摊开给人看，
              //   不然"1.06 是哪来的"没法核对。格式：昵称 价值分×权重(好感占比)
              ? ' <span style="color:#e8590c;cursor:help" title="' + esc(
                  '综合分 ' + Number(it.scoreAdj).toFixed(2) + ' ＝ 窗口里 ' + it.aggParts.length + ' 条消息的加权平均'
                  + '（价值越高、好感越高，权重越大）\n'
                  + it.aggParts.map(function (p, i) {
                      return (i + 1) + '. ' + p.n + '：价值 ' + Number(p.s).toFixed(2)
                        + ' × 权重 ' + Number(p.w).toFixed(2)
                        + '（好感占比 ' + (Number(p.r) > 0 ? '+' : '') + Number(p.r).toFixed(2) + '）'
                    }).join('\n')
                  + '\n记在谁头上：权重最大的那位（当前是 ' + String(it.sender || '?') + '）'
                ) + '">[合' + it.aggParts.length + '·加权]</span>'
              : (it.attOff && typeof it.score === 'number'
                ? ' <span style="color:#e8590c;cursor:help" title="' + esc('基础评分 ' + Number(it.score).toFixed(2) + ' ＋ 好感偏移 ' + (it.attOff > 0 ? '+' : '−') + Math.abs(Number(it.attOff)).toFixed(2) + ' ＝ 有效分 ' + Number(it.score + it.attOff).toFixed(2) + '（好感档位：' + (it.attTier || '?') + '）') + '">[' + (it.attOff > 0 ? '+' : '−') + Math.abs(Number(it.attOff)).toFixed(2) + ']</span>'
                : ''))
            // 门槛（用户设置的基础评分门槛，好感度不改它）
            + (typeof it.min === 'number'
              ? ' <span style="color:#888" title="' + esc('基础评分门槛 ' + Number(it.min).toFixed(2) + '（你设置的判定线）；好感度以「好感偏移」加减在消息分数上（亲近加分、冷淡减分），不改动门槛') + '">门槛' + Number(it.min).toFixed(2) + '</span>'
              : '')
            + (it.img ? ' <span style="color:#999" title="' + esc(it.lib
                ? (it.libText
                  ? '图片消息：已在库 → 借它的标签/描述当文字评分'
                  : '图片消息：在库里但还没打标签（待整理区）→ 借不到文字，所以没有分数（图片消息默认不拦）')
                : '图片消息：无文字，不可评分（默认不拦）') + '">'
              + (it.lib ? (it.libText ? '[库内]' : '[库内·未打标]') : '[无文字]') + '</span>' : '')
            + (it.mention ? ' <span style="color:#1c7ed6" title="' + esc(it.mentionForced && !it.worth ? '被@ → 必回（分数没到门槛也回）' : '被@, 必回') + '">[@]</span>' : '')
            + (it.conf !== undefined && it.conf < 0.5 ? ' <span style="color:#999" title="低置信: 最近邻居相似度只有 ' + it.conf + ', 地图上没这类样本 —— 仅作补样本提示, 不再影响拦截">[?]</span>' : '')
            // 聚合标记：加权模式左边已经有 [合N·加权] 了，这里**不再重复**一个 [合N]
            //   （2026-09-14 主人截图里两个并排，看着像两条记录）
            + (it.agg && !it.aggWeighted ? ' <span style="color:#e8590c" title="聚合了 ' + it.agg + ' 条消息, 取其中最高分">[合' + it.agg + ']</span>' : '')
            + ' <span style="color:#555">' + esc(String(it.sender || '?')) + ':</span> '
            + esc(String(it.text || '').slice(0, 56))
            + '<div style="color:#bbb;font-size:11px;margin-left:14px">近邻: ' + esc((it.top || []).join(' · ')) + '</div>'
            + '</div>'
        })
        out += '</div>'
        out += '<div class="dk-msg" style="font-size:11px;color:#888">共 ' + (vs.total || 0) + ' 条 · 明细文件: {数据根}/.qqbot/value-scores.jsonl</div>'
        return out
      }
      // 局部刷新评分列表(不调 paintBody → 不闪、不打断滚动、不丢输入框焦点)
      // 熟识度 + 好感度(2026-09-14 主人"直接推进"后分两列展示, 两个维度别混)
      // ── 分列 + 图标(2026-09-14 主人:"好感度的文字太多了, 改成有分列, 图标显示") ──
      //   列: # ｜ 群友 ｜ 熟识度 ｜ 好感度 ｜ 这次 ｜ 活跃
      //   原来一行塞着"(内心亲近 +0.5 / 两好相凑 ×1.2)(来过2天/消息65/点名35/接话3 · 3分钟前)"两串中文,
      //   现在压成图标 + 数字,**全文退进 title 悬浮提示** —— 想细看还看得到, 只是不再堵眼睛。
      var AFF_TIER_ICON = { '陌生人': '👤', '眼熟': '👋', '熟人': '🤝' };
      var AFF_TIER_COLOR = { '陌生人': '#868e96', '眼熟': '#1c7ed6', '熟人': '#2f9e44' };
      var ATT_TIER_ICON = { '很亲近': '💖', '亲近': '💗', '中立': '😐', '冷淡': '🧊', '疏远': '❄️' };
      var ATT_TIER_COLOR = { '很亲近': '#e64980', '亲近': '#f06595', '中立': '#868e96', '冷淡': '#4c6ef5', '疏远': '#364fc7' };
      var DELTA_ICON = {
        'near': ['💗', '内心亲近 +0.5'],
        'refuse': ['🚫', '内心拒绝 −0.5'],
        'yield': ['🕊️', '让步(心里不肯仍照顾) +0.8'],
        'harsh': ['🥶', '又烦又冷(重罚) −0.5'],
        'amp:cold-praise': ['❗×1.5', '对方夸她还掉好感(不领情) ×1.5'],
        'amp:flatter': ['🎁×1.5', '对方冷她还涨好感(讨好) ×1.5'],
        'amp:both-warm': ['➕×1.2', '两好相凑 ×1.2'],
        'amp:both-cold': ['❄️×1.2', '两冷相叠 ×1.2']
      };
      var AFF_COLS = { n: 20, aff: 76, att: 92, why: 104, act: 150 };
      function affinityHeadHtml() {
        var s = function (w, t) { return '<span style="flex:0 0 ' + w + 'px">' + t + '</span>' }
        return '<div style="display:flex;gap:8px;align-items:center;font-size:11px;color:#adb5bd;padding-bottom:3px;border-bottom:1px solid #e9ecef">'
          + '<span style="flex:0 0 ' + AFF_COLS.n + 'px;text-align:right">#</span>'
          + '<span style="flex:1 1 auto;min-width:0">群友</span>'
          + s(AFF_COLS.aff, '熟识度') + s(AFF_COLS.att, '好感度') + s(AFF_COLS.why, '这次') + s(AFF_COLS.act, '活跃')
          + '</div>'
      }
      function affinityRowHtml(i, x, a) {
        var age = x.lastAt ? Math.round((Date.now() - x.lastAt) / 60000) : 0
        var tier = x.tier || '陌生人'
        var color = AFF_TIER_COLOR[tier] || '#868e96'
        var affTip = '熟识度 ' + (x.score != null ? x.score : '-') + '/100 · 档位: ' + tier
          + '(来过 ' + (x.reviews || 0) + ' 天 / 消息 ' + x.msgs + ' / 被点名 ' + x.mentions + ' / 接话 ' + x.replies + ')'
        var affCell = '<span style="flex:0 0 ' + AFF_COLS.aff + 'px" title="' + esc(affTip) + '">'
          + '<b style="color:' + color + '">' + (x.score != null ? x.score : '-') + '</b> <span>' + (AFF_TIER_ICON[tier] || '👤') + '</span></span>'
        var at = (a && a.tier) || ''
        var aNum = a ? (a.a >= 0 ? '+' : '') + Number(a.a).toFixed(2) : '—'
        var aColor = !a ? '#adb5bd' : (a.a > 0.0001 ? '#2f9e44' : (a.a < -0.0001 ? '#e03131' : '#868e96'))
        var aTip = a
          ? ('好感度 ' + a.a + '(占范围 ' + (a.ratio != null ? (a.ratio * 100).toFixed(1) + '%' : '?') + ') · 档位: ' + (at || '中立')
            + (a.why ? '；最近一次: ' + a.why : ''))
          : '还没有好感度记录(她还没对他形成态度)'
        var aCell = '<span style="flex:0 0 ' + AFF_COLS.att + 'px" title="' + esc(aTip) + '">'
          + '<b style="color:' + aColor + '">' + aNum + '</b> <span style="color:' + (ATT_TIER_COLOR[at] || '#adb5bd') + '">' + (ATT_TIER_ICON[at] || '⚪') + '</span></span>'
        var codes = (a && a.codes && a.codes.length) ? a.codes : []
        var marks = codes.map(function (c) {
          var d = DELTA_ICON[c]
          return d ? '<span title="' + esc(d[1]) + '">' + d[0] + '</span>' : ''
        }).filter(Boolean)
        var whyCell = '<span style="flex:0 0 ' + AFF_COLS.why + 'px" title="' + esc((a && a.why) || '暂无拆解') + '">'
          + (marks.length ? marks.join(' ') : '<span style="color:#ced4da">—</span>') + '</span>'
        var actTip = '来过 ' + (x.reviews || 0) + ' 天 · 消息 ' + x.msgs + ' · 被点名 ' + x.mentions + ' 次 · 接她的话 ' + x.replies + ' 次'
          + (age < 120 ? ' · 最近 ' + age + ' 分钟前' : '')
        var actCell = '<span style="flex:0 0 ' + AFF_COLS.act + 'px;color:#adb5bd;font-size:11px" title="' + esc(actTip) + '">'
          + '📅' + (x.reviews || 0) + ' 💬' + x.msgs + ' 📣' + x.mentions + ' ↩' + x.replies
          + (age < 120 ? ' <span style="color:#868e96">🕐' + age + '分</span>' : '') + '</span>'
        return '<div style="display:flex;gap:8px;align-items:center;font-size:12px;color:#495057;padding:2px 0;border-bottom:1px dashed #f1f3f5">'
          + '<span style="flex:0 0 ' + AFF_COLS.n + 'px;text-align:right;color:#adb5bd">' + (i + 1) + '</span>'
          + '<span style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#343a40" title="' + esc(x.key) + '">' + esc(x.name || x.key) + '</span>'
          + affCell + aCell + whyCell + actCell + '</div>'
      }
      function loadAffinity() {
        if (state.tab !== 'session') return
        var box = panel ? panel.querySelector('#dk-aff-box') : null
        var q = state.ns ? '?' + outNsQ() : ''
        Promise.all([
          fetch('/api/qqbot-settings/affinity' + q).then(function (r) { return r.json() }).catch(function () { return {} }),
          // all=1&limit=50: 这张表是"按 key 左连接好感度", 只要 top N 的话排在 N 后面的人永远显示 "—"
          // (2026-09-15 主人问"小明不是有好感度吗, 怎么显示 0" —— 他 a=0.064 排第 9, 被 top8 截掉)。
          fetch('/api/qqbot-settings/attitude' + q + (q ? '&' : '?') + 'all=1&limit=50').then(function (r) { return r.json() }).catch(function () { return {} })
        ]).then(function (rs) {
          var aff = (rs[0] && rs[0].items) || []
          var att = (rs[1] && rs[1].items) || []
          var attBy = {}
          att.forEach(function (x) { attBy[x.key] = x })
          if (aff.length === 0) { state.affHtml = '还没有数据 —— 群里聊几句就出来了'; }
          else {
            state.affHtml = affinityHeadHtml() + aff.map(function (x, i) {
              return affinityRowHtml(i, x, attBy[x.key])
            }).join('')
          }
          if (box) box.innerHTML = state.affHtml
        }).catch(function () { if (box) box.textContent = '熟识度/好感度读取失败' })
      }
      function refreshScoreList() {
        if (state.tab !== 'session') return
        fetch('/api/qqbot-settings/value-scores' + scoreQuery())
          .then(function (r) { return r.json() })
          .then(function (d) {
            var next = d && d.ok ? d : { items: [], total: 0 }
            // ⚠️ 2026-09-13 修(主人反馈"一直被重绘"): 原来每 10 秒**无条件**替换 innerHTML →
            //    内容没变也会闪一下。现在比较签名(最后3条+总数), 一样就完全不碰 DOM。
            var sig = (next.total || 0) + '|' + JSON.stringify((next.items || []).slice(-3))
            if (sig === state.vsSig) { state.valueScores = next; return }
            state.vsSig = sig
            state.valueScores = next
            var box = panel ? panel.querySelector('#dk-vs-box') : null
            if (box) box.innerHTML = scoreListHtml(state.valueScores)
          })
          .catch(function () { /* 静默: 拉取失败保持原样 */ })
      }
      // 当前会话命中的 QQ 目标(2026-09-13 主人要求: 评分/操作要跟随"当前会话", 与群管理页一致)
      function curHitGid() {
        var hit = state.detectedHit
        if (!hit || !hit.peerId) return ''
        // ★ 2026-10-16 c2c 修复: 原来私聊一律返回 ''(不带 gid) ⇒ 面板"最近评分"在私聊下变成
        //   "全局最近 20 条"(全是群里的), 看起来就是"私聊的消息不显示"。
        //   私聊记录在 value-scores.jsonl 里 gid 记的就是 'c2c'(见 transport/inbound 的注册),
        //   这里返回 'c2c' 让面板按当前私聊过滤, 口径与写入端对齐。
        return hit.scope === 'c2c' ? 'c2c' : hit.peerId
      }
      function curHitLabel() {
        var hit = state.detectedHit
        if (!hit || !hit.peerId) {
          // 2026-08 修(用户反馈"未命中 QQ 会话 ⇒ 基本没有一个能用"): 不再摆一句"不是 QQ 会话"了事,
          // 回落到「群管理」里选中的群并明确标注"手动指定" —— 下面的覆盖项就能正常读写。
          var g0 = state.gid || ''
          if (g0) {
            var nm0 = ''
            try { (state.groups || []).forEach(function (x) { if (x.gid === g0) nm0 = x.name || x.groupName || x.group_name || '' }) } catch (e) {}
            return '群「' + (nm0 || g0) + '」(手动指定)'
          }
          return '（未绑定 QQ 会话 · 到「群管理」选一个群即可）'
        }
        return (hit.scope === 'group' ? '群「' + (hit.name || '…') + '」' : '私聊「' + (hit.name || '…') + '」')
      }
      function scoreQuery() {
        var q = []
        if (state.ns) q.push(outNsQ())
        var g = curHitGid()
        if (g) q.push('gid=' + encodeURIComponent(g))
        q.push('limit=20')
        return '?' + q.join('&')
      }
      // ✍️ 样例库编辑: 读现有内容(展开时才拉)
      function loadValueSamplesEditor() {
        fetch('/api/qqbot-settings/value-samples' + (state.ns ? '?' + outNsQ() : ''))
          .then(function (r) { return r.json() })
          .then(function (d) {
            var stat = panel ? panel.querySelector('#dk-vs-stat') : null
            var ta = panel ? panel.querySelector('#dk-vs-text') : null
            if (d && d.ok) {
              if (stat) stat.textContent = '共 ' + d.total + ' 条(她会接 ' + d.pos + ' / 不会理 ' + d.neg + ')' + (d.isDefault ? ' · 暂用内置默认, 保存后自建' : '')
              if (ta) ta.value = d.text || ''
            } else if (stat) stat.textContent = (d && d.error) || '读取失败'
          })
          .catch(function () { /* 静默 */ })
      }
      function saveValueSamplesEditor() {
        var ta = panel ? panel.querySelector('#dk-vs-text') : null
        var hint = panel ? panel.querySelector('#dk-vs-hint') : null
        if (!ta) return
        if (hint) hint.textContent = '保存中…'
        fetch('/api/qqbot-settings/value-samples', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ns: state.ns, text: ta.value }),
        }).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.ok) {
            if (hint) hint.textContent = '已保存 ✓ ' + d.saved + ' 条(她会接 ' + d.pos + ' / 不会理 ' + d.neg + ') · 下一条群消息生效'
            loadValueSamplesEditor()
          } else if (hint) hint.textContent = '保存失败: ' + ((d && d.error) || '未知')
        }).catch(function (e) { if (hint) hint.textContent = '异常: ' + e.message })
      }
      function loadLocalModel() {
        if (state.tab !== 'session') return
        // ⚠️ 2026-09-13 修(主人反馈面板一直闪): 原来 paintBody 的绑定区里也调了 loadLocalModel(),
        //    而它完成后又调 paintBody() → 无限循环重绘。现在绑定区只做绑定, 这里再加一道防重入锁。
        if (state.lmBusy) return
        state.lmBusy = true
        var nsq = state.ns ? '?' + outNsQ() : ''
        state.valueScores = null
        // 先让宿主重置本地模型状态，再查状态
        fetch('/api/qqbot-settings/local-model/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
          .catch(function () { /* reset 失败也继续查 */ })
          .then(function () { return fetch('/api/qqbot-settings/local-model/status' + nsq) }).then(function (r) { return r.json() }).then(function (d) {
          state.localModel = d && d.ok ? d : null
          paintBody()
        }).catch(function () { state.localModel = null; paintBody() })
        // ⚠️ 2026-09-13 加固(主人反馈"永远显示只记录"): **直读 settings 配置**拿真实 valueGate/enabled/门槛,
        //    不再依赖 status 接口有没有带这些字段(host 未重启时旧接口不返回 → 会一直显示默认"只记录")。
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          state.lmCfg = (d && d.value && d.value.localModel) || null
          paintBody()
        }).catch(function () { state.lmCfg = null; paintBody() })
        fetch('/api/qqbot-settings/value-scores' + scoreQuery())
          .then(function (r) { return r.json() })
          .then(function (d) { state.valueScores = d && d.ok ? d : { items: [], total: 0 }; paintBody() })
          .catch(function () { state.valueScores = { items: [], total: 0 }; paintBody() })
          .then(function () { loadAffinity() })
          .then(function () { state.lmBusy = false })
        // 每 10 秒局部刷新一次评分列表(只换 #dk-vs-box 内容, 不整块重绘 → 不闪)
        if (state.lmTimer) clearInterval(state.lmTimer)
        state.lmTimer = setInterval(refreshScoreList, 10000)
        if (state.vsOpen) loadValueSamplesEditor()   // 重绘后把编辑区内容补回来(展开状态已存 state)
      }
      // 保存(全量 patch 合并: settings update 是全量语义, 不能只发单字段)
      /** 当前会话的覆盖键: "group:<gid>" / "c2c:<openid>"; 未命中(非 QQ 会话) → '' */
      function curOvKey() {
        var hit = state.detectedHit
        if (hit && hit.peerId) return hit.scope + ':' + hit.peerId
        // 2026-08: 未命中会话时回落到面板选中的群(与 ctxlessKey() 口径一致),
        // 否则"单会话设置"整块永远写不进去。
        var g1 = state.gid || ''
        return g1 ? ('group:' + g1) : ''
      }
      // 2026-08 新增: 一键切换本地模型(按钮点选, 立刻写配置并重载)
      // ★ 本机新增(2026-10-23): 本地代答 / 语音 面板卡片 —— U2 两张卡片: 本地代答(零 token) / 语音(TTS)
      //   配置存在 .qqbot-extensions 下的两个 json 里, 通过 add-ext-config-api.mjs 的
      //   /api/qqbot-settings/ext-config 读写 —— 不碰插件自己的 settings 存储。
      function extCardHtml() {
        var c = state.extLocal || {}
        var v = state.extVoice || {}
        var models = (c.models && c.models.length) ? c.models.slice() : ['qwen2.5:0.5b']
        var curM = String(c.model || 'qwen2.5:0.5b')
        if (models.indexOf(curM) < 0) models.unshift(curM)
        var voices = (v.voices && v.voices.length) ? v.voices : [{ id: 'zh-CN-XiaoyiNeural', label: '小艺 · 女 · 活泼' }]
        var curV = String(v.voice || 'zh-CN-XiaoyiNeural')
        if (!voices.some(function (x) { return x.id === curV })) voices = [{ id: curV, label: curV }].concat(voices)
        var prob = (v.prob === 0 || v.prob) ? v.prob : 0.35
        var up = c.serverUp === true
        var stTxt = c.loaded ? (up ? ('● 服务在线 · ' + ((c.models || []).length) + ' 个模型') : '○ 服务离线（本地不接管, 全部走云端）') : '（读取中…）'
        var html = ''
        html += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:14px 0 2px;gap:8px;align-items:center;flex-wrap:wrap">'
          + '<span>⚡ 本地代答（零 token）</span>'
          + '<span class="dk-msg" id="dk-llm-state" style="font-size:11px;color:' + (up ? '#2f9e44' : '#e8590c') + '">' + esc(stTxt) + '</span>'
          + '</div>'
        html += '<div class="dk-row" style="gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 2px">'
          + '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer"><input type="checkbox" id="dk-llm-on"' + (c.enabled === false ? '' : ' checked') + '> 启用</label>'
          + '<span style="font-size:12px;color:#666">谁来答</span>'
          + '<select class="qqs-inp" id="dk-llm-who" style="min-width:140px">'
          + [['off', '关闭（全走云端）'], ['simple', '简单消息（推荐）'], ['chat', '简单+闲聊'], ['all', '尽量本地']].map(function (p) { return '<option value="' + p[0] + '"' + (String(c.who || 'simple') === p[0] ? ' selected' : '') + '>' + esc(p[1]) + '</option>' }).join('')
          + '</select>'
          + '<span style="font-size:12px;color:#666">模型</span>'
          + '<select class="qqs-inp" id="dk-llm-model" style="min-width:170px">'
          + models.map(function (m) { return '<option value="' + esc(m) + '"' + (m === curM ? ' selected' : '') + '>' + esc(m) + '</option>' }).join('')
          + '</select>'
          // 2026-12-01 主人反馈「选择模型里一堆不可选」：默认只列真能跑的，其余收进这个开关
          + '<label style="display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#868e96;cursor:pointer" title="默认只列本机真能跑的模型；勾上才显示注册表里有、但没下载或没起的条目"><input type="checkbox" id="dk-llm-showall"' + (state.llmShowAll ? ' checked' : '') + '><span id="dk-llm-offcount">显示不可用</span></label>'
          + '<button class="dk-btn ok" id="dk-llm-save" style="font-size:12px;padding:1px 10px">💾 保存</button>'
          + '<span class="dk-msg" id="dk-llm-hint2" style="color:#2f9e44"></span>'
          + '</div>'
        html += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6">谁来答：<b>简单消息</b>=碎句/打招呼这类才走本地；<b>简单+闲聊</b>=废话也本地答（更省 token）；<b>尽量本地</b>=除任务型全本地。本地约 0.1 秒、<b>不花云端 token</b>；主人说的话和任务型提问永远走云端。任务型（找资源/写代码/查东西）不会交给小模型。</div>'
        // [qqbot-mod] 2026-10-28: 「📋 最近判定」整块挪到「⚙ 会话设置」页（主人指定），这里不再重复
        // 2026-11-29：voice 模块关掉时整块语音设置不渲染（不然"关了还在显示"）
        if (modOn('voice', true)) {
        html += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:14px 0 2px;gap:8px;align-items:center;flex-wrap:wrap">'
          + '<span>🎤 语音（偶尔发语音条）</span>'
          + '<span class="dk-msg" id="dk-vc-state" style="font-size:11px;color:#999">（读取中…）</span>'
          + '</div>'
        html += '<div class="dk-row" style="gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 2px">'
          + '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer"><input type="checkbox" id="dk-vc-on"' + (v.mode === 'off' ? '' : ' checked') + '> 启用</label>'
          + '<span style="font-size:12px;color:#666">概率</span>'
          + '<input class="qqs-inp" id="dk-vc-prob" type="number" step="0.05" min="0" max="1" style="width:72px" value="' + esc(prob) + '">'
          + '<span style="font-size:12px;color:#666">音色</span>'
          + '<select class="qqs-inp" id="dk-vc-voice" style="min-width:170px"></select>'
          + '<button class="dk-btn" id="dk-vc-audition" style="font-size:12px;padding:1px 10px">▶ 试听</button>'
          + '<button class="dk-btn ok" id="dk-vc-save" style="font-size:12px;padding:1px 10px">💾 保存</button>'
          + '<span class="dk-msg" id="dk-vc-hint2" style="color:#2f9e44"></span>'
          + '</div>'
        // 2026-11-29：原来这里是四张带"速度/适合场景"长文案的大卡片，主人要求跟选模型一样只看小卡片。
        //   现在是一排胶囊（引擎名 + 状态点），点一下就切，说明文字收进 title。
        html += '<div id="dk-tts-engines" style="margin:2px 0 4px;font-size:12px">（语音引擎读取中…）</div>'
        html += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6">引擎决定"用谁合成"，音色决定"像谁"；点引擎小卡片立刻切换，音色改完点保存。概率 0.35 = 大约三条里有一条发语音。</div>'
        }
        html += '<div id=dk-tool-card>'
          + '<div><b>🛠 最近工具报错（只在面板看，不发群）</b> '
          + '<button class=dk-btn id=dk-tool-reflog>🔄 刷新</button></div>'
          + '<div id=dk-tool-recent>（加载中…）</div>'
          + '</div>'
        return html
      }

      /** 读最近判定（本地/云端 + 原因），面板「📋 最近判定」用 */
      function loadAnswerLog() {
        api('ext-answer-log', 'limit=8').then(function (d) {
          var box = panel ? panel.querySelector('#dk-llm-recent') : null
          var note = panel ? panel.querySelector('#dk-llm-recent-note') : null
          if (!box) return
          if (!d || !d.ok) { box.textContent = '（读不到判定日志）'; return }
          var rows = (d.rows || []).filter(function (r) { return r.by !== 'gag' })   // [qqbot-mod] 2026-10-28: 死梗直答已整体移除，历史 gag 记录不再展示
          var mixEl = panel ? panel.querySelector('#dk-llm-mix') : null
          var cnt = { local: 0, cloud: 0, skip: 0 }
          rows.forEach(function (r) { if (r.by === 'local') cnt.local += 1; else if (r.by === 'skip') cnt.skip += 1; else cnt.cloud += 1 })
          var _newest = null
          rows.forEach(function (r) { if (!_newest || Number(r.ts) >= Number(_newest.ts)) _newest = r })
          var _srcLine = ''
          if (_newest) {
            var _nl = _newest.by === 'local'
            var _ns = _newest.by === 'skip'
            var _nc = _nl ? '#2f9e44' : (_ns ? '#868e96' : '#1c7ed6')
            var _nw = _nl ? '⚡ 本地小模型' : (_ns ? '⏭ 跳过(没进云端)' : '☁️ 云端大模型')
            var _nt = new Date(Number(_newest.ts) || Date.now())
            var _nh = ('0' + _nt.getHours()).slice(-2) + ':' + ('0' + _nt.getMinutes()).slice(-2)
            var _extra = _nl ? (' · ' + (_newest.ms || 0) + 'ms · 零 token') : (_ns ? ' · 省了一整轮云端' : ' · 花 token')
            _srcLine = '<div style="font-size:13px;padding:6px 9px;background:#f1f3f5;border-left:3px solid ' + _nc + ';border-radius:4px;margin-bottom:6px">上一句来自 <b style="color:' + _nc + '">' + _nw + '</b>' + _extra + '<span style="color:#adb5bd;font-size:11px"> · ' + _nh + '</span></div>'
          }
          if (mixEl) {
            mixEl.innerHTML = _srcLine + '<span style="color:#2f9e44">⚡ 本地模型 ' + cnt.local + '</span>'
              + '<span style="color:#ced4da;margin:0 8px">|</span><span style="color:#1c7ed6">☁️ 云端大模型 ' + cnt.cloud + '</span>'
              + '<span style="color:#ced4da;margin:0 8px">|</span><span style="color:#868e96">⏭ 跳过 ' + cnt.skip + '</span>'
              + '<div style="font-weight:400;font-size:11px;color:#868e96;margin-top:3px">最近 ' + rows.length + ' 条 —— 本地 不花 token，云端 花 token；一条 = 群里一条（连发切片已关）</div>'
          }
          if (note) note.textContent = '当前：' + (d.whoAnswers === 'off' ? '全走云端' : ('谁来答=' + d.whoAnswers)) + (d.model ? (' · ' + d.model) : '')
          if (!rows.length) { box.innerHTML = '<span style="color:#999">还没有记录 —— 群里发一条 @她 的短消息试试（重启后才会写日志）</span>'; return }
          box.innerHTML = rows.map(function (r) {
            var t = new Date(Number(r.ts) || Date.now())
            var hh = ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2) + ':' + ('0' + t.getSeconds()).slice(-2)
            var isLocal = r.by === 'local'
            var isSkip = r.by === 'skip'
            var col = isLocal ? '#2f9e44' : (isSkip ? '#868e96' : '#1c7ed6')
            var who = isLocal ? '⚡ 本地模型' : (isSkip ? '⏭ 跳过(不花token)' : '☁️ 云端大模型')
            var mdl = (isLocal && d.model) ? ('<span style="color:#adb5bd;font-size:11px"> ' + esc(String(d.model)) + '</span>') : ''
            var tail = ''
            if (isLocal) tail = (r.ms ? ('<span style="color:#adb5bd">' + r.ms + 'ms</span> ') : '') + '<b style="color:#212529">' + esc(String(r.reply || '').slice(0, 26)) + '</b>'
            else tail = '<span style="color:#868e96">' + esc(String(r.why || '')) + '</span>'
            return '<div style="padding:4px 0;border-bottom:1px dashed #eee">'
              + '<span style="color:#adb5bd">' + hh + '</span> '
              + '<b style="color:' + col + '">' + who + '</b>'
              + mdl + ' ' + tail
              + '<div style="color:#495057">「' + esc(String(r.text || '').slice(0, 20)) + '」</div></div>'
          }).join('')
        })
      }

      function extFillLocal() {
        var c = state.extLocal || {}
        var whSel = panel ? panel.querySelector('#dk-llm-who') : null
        if (whSel) whSel.value = String(c.who || 'simple')
        var onEl = panel ? panel.querySelector('#dk-llm-on') : null
        var mdEl = panel ? panel.querySelector('#dk-llm-model') : null
        var stEl = panel ? panel.querySelector('#dk-llm-state') : null
        if (onEl) onEl.checked = c.enabled !== false
        if (mdEl) {
          // 2026-11-29：下拉改成「注册表里真能生效的全部模型」（/models/choices），
          //   原来只列 ollama /api/tags（服务没起就只剩 8b / 0.5b），strata 35B 永远不出现。
          var ch = state.llmChoices
          var opts = (ch && ch.ok && ch.llm && ch.llm.options) ? ch.llm.options : null
          if (opts && opts.length) {
            var curId = (ch.llm && ch.llm.current) || ''
            if (!curId && c.model) {
              var hit0 = null
              opts.forEach(function (o) { if (!hit0 && o.ready && o.apply && o.apply.model === String(c.model)) hit0 = o })
              curId = hit0 ? hit0.id : String(c.model)
            }
            // 2026-12-01：默认只渲染 ready 的条目；不可用的收进「显示不可用（N）」开关，
            //   避免历史注册表里的存量模型（本机根本没下载）把选择器灌满噪声。
            var nOff = opts.filter(function (o) { return !o.ready }).length
            var showAll = !!state.llmShowAll
            var shown = showAll ? opts.slice() : opts.filter(function (o) { return o.ready })
            var groups = [], byG = {}
            var curOpt = null
            opts.forEach(function (o) { if (!curOpt && o.id === curId) curOpt = o })
            if (!showAll && curId && !shown.some(function (o) { return o.id === curId })) {
              if (curOpt) shown.unshift(curOpt)   // 当前选中的那条必须留着，否则下拉会显示成"未选"
            }
            shown.forEach(function (o) {
              var g = o.group || '其他'
              if (!byG[g]) { byG[g] = []; groups.push(g) }
              byG[g].push(o)
            })
            // 2026-12-02 主人反馈「下拉里一直顶着一条 (未选 · 当前 …)，看着像没选上」：
            //   只有**真正没匹配到**时才给兜底项，匹配到就不渲染那条空 option。
            var headOpt = ''
            if (!curId || !curOpt) {
              var rawName = String((ch.llm.currentRaw && ch.llm.currentRaw.model) || c.model || '默认')
              headOpt = '<option value="">(当前：' + esc(rawName) + (curId ? ' · 不在可选列表' : ' · 未指定，按默认走') + ')</option>'
            }
            mdEl.innerHTML = headOpt
              + groups.map(function (g) {
                return '<optgroup label="' + esc(g + '（' + byG[g].filter(function (o) { return o.ready }).length + ' 可选）') + '">'
                  + byG[g].map(function (o) {
                    var suffix = o.ready ? ((o.sizeGb ? ' · ' + o.sizeGb + 'GB' : '') + (o.quant ? ' · ' + o.quant : '')) : ' · 不可选'
                    return '<option value="' + esc(o.id) + '"' + (o.id === curId ? ' selected' : '') + (o.ready ? '' : ' disabled')
                      + ' title="' + esc(o.note || '') + '">' + esc(o.label + suffix) + '</option>'
                  }).join('') + '</optgroup>'
              }).join('')
            var offEl = panel ? panel.querySelector('#dk-llm-offcount') : null
            if (offEl) offEl.textContent = nOff ? ('显示不可用（' + nOff + '）') : '显示不可用'
            var swEl = panel ? panel.querySelector('#dk-llm-showall') : null
            if (swEl) swEl.checked = showAll
            if (curOpt && curOpt.note) mdEl.setAttribute('title', curOpt.note)
            // ★ 把「到底是哪个后端在回」直接写在选择框下面：本地有 Strata 网关 / Ollama / 内置三种，
            //   光看模型名分不出来（同一个 qwen3.6 名字可能来自网关也可能来自 ollama）。
            //   用独立小字行，不动 #dk-llm-state（那是保存/联通状态提示）。
            var hintEl = panel ? panel.querySelector('#dk-llm-backend') : null
            if (!hintEl && mdEl && mdEl.parentNode) {
              hintEl = document.createElement('div')
              hintEl.id = 'dk-llm-backend'
              hintEl.style.cssText = 'font-size:11px;color:#868e96;margin-top:2px'
              mdEl.parentNode.insertBefore(hintEl, mdEl.nextSibling)
            }
            if (hintEl) {
              hintEl.textContent = curOpt
                ? ('当前生效：' + (curOpt.group || '未知后端') + ' · ' + String((curOpt.apply && curOpt.apply.model) || curOpt.label || '') + (curOpt.ready ? '' : '（该条当前不可用，会回落）'))
                : ('当前生效：' + String((ch.llm.currentRaw && ch.llm.currentRaw.model) || c.model || '默认') + '（不在可选列表，按原值走）')
            }
          } else {
            // 2026-11-30：/models/choices 还没回来（或 host 没重启）时，也别只给一个当前值。
            //   注册表里的语言模型全部列出来，后面标 backend，选中后由 /models/pick 解析。
            var cur = String(c.model || 'qwen2.5:0.5b')
            var regMap = {}
            ;(c.regLlms || []).forEach(function (m) { if (m && m.id) regMap[String(m.id)] = String(m.backend || '') })
            state.regLlms = c.regLlms || []
            var list = []
            ;(c.models || []).forEach(function (id) { if (id && list.indexOf(id) < 0) list.push(id) })
            Object.keys(regMap).forEach(function (id) { if (list.indexOf(id) < 0) list.push(id) })
            if (cur && list.indexOf(cur) < 0) list.unshift(cur)
            mdEl.innerHTML = list.map(function (id) {
              var bk = regMap[id] ? ' · ' + regMap[id] : ''
              return '<option value="' + esc(id) + '"' + (id === cur ? ' selected' : '') + '>' + esc(id + bk) + '</option>'
            }).join('')
            if (!list.length || (list.length === 1 && list[0] === cur)) {
              mdEl.setAttribute('title', '只读到 1 个模型：模型注册表没读到（检查 config/models.registry.json）或 ollama 没在这个端口')
            }
          }
        }
        if (stEl) {
          var s = c.loaded ? (c.serverUp ? ('● 服务在线 · ' + ((c.models || []).length) + ' 个模型') : '○ 服务离线（本地不接管, 全部走云端）') : '（读取中…）'
          stEl.textContent = s
          stEl.style.color = c.serverUp ? '#2f9e44' : '#e8590c'
        }
      }

      function extVoiceOptions() { return [{id:'xiaolan_vox', label:'小蓝 · 群聊默认'}] }
      function extFillVoice() {
        var v = state.extVoice || {}
        var onEl = panel ? panel.querySelector('#dk-vc-on') : null
        var prEl = panel ? panel.querySelector('#dk-vc-prob') : null
        var vcEl = panel ? panel.querySelector('#dk-vc-voice') : null
        var stEl = panel ? panel.querySelector('#dk-vc-state') : null
        if (onEl) onEl.checked = v.mode !== 'off'
        if (prEl) prEl.value = (v.prob === 0 || v.prob) ? v.prob : 0.35
        if (stEl) {
          var up = !!(v.localTts && v.localTts.up)
          stEl.textContent = up ? '● 小蓝 · VoxCPM2 适配器在线' : '○ 小蓝语音不可用时保留文字'
          stEl.style.color = up ? '#2f9e44' : '#e8590c'
        }
        if (vcEl) {
          var list = extVoiceOptions(v)
          var cur = 'xiaolan_vox'
          vcEl.innerHTML = list.map(function (x) { return '<option value="' + esc(x.id) + '"' + (x.id === cur ? ' selected' : '') + '>' + esc(x.label || x.id) + '</option>' }).join('')
        }
      }

      function loadLlmChoices() {
        if (state.llmChoicesBusy) return
        state.llmChoicesBusy = true
        api('models/choices', '', 20000).then(function (j) {
          state.llmChoicesBusy = false
          state.llmChoices = (j && j.ok) ? j : null
          if (state.tab === 'llm' && open) { try { extFillLocal() } catch (e) {} }
        }).catch(function () { state.llmChoicesBusy = false })
      }

      function loadExtCfg() {
        try { loadLlmChoices() } catch (eC) {}
        api('ext-config', 'which=local').then(function (d) {
          var c = (state.extLocal || {})
          if (d && d.ok) {
            c = { loaded: true, enabled: (d.config || {}).enabled !== false, model: (d.config || {}).model || 'qwen2.5:0.5b', who: (d.config || {}).whoAnswers || 'simple', serverUp: !!(d.ollama && d.ollama.up), models: (d.ollama && d.ollama.models) || [], regLlms: (d.registry && d.registry.llms) || [] }
          } else { c.loaded = true; c.serverUp = false }
          state.extLocal = c
          extFillLocal()
          loadAnswerLog()
        })
        api('ext-config', 'which=voice').then(function (d) {
          var v = (state.extVoice || {})
          if (d && d.ok) {
            var c = d.config || {}
            v = {
              loaded: true,
              mode: c.mode || 'sometimes',
              prob: c.prob,
              provider: c.provider || 'edge',
              model: c.model || '',
              endpoint: c.endpoint || '',
              voice: 'xiaolan_vox',
              voices: d.voices || [],
              localVoices: (d.localTts && (d.localTts.labeled || d.localTts.voices)) || [],
              localTts: d.localTts || { up: false },
            }
          } else { v.loaded = true }
          state.extVoice = v
          extFillVoice()
        })
      }

      function saveExtLocal() {
        var h = panel ? panel.querySelector('#dk-llm-hint2') : null
        var onEl = panel ? panel.querySelector('#dk-llm-on') : null
        var mdEl = panel ? panel.querySelector('#dk-llm-model') : null
        var whEl = panel ? panel.querySelector('#dk-llm-who') : null
        var patch = { enabled: !!(onEl && onEl.checked), whoAnswers: whEl ? whEl.value : 'simple' }
        var picked = mdEl ? String(mdEl.value || '') : ''
        var ch = state.llmChoices
        var opt = null
        if (picked && ch && ch.ok && ch.llm && ch.llm.options) {
          ch.llm.options.forEach(function (o) { if (!opt && o.id === picked) opt = o })
        }
        if (opt && opt.apply) {
          // 选了具体模型 ⇒ 连同 provider / baseUrl 一起写（strata 经网关 8090，ollama 直连 11434）
          patch.model = opt.apply.model
          patch.provider = opt.apply.provider
          patch.baseUrl = opt.apply.baseUrl
        } else if (picked) {
          patch.model = picked
        }
        if (h) h.textContent = '保存中…'
        // 2026-11-29：选了注册表里的模型就走 /models/pick —— 由 host 决定 provider/baseUrl，
        //   并且**顺带写上网关 key**（key 不出现在浏览器里，避免把凭证塞进前端响应）。
        // 2026-11-30：即使 /models/choices 没回来，只要值是注册表里的 id 也走 pick（host 会自己解析后端）。
        var isRegModel = picked && (state.regLlms || []).some(function (m) { return m && m.id === picked })
        var applyModel = (opt && opt.id)
          ? apiPost('models/pick', { ns: state.ns || undefined, kind: 'llm', id: opt.id }).then(function (r) {
            if (!r || !r.ok) throw new Error((r && r.error) || '切换模型失败')
          })
          : (isRegModel
            ? apiPost('models/pick', { ns: state.ns || undefined, kind: 'llm', id: picked }).then(function (r) {
              if (!r || !r.ok) throw new Error((r && r.error) || '切换模型失败')
            })
            : Promise.resolve())
        applyModel.catch(function (e) {
          if (h) h.textContent = '模型切换失败: ' + ((e && e.message) || e)
        }).then(function () {
          var keep = { enabled: patch.enabled, whoAnswers: patch.whoAnswers }
          if (!opt && picked && !isRegModel) keep.model = picked   // 只有"手填的裸模型名"才直接写 model
          return apiPost('ext-config', { ns: state.ns || undefined, which: 'local', patch: keep })
        }).then(function (d) {
          if (d && d.ok) {
            var c = state.extLocal || {}
            c.enabled = (d.config || {}).enabled !== false
            c.model = (d.config || {}).model || 'qwen2.5:0.5b'
            c.who = (d.config || {}).whoAnswers || 'simple'
            c.serverUp = !!(d.ollama && d.ollama.up)
            c.models = (d.ollama && d.ollama.models) || c.models || []
            c.loaded = true
            state.extLocal = c
            extFillLocal()
            if (h) h.textContent = '已保存 ✓ 下一条消息生效'
          } else if (h) h.textContent = '保存失败: ' + ((d && d.error) || '未知响应')
        })
      }

      function saveExtVoice() {
        var h = panel ? panel.querySelector('#dk-vc-hint2') : null
        var onEl = panel ? panel.querySelector('#dk-vc-on') : null
        var prEl = panel ? panel.querySelector('#dk-vc-prob') : null
        var vcEl = panel ? panel.querySelector('#dk-vc-voice') : null
        // 2026-11-29：后端不再单独选（那正是"冗余"的来源）。引擎由上面那排小卡片决定，
        //   统一走 /tts-engines（它一次写 provider + model + voice + mode + prob，不会互相打回）。
        var eng = (state.ttsEngines && state.ttsEngines.current && state.ttsEngines.current.engine) || 'voxcpm'
        if (h) h.textContent = '保存中…'
        var payload = {
          engine: eng,
          voice: vcEl ? vcEl.value : '',
          mode: (onEl && onEl.checked) ? 'sometimes' : 'off',
          prob: prEl ? (parseFloat(prEl.value) || 0) : 0.35,
        }
        apiPost('tts-engines', payload).then(function (d) {
          if (d && d.ok) {
            if (h) h.textContent = '已保存 ✓ 下一条回复生效（' + eng + (payload.voice ? ' / ' + payload.voice : '') + '）'
            loadExtCfg()
            loadTtsEngines()
          } else if (h) h.textContent = '保存失败: ' + ((d && d.error) || '未知响应')
        })
      }


      // [[qqbot-mod] panel-v3] ② 语音引擎：一排小卡片（名字 + 状态点），选中的高亮。
      //   2026-11-29 主人要求「不要那一堆说明文字，跟选模型一样用小卡片」——
      //   速度/适用场景收进 title，界面上只留"能不能用 + 点了就切"。
      function ttsEngineRows(d) {
        var cur = (d && d.current) || {}
        var eng = (d && d.engines) || []
        return '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">'
          + eng.map(function (e) {
            var on = String(cur.engine || '') === e.id
            var dot = e.id === 'edge' ? '#868e96' : (e.up ? '#2f9e44' : '#e8590c')
            var tip = [e.label, e.id === 'edge' ? '在线接口' : (e.up ? '在线' : '没起'), e.speed, e.use].filter(Boolean).join(' · ')
            return '<button class="dk-btn" data-engine="' + esc(e.id) + '" title="' + esc(tip) + '"'
              + ' style="display:inline-flex;align-items:center;gap:5px;padding:2px 10px;border-radius:999px;font-size:12px;'
              + 'border:1px solid ' + (on ? '#4d6bfe' : '#dee2e6') + ';background:' + (on ? '#edf2ff' : '#fff') + ';'
              + 'color:' + (on ? '#3b5bdb' : '#495057') + ';font-weight:' + (on ? '600' : '400') + '">'
              + '<span style="width:6px;height:6px;border-radius:50%;background:' + dot + ';flex:none"></span>'
              + esc(e.label) + (e.port ? '<span style="color:#adb5bd;font-size:10px">:' + e.port + '</span>' : '')
              + '</button>'
          }).join('')
          + '</div>'
      }
      async function loadTtsEngines() {
        var box = panel ? panel.querySelector('#dk-tts-engines') : null
        if (!box) return
        try {
          var d = await api('tts-engines', '')
          if (!d || !d.ok) { box.textContent = '语音引擎读取失败：' + ((d && d.error) || '?'); return }
          state.ttsEngines = d
          box.innerHTML = ttsEngineRows(d)
            + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px">'
            + '<label style="display:inline-flex;gap:4px;align-items:center;font-size:11px;cursor:pointer;user-select:none" title="Windows 会把显存装不下的权重溢到共享显存（内存），不会 OOM——慢但能出声。">'
            + '<input type="checkbox" id="dk-tts-vramsoft"' + (d.vramSoft ? ' checked' : '') + '> 显存不够也强启</label>'
            + '<button class="dk-btn" id="dk-tts-probe" style="font-size:11px;padding:1px 8px">🔄 重新探测</button>'
            + '<span class="dk-msg" id="dk-tts-hint" style="font-size:11px"></span></div>'
          var vs = box.querySelector('#dk-tts-vramsoft')
          if (vs) vs.onchange = async function () {
            var hint = box.querySelector('#dk-tts-hint')
            if (hint) { hint.style.color = '#2f9e44'; hint.textContent = '保存中…' }
            try {
              var r = await apiPost('tts-engines', { vramSoft: !!vs.checked })
              if (hint) {
                hint.style.color = (r && r.ok) ? '#2f9e44' : '#e03131'
                hint.textContent = (r && r.ok) ? ((r.note || (vs.checked ? '已开启' : '已关闭'))) : ('失败：' + ((r && r.error) || '?'))
              }
            } catch (e) { if (hint) { hint.style.color = '#e03131'; hint.textContent = '失败：' + ((e && e.message) || e) } }
          }
          Array.prototype.forEach.call(box.querySelectorAll('[data-engine]'), function (btn) {
            btn.onclick = async function () {
              var id = btn.getAttribute('data-engine')
              var hint = box.querySelector('#dk-tts-hint')
              if (hint) { hint.style.color = '#868e96'; hint.textContent = '切换中…' }
              try {
                var r = await apiPost('tts-engines', { engine: id })
                if (hint) {
                  hint.style.color = (r && r.ok) ? '#2f9e44' : '#e03131'
                  hint.textContent = (r && r.ok) ? ('已切到 ' + id + ' · 下一条生效') : ('失败：' + ((r && r.error) || '?'))
                }
                if (r && r.ok) { await loadExtCfg(); await loadTtsEngines() }
              } catch (e) { if (hint) { hint.style.color = '#e03131'; hint.textContent = '失败：' + ((e && e.message) || e) } }
            }
          })
          var pb = box.querySelector('#dk-tts-probe')
          if (pb) pb.onclick = function () { loadTtsEngines() }
        } catch (e) { box.textContent = '语音引擎读取失败：' + ((e && e.message) || e) }
      }

      // [qqbot-mod] contact-move（主人 2026-10-27）
      //   「💠 联系方式」= 她和这个世界的联系：QQ 侧认了谁、B 站侧学过什么、以及她的学习心得。
      //   数据来自 GET /api/qqbot-settings/contact（host 侧读 group-tiers.json / groups.json /
      //   bili-ops records / memory.db 的 insight+growth）。
      function contactHtml() {
        var c = state.contact || {}
        var q = c.qq || {}
        var h = '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6">这里是她对外留下的痕迹：B 站侧的出片 / 发布 / 评论记录，以及她自己攒下的学习心得。群和人的联络清单已经挪到聊天页的「⭐ 特别关心」。</div>'

        // ── QQ ──

        // ── B 站 ──
        var bl = c.bili || []
        h += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:12px 0 2px;gap:8px;align-items:center">'
          + '<span>📺 B 站学习记录</span>'
          + '<button class="dk-btn" id="dk-contact-reload" style="font-size:11px;padding:1px 8px">🔄 刷新</button>'
          + '<span class="dk-msg" style="font-size:10px;color:#999">' + (c.contactErr ? esc(c.contactErr) : '本机台账，不联网') + '</span></div>'
        h += '<div style="font-size:11px;line-height:1.6">' + (bl.length ? bl.slice(0, 20).map(function (r) {
          var icon = r.type === 'publish' ? '🚀' : r.type === 'render' ? '🎬' : r.type === 'plan' ? '📝'
            : r.type === 'comment' ? '💬' : r.type === 'comment-shadowed' ? '💬' : r.type === 'comment-failed' ? '💬' : r.type === 'dynamic' ? '📰' : '·'
          var bad = (r.type === 'comment-shadowed' || r.type === 'comment-failed' || r.ok === false)
          var t = new Date(Number(r.at) || 0)
          var ds = isNaN(t.getTime()) ? '' : (t.getMonth() + 1) + '/' + t.getDate() + ' ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0')
          return '<div style="display:flex;gap:6px;align-items:flex-start;border-bottom:1px dashed #f0ecff;padding:2px 0">'
            + '<span style="color:#aaa;font-size:10px;flex:none;width:76px">' + ds + '</span>'
            + '<span style="flex:1">' + icon + ' ' + esc(String(r.text || r.type || '').slice(0, 46))
            + (r.url ? ' <a href="' + esc(r.url) + '" target="_blank" style="color:#1971c2">↗</a>' : '')
            + (bad ? ' <span style="color:#c92a2a;font-size:10px">' + (r.type === 'comment-shadowed' ? '未公开' : '失败') + '</span>' : '') /* [qqbot-mod] contact-comment */
            + '</span></div>'
        }).join('') : '<div style="color:#999">还没有 B 站记录 —— 让她建个片单或发条动态，这里就会长出来</div>') + '</div>'

        // ── 学习心得 ──
        var ins = c.insights || []
        var srcName = { family: '👨‍👩‍👧 家人', bili: '📺 B站', chat: '💬 聊天', self: '🌿 自省' }
        h += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:12px 0 2px;gap:8px;align-items:center;flex-wrap:wrap">'
          + '<span>📖 学习心得（从记忆页挪过来）</span>'
          + '<button class="dk-btn" id="dk-insight-reflect" style="padding:0 8px;height:20px;font-size:10px">🌿 自我反思</button>'
          + '<span class="dk-msg" style="font-size:10px;color:#999">每天自动一次 · 人可审查</span></div>'
        h += ins.length ? ins.slice(0, 15).map(function (m) {
          var src = srcName[m.source] || ('💬 ' + esc(String(m.source || 'chat')))
          var kindIcon = m.kind === 'growth' ? '🌿' : '📖'
          var when = ''
          try { var t = new Date(Number(m.ts) || 0); when = isNaN(t.getTime()) ? '' : ((t.getMonth() + 1) + '/' + t.getDate()) } catch (e) {}
          return '<div style="font-size:11px;line-height:1.6;border-bottom:1px dashed #f0ecff;padding:3px 0;display:flex;gap:6px;align-items:flex-start">'
            + '<span style="flex:1">' + kindIcon + ' <span style="color:#888">' + src + '</span> ' + esc(m.text)
            + ' <span style="color:#aaa;font-size:10px">' + when + '</span></span>'
            + '<span style="flex:none;display:flex;gap:6px">'
            + '<a data-insight-to-bedrock="' + esc(m.id) + '" data-text="' + esc(m.text) + '" style="color:#e8590c;cursor:pointer" title="人工确认后刻为信条">🪨刻</a>'
            + '<a data-insight-del="' + esc(m.id) + '" style="color:#c92a2a;cursor:pointer" title="删除这条心得">×</a></span></div>'
        }).join('') : '<div style="font-size:11px;color:#999">还没有心得 —— 也可以点「自我反思」让她先写一篇</div>'
        return h
      }

      function loadContact() {
        api('contact', { ns: state.ns || undefined }).then(function (d) {
          state.contact = (d && d.ok) ? d : (state.contact || {})
          state.contact.contactErr = (d && d.ok) ? '' : ((d && (d.error || d.reason)) || '联系方式读取失败')
          if (state.tab === 'roster' || state.tab === 'out') paintBody()
        }).catch(function (e) {
          state.contact = state.contact || {}
          state.contact.contactErr = '联系方式读取失败: ' + (e && e.message ? e.message : '?')
          if (state.tab === 'roster' || state.tab === 'out') paintBody()
        })
      }

      function bindContact() {
        var rb = panel.querySelector('#dk-contact-reload')
        if (rb) rb.onclick = function () { loadContact() }
        var rf = panel.querySelector('#dk-insight-reflect')
        if (rf) rf.onclick = function () {
          rf.disabled = true; rf.textContent = '反思中…'
          memPost({ action: 'self-reflect' }).then(function (r) {
            rf.disabled = false; rf.textContent = '🌿 自我反思'
            if (!r || !r.ok) { state.contact = state.contact || {}; state.contact.contactErr = '反思失败: ' + ((r && (r.reason || r.error)) || '?'); paintBody(); return }
            loadContact()
          }).catch(function () { rf.disabled = false; rf.textContent = '🌿 自我反思' })
        }
        Array.prototype.forEach.call(panel.querySelectorAll('[data-insight-del]'), function (a) {
          a.onclick = function () {
            if (!confirm('删除这条学习心得？')) return
            memPost({ action: 'insight-del', id: a.getAttribute('data-insight-del'), scope: '__global__' }).then(function (r) {
              if (!r || !r.ok) return
              loadContact()
            })
          }
        })
        Array.prototype.forEach.call(panel.querySelectorAll('[data-insight-to-bedrock]'), function (a) {
          a.onclick = function () {
            var txt = a.getAttribute('data-text') || ''
            if (!confirm('把这条心得刻为信条？\n「' + txt + '」\n\n刻入后进入她底层（LLM 不可改），确定是你要的吗？')) return
            memPost({ action: 'bedrock-add', text: txt, confirm: 'human' }).then(function (r) {
              if (!r || !r.ok) return
              loadContact()
            })
          }
        })
      }

      // 🎧 音色试听：群聊默认音色，点一下真合成并播放（不是占位图）
      function auditionHtml() {
        var vs = (state.voices && state.voices.curated) || []
        var cur = (state.extVoice && state.extVoice.voice) || ''
        var eng = (state.extVoice && state.extVoice.model) || ''
        var h = '<div class="dk-row" style="font-weight:700;font-size:13px;margin:12px 0 2px;gap:8px;align-items:center">'
          + '<span>🎧 音色试听（群聊默认）</span>'
          + '<button class="dk-btn" id="dk-voice-audition-refresh" style="font-size:11px;padding:1px 8px">🔄 重新读</button>'
          + '<span class="dk-msg" style="font-size:10px;color:#999">当前：' + esc(eng || '未设引擎') + ' / ' + esc(cur || '未设音色')
          + ' · <span id="dk-voice-audition-hint"></span></span></div>'
        if (!vs.length) {
          h += '<div class="dk-msg" style="font-size:11px;color:#999">读不到音色清单（看下面引擎表的报错，或点「重新读」）</div>'
        } else {
          h += vs.map(function (v) {
            var on = cur && cur === v.voice
            return '<div class="dk-vrow" data-voice="' + esc(v.voice) + '" style="display:flex;gap:8px;align-items:center;border-bottom:1px dashed #f0ecff;padding:4px 0;flex-wrap:wrap">'
              + '<span style="flex:1;font-size:12px">' + (on ? '✅ ' : '') + '<b>' + esc(v.label || v.voice) + '</b>'
              + '<span style="color:#999;font-size:10px"> · ' + esc(v.voice) + (v.hint ? ' · ' + esc(v.hint) : '') + '</span></span>'
              + '<button class="dk-btn" data-audition="' + esc(v.voice) + '" style="font-size:11px;padding:2px 8px">▶️ 试听</button>'
              + '<button class="dk-btn ok" data-usevoice="' + esc(v.voice) + '" style="font-size:11px;padding:2px 8px">用这个</button>'
              + '</div>'
          }).join('')
          h += '<audio id="dk-voice-audio" controls preload="none" style="width:100%;margin-top:6px;display:none"></audio>'
        }
        h += '<div class="dk-msg" style="font-size:10px;color:#999;line-height:1.6">试听走的是同一个本地适配层（9881）—— 会按你选的音色真合成一句，首次没起服务可能要等几十秒。</div>'
        return h
      }

      function loadVoices() {
        if (state.voicesBusy) return
        state.voicesBusy = true
        api('tts-voices', { ns: state.ns || undefined }).then(function (d) {
          state.voicesBusy = false
          state.voices = (d && d.ok) ? d : (state.voices || {})
          if (state.tab === 'llm' && !state.voicesSeen) { state.voicesSeen = true; try { paintBody() } catch (eV) {} }
        }).catch(function () { state.voicesBusy = false })
      }

      function bindAudition() {
        var rb = panel.querySelector('#dk-voice-audition-refresh')
        if (rb) rb.onclick = function () { state.voices = null; loadVoices() }
        var audio = panel.querySelector('#dk-voice-audio')
        if (!audio) {
          // 音色库那块没渲染时（没有候选音色），这里补一个播放器，保证试听键永远能用
          audio = document.createElement('audio')
          audio.id = 'dk-voice-audio'
          audio.controls = true
          audio.style.display = 'none'
          audio.style.width = '100%'
          var host = panel.querySelector('#dk-tts-engines')
          if (host && host.parentNode) host.parentNode.insertBefore(audio, host.nextSibling)
        }
        var hint = panel.querySelector('#dk-voice-audition-hint')
        // 统一的试听逻辑：先直取预录样本（秒播），404/超时才真合成。
        function playVoice(v, btn, oldText) {
          if (btn) btn.disabled = true
          if (hint) hint.textContent = '（' + v + '：先找预录样本…）'
          var direct = '/api/qqbot-settings/tts-preview-file?voice=' + encodeURIComponent(v) + (state.ns ? '&ns=' + encodeURIComponent(state.ns) : '') + '&t=' + Date.now()
          var finish = function (src, note) {
            if (btn) { btn.disabled = false; if (oldText != null) btn.textContent = oldText }
            if (hint) hint.textContent = note
            if (audio) {
              audio.style.display = 'block'
              audio.src = src
              try { var pp = audio.play(); if (pp && pp.catch) pp.catch(function () { /* 自动播放被挡就手动点播放器 */ }) } catch (eP) { }
            }
          }
          var probe = new Audio()
          var to = setTimeout(function () { fallbackSynth() }, 4000)
          probe.oncanplaythrough = function () { clearTimeout(to); finish(direct, '（⚡ 预录样本 · 秒播）') }
          probe.onerror = function () { clearTimeout(to); fallbackSynth() }
          probe.src = direct
          function fallbackSynth() {
            if (btn) btn.disabled = true
            if (hint) hint.textContent = '（' + v + ' 没有预录样本，真合成中…首次起服务要等）'
            apiPost('tts-preview', { ns: state.ns || undefined, voice: v }).then(function (d) {
              if (!d || !d.ok) {
                if (btn) { btn.disabled = false; if (oldText != null) btn.textContent = oldText }
                if (hint) hint.textContent = '合成失败：' + ((d && (d.error || d.reason)) || '?')
                return
              }
              finish(d.url, (d.cached ? '（⚡ 预录样本 · 秒播）' : ('（' + v + ' ' + Math.round((d.ms || 0) / 100) / 10 + 's · 已存为预录样本，下次秒播）')))
            }).catch(function (e2) {
              if (btn) { btn.disabled = false; if (oldText != null) btn.textContent = oldText }
              if (hint) hint.textContent = '合成失败：' + (e2 && e2.message ? e2.message : '?')
            })
          }
        }
        // ① 语音行上的「▶ 试听」：听当前选中的音色
        var one = panel.querySelector('#dk-vc-audition')
        if (one) one.onclick = function () {
          var sel = panel.querySelector('#dk-vc-voice')
          var v = sel && sel.value
          if (!v) { if (hint) hint.textContent = '先选个音色'; return }
          playVoice(v, one, null)
        }
        // ② 音色库里的每个「▶️ 试听」
        Array.prototype.forEach.call(panel.querySelectorAll('[data-audition]'), function (btn) {
          btn.onclick = function () { playVoice(btn.getAttribute('data-audition'), btn, btn.textContent) }
        })
        Array.prototype.forEach.call(panel.querySelectorAll('[data-usevoice]'), function (btn) {
          btn.onclick = function () {
            var v = btn.getAttribute('data-usevoice')
            apiPost('ext-config', { ns: state.ns || undefined, which: 'voice', patch: { provider: 'http', voice: v, model: 'voxcpm' } }).then(function (d) {
              if (d && d.ok) {
                state.extVoice = Object.assign({}, state.extVoice || {}, { provider: 'http', voice: v, model: 'voxcpm', loaded: true })
                state.msg = '已切到音色「' + v + '」（下一条回复生效）'
              } else {
                state.msg = '切换失败：' + ((d && (d.error || d.reason)) || '?')
              }
              paintBody()
            })
          }
        })
      }


      function bindExtCard() {
        if (!panel) return
        var lBtn = panel.querySelector('#dk-llm-save')
        if (lBtn) lBtn.onclick = function () { saveExtLocal() }
        // 显示/隐藏「不可用」模型：只改渲染，不写配置
        var swAll = panel.querySelector('#dk-llm-showall')
        if (swAll) swAll.onchange = function () { state.llmShowAll = !!swAll.checked; extFillLocal() }
        var vBtn = panel.querySelector('#dk-vc-save')
        if (vBtn) vBtn.onclick = function () { saveExtVoice() }
        // 2026-11-29：后端下拉已去掉（引擎由上面的小卡片决定），这里不再有 provider onchange
        var rBtn = panel.querySelector('#dk-llm-reflog')
        if (rBtn) rBtn.onclick = function () { loadAnswerLog() }
        if (panel.querySelector('#dk-llm-model') || panel.querySelector('#dk-vc-voice')) loadExtCfg()
        // [qqbot-mod] 2026-10-28: 判定记录挪到「⚙ 会话设置」页后，这条拉取独立于本地页存在
        if (panel.querySelector('#dk-llm-recent')) loadAnswerLog()
        loadTtsEngines()
      }


      // [qqbot-mod] tool-errors-view：读工具报错（只渲染文本，不走 innerHTML）
  function loadToolErrors() {
    var box = panel ? panel.querySelector('#dk-tool-recent') : null
    if (!box) return
    api('tool-errors', 'limit=10').then(function (d) {
      var rows = (d && d.rows) || []
      while (box.firstChild) box.removeChild(box.firstChild)
      if (!rows.length) { box.textContent = '这条目标还没有工具报错 ✓'; return }
      rows.forEach(function (r) {
        var line = document.createElement('div')
        line.style.padding = '2px 0'
        var t = document.createElement('span')
        t.style.color = '#868e96'
        t.textContent = chatTime(r.ts) + ' '
        var n = document.createElement('b')
        n.style.color = '#c92a2a'
        n.textContent = String(r.tool || '') + ' · ' + String(r.name || '') + ':' + String(r.code || '')
        line.appendChild(t)
        line.appendChild(n)
        if (r.message) {
          var m = document.createElement('span')
          m.style.color = '#868e96'
          m.textContent = ' ' + String(r.message).slice(0, 60)
          line.appendChild(m)
        }
        box.appendChild(line)
      })
    }).catch(function (e) {
      if (box) box.textContent = '读取失败：' + e
    })
  }
  function bindToolErrCard() {
    var card = panel ? panel.querySelector('#dk-tool-card') : null
    if (card) card.style.cssText = 'margin:6px 0;padding:8px 10px;background:#fff4f4;border:1px solid #ffc9c9;border-radius:8px;font-size:12px'
    var b = panel ? panel.querySelector('#dk-tool-reflog') : null
    if (b) {
      b.style.cssText = 'font-size:11px;padding:1px 8px;margin-left:6px'
      b.onclick = function () { loadToolErrors() }
    }
    var box = panel ? panel.querySelector('#dk-tool-recent') : null
    if (box) box.style.cssText = 'color:#555;line-height:1.6;max-height:140px;overflow:auto;margin-top:4px'
    loadToolErrors()
  }
      // ── 🐋 陪伴（2026-12-25）：统一陪伴入口（桌宠/潮汐/小游戏/手机打开） ──
      //   桌宠 / 潮汐（面试练习·面对面·直播预演·日常）/ 小游戏 放同一页；
      //   每个场景都能「本机打开」，顶部「📱 手机打开」生成限时链接（或手机 QQ 私聊 /陪伴）。
      function companionRemoteHtml() {
        var st = state.companionStatus
        var link = state.companionLink
        if (link && (Date.now() >= link.exp || (st && !st.enabled))) {
          state.companionLink = link = null
          state.companionMsg = '链接已过期或已关闭，请重新生成。'
        }
        var h = '<div class="dk-row" style="font-weight:700;font-size:13px;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 2px">'
          + '<span>📱 手机打开</span>'
          + (st ? '<span class="q-pill ' + (st.enabled ? (st.running ? 'ok' : '') : '') + '">' + (st.enabled === false ? '○ 已关闭' : (st.running ? (st.publicOrigin ? '● HTTPS 已配置' : '● 局域网') : '○ 未监听')) + '</span>' : '<span class="q-pill unk">读取中…</span>')
          + '<button class="dk-btn" id="dk-companion-refresh" style="font-size:11px;padding:1px 8px;margin-left:auto" title="重新读取远程打开状态">🔄 刷新</button>'
          + '</div>'
        if (st) {
          // 证据分开亮（v20）：入口已配置 / 近期授权访问 / 客户端自检 / 设备授权 / 实际采集与播放；
          // 没有证据不点亮，过期恢复未验证；配置了 HTTPS 不等于音视频可用。
          var remOnline = st.enabled !== false && st.running === true
          var nowMs = Date.now()
          var lastAt = Number(st.lastDeviceAt || 0)
          var remConn = lastAt > 0 && (nowMs - lastAt) < 10 * 60000
          var scAt = Number(st.lastSelfcheckAt || 0)
          var sc = st.lastSelfcheck || {}
          var scFresh = scAt > 0 && (nowMs - scAt) < 30 * 60000
          var triText = function (v) { return v === 'ok' ? '已授权' : v === 'fail' ? '未通过' : '未测' }
          var scText = scFresh
            ? ('客户端自检：' + (sc.secure === true ? '安全上下文满足' : sc.secure === false ? '非安全上下文' : '安全上下文未知')
              + ' · 麦克风' + triText(sc.mic) + ' · 摄像头' + triText(sc.cam) + '（' + Math.max(1, Math.round((nowMs - scAt) / 60000)) + ' 分钟前）')
            : '客户端自检：未验证或已过期'
          h += '<div style="display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 4px">'
            + '<span class="q-pill ' + (remOnline ? 'ok' : '') + '">' + (remOnline ? '● 本机服务在线' : '○ 本机服务离线') + '</span>'
            + '<span class="q-pill ' + (st.publicOrigin ? 'ok' : '') + '" title="跨网 HTTPS 入口配置状态（不等于音视频已验证）">' + (st.publicOrigin ? '● 入口：跨网 HTTPS 已配置' : '○ 入口：仅局域网 HTTP') + '</span>'
            + '<span class="q-pill ' + (remConn ? 'ok' : '') + '" title="最近 10 分钟内是否有带链接的授权访问">' + (remConn ? '● 近期有授权访问（' + Math.max(1, Math.round((nowMs - lastAt) / 60000)) + ' 分钟前）' : '○ 近期无授权访问证据') + '</span>'
            + '<span class="q-pill ' + (scFresh && sc.secure === true && sc.mic === 'ok' ? 'ok' : '') + '" title="手机打开发送 /selfcheck 并实际授权后的回传，30 分钟内有效">' + ((scFresh ? '● ' : '○ ') + scText) + '</span>'
            + '<span class="q-pill" title="需真机完成一次语音/摄像头通话才有证据">○ 实际采集与播放：未验证</span>'
            + '</div>'
        }
        if (state.companionErr) {
          h += '<div class="dk-msg" style="font-size:11px;color:#b8860b;line-height:1.6">' + esc(state.companionErr) + '</div>'
        }
        if (!st) {
          h += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6">正在读取远程打开状态…（宿主刚重启时点一下刷新）</div>'
          return h
        }
        if (st.enabled === false) {
          h += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6">手机打开现在是关着的。开启后，手机和这台电脑连同一个 Wi-Fi 就能用限时链接打开陪伴页面（链接默认 ' + esc(String(Math.round(Number(st.ttlMs || 0) / 60000))) + ' 分钟内有效，仅本人使用）。</div>'
          h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;margin:2px 0 0"><button class="dk-btn ok" id="dk-companion-enable" style="font-size:12px;padding:2px 10px">开启手机打开</button></div>'
          return h
        }
        var hostTxt = (st.lanHosts && st.lanHosts.length ? st.lanHosts.slice(0, 3).join(' / ') : '') || st.publicHost || '未检测到局域网地址'
        var mins = Math.round(Number(st.ttlMs || 0) / 60000)
        var modules = st.modules || {}
        var options = [['companion','陪伴首页'],['face','面对面'],['pet','桌宠'],['interview','面试练习'],['live','直播预演'],['daily','日常']]
        h += '<label style="display:flex;gap:8px;align-items:center;margin:8px 0">手机直达<select id="dk-mobile-scene" style="flex:1;min-width:0;border:1px solid #bdd2eb;padding:6px;border-radius:8px">'
          + options.map(function(x){
            var off = x[0]==='companion' ? false : x[0]==='pet' ? modules.pet===false : modules.interview===false || (x[0]==='live' && modules.live===false)
            return '<option value="'+x[0]+'"'+(x[0]===state.mobileScene?' selected':'')+(off?' disabled':'')+'>'+x[1]+(off?' · 模块已关':'')+'</option>'
          }).join('')+'</select></label>'
        h += '<details style="font-size:12px;margin:6px 0"><summary style="cursor:pointer">跨网络打开 · '+(st.publicOrigin ? esc(st.publicOrigin) : '设置 HTTPS 地址')+'</summary>'
          + '<p>只填你控制的专用 HTTPS 域名，须已反向代理到此陪伴服务。保存会撤销旧链接。留空使用同一 Wi-Fi。</p>'
          + '<input id="dk-mobile-origin" style="width:100%;box-sizing:border-box;padding:6px" placeholder="https://phone.example.com" value="'+esc(st.publicOrigin||'')+'"><button class="dk-btn" id="dk-mobile-save">保存地址</button></details>'
        if (!st.running) {
          h += '<div class="dk-msg" style="font-size:11px;color:#b8860b;line-height:1.6">远程服务还没监听：' + esc(st.error || '等待重试') + '（局域网地址 ' + esc(hostTxt) + '）</div>'
          h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;margin:2px 0 0">'
            + '<button class="dk-btn ok" id="dk-companion-link" style="font-size:12px;padding:2px 10px">📱 生成手机链接</button>'
            + '<button class="dk-btn" id="dk-companion-disable" style="font-size:11px;padding:1px 8px">关闭</button></div>'
          return h
        }
        h += '<div class="dk-msg" style="font-size:11px;line-height:1.6">局域网 <b>' + esc(hostTxt) + '</b> · 端口 ' + esc(String(st.port || '')) + ' · ' + esc(String(mins)) + ' 分钟内有效。持有链接即可访问，请勿转发。</div>'
        if (link && link.ok) {
          var expTxt = ''
          try { expTxt = new Date(link.exp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) } catch (eT) {}
          h += '<div class="dk-msg" style="font-size:11px;color:#555;line-height:1.6;margin:4px 0 2px;word-break:break-all;background:#f6f9ff;border:1px solid #dbe7ff;border-radius:8px;padding:6px 8px">'
            + '<div style="font-weight:600">' + esc(link.label || '陪伴首页') + ' · 有效至 ' + esc(expTxt) + '</div>'
            + (link.qr ? '<img alt="扫码打开所选陪伴场景" width="184" height="184" style="display:block;background:white;margin:6px auto;border-radius:10px;max-width:100%;height:auto" src="'+esc(link.qr)+'">' : esc(link.qrError || ''))
            + '<details><summary style="cursor:pointer">查看限时链接</summary><a href="' + esc(link.url) + '" target="_blank" rel="noreferrer" style="color:#3a7;word-break:break-all">' + esc(link.url) + '</a></details>'
            + '<div style="color:#888;margin-top:2px">手机 QQ 私聊里发 <b>/陪伴</b> 也能拿到链接（支持 /陪伴 面对面、/陪伴 面试）。</div></div>'
          h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;margin:2px 0 0">'
            + '<button class="dk-btn ok" id="dk-companion-copy" style="font-size:12px;padding:2px 10px">📋 复制链接</button>'
            + '<button class="dk-btn" id="dk-companion-link" style="font-size:12px;padding:2px 10px">🔄 重新生成</button>'
            + '<button class="dk-btn no" id="dk-companion-revoke" style="font-size:11px;padding:1px 8px">旧链接失效</button>'
            + '<button class="dk-btn" id="dk-companion-disable" style="font-size:11px;padding:1px 8px">关闭</button></div>'
        } else {
          h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;margin:2px 0 0">'
            + '<button class="dk-btn ok" id="dk-companion-link" style="font-size:12px;padding:2px 10px">📱 生成手机链接</button>'
            + '<button class="dk-btn" id="dk-companion-disable" style="font-size:11px;padding:1px 8px">关闭</button></div>'
            + '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6">也可以直接在手机 QQ 私聊里发 <b>/陪伴</b>（或 `/陪伴 面对面` / `/陪伴 面试` / `/陪伴 桌宠` / `/陪伴 直播` / `/陪伴 日常`）。</div>'
        }
        if (!link) h+='<button class="dk-btn no" id="dk-companion-revoke" style="margin-top:6px">撤销所有手机链接</button>'
        if (state.companionMsg) h += '<div role="status" class="dk-msg" id="dk-companion-msg" style="font-size:12px;line-height:1.6">' + esc(state.companionMsg) + '</div>'
        return h
      }
      function gamesPanelHtml() {
        var k = (state.games && state.games.kinds) || []
        var html = '<div style="border:1px solid #e7f3e7;border-radius:10px;padding:6px 8px;margin:4px 0;background:#fbfefb">'
        html += '<div class="dk-row" style="font-weight:700;font-size:13px;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 2px">'
          + '<span>🎮 小游戏</span>'
          + '<button class="dk-btn" id="dk-games-refresh" style="font-size:12px;padding:1px 10px">刷新</button>'
          + '<button class="dk-btn no" id="dk-games-clear" style="font-size:12px;padding:1px 10px">全部收摊</button>'
          + '</div>'
        html += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6">群里直接说「玩猜数字 / 玩成语接龙 / 玩21点 / 玩石头剪刀布 / 玩海龟汤 / 玩故事接龙 / 玩你问我答 / 真心话 / 掷骰子」就能开局；出招不用@她，规则本地裁决<b>零 token</b>；'
          + '海龟汤 / 故事接龙 / 你问我答 会临时叫醒本地小模型，收摊或 15 分钟没动静就放掉显存。</div>'
        html += '<div style="font-size:12px;color:#555;margin:4px 0 2px">会玩的游戏：'
          + (k.length ? k.map(function (x) { return esc(x.title || x.id) }).join(' · ') : '（读取中…）') + '</div>'
        html += '<div style="font-weight:600;font-size:12px;margin:6px 0 2px">进行中的对局</div>'
        html += '<div class="dk-list" id="dk-games-list" style="min-height:40px"><div class="dk-empty">加载中…</div></div>'
        html += '</div>'
        return html
      }
      function companionCardHtml() {
        var petOn = modOn('pet', true)
        var iv = modOn('interview', false)
        var gamesOn = modOn('games', false)
        var petHtml = petCompanionHtml()
        var h = '<div class="dk-row" style="font-weight:700;font-size:14px;gap:8px;align-items:center;flex-wrap:wrap;margin:2px 0 2px">'
          + '<span>🐋 陪伴</span>'
          + '<span class="q-pill ' + (iv ? 'ok' : '') + '">' + (iv ? '潮汐已开' : '面试官模式关') + '</span>'
          + '<span class="q-pill ' + (petOn ? 'ok' : '') + '">' + (petOn ? '桌宠已开' : '桌宠关') + '</span>'
          + '<span class="q-pill ' + (gamesOn ? 'ok' : '') + '">' + (gamesOn ? '小游戏已开' : '小游戏关') + '</span>'
          + '<button class="dk-btn" data-companion-goto="session" style="font-size:11px;padding:1px 8px;margin-left:auto" title="到「⚙ 会话与模块」页打开/关闭桌宠、小游戏、面试官模式">⚙ 模块开关</button>'
          + '</div>'
        h += '<div style="border-radius:14px;padding:14px;margin:8px 0;background:radial-gradient(ellipse at 95% 0%,#158ca4,transparent 65%),linear-gradient(115deg,#102642,#154771);color:white"><div style="font-size:11px;letter-spacing:2px;color:#a5efed">TIDE　/　潮汐</div><div style="font-size:18px;font-weight:700;margin:5px 0">今天想怎么聊？</div><div style="line-height:1.65;font-size:12px">电脑点场景，手机扫码或在 QQ 私聊发 <b>/陪伴 面对面</b></div></div>'
        var phoneBox = '<div id="dk-companion-remote-box" style="border:1px solid #e3ecf7;border-radius:10px;padding:6px 8px;margin:4px 0;background:#fbfdff">' + companionRemoteHtml() + '</div>'
        h += '<div style="border:1px solid #e6e0ff;border-radius:10px;padding:6px 8px;margin:4px 0;background:#fcfbff">'
        h += '<div class="dk-row" style="font-weight:700;font-size:13px;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 2px"><span>🌊 潮汐 · 面对面与练习</span>'
        if (!iv) h += '<button class="dk-btn" data-companion-goto="session" style="font-size:11px;padding:1px 8px;margin-left:auto">去开启面试官模式</button>'
        h += '</div>'
        if (iv) {
          h += '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px;margin:8px 0">'
            + '<button class="dk-btn" id="dk-tide-face" style="height:40px;background:#126477;color:white">💬 面对面</button>'
            + '<button class="dk-btn" id="dk-tide-daily" style="height:40px">🗂 日常</button>'
            + '<button class="dk-btn" id="dk-tide-interview" style="height:40px">🎓 面试练习</button>'
            + '<button class="dk-btn" id="dk-tide-live" style="height:40px" '+(modOn('live',false)?'>📺 直播预演':'disabled title="请先开启直播模块">直播已关闭')+'</button>'
            + '</div>'
          h += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6;margin:4px 0 0">面试练习 / 面对面 / 直播预演 / 日常共用潮汐入口；面对面不评分、不连直播；「日常」默认关闭，点开且身份绑定本人才读最近 5 条私聊，带入草稿前会确认，不自动发送；直播预演只预演不推流。</div>'
        } else {
          h += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6">面试官模式关着：面试练习 / 面对面 / 直播预演 / 日常 都不会开页。到设置页 → ⑬ 模块中心 → 工具 → 面试官模式 打开即可。</div>'
        }
        h += '</div>'
        h += phoneBox
        h += petHtml || '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6;margin:4px 0">🐋 桌宠模块关着：打开后这里出现形态 / 动作 / 皮肤与显示开关。<button class="dk-btn" data-companion-goto="session" style="font-size:11px;padding:1px 8px;margin-left:6px">去开启桌宠</button></div>'
        h += gamesOn ? gamesPanelHtml() : '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6;margin:4px 0">🎮 小游戏模块关着：群里说「玩猜数字」也不会开局。<button class="dk-btn" data-companion-goto="session" style="font-size:11px;padding:1px 8px;margin-left:6px">去开启小游戏</button></div>'
        return h
      }
      function gamesCardHtml() { return companionCardHtml() }
      function gamesListRender(sessions) {
        var el = panel && panel.querySelector('#dk-games-list')
        if (!el) return
        if (!sessions || !sessions.length) {
          el.innerHTML = '<div class="dk-empty">现在没有任何进行中的对局</div>'
          return
        }
        el.innerHTML = sessions.map(function (s) {
          return '<div class="dk-item"><div style="flex:1;min-width:0">'
            + '<div style="font-size:12px;font-weight:600">' + esc(s.kindTitle || s.kind) + '（' + esc(s.id) + '） · ' + esc(s.key) + '</div>'
            + '<div style="font-size:11px;color:#888">空闲 ' + esc(s.idleMin) + ' 分钟 · 开局 ' + new Date(s.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + '</div>'
            + '</div><button class="dk-btn no" data-gkill="' + esc(s.key) + '" style="font-size:11px;padding:1px 8px">收摊</button></div>'
        }).join('')
        el.querySelectorAll('[data-gkill]').forEach(function (b) {
          b.onclick = async function () {
            b.disabled = true
            try { await apiPost('games', { action: 'kill', key: b.getAttribute('data-gkill') }) } catch (e) { /* ignore */ }
            loadGames()
          }
        })
      }
      async function loadGames() {
        try {
          var d = await api('games', '')
          if (d && d.ok) {
            state.games = d
            gamesListRender(d.sessions || [])
          } else gamesListRender([])
        } catch (e) { gamesListRender([]) }
      }
      // ── 🖥 本地模型页（补丁 llm-panel-ui 2026-10-26）：Ollama 状态 + 手动唤醒/卸载/延长/复位 ──
      // 数据来自 hooks/llm-panel.mjs（llm-status / llm-control）。
      // 方案：ollama 进程常驻（只占内存不占显存），模型生成完即卸、空闲看门狗兑底；
      // 这里给手动控制：唤醒=N 分钟钉住，延长=重新计时，卸载/复位=立即退场。
      function fmtMb(n) { var _b = Number(n) || 0; var _gb = _b / 1073741824; return _gb >= 1 ? _gb.toFixed(1) + ' GB' : Math.max(1, Math.round(_b / 1048576)) + ' MB' }
      function llmStatusHtml() {
        var d = state.llm
        if (!d) return '<div class="dk-msg">加载中…</div>'
        if (!d.ok) return '<div class="dk-msg">读取失败：' + esc(d.error || '?') + '</div>'
        var up = !!d.ollamaUp
        var loaded = d.loaded || []
        var pins = d.pins || []
        var res = d.residency || {}
        var html = '<div class="dk-row" style="font-weight:700;font-size:13px;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0 2px">'
          + '<span>🖥 本地模型（Ollama）</span>'
          + '<span class="q-pill ' + (up ? 'ok' : 'bad') + '">' + (up ? '● 服务运行中' : '○ 服务未响应') + '</span>'
          + '<button class="dk-btn" id="dk-llm-refresh" style="font-size:12px;padding:1px 10px">刷新</button>'
          + '</div>'
        html += '<div class="dk-msg" style="line-height:1.6">策略：ollama 进程常驻但<b>不占显存</b>——模型生成完立刻退出（keep_alive=0），闲置 ' + esc(String(res.idleUnloadSec != null ? res.idleUnloadSec : 60)) + ' 秒看门狗兑底卸载；下次要用时自动冷启（qwen2.5:7b 约 5~7 秒）。回答模型：<b>' + esc(d.model || '-') + '</b>' + (d.gameModel ? '；游戏模型：<b>' + esc(d.gameModel) + '</b>' : '') + '</div>'
        // [qqbot-mod] gpu-probe 2026-10-27：整机显存视角（Ollama 只占其中一部分）
        if (d.gpu && d.gpu.ok) {
          var _gp = (d.gpu.procs || []).map(function (p) { return esc(p.name) + ' ' + fmtMb(p.mem * 1024 * 1024) }).join(' · ')
          html += '<div class="dk-msg" style="line-height:1.6">🖥 整机显存 <b>' + fmtMb(d.gpu.used * 1024 * 1024) + '</b> / ' + fmtMb(d.gpu.total * 1024 * 1024) + (_gp ? '（' + _gp + '）' : '（当前没有进程占用）') + '</div>'
        }
        // 温度/功耗/利用率：CPU 来自 LibreHardwareMonitor WMI，GPU 来自 nvidia-smi；读不到就整行不显示。
        (function () {
          var _cpu = d.cpu || {}
          var _gpu = d.gpu || {}
          var _hw = []
          if (_cpu.tempC != null) _hw.push('🌡 CPU ' + Number(_cpu.tempC).toFixed(1) + '°C')
          if (_gpu.tempC != null) _hw.push('🌡 GPU ' + Number(_gpu.tempC).toFixed(1) + '°C')
          if (_gpu.powerW != null) _hw.push('⚡ GPU ' + Number(_gpu.powerW).toFixed(1) + 'W' + (_gpu.powerLimitW != null ? ' / ' + Number(_gpu.powerLimitW).toFixed(0) + 'W' : ''))
          if (_gpu.utilPct != null) _hw.push('📈 GPU ' + Number(_gpu.utilPct).toFixed(0) + '%')
          var _total = d.totalPowerW != null ? d.totalPowerW : (_gpu.powerW != null ? _gpu.powerW : null)
          if (_total != null) {
            _hw.push('<span title="' + (d.totalPowerW != null ? 'CPU Package + GPU 功耗估算' : 'CPU 功耗传感器未读到，这里只显示 GPU 功耗') + '">🔌 整机功耗≈ ' + Number(_total).toFixed(1) + 'W' + (d.totalPowerW == null ? '(GPU)' : '') + '</span>')
          }
          if (_hw.length) html += '<div class="dk-msg" style="line-height:1.6">' + _hw.join(' · ') + '</div>'
        })()
        html += '<div class="q-sec"><summary>Ollama 挂在显存里（' + loaded.length + ' 个）—— TTS/游戏占的显存看上面整机一行</summary>'
        if (!loaded.length) {
          html += '<div class="dk-msg">没有模型在显存里（空闲，游戏可放心跑）</div>'
        } else {
          html += '<div class="q-list">'
          for (var i = 0; i < loaded.length; i++) {
            var m = loaded[i]
            html += '<div class="q-row"><span class="q-k">' + esc(m.name) + '</span><span class="q-v">' + fmtMb(m.sizeVram || 0) + '</span></div>'
          }
          html += '</div>'
        }
        if (pins.length) {
          html += '<div class="q-list">'
          for (var j = 0; j < pins.length; j++) {
            var p = pins[j]
            var remain = p.remainMs < 0 ? '（不限时）' : '（剩 ' + Math.ceil(p.remainMs / 60000) + ' 分钟）'
            html += '<div class="q-row"><span class="q-k">📌 ' + esc(p.reason) + (p.note ? ' · ' + esc(p.note) : '') + '</span><span class="q-v">' + remain + '</span></div>'
          }
          html += '</div>'
        }
        html += '</div>'
        html += '<div class="dk-row" style="flex-wrap:wrap;margin:6px 0 2px">'
          + '<button class="dk-btn ok" id="dk-llm-load">▶ 唤醒（钉 30 分钟）</button>'
          // 2026-11-29 修：这个下拉原来也叫 id="dk-llm-model"，和下面「本地代答」的模型下拉**重名**。
          //   浏览器按 DOM 顺序取第一个 ⇒ extFillLocal 填的是这一行（只有 1~2 个选项），
          //   本地代答那行永远停在 8b/0.5b 的兜底列表，保存时读到的也是第一个 ⇒ "选不了模型"。
          + '<span style="font-size:11px;color:#868e96">唤醒预热用</span>'
          + '<select class="qqs-sel" id="dk-wake-model" style="max-width:170px">'
          + '<option value="">' + esc(d.model || '默认模型') + '</option>'
          + (d.gameModel && d.gameModel !== d.model ? '<option value="' + esc(d.gameModel) + '">' + esc(d.gameModel) + '</option>' : '')
          + '</select>'
          + '<button class="dk-btn" id="dk-llm-extend">⏱ 延长 30 分钟</button>'
          + '<button class="dk-btn no" id="dk-llm-unload">⏏ 立即卸载 Ollama</button>'
          + '<button class="dk-btn no" id="dk-llm-reset">↺ 复位 Ollama</button>'
          + '</div>'
        html += '<div class="dk-msg">闲置计数：' + (d.idleSec != null ? d.idleSec + ' 秒前有调用（' + esc(d.lastUseKind || '-') + '）' : '本进程还没调用过') + '；看门狗累计卸载 ' + (d.unloads || 0) + ' 次</div>'
        if (d.strata) {
          var st = d.strata
          html += '<div class="dk-row" style="flex-wrap:wrap;gap:8px"><b>Strata</b> ' +
            (st.live === true ? '运行中' : st.live === false ? '服务已停止' : '状态未知') +
            (st.paused ? ' · 唤醒已暂停' : ' · 允许按需唤醒') +
            '<button class="dk-btn no" id="dk-strata-pause">卸载并暂停唤醒</button>' +
            (st.paused ? '<button class="dk-btn" id="dk-strata-resume">恢复按需唤醒</button>' : '') + '</div>'
        }
        if (state.llmNotice) html += '<div class="dk-msg">' + esc(state.llmNotice) + '</div>'
        // [qqbot-mod] models-manage 2026-10-27：判定模型管理卡（下载/卸载，来自自家 Releases）
        html += modelsCardHtml()
        return html
      }
      // [qqbot-mod] llm-noloop 2026-10-27：loadLlm/loadModels 曾在拿到数据后整页 paintBody()，
      //   而 paintBody→bindLlmCard→loadLlm/loadModels 又是取数——死循环；idleSec 每秒都在变，
      //   面板被高频推倒重建，tab 点击全被吃掉（「进了本地模型页切不到别的页」）。
      //   改成原地刷新：只换 #dk-llm-wrap 的 innerHTML，再重绑卡内按钮。
      function refreshLlmCard() {
        if (!panel || !open || state.tab !== 'llm') return
        var el = panel.querySelector('#dk-llm-wrap')
        if (!el) { try { paintBody() } catch (e) {} return }
        el.innerHTML = llmStatusHtml()
        bindLlmButtons()
      }
      function modelsCardHtml() {
        var d = state.models
        var html = '<div id="dk-models-card"><div class="q-sec"><summary>📦 判定模型管理（智能回复用，选装）</summary>'
        if (!d || !d.ok) { html += '<div class="dk-msg">' + (d && d.error ? esc(d.error) : '加载中…') + '</div></div></div>'; return html }
        html += '<div class="q-list">'
        for (var i = 0; i < (d.models || []).length; i++) {
          var m = d.models[i]
          var badge = m.busy
            ? '<span class="q-pill">⏳ ' + esc(m.busy) + '</span>'
            : (m.installed
              ? '<span class="q-pill ok">✔ 已安装' + (m.sizeMb ? ' ' + fmtMb((m.sizeMb || 0) * 1048576) : '') + '</span>'
              : '<span class="q-pill bad">○ 未安装</span>')
          html += '<div class="q-row" style="flex-wrap:wrap;gap:6px">'
            + '<span class="q-k" style="min-width:150px">' + esc(m.name) + ' <span style="color:#888">' + esc(m.sizeApprox) + '</span></span>'
            + badge
            + '<span style="flex:1;color:#888;font-size:11px">' + esc(m.desc || '') + '</span>'
            + (m.err ? '<span style="color:#c92a2a;font-size:11px">' + esc(m.err) + '</span>' : '')
            + (m.busy
              ? ''
              : (m.installed
                ? '<button class="dk-btn no" data-mmodel-del="' + esc(m.id) + '" style="font-size:12px;padding:1px 10px">卸载</button>'
                : '<button class="dk-btn ok" data-mmodel-add="' + esc(m.id) + '" style="font-size:12px;padding:1px 10px">下载</button>'))
            + '</div>'
        }
        html += '</div>'
        html += '<div class="dk-msg" style="font-size:11px">模型装到 ' + esc(d.root || '') + '；下载走自家 GitHub Releases（自动回退镜像）。切换判定用哪个模型在「声音/设置」里选 localModel.modelDir（bge-small-zh / bge-base-zh）。</div>'
        html += '</div></div>'
        return html
      }
      async function loadModels() {
        var d = await api('models-manage', '')
        state.models = d
        // [qqbot-mod] models-noloop：原地刷新，不整页重绘（原因见 refreshLlmCard 注释）
        if (state.tab === 'llm') {
          var mc = panel && panel.querySelector('#dk-models-card')
          if (mc) mc.outerHTML = modelsCardHtml()
        }
        var busy = (d && d.models || []).some(function (m) { return m.busy && m.busy !== '完成' && m.busy !== '失败' })
        if (busy) { clearTimeout(state._modelsPoll); state._modelsPoll = setTimeout(loadModels, 2000) }
      }
      async function modelsOp(action, id) {
        var d = await apiPost('models-manage', { action: action, id: id })
        if (d && d.ok === false && d.error) state.msg = '操作失败：' + d.error
        state.models = d
        if (state.tab === 'llm') {
          var mc2 = panel && panel.querySelector('#dk-models-card')
          if (mc2) mc2.outerHTML = modelsCardHtml()
        }
        loadModels()
      }
      async function loadLlm() {
        var d = await api('llm-status', '')
        state.llm = d
        // [qqbot-mod] llm-noloop：原地刷新（paintBody 会造成取数死循环，idleSec 一直变永不收敛）
        if (state.tab === 'llm') refreshLlmCard()
      }
      async function llmControl(action, minutes) {
        var d = await apiPost('llm-control', { action: action, minutes: minutes, model: (panel && panel.querySelector('#dk-wake-model') || {}).value || '' }, 40000)
        state.llmNotice = !d || !d.ok ? '操作失败：' + ((d && d.error) || '请检查服务状态') :
          action === 'strata-resume' ? '已恢复按需唤醒，未主动加载' : '操作完成，请核对下方状态'
        if (d && d.ok === false && d.error) state.msg = '操作失败：' + d.error
        await loadLlm()
      }
      // [qqbot-mod] video-radar 2026-10-27：视频雷达的绑定与渲染（拉取/生评/B站直发/笔记/分享群）
      function vrOutHtml(r) {
        if (!r) return '（还没拉过视频）'
        if (r.ok === false) return '<span style="color:#c2410c">拉取失败：' + esc(r.error || '?') + '</span>'
        var v = r.video || {}
        var plat = String(r.platform || v.platform || '').toLowerCase() // [qqbot-mod] 2026-10-28：platform 在外层 r 上，v.platform 一直是 undefined → B站拉取也显示抖音提示
        var st = v.stats ? ('👁 ' + (v.stats.views || v.stats.play || 0) + ' · 👍 ' + (v.stats.likes || v.stats.digg || 0) + ' · 💬 ' + (v.stats.comments || 0)) : ''
        var h = '<div style="border:1px solid #e0e4ea;border-radius:8px;padding:8px;background:#fcfcfd;margin:2px 0 6px">'
          + '<b style="font-size:12.5px">' + (plat === 'douyin' ? '🎵' : '📺') + ' ' + esc(v.title || '') + '</b>'
          + (v.author ? '<span style="font-size:11px;color:#888;margin-left:6px">' + esc(v.author) + '</span>' : '')
          + '<div style="font-size:11px;color:#888;margin:2px 0">' + st + (st ? ' · ' : '') + '<a href="' + esc(v.url || '') + '" target="_blank">打开视频</a></div>'
        var hot = (r.comments || []).filter(function (c) { return c.text }).slice(0, 3)
        if (hot.length) h += '<div style="font-size:11px;color:#667085;margin:2px 0">热评：' + hot.map(function (c) { return esc(String(c.text).slice(0, 30)) }).join(' / ') + '</div>'
        h += '<div style="font-size:11px;color:#666;margin:4px 0 2px">生成的评论（可改）：</div>'
          + '<textarea id="dk-vr-comment" style="width:100%;height:44px;font-size:12px;border:1px solid #d0d5dd;border-radius:6px;padding:4px;box-sizing:border-box">' + esc(r.draft || '') + '</textarea>'
          + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;align-items:center">'
          + '<button class="dk-btn" id="dk-vr-copy">📋 复制</button>'
          + (plat === 'bili'
            ? '<button class="dk-btn ok" id="dk-vr-post">✅ 确认后直发B站评论</button>'
: '<span style="font-size:11px;color:#b54708">抖音回复去评论中心的待审批队列，按平台 cid 回执发送</span>')
          + '<button class="dk-btn" id="dk-vr-note">📝 记一笔</button>'
          + '<button class="dk-btn" id="dk-vr-share">📤 分享到群</button>'
          + '<span class="dk-msg" id="dk-vr-hint" style="font-size:11px;color:#2f9e44"></span>'
          + '</div></div>'
        return h
      }
      function vrPaint() {
        var out = panel && panel.querySelector('#dk-vr-out')
        if (out) out.innerHTML = vrOutHtml(state.video)
        bindVideoRadar()
      }
      async function vrPull(random) {
        var out = panel && panel.querySelector('#dk-vr-out')
        if (out) out.innerHTML = '<i>拉取中…（生评论要过一遍本地模型，几秒到十几秒）</i>'
        var plat = (panel && panel.querySelector('#dk-vr-plat') || {}).value || 'bili'
        var url = (panel && panel.querySelector('#dk-vr-url') || {}).value || ''
        var r = await apiPost('video-pull', { platform: random ? 'bili' : plat, url: url, random: !!random })
        if (r && r.ok && r.video) {
          state.video = r
          vrPaint()
        } else {
          state.video = r || { ok: false, error: '空返回' }
          vrPaint()
        }
      }
      function vrNoteText() {
        var v = (state.video || {}).video || {}
        var cEl = panel && panel.querySelector('#dk-vr-comment')
        return { platform: v.platform, id: v.id, title: v.title, url: v.url, comment: cEl ? cEl.value : (state.video || {}).draft || '' }
      }
      function bindVideoRadar() {
        // [qqbot-mod] ops-center 2026-10-30：评论中心 HTML 搬进「运营中心」页后，
        //   评论/互动相关的绑定也要在 bili 页生效 —— 本函数同时服务 video+bili 两个页签，
        //   每个元素都 if(el) 判空，创作台/运营中心各自只绑自己有的那部分。
        if (!panel || (state.tab !== 'video' && state.tab !== 'bili')) return
        var go = panel.querySelector('#dk-vr-go')
        if (go) go.onclick = function () { vrPull(false) }
        var rd = panel.querySelector('#dk-vr-random')
        if (rd) rd.onclick = function () { vrPull(true) }
        var cp = panel.querySelector('#dk-vr-copy')
        if (cp) cp.onclick = function () {
          var t = (panel.querySelector('#dk-vr-comment') || {}).value || ''
          if (navigator.clipboard) navigator.clipboard.writeText(t)
          var hh = panel.querySelector('#dk-vr-hint'); if (hh) hh.textContent = '已复制 ✓'
        }
        var post = panel.querySelector('#dk-vr-post')
        if (post) post.onclick = async function () {
          if (!confirm('确认把这条评论直接发到这个 B 站视频下？（发出去就是公开的）')) return
          post.disabled = true
          var n = vrNoteText()
          var r = await apiPost('video-act', { action: 'bili-comment', id: n.id, message: n.comment })
          var hh = panel.querySelector('#dk-vr-hint')
          if (hh) hh.textContent = (r && r.ok) ? ('已发出 ✓（评论号 ' + (r.rpid || '') + '）') : ('发送失败：' + ((r && (r.error || r.err && r.err.human || r.err)) || '?'))
          if (r && r.ok) { try { await apiPost('video-act', { action: 'note', note: Object.assign(n, { note: '已直发B站' }) }) } catch (eN) {} }
          post.disabled = false
        }
        var nt = panel.querySelector('#dk-vr-note')
        if (nt) nt.onclick = async function () {
          var r = await apiPost('video-act', { action: 'note', note: vrNoteText() })
          var hh = panel.querySelector('#dk-vr-hint'); if (hh) hh.textContent = (r && r.ok) ? '已记 ✓' : ('失败：' + ((r && r.error) || '?'))
        }
        var sh = panel.querySelector('#dk-vr-share')
        if (sh) sh.onclick = async function () {
          var gids = String((panel.querySelector('#dk-vr-gids') || {}).value || '').split(/[,，\s]+/).filter(Boolean)
          if (!gids.length) { var h2 = panel.querySelector('#dk-vr-hint'); if (h2) h2.textContent = '先填群ID（群组管理页可查）'; return }
          var n = vrNoteText()
          var text = '【' + (n.platform === 'douyin' ? '抖音' : 'B站') + '】' + (n.title || '') + '\n' + (n.url || '') + (n.comment ? '\n小蓝看完想说：' + n.comment : '')
          var okN = 0, fail = []
          for (var i = 0; i < gids.length; i++) {
            var gid = String(gids[i]).replace(/^group:/, '')
            var r = await apiPost('group/send', { gid: gid, text: text })
            if (r && r.ok) okN++; else fail.push(gid)
          }
          try { await apiPost('video-act', { action: 'note', note: Object.assign(n, { note: '已分享到 ' + okN + ' 个群' }) }) } catch (eN2) {}
          var hh = panel.querySelector('#dk-vr-hint'); if (hh) hh.textContent = '已发 ' + okN + ' 个群' + (fail.length ? '，失败：' + fail.join(',') : ' ✓')
        }
        var nb = panel.querySelector('#dk-vr-notes-btn')
        if (nb) nb.onclick = async function () {
          var box = panel.querySelector('#dk-vr-notes')
          if (!box) return
          if (box.style.display !== 'none') { box.style.display = 'none'; return }
          var rows = await api('video-act', 'action=note-list')
          box.innerHTML = ((rows && rows.notes) || []).slice(0, 12).map(function (x) {
            return '<div>· [' + esc(x.platform) + '] <a href="' + esc(x.url) + '" target="_blank">' + esc(String(x.title).slice(0, 24)) + '</a>' + (x.note ? ' — ' + esc(x.note) : '') + '</div>'
          }).join('') || '（还没有笔记）'
          box.style.display = 'block'
        }
        // [qqbot-mod] 2026-10-28 评论巡检绑定
        function cwRender(r) {
          var out = panel.querySelector('#dk-vr-cw-out')
          if (!out) return
          if (!r || r.ok === false) { out.innerHTML = '<span style="color:#c2410c">巡检失败：' + esc((r && r.error) || '?') + '</span>'; return }
          var h = '<b>' + esc(r.videos !== undefined ? ('B站 ' + r.videos + ' 个视频') : ('抖音 ' + (r.awemeId || ''))) + '</b>'
          if (r.replied !== undefined) h += ' · 已回复 <b style="color:#2f9e44">' + r.replied + '</b>' + (r.auto ? '' : '（草稿模式）')
          if (r.drafted !== undefined) h += ' · 新草稿 <b style="color:#1c7ed6">' + r.drafted + '</b> / 共 ' + (r.total || 0) + ' 条'
          h += '<div style="margin-top:3px">'
          var items = r.results || []
          if (!items.length) h += '<span style="color:#999">没有要处理的新评论</span>'
          items.forEach(function (x) {
            h += '<div style="border-bottom:1px dashed #eee;padding:3px 0">'
              + (x.error ? '<b style="color:#c2410c">' + esc(x.video || '') + '</b> ' + esc(x.error) :
                '<b>' + esc(x.user || '') + '</b>：' + esc(x.comment || '') +
                '<br>↳ <span style="color:#2f9e44">' + esc(x.reply || '') + '</span> ' +
                (x.posted ? (x.verified ? '<b style="color:#2f9e44">[已回复✓]</b>' : '<span style="color:#b54708">[已发但被折叠]</span>') : (x.drafted ? '<span style="color:#1c7ed6">[草稿]</span>' : '')) +
                (x.shadowed ? '<span style="color:#b54708">[折叠]</span>' : '') +
                (x.error ? ' <span style="color:#c2410c">' + esc(x.error) + '</span>' : ''))
              + '</div>'
          })
          h += '</div>'
          out.innerHTML = h
        }
        var cwShow = panel.querySelector('#dk-vr-cw-show')
        if (cwShow) cwShow.onclick = function () { cwLoadList() }
        // [qqbot-mod] 2026-10-28 主人要求：B站巡检「出评论」——列表展示每条评论 + 状态 + 可直接回复/重新生成草稿
        async function cwLoadList() {
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>读评论中…（自己已发布的视频，秒级）</i>'
          var r = await apiPost('bili', { action: 'comment-list', limit: 10,
            sort: (panel.querySelector('#dk-vr-cw-sort') || {}).value || 'latest',
            maxAgeHours: Number((panel.querySelector('#dk-vr-cw-age') || {}).value) || 0 }, 90000).catch(function (e) { return { ok: false, error: e.message } })
          if (!r || r.ok === false) { if (out) out.innerHTML = '<span style="color:#c2410c">读失败：' + esc((r && r.error) || '?') + '</span>'; return }
          state._cwItems = r.items || []
          cwListRender()
        }
        function cwListRender() {
          var out = panel.querySelector('#dk-vr-cw-out')
          if (!out) return
          var items = state._cwItems || []
          var h = '<div style="margin-bottom:3px"><b>B站评论列表（' + items.length + ' 条）</b> <button class="dk-btn" id="dk-vr-cw-re" style="font-size:10.5px;padding:0 6px">🔄 刷新</button>'
            + ' 评论模型：<select id="dk-vr-cw-model" style="font-size:10.5px;padding:0 3px"><option value="cloud">云端</option><option value="local">本地</option></select></div>'
            + '<div style="display:flex;gap:4px;margin:2px 0 6px;align-items:center;flex-wrap:wrap">'
            + '<input id="dk-vr-cw-direct-msg" placeholder="直接在 B 站视频下发一条新评论…" style="flex:1;min-width:180px;font-size:11.5px;padding:3px 5px;border:1px solid #d0d5dd;border-radius:5px">'
            + '<button class="dk-btn ok" id="dk-vr-cw-direct" style="font-size:10.5px;padding:1px 7px">💬 直发视频评论</button>'
            + '<span id="dk-vr-cw-direct-st" style="font-size:10.5px;color:#667085"></span></div>'
          if (!items.length) h += '<span style="color:#999">还没有评论 —— 视频发出去后这里会显示观众评论</span>'
          items.forEach(function (x, i) {
            if (x.error) { h += '<div style="padding:3px 0;color:#c2410c"><b>' + esc(x.title || '') + '</b> ' + esc(x.error) + '</div>'; return }
            // [qqbot-mod] self-supplement 2026-10-29：自己的评论用蓝色标出（补楼用），和待回复橙色区分
            var stCol = x.self ? '#1d4ed8' : (x.status === '未回复' ? '#c2410c' : '#2f9e44')
            // [qqbot-mod] 2026-10-28 楼中楼：子评论缩进显示并标注「回谁」，可单独回复
            var indent = x.isSub ? 'margin-left:16px;border-left:2px solid #e4e7ec;padding-left:7px;' : 'border-bottom:1px dashed #eee;'
            var headTag = x.isSub
              ? '<span style="color:#98a2b3;font-size:10.5px">↳ 回 ' + esc(x.parentUser || '') + '</span> <b>' + esc(x.user || '') + '</b>'
              : '<b>' + esc(x.user || '') + '</b>' + (x.rcount > 0 ? '<span style="color:#98a2b3;font-size:10.5px"> 💬' + x.rcount + '</span>' : '')
            h += '<div style="' + indent + 'padding:4px 0">'
              + headTag
              + '<span style="color:#98a2b3;font-size:10.5px"> 👍' + (x.likes || 0) + (x.at ? ' · ' + (function (t) { var d = new Date(t * 1000); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) })(x.at) : '') + (x.isSub ? '' : ' · ' + esc(String(x.title || '').slice(0, 18))) + '</span>'
              + '<span style="color:' + stCol + ';font-size:10.5px;margin-left:6px">[' + esc(x.status) + ']</span>'
              + '<div style="color:#344054;white-space:pre-wrap">' + esc(x.comment || '') + '</div>'
              + (x.prevReply ? '<div style="color:#2f9e44;font-size:11px">↳ 之前回过：' + esc(x.prevReply) + '</div>' : '')
              + '<div style="display:flex;gap:4px;margin:3px 0 1px;align-items:center;flex-wrap:wrap">'
              + '<input data-cwmsg="' + i + '" placeholder="回复内容（留空点「重生成」=小蓝自动写）" style="flex:1;min-width:180px;font-size:11.5px;padding:3px 5px;border:1px solid #d0d5dd;border-radius:5px">'
              + '<button class="dk-btn ok" data-cwsend="' + i + '" style="font-size:10.5px;padding:1px 7px">📨 直接回复</button>'
              + '<button class="dk-btn" data-cwgen="' + i + '" style="font-size:10.5px;padding:1px 7px">🔄 重生成草稿</button>'
              + '</div><div data-cwst="' + i + '" style="font-size:10.5px;color:#667085"></div>'
              + '</div>'
          })
          out.innerHTML = h
          var re = out.querySelector('#dk-vr-cw-re')
          if (re) re.onclick = function () { cwLoadList() }
          // [qqbot-mod] 2026-10-28 直接评论视频本体（不回复某条，发新评论）
          var dbtn = out.querySelector('#dk-vr-cw-direct')
          if (dbtn) dbtn.onclick = async function () {
            var inp = out.querySelector('#dk-vr-cw-direct-msg')
            var msg = (inp || {}).value || ''
            var dst = out.querySelector('#dk-vr-cw-direct-st')
            if (!msg.trim()) { if (dst) dst.textContent = '先写一句要发的评论'; return }
            var x0 = (state._cwItems || []).find(function (x) { return x && x.aid && !x.error }) || {}
            if (!x0.aid) { if (dst) dst.textContent = '还没有已发布视频可评论'; return }
            if (!window.confirm('确认把这条评论直接发到 B 站视频《' + String(x0.title || '').slice(0, 24) + '》下？（公开可见）')) return
            dbtn.disabled = true; if (dst) dst.textContent = '发送中…（拟人间隔，可能等 20~90 秒）'
            var rr = await apiPost('bili', { action: 'comment-reply', mode: 'send', commentVideo: true, aid: x0.aid, bvid: x0.bvid, rpid: '', message: msg, title: x0.title, imgPath: (state._cwSticker || {}).path || '', via: (out.querySelector('#dk-vr-cw-model') || {}).value || 'cloud' }, 180000).catch(function (e) { return { ok: false, error: e.message } })
            dbtn.disabled = false
            if (dst) dst.textContent = rr && rr.ok ? ('✓ 已发出' + (rr.verified ? '' : '（可能被折叠）')) : ('失败：' + ((rr && rr.error) || '?'))
            if (rr && rr.ok && inp) inp.value = ''
          }
          out.querySelectorAll('[data-cwsend]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-cwsend'))
              var x = (state._cwItems || [])[i]; if (!x) return
              var msg = (out.querySelector('[data-cwmsg="' + i + '"]') || {}).value || ''
              if (!msg.trim()) { var st0 = out.querySelector('[data-cwst="' + i + '"]'); if (st0) st0.textContent = '先写一句回复（或点「重生成草稿」让小蓝写）'; return }
              b.disabled = true; var st = out.querySelector('[data-cwst="' + i + '"]')
              if (st) st.textContent = '发送中…（拟人间隔，可能等 20~90 秒）'
              var rr = await apiPost('bili', { action: 'comment-reply', mode: 'send', aid: x.aid, bvid: x.bvid, rpid: x.rpid, rootRpid: x.rootRpid, parentRpid: x.parentRpid, message: msg, user: x.user, comment: x.comment, title: x.title, imgPath: (state._cwSticker || {}).path || '', via: (out.querySelector('#dk-vr-cw-model') || {}).value || 'cloud' }, 180000).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (st) st.textContent = rr && rr.ok ? ('✓ 已回复' + (rr.verified ? '' : '（被折叠了，内容没丢）') + '：' + (rr.text || msg)) : ('失败：' + ((rr && rr.error) || '?'))
              if (rr && rr.ok) { x.status = rr.verified ? '已回复' : '已回复(被折叠)'; x.prevReply = rr.text || msg }
            }
          })
          out.querySelectorAll('[data-cwgen]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-cwgen'))
              var x = (state._cwItems || [])[i]; if (!x) return
              b.disabled = true; var st = out.querySelector('[data-cwst="' + i + '"]')
              if (st) st.textContent = '小蓝在写…（本地模型几秒）'
              var rr = await apiPost('bili', { action: 'comment-reply', mode: 'draft', aid: x.aid, bvid: x.bvid, rpid: x.rpid, rootRpid: x.rootRpid, parentRpid: x.parentRpid, message: '', user: x.user, comment: x.comment, title: x.title, selfSupplement: !!x.self, via: (out.querySelector('#dk-vr-cw-model') || {}).value || 'cloud' }, 120000).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (rr && rr.ok) {
                var inp = out.querySelector('[data-cwmsg="' + i + '"]')
                if (inp) inp.value = rr.text || ''
                if (st) st.textContent = '✓ 草稿已更新（满意就点「📨 直接回复」）'
              } else if (st) st.textContent = '生成失败：' + ((rr && rr.error) || '?')
            }
          })
        }
        var cwDraft = panel.querySelector('#dk-vr-cw-draft')
        if (cwDraft) cwDraft.onclick = async function () {
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>巡检中…（读评论 + 本地模型生回复，B站要一两分钟）</i>'
          cwRender(await apiPost('bili', { action: 'comment-watch', auto: false,
            sort: (panel.querySelector('#dk-vr-cw-sort') || {}).value || 'latest',
            maxAgeHours: Number((panel.querySelector('#dk-vr-cw-age') || {}).value) || 0,
            withSub: !(panel.querySelector('#dk-vr-cw-sub') || {}).checked ? false : true }, 600000))
        }
        var cwAuto = panel.querySelector('#dk-vr-cw-auto')
        if (cwAuto) cwAuto.onclick = async function () {
          if (!window.confirm('确认自动回复 B 站评论？会用小蓝口吻直接发公开回复（每次最多 3 条，已回复过的不会再回）。')) return
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>巡检+回复中…（拟人间隔防折叠，最多等几分钟）</i>'
          cwRender(await apiPost('bili', { action: 'comment-watch', auto: true,
            sort: (panel.querySelector('#dk-vr-cw-sort') || {}).value || 'latest',
            maxAgeHours: Number((panel.querySelector('#dk-vr-cw-age') || {}).value) || 0,
            withSub: !(panel.querySelector('#dk-vr-cw-sub') || {}).checked ? false : true }, 600000))
        }
        var cwStickerBtn = panel.querySelector('#dk-vr-cw-sticker')
        if (cwStickerBtn) cwStickerBtn.onclick = async function () {
          // [qqbot-mod] sticker-img 2026-10-29：表情包选择器 —— 列库（id/描述），点选后换白名单路径
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>读表情包库…</i>'
          var r = await apiPost('bili', { action: 'sticker-list' })
          if (!r || !r.ok) { if (out) out.innerHTML = '<span style="color:#c2410c">表情包库读取失败：' + esc((r && r.error) || '?') + '</span>'; return }
          if (!r.items || !r.items.length) { if (out) out.innerHTML = '<span style="color:#999">表情包库是空的（把图放进 表情包/lib/ 后重建索引）</span>'; return }
          // [qqbot-mod] 2026-10-29 主人需求：贴原图预览，不是纯文字——人看不来文字对的是哪张图
          var stkQ = (state.ns ? '?ns=' + encodeURIComponent(state.ns) + '&' : '?')
          out.innerHTML = '<div style="font-weight:700;font-size:12px;margin:2px 0">🎞 选一张（点选后本页所有评论/回复都带上；再点可取消）</div>'
            + '<div style="display:flex;gap:6px;flex-wrap:wrap;max-height:260px;overflow:auto;padding:2px">' +
            r.items.map(function (s) {
              return '<button class="dk-btn" data-stk="' + esc(s.id) + '" data-layer="' + esc(s.layer) + '" title="' + esc(s.tags || '') + '" style="padding:0;background:none;border:2px solid transparent;border-radius:8px;cursor:pointer;overflow:hidden">'
                + '<img src="/api/qqbot-settings/cw-sticker-img' + stkQ + 'id=' + encodeURIComponent(s.id) + '" alt="' + esc(s.desc || s.id) + '" style="width:64px;height:64px;object-fit:cover;display:block" loading="lazy">'
                + '<div style="font-size:9.5px;color:#667085;max-width:64px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:center;padding:0 2px">' + esc(s.desc || s.tags || s.id.slice(0, 8)) + '</div>'
                + '</button>'
            }).join('') + '</div>'
          out.querySelectorAll('[data-stk]').forEach(function (b) {
            b.onclick = async function () {
              var itemId = b.getAttribute('data-stk')
              if (state._cwSticker && state._cwSticker.itemId === itemId) {
                state._cwSticker = null
                b.style.borderColor = 'transparent'
                var stEl = panel.querySelector('#dk-vr-cw-sticker-st')
                if (stEl) stEl.textContent = '未选 —— 选中后本页所有评论/回复都会带上这张图'
                cwStickerBtn.textContent = '🎞 评论带表情包'
                return
              }
              // 高亮当前选中、取消其它的高亮（一眼看出选的是哪张）
              out.querySelectorAll('[data-stk]').forEach(function (x) { x.style.borderColor = 'transparent' })
              b.style.borderColor = '#1c7ed6'
              var pr = await apiPost('bili', { action: 'sticker-path', itemId: itemId })
              if (!pr || !pr.ok) { if (out) out.innerHTML += '<div style="color:#c2410c">取路径失败：' + esc((pr && pr.error) || '?') + '</div>'; return }
              state._cwSticker = { itemId: itemId, path: pr.path }
              var stEl2 = panel.querySelector('#dk-vr-cw-sticker-st')
              if (stEl2) stEl2.innerHTML = '✓ 已选：<img src="/api/qqbot-settings/cw-sticker-img' + stkQ + '&id=' + encodeURIComponent(itemId) + '" style="width:24px;height:24px;object-fit:cover;border-radius:4px;vertical-align:-6px"> （发送时自动传图；再点一次取消）'
              cwStickerBtn.textContent = '🎞 已选表情包（再点取消）'
            }
          })
        }
        var cwTabs = panel.querySelector('#dk-vr-cw-tabs')
        if (cwTabs) cwTabs.onclick = function (ev) {
          // [qqbot-mod] 2026-10-29 页签切换：高亮当前页签 + 切内容区；首次进收件箱自动拉一次
          var b = ev.target && ev.target.closest ? ev.target.closest('[data-ctab]') : null
          if (!b) return
          var tab = b.getAttribute('data-ctab')
          state._cwTab = tab
          cwTabs.querySelectorAll('[data-ctab]').forEach(function (x) {
            var on = x.getAttribute('data-ctab') === tab
            x.style.background = on ? '#eef4ff' : ''
            x.style.borderColor = on ? '#1c7ed6' : ''
            x.style.color = on ? '#1d4ed8' : ''
            x.style.fontWeight = on ? '700' : ''
          })
          ;['feed', 'list', 'dy'].forEach(function (t) {
            var p = panel.querySelector('#dk-vr-cw-pane-' + t)
            if (p) p.style.display = t === tab ? '' : 'none'
          })
          if (tab === 'feed' && !state._cwFeedLoaded) {
            state._cwFeedLoaded = true
            var fb = panel.querySelector('#dk-vr-cw-feed')
            if (fb) fb.click()
          }
        }
        var cwFeed = panel.querySelector('#dk-vr-cw-feed')
        if (cwFeed) cwFeed.onclick = async function () {
          // [qqbot-mod] 2026-10-29「回复我的」收件箱：B 站消息中心的全量通知，别人回复我评论一条不漏
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>读「回复我的」通知中…（B 站消息中心，秒级）</i>'
          var r = await apiPost('bili', { action: 'reply-feed', limit: 15 }, 60000)
          if (!r || !r.ok) { if (out) out.innerHTML = '<span style="color:#c2410c">读取失败：' + esc((r && (r.error || r.needLogin && '登录已失效，先在 B 站区重新扫码')) || '?') + '</span>'; return }
          var rows = r.rows || []
          if (!rows.length) { if (out) out.innerHTML = '<span style="color:#999">（还没有「回复我的」通知）</span>'; return }
          out.innerHTML = '<div style="font-weight:700;font-size:12px;margin:2px 0">📬 回复我的（' + rows.length + ' 条，B 站消息中心）</div>' +
            rows.map(function (x, i) {
              if (x.kind !== 'reply') {
                return '<div style="border-bottom:1px dashed #eee;padding:3px 0;color:#98a2b3;font-size:11px">' + esc(x.user) + ' · ' + esc(x.kind) + ' · <a href="' + esc(x.bvid ? 'https://www.bilibili.com/video/' + x.bvid : '#') + '" target="_blank" style="color:#7aa2f7">' + esc(x.myText || x.replyText || '查看') + '</a></div>'
              }
              var fixed = !x.canReply
              return '<div style="border:1px solid #eef0f4;border-radius:6px;padding:4px 6px;margin:3px 0">'
                + '<b style="color:#475467">' + esc(x.user) + '</b>'
                + '<span style="color:#98a2b3;font-size:10.5px"> 回复了你的评论 · ' + (x.at ? new Date(x.at).toLocaleString() : '') + '</span>'
                // [qqbot-mod] feed-status 2026-10-29：已回复状态徽标 —— 防止看不出回过而重复回复
                + (x.feedStatus ? '<span style="color:' + (x.feedStatus === '有草稿' ? '#b54708' : '#2f9e44') + ';font-size:10.5px;font-weight:700"> [' + esc(x.feedStatus) + ']</span>' : '')
                + '<div style="color:#1d4ed8;font-size:11.5px;margin:1px 0">你的原文：' + esc(x.myText || '（无）') + '</div>'
                + '<div style="color:#344054;white-space:pre-wrap">' + esc(x.replyText || '（图片/表情，无文字）') + '</div>'
                + (x.prevReply ? '<div style="color:#2f9e44;font-size:11px;margin:1px 0">你回过：' + esc(x.prevReply) + '</div>' : '')
                + (fixed
                  ? '<div style="color:#98a2b3;font-size:10.5px;margin:2px 0">（定位信息不全，去 B 站 App 里回）</div>'
                  : '<div style="display:flex;gap:4px;margin:3px 0;align-items:center;flex-wrap:wrap">'
                    + '<input data-feedmsg="' + i + '" placeholder="回复 ' + esc(x.user) + '…（可让小蓝写）" style="flex:1;min-width:170px;font-size:11.5px;padding:3px 5px;border:1px solid #d0d5dd;border-radius:5px">'
                    + '<button class="dk-btn" data-feedgen="' + i + '" style="font-size:10.5px;padding:1px 7px">🪄 小蓝写</button>'
                    + '<button class="dk-btn ok" data-feedsend="' + i + '" style="font-size:10.5px;padding:1px 7px">📨 回复TA</button>'
                    + '</div><div data-feedst="' + i + '" style="font-size:10.5px;color:#667085"></div>')
                + '</div>'
            }).join('')
          // [qqbot-mod] 2026-10-29：🪄 小蓝写 —— 和其他回复入口同一套性格引擎（genReply），
          //   语境=「对方回复了你的这条评论」，按小蓝口吻生成填进输入框，不满意可再点一次
          out.querySelectorAll('[data-feedgen]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-feedgen'))
              var x = rows[i]; if (!x) return
              b.disabled = true
              var st = out.querySelector('[data-feedst="' + i + '"]')
              if (st) st.textContent = '小蓝在想怎么接这句话…（云端几秒，本地十来秒）'
              var rr = await apiPost('bili', {
                action: 'comment-reply', mode: 'draft', aid: x.oid, rpid: x.parentRpid,
                rootRpid: x.rootRpid, parentRpid: x.parentRpid, message: '',
                user: x.user, comment: x.replyText, title: '', myText: x.myText,
                selfSupplement: false, via: 'cloud',
              }, 120000).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (rr && rr.ok && rr.text) {
                var inp = out.querySelector('[data-feedmsg="' + i + '"]')
                if (inp) inp.value = rr.text
                // [qqbot-mod] feed-status：这条已经回过时如实告诉主人（文案照给，发不发自己定）
                if (st) st.textContent = rr.alreadyReplied
                  ? '⚠ 这条你之前已回过（' + (rr.prevReply || '见台账') + '）——文案已填入，确认要再发再点「📨 回复TA」'
                  : '✓ 草稿已填入（不满意再点一次，或自己改完点「📨 回复TA」）'
              } else if (st) st.textContent = '生成失败：' + ((rr && rr.error) || '?')
            }
          })
          out.querySelectorAll('[data-feedsend]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-feedsend'))
              var x = rows[i]; if (!x) return
              var msg = (out.querySelector('[data-feedmsg="' + i + '"]') || {}).value || ''
              if (!msg.trim()) { var s0 = out.querySelector('[data-feedst="' + i + '"]'); if (s0) s0.textContent = '先写一句'; return }
              b.disabled = true
              var st = out.querySelector('[data-feedst="' + i + '"]')
              if (st) st.textContent = '发送中…（拟人间隔，最多等一两分钟' + (state._cwSticker ? '；含表情包上传' : '') + '）'
              var rr = await apiPost('bili', {
                action: 'comment-reply', mode: 'send', aid: x.oid, rpid: x.parentRpid,
                rootRpid: x.rootRpid, parentRpid: x.parentRpid, message: msg,
                imgPath: (state._cwSticker || {}).path || '',
                title: '回复我的收件箱', via: 'cloud',
              }, 180000).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (st) st.textContent = rr && rr.ok ? ('✓ 已回复' + (rr.verified ? '' : '（可能被折叠）')) : ('失败：' + ((rr && rr.error) || '?'))
              if (rr && rr.ok) {
                // [qqbot-mod] feed-status：本地同步状态，重拉前 UI 也不会再显示成未回
                x.feedStatus = rr.verified ? '已回复' : '已回复(被折叠)';
                x.prevReply = msg;
                var inp = out.querySelector('[data-feedmsg="' + i + '"]')
                if (inp) inp.value = ''
                if (state._cwSticker) { state._cwSticker = null; var sE = panel.querySelector('#dk-vr-cw-sticker-st'); if (sE) sE.textContent = '未选 —— 选中后本页所有评论/回复都会带上这张图'; var sB = panel.querySelector('#dk-vr-cw-sticker'); if (sB) sB.textContent = '🎞 评论带表情包' }
              }
            }
          })
        }
        var cwList = panel.querySelector('#dk-vr-cw-list')
        if (cwList) cwList.onclick = async function () {
          var out = panel.querySelector('#dk-vr-cw-out')
          var r = await apiPost('bili', { action: 'comment-replied' })
          var out2 = out; if (out2) {
            var items = (r && r.items) || []
            out2.innerHTML = '<b>已回复/已出草稿台账（' + items.length + ' 条，回复过的不二次回复）</b>' + (items.length ?
              items.map(function (x) { return '<div style="border-bottom:1px dashed #eee;padding:2px 0"><span style="color:#868e96">' + new Date(Number(x.at) || 0).toLocaleString() + '</span> <b>' + esc(x.kind === 'reply' ? '已回复' : x.kind === 'shadowed' ? '已发(折叠)' : '草稿') + '</b>：' + esc(x.text || '') + '</div>' }).join('')
              : '<span style="color:#999">（空）</span>')
          }
        }
        var cwDy = panel.querySelector('#dk-vr-dy-go')
        if (cwDy) cwDy.onclick = async function () {
          var url = (panel.querySelector('#dk-vr-dy-url') || {}).value || ''
          if (!url) { cwRender.call(null, { ok: false, error: '先粘抖音视频链接/分享文本' }); return }
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>读抖音评论中…（a_bogus 本地签名，几秒；风控冷却时会明说）</i>'
          cwRender(await apiPost('bili', { action: 'douyin-comment-watch', url: url }))
        }
        // [qqbot-mod] dy-patrol 2026-10-30：手动巡检互动消息 → 没出过草稿的自动生成回复草稿
        function douyinReasonText(r) {
          var reason = String((r && r.reason) || '')
          var map = {
            missing_credential: '还没保存抖音 Cookie，去账号管理粘贴后可恢复',
            not_logged_in: '评论接口明确未登录，请核对评论账号授权。创作者投稿单独检测',
            write_auth_paused: '互动可读，原评论写入授权已被拒绝，已暂停重复提交。更新评论授权后自动复查',
            no_permission: '登录未必失效：当前账号没有评论权限或被平台拒绝（HTTP 403），请手动核对',
            risk_control: '触发平台验证/风控，请按官方流程完成验证并等冷却',
            rate_limited: '平台限流，已暂停，稍后再试',
            network: '网络异常，稍后自动重试',
            non_json: '接口返回非 JSON（可能触发验证/页面变化），请先核对，勿重复发送',
            schema_changed: '接口结构变化，请先核对',
            result_unknown: '发送结果未知，先核对作品评论区，勿重复发送',
            missing_receipt: '平台响应缺少评论回执，先核对，勿重复发送',
            credential_changed: '凭据在任务中刷新，已暂停本次发送；确认同一账号后下一轮有限恢复',
            identity_unknown: '凭据变化但无法确认仍是同一账号，已暂停，请重新检测',
            account_mismatch: '检测到账号切换，已停止，旧账号内容不会发到新账号',
            model_failed: '模型生成失败，本轮未发送',
            draft_failed: '草稿保存失败，未发送',
            receipt_save_failed: '已发送但回执保存失败，先核对台账，勿重复发送',
            signer_unavailable: '本地签名库不可用',
          }
          var t = map[reason] || String((r && r.error) || '未知错误')
          return (reason ? ('[' + reason + '] ') : '') + t + ((r && r.action) ? (' · ' + r.action) : '')
        }
        function douyinChecksHtml(r) {
          var c = (r && r.checks) || {}
          function tri(v, good, bad) { return v === true ? good : (v === false ? bad : '未测') }
          return '账号 ' + esc((r && r.accountTag) || '未知') + ' · 自检 ' + tri(c.selfCheck, '✓', '✗')
            + ' · 读互动 ' + (c.read === true ? '✓' : (c.read === false ? '✗' : '未测'))
            + ' · 发评论 ' + tri(c.write, '✓ 已验证可写', '✗ 写入失败')
        }
        var cwDyPatrol = panel.querySelector('#dk-vr-dy-patrol')
        if (cwDyPatrol) cwDyPatrol.onclick = async function () {
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>巡检互动消息中…（拉通知流 + 给新评论写文案，一条几秒）</i>'
          cwDyPatrol.disabled = true
          var r = await apiPost('bili', { action: 'douyin-patrol', maxNew: 3 }, 180000).catch(function (e) { return { ok: false, error: e.message } })
          cwDyPatrol.disabled = false
          if (!r || !r.ok) {
            if (out) out.innerHTML = '<span style="color:#c2410c">巡检未完成：' + esc(douyinReasonText(r)) + '</span>'
            return
          }
          if (out) out.innerHTML = '<div style="font-weight:700;font-size:12px;margin:2px 0">⚡ 巡检完成：互动 ' + (r.checked || 0) + ' 条，待写 ' + (r.pending || 0) + ' 条，实际落盘草稿 ' + (r.drafted || 0) + ' 条，已发 ' + (r.sent || 0) + ' 条</div>'
            + '<div style="font-size:10.5px;color:#667085;margin-bottom:2px">' + douyinChecksHtml(r) + (r.paused ? (' · <span style="color:#b54708">本轮已暂停：' + esc(douyinReasonText(r)) + '</span>') : '') + '</div>'
            + (r.results || []).map(function (x) {
              return '<div style="border:1px solid #eef0f4;border-radius:6px;padding:4px 6px;margin:3px 0">'
                + '<b style="color:#475467">' + esc(x.user || '抖音网友') + '</b>'
                + (x.error ? '<span style="color:#c2410c;font-size:10.5px"> [' + esc(x.reason || 'error') + '] ' + esc(x.error) + '</span>' : (x.sent ? '<span style="color:#2f9e44;font-size:10.5px"> [已发✓]</span>' : (x.drafted ? '<span style="color:#b54708;font-size:10.5px"> [草稿已落盘]</span>' : '')))
                + '<div style="color:#344054;white-space:pre-wrap">' + esc(x.comment || '') + '</div>'
                + '<div style="color:#1c7ed6;font-size:11px">草稿：' + esc(x.reply || '') + '</div>'
                + '</div>'
            }).join('')
            + '<div style="font-size:10.5px;color:#667085">' + esc(r.note || '草稿已存进待审队列；去「📋 查看待处理」查看积压') + '</div>'
        }
        var cwDyRecheck = panel.querySelector('#dk-vr-dy-recheck')
        if (cwDyRecheck) cwDyRecheck.onclick = async function () {
          var st = panel.querySelector('#dk-vr-dy-status')
          if (st) st.textContent = '重新检测中…（自检 + 只读一次互动消息，不改已读、不发评论）'
          cwDyRecheck.disabled = true
          var r = await apiPost('bili', { action: 'comment-access-check', platform: 'douyin' }, 60000).catch(function (e) { return { ok: false, reason: 'network', error: e.message } })
          cwDyRecheck.disabled = false
          if (!st) return
          st.innerHTML = douyinChecksHtml(r) + ' · ' + esc(r && r.reason === 'ok' ? '检测完成' : douyinReasonText(r))
          st.style.color = (r && r.ok) ? '#2f9e44' : '#c2410c'
        }
        var cwDyPending = panel.querySelector('#dk-vr-dy-pending')
        if (cwDyPending) cwDyPending.onclick = async function () {
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>读取待处理队列中…</i>'
          var r = await apiPost('bili', { action: 'douyin-pending', limit: 30 }, 30000).catch(function (e) { return { ok: false, error: e.message } })
          if (!r || !r.ok) { if (out) out.innerHTML = '<span style="color:#c2410c">读取待处理失败：' + esc((r && r.error) || '?') + '</span>'; return }
          var items = r.items || []
          if (!items.length) { if (out) out.innerHTML = '<span style="color:#999">（没有待处理草稿）</span>'; return }
          out.innerHTML = '<div style="font-weight:700;font-size:12px;margin:2px 0">📋 待处理草稿（' + items.length + ' 条；已发未确认/缺身份依据的留待人工核对，不会自动重发）</div>'
            + items.map(function (x) {
              return '<div style="border:1px solid #eef0f4;border-radius:6px;padding:4px 6px;margin:3px 0">'
                + '<b>' + esc(x.user || '抖音网友') + '</b>'
                + (x.retryable ? '<span style="color:#b54708;font-size:10.5px"> [可在恢复后补答 · ' + esc(x.reason || 'auth') + ']</span>' : '<span style="color:#667085;font-size:10.5px"> [待人工核对]</span>')
                + (!x.hasAccountBasis ? '<span style="color:#98a2b3;font-size:10.5px"> [旧草稿·缺身份依据]</span>' : '')
                + '<div style="color:#344054;white-space:pre-wrap">' + esc(x.comment || '') + '</div>'
                + '<div style="color:#1c7ed6;font-size:11px">草稿：' + esc(x.draftText || '') + '</div>'
                + '</div>'
            }).join('')
        }
        var cwDyAcct = panel.querySelector('#dk-vr-dy-acct')
        if (cwDyAcct) cwDyAcct.onclick = function () {
          state.tab = 'bili'
          try { paintBody(); bindBodyEvents() } catch (eA) {}
        }
        // [qqbot-mod] 2026-10-30 运营中心「发动态」——以前只有聊天指令能发，浮窗发不了
        var dynPostBtn = panel.querySelector('#dk-dyn-post')
        if (dynPostBtn) dynPostBtn.onclick = async function () {
          var txt = (panel.querySelector('#dk-dyn-text') || {}).value || ''
          var hint = panel.querySelector('#dk-dyn-hint')
          if (!txt.trim()) { if (hint) { hint.style.color = '#c2410c'; hint.textContent = '先写点内容再发'; } return }
          if (!confirm('确认发这条 B 站动态？（发出去就是公开的）')) return
          dynPostBtn.disabled = true
          if (hint) { hint.style.color = '#667085'; hint.textContent = '发送中…' }
          var r = await apiPost('bili', { action: 'bili-dyn-post', text: txt }, 60000).catch(function (e) { return { ok: false, error: e.message } })
          dynPostBtn.disabled = false
          if (hint) {
            hint.style.color = r && r.ok ? '#2f9e44' : '#c2410c'
            hint.innerHTML = (r && r.ok)
              ? '已发出 ✓ <a href="https://t.bilibili.com/' + esc(r.dynamicId || '') + '" target="_blank" style="color:#1c7ed6">打开动态</a>（可在「📰 动态」里删）'
              : '发送失败：' + esc((r && (r.error || (r.err && r.err.human) || r.err)) || '?')
          }
          if (r && r.ok) { var ta = panel.querySelector('#dk-dyn-text'); if (ta) ta.value = '' }
        }
        var cwDyFeed = panel.querySelector('#dk-vr-dy-feed')
        if (cwDyFeed) cwDyFeed.onclick = async function () {
          // [qqbot-mod] dy-interact 2026-10-29：抖音「互动消息」——消息中心式，
          //   谁评论/回复了我全在这；回复终点=小蓝写文案→复制→人去视频页手发
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>读抖音互动消息中…（消息中心接口，几秒）</i>'
          var r = await apiPost('bili', { action: 'douyin-feed', count: 15 }, 60000)
          if (!r || !r.ok) {
            if (out) out.innerHTML = '<span style="color:#c2410c">读取未完成：' + esc(douyinReasonText(r)) + '</span>'
            return
          }
          var rows = r.rows || []
          if (!rows.length) { if (out) out.innerHTML = '<span style="color:#999">' + esc(r.note || '（还没有新的互动消息）') + '</span>'; return }
          out.innerHTML = '<div style="font-weight:700;font-size:12px;margin:2px 0">💬 抖音互动消息（' + rows.length + ' 条 · 回复=小蓝写文案，你复制手动发）</div>'
            + rows.map(function (x, i) {
              return '<div style="border:1px solid #eef0f4;border-radius:6px;padding:4px 6px;margin:3px 0">'
                + '<b style="color:#475467">' + esc(x.user || '抖音网友') + '</b>'
                + '<span style="color:#98a2b3;font-size:10.5px"> ' + (x.at ? new Date(x.at).toLocaleString() : '') + '</span>'
                + (x.sent ? '<span style="color:#2f9e44;font-size:10.5px;font-weight:700"> [已发✓]</span>' : (x.draftText ? '<span style="color:#b54708;font-size:10.5px;font-weight:700"> [有草稿]</span>' : ''))
                + '<div style="color:#344054;white-space:pre-wrap">' + esc(x.text || '（图片/表情，无文字）') + '</div>'
                + (x.draftText ? '<div style="color:#1c7ed6;font-size:11px">草稿：' + esc(x.draftText) + '</div>' : '')
                + (x.awemeId
                  ? '<div style="display:flex;gap:4px;margin:3px 0;align-items:center;flex-wrap:wrap">'
                    + '<input data-fdmsg="' + i + '" placeholder="小蓝写完填这里，也可自己改" style="flex:1;min-width:170px;font-size:11.5px;padding:3px 5px;border:1px solid #d0d5dd;border-radius:5px">'
                    + '<button class="dk-btn" data-fdgen="' + i + '" style="font-size:10.5px;padding:1px 7px">🪄 小蓝写</button>'
                    + '<button class="dk-btn ok" data-fdcopy="' + i + '" style="font-size:10.5px;padding:1px 7px">📋 复制去发</button>'
                    + '<a href="' + esc(x.videoUrl) + '" target="_blank" style="font-size:10.5px;color:#7aa2f7">▶ 视频页</a>'
                    + '</div>'
                  : '<div style="color:#98a2b3;font-size:10.5px">（定位信息不全，去抖音 App 里回）</div>')
                + '<div data-fdst="' + i + '" style="font-size:10.5px;color:#667085"></div>'
                + '</div>'
            }).join('')
          out.querySelectorAll('[data-fdgen]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-fdgen'))
              var x = rows[i]; if (!x) return
              b.disabled = true
              var st = out.querySelector('[data-fdst="' + i + '"]')
              if (st) st.textContent = '小蓝在想怎么接…（云端几秒）'
              var rr = await apiPost('bili', { action: 'douyin-gen', awemeId: x.awemeId, cid: x.cid, user: x.user, comment: x.text, via: 'cloud' }, 120000).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (rr && rr.ok && rr.text) {
                var inp = out.querySelector('[data-fdmsg="' + i + '"]')
                if (inp) inp.value = rr.text
                x.draftText = rr.text
                if (st) st.textContent = '✓ 文案已生成并存进待审队列（不满意再点一次）'
              } else if (st) st.textContent = '生成失败：' + ((rr && rr.error) || '?')
            }
          })
          out.querySelectorAll('[data-fdcopy]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-fdcopy'))
              var x = rows[i]; if (!x) return
              var msg = (out.querySelector('[data-fdmsg="' + i + '"]') || {}).value || x.draftText || ''
              var st = out.querySelector('[data-fdst="' + i + '"]')
              if (!msg.trim()) { if (st) st.textContent = '没有文案可复制——先点「🪄 小蓝写」或自己写一句'; return }
              try { await navigator.clipboard.writeText(msg); if (st) st.textContent = '✓ 已复制——去视频页粘进评论框发出去' }
              catch (e) { if (st) st.textContent = '复制失败（浏览器限制）：手动选中输入框里的文字 Ctrl+C' }
            }
          })
        }
        var cwDyInbox = panel.querySelector('#dk-vr-dy-inbox')
        if (cwDyInbox) cwDyInbox.onclick = async function () {
          // [qqbot-mod] dy-inbox 2026-10-29：抖音收件箱 —— 贴过一次链接的视频评论全在这，
//   这里只是评论速览与文案辅助；真实回复到评论中心的待审批队列，由同一回执服务发送。
          var out = panel.querySelector('#dk-vr-cw-out')
          if (out) out.innerHTML = '<i>读抖音收件箱中…（关注清单里的视频逐个拉评论，几秒~十几秒）</i>'
          var r = await apiPost('bili', { action: 'douyin-inbox', limit: 12 }, 90000)
          if (!r || !r.ok) { if (out) out.innerHTML = '<span style="color:#c2410c">读取失败：' + esc((r && r.error) || '?') + '</span>'; return }
          var items = r.items || []
          if (!items.length) { if (out) out.innerHTML = '<span style="color:#999">' + esc(r.note || '（收件箱是空的）') + '</span>'; return }
out.innerHTML = '<div style="font-weight:700;font-size:12px;margin:2px 0">🎵 抖音收件箱（' + items.length + ' 条评论 · 写文案后可复制；回执发送在评论中心审批）</div>'
            + (r.errors && r.errors.length ? '<div style="color:#b54708;font-size:10.5px">' + r.errors.length + ' 个视频没拉到（' + esc((r.errors[0] || {}).error || '') + '）</div>' : '')
            + items.map(function (x, i) {
              return '<div style="border:1px solid #eef0f4;border-radius:6px;padding:4px 6px;margin:3px 0">'
                + '<b style="color:#475467">' + esc(x.user || '抖音网友') + '</b>'
                + '<span style="color:#98a2b3;font-size:10.5px"> 评论了《' + esc(x.title || x.awemeId) + '》 · ' + (x.at ? new Date(x.at).toLocaleString() : '') + ' · 👍' + (x.likes || 0) + '</span>'
                + (x.sent ? '<span style="color:#2f9e44;font-size:10.5px;font-weight:700"> [已发✓]</span>' : (x.draftText ? '<span style="color:#b54708;font-size:10.5px;font-weight:700"> [有草稿]</span>' : ''))
                + '<div style="color:#344054;white-space:pre-wrap">' + esc(x.comment || '') + '</div>'
                + (x.draftText ? '<div style="color:#1c7ed6;font-size:11px">草稿：' + esc(x.draftText) + '</div>' : '')
                + '<div style="display:flex;gap:4px;margin:3px 0;align-items:center;flex-wrap:wrap">'
                + '<input data-dymsg="' + i + '" placeholder="小蓝写完填这里，也可自己改" style="flex:1;min-width:170px;font-size:11.5px;padding:3px 5px;border:1px solid #d0d5dd;border-radius:5px">'
                + '<button class="dk-btn" data-dygen="' + i + '" style="font-size:10.5px;padding:1px 7px">🪄 小蓝写</button>'
                + '<button class="dk-btn ok" data-dycopy="' + i + '" style="font-size:10.5px;padding:1px 7px">📋 复制去发</button>'
                + '<a href="' + esc(x.videoUrl) + '" target="_blank" style="font-size:10.5px;color:#7aa2f7">▶ 视频页</a>'
                + '</div><div data-dyst="' + i + '" style="font-size:10.5px;color:#667085"></div>'
                + '</div>'
            }).join('')
          out.querySelectorAll('[data-dygen]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-dygen'))
              var x = items[i]; if (!x) return
              b.disabled = true
              var st = out.querySelector('[data-dyst="' + i + '"]')
              if (st) st.textContent = '小蓝在想怎么接…（云端几秒，本地十来秒）'
              var rr = await apiPost('bili', { action: 'douyin-gen', awemeId: x.awemeId, cid: x.cid, user: x.user, comment: x.comment, title: x.title, via: 'cloud' }, 120000).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (rr && rr.ok && rr.text) {
                var inp = out.querySelector('[data-dymsg="' + i + '"]')
                if (inp) inp.value = rr.text
                x.draftText = rr.text
                if (st) st.textContent = '✓ 文案已生成并存进待审队列（不满意再点一次，或自己改）'
              } else if (st) st.textContent = '生成失败：' + ((rr && rr.error) || '?')
            }
          })
          out.querySelectorAll('[data-dycopy]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-dycopy'))
              var x = items[i]; if (!x) return
              var msg = (out.querySelector('[data-dymsg="' + i + '"]') || {}).value || x.draftText || ''
              var st = out.querySelector('[data-dyst="' + i + '"]')
              if (!msg.trim()) { if (st) st.textContent = '没有文案可复制——先点「🪄 小蓝写」或自己写一句'; return }
              try { await navigator.clipboard.writeText(msg); if (st) st.textContent = '✓ 已复制——去视频页粘进评论框发出去；发完回来这里的状态下次刷新时会照旧（抖音无法自动感知你发没发）' }
              catch (e) { if (st) st.textContent = '复制失败（浏览器限制）：手动选中输入框里的文字 Ctrl+C' }
            }
          })
        }
      }
      function bindLlmButtons() {
        var b = panel && panel.querySelector('#dk-llm-refresh')
        if (b) b.onclick = loadLlm
        var ld = panel && panel.querySelector('#dk-llm-load')
        if (ld) ld.onclick = function () { ld.disabled = true; llmControl('load', 30).then(function () { ld.disabled = false }) }
        var ex = panel && panel.querySelector('#dk-llm-extend')
        if (ex) ex.onclick = function () { llmControl('extend', 30) }
        var ul = panel && panel.querySelector('#dk-llm-unload')
        ;['strata-pause','strata-resume'].forEach(function (action) {
          var btn = panel && panel.querySelector('#dk-' + action)
          if (btn) btn.onclick = function () { btn.disabled = true; llmControl(action).finally(function () { btn.disabled = false }) }
        })
        if (ul) ul.onclick = function () { llmControl('unload') }
        var rs = panel && panel.querySelector('#dk-llm-reset')
        if (rs) rs.onclick = function () { llmControl('reset') }
      }
      function bindLlmCard() {
        loadLlm()
        bindLlmButtons()
        // [qqbot-mod] models-manage：判定模型下载/卸载（事件委托，重绘不丢）
        if (!panel._modelsBound) {
          panel._modelsBound = 1
          panel.addEventListener('click', function (ev) {
            var t = ev.target
            var add = t && t.getAttribute && t.getAttribute('data-mmodel-add')
            var del = t && t.getAttribute && t.getAttribute('data-mmodel-del')
            if (add) { t.disabled = true; modelsOp('download', add) }
            else if (del) {
              // [qqbot-mod] arm-confirm：两段式（原 confirm 在 webview 可能无响应）
              dkArmConfirm(t, '⚠ 确认卸载？', function () { modelsOp('remove', del) })
            }
          })
        }
        loadModels()
      }
      // ── 🐋 陪伴·桌宠双形态（补丁 pet-companion v2 2026-10-31） ──
      // 数据来自 hooks/pet-panel.mjs（/api/qqbot-settings/pet-anim）：
      //   GET  → {form, forms:[{id,label,emoji,petId,active}], anims:[{name,label}], petOn}
      //   POST → {action:'switch-form',target} / {action:'random'} / {name} / {action:'pet-display',on}
      // 视频素材走 dsh-pet 的 /dsh-pet-7340/thumb/<petId>/<动画名>.webm（要 ?token=，从地址栏取）。
      // 2026-11-07 重构：单实例双视频层 + rev 判重。
      // 旧版每次 petRefresh 都 box.innerHTML 重建 <video>、每次都改 src、onended 再改一遍 src，
      // 叠加 switchForm 中间态 mixed 与 5 秒轮询 → 小蓝一直重绘/闪烁。
      var PET_STATE = { form: 'xiaolan', forms: [], anims: [], states: [], outfits: [], rev: '', petOn: null, lastAnim: '', layer: 0, timer: null, inflight: false }
      function petMediaUrl(formId, name) {
        // 2026-11-01：改走 pet-panel.mjs 的服务端代理（不依赖地址栏 token ——
        // 以前直连 dsh-pet /thumb 取不到 token 时视频永远空白，这就是「完全不显示」的根因）
        return '/api/qqbot-settings/pet-media?form=' + encodeURIComponent(formId) + '&name=' + encodeURIComponent(name)
      }
      function petOutfitUrl(formId, outfit) {
        return '/api/qqbot-settings/pet-outfit-preview?form=' + encodeURIComponent(formId) + '&outfit=' + encodeURIComponent(outfit) + '&t=' + Date.now()
      }
      function petCompanionHtml() {
        if (!modOn('pet', true)) return ''
        var html = '<div style="border:1px solid #d9ecff;border-radius:10px;padding:6px 8px;margin:4px 0;background:#fbfdff">'
        html += '<div class="dk-row" style="font-weight:700;font-size:13px;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 2px">'
          + '<span>🐋 桌宠陪伴</span>'
          + '<span class="q-pill ok">零模型 · 纯动作</span>'
          + '<button class="dk-btn" id="dk-pet-page" style="font-size:12px;padding:2px 10px">↗ 打开完整页</button>'
          + '<button class="dk-btn" id="dk-pet-toggle" style="font-size:12px;padding:2px 10px;margin-left:auto">⏻ 关闭桌宠</button>'
          + '</div>'
        html += '<div id="dk-pet-box"><div class="dk-msg" style="font-size:11px;color:#888">桌宠面板加载中…（宿主没启动时会提示原因，不会一直空着）</div></div>'
        html += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6;margin:4px 0 0">状态按钮：待机 / 抚摸 / 说话 / 挥手（1.9 秒后自动回待机）；右上按钮整体开关桌宠；「打开完整页」进入大屏实时页（手机用上面的「📱 手机打开」或 QQ 发 /陪伴）。</div>'
        html += '<div id="dk-invite" style="margin:6px 0 0"><div class="dk-msg" style="font-size:11px;color:#888">邀请信息加载中…</div></div>'
        html += '</div>'
        return html
      }
      function petStatus(t) {
        var el = panel && panel.querySelector('#dk-pet-status')
        if (el) el.textContent = String(t || '')
      }
      function petLabel(t) {
        var el = panel && panel.querySelector('#dk-pet-stateLabel')
        if (el) el.textContent = String(t || '')
      }
      function petIdleState() {
        var ss = PET_STATE.states || []
        for (var i = 0; i < ss.length; i++) if (ss[i].state === 'idle') return ss[i]
        return ss[0] || null
      }
      function petStateLabel(k) {
        var ss = PET_STATE.states || []
        for (var i = 0; i < ss.length; i++) if (ss[i].state === k) return ss[i].label || k
        return k
      }
      /** 只在首次（或面板被重建时）建 DOM，之后永远不重建 <video> */
      function petBuild() {
        var box = panel && panel.querySelector('#dk-pet-box')
        if (!box) return
        var videoStyle = 'position:absolute;inset:0;width:100%;height:100%;object-fit:contain;'
          + 'opacity:0;transition:opacity .32s ease;pointer-events:none'
        box.innerHTML = '<div class="dk-row" id="dk-pet-forms" style="gap:6px;flex-wrap:wrap;margin:4px 0"></div>'
          + '<div class="dk-row" style="gap:10px;align-items:flex-start;flex-wrap:wrap;margin:4px 0">'
          + '<div style="flex:none;width:128px">'
          + '<div id="dk-pet-stage" style="position:relative;width:128px;height:128px;border-radius:12px;overflow:hidden;'
          + 'background:radial-gradient(circle at 50% 35%,#ffffff,#eef4ff 70%,#e3ecfa);box-shadow:0 6px 18px #b9cbe733;'
          + 'transition:opacity .3s ease">'
          + '<video id="dk-pet-video-a" autoplay muted playsinline style="' + videoStyle + '"></video>'
          + '<video id="dk-pet-video-b" autoplay muted playsinline style="' + videoStyle + '"></video>'
          + '<span id="dk-pet-fx" style="position:absolute;left:50%;top:8%;transform:translateX(-50%);font-size:22px;'
          + 'opacity:0;transition:opacity .25s ease;pointer-events:none"></span>'
          + '</div>'
          + '<img id="dk-pet-outfit" alt="皮肤预览" style="width:128px;border-radius:10px;margin-top:6px;display:none">'
          + '</div>'
          + '<div style="flex:1;min-width:200px">'
          + '<div class="dk-row" id="dk-pet-states" style="gap:6px;flex-wrap:wrap;margin:2px 0"></div>'
          + '<div class="dk-row" id="dk-pet-outfits" style="gap:6px;flex-wrap:wrap;margin:4px 0 2px"></div>'
          + '<div class="dk-msg" id="dk-pet-stateLabel" style="font-size:11px;color:#7a6;line-height:1.5;margin:2px 0">待机中</div>'
          + '<div class="dk-msg" id="dk-pet-status" style="font-size:11px;color:#888;line-height:1.5;margin:4px 0 0">'
          + '点状态按钮 = 桌面上的桌宠立刻做对应动作（不调用任何模型）。左边是预览；切形态只换一次源，不再闪。</div>'
          + '</div></div>'
        PET_STATE.lastAnim = ''
        PET_STATE.layer = 0
      }
      function petRenderForms() {
        var box = panel && panel.querySelector('#dk-pet-box')
        var el = box && box.querySelector('#dk-pet-forms')
        if (!el) return
        var h = '<span style="font-size:11px;color:#888">形态：</span>'
        for (var i = 0; i < PET_STATE.forms.length; i++) {
          var x = PET_STATE.forms[i]
          h += '<button class="dk-btn" data-pet-form="' + esc(x.id) + '" style="font-size:12px;padding:2px 10px'
            + (x.active ? ';font-weight:700' : '') + '">' + esc(x.emoji + ' ' + x.label) + (x.active ? '（当前）' : '') + '</button>'
        }
        el.innerHTML = h
      }
      function petRenderStates() {
        var box = panel && panel.querySelector('#dk-pet-box')
        var el = box && box.querySelector('#dk-pet-states')
        if (!el) return
        var h = ''
        for (var i = 0; i < PET_STATE.states.length; i++) {
          var s = PET_STATE.states[i]
          h += '<button class="dk-btn" data-pet-state="' + esc(s.state) + '" data-pet-anim="' + esc(s.anim) + '"'
            + ' style="font-size:12px;padding:2px 10px">' + esc(s.label) + '</button>'
        }
        h += '<button class="dk-btn" id="dk-pet-random" style="font-size:12px;padding:2px 10px">🎲 逗逗TA</button>'
        el.innerHTML = h
      }
      function petRenderOutfits() {
        var box = panel && panel.querySelector('#dk-pet-box')
        var el = box && box.querySelector('#dk-pet-outfits')
        if (!el) return
        var outs = PET_STATE.outfits || []
        if (!outs.length) { el.innerHTML = ''; return }
        var h = '<span style="font-size:11px;color:#888">皮肤：</span>'
        var active = null
        for (var i = 0; i < outs.length; i++) {
          var o = outs[i]
          if (o.active) active = o
          h += '<button class="dk-btn" data-pet-outfit="' + esc(o.id) + '" style="font-size:12px;padding:2px 10px'
            + (o.active ? ';font-weight:700' : '') + '">' + esc(o.name) + (o.active ? ' ✓' : '') + '</button>'
        }
        el.innerHTML = h
        var img = box.querySelector('#dk-pet-outfit')
        if (img) {
          if (active && active.built) { img.src = petOutfitUrl(PET_STATE.form, active.id); img.style.display = 'block' }
          else img.style.display = 'none'
        }
      }
      function petRender() {
        var box = panel && panel.querySelector('#dk-pet-box')
        if (!box) return
        if (!box.querySelector('#dk-pet-stage')) petBuild()
        petRenderForms()
        petRenderStates()
        petRenderOutfits()
      }
      /**
       * 双视频层交叉淡入：同动画/同形态不重设 src（这是旧版闪烁的主因）。
       * loop=true 用于待机（视频原生循环，不再靠 onended 递归换源）。
       */
      function petPlay(name, loop, fx) {
        var box = panel && panel.querySelector('#dk-pet-box')
        if (!box || !name) return
        var a = box.querySelector('#dk-pet-video-a')
        var b = box.querySelector('#dk-pet-video-b')
        if (!a || !b) return
        var fid = PET_STATE.form || 'xiaolan'
        var nxt = PET_STATE.layer ? a : b
        var cur = PET_STATE.layer ? b : a
        nxt.loop = !!loop
        if (nxt.dataset.n !== name || nxt.dataset.f !== fid || !nxt.getAttribute('src')) {
          nxt.dataset.n = name
          nxt.dataset.f = fid
          nxt.src = petMediaUrl(fid, name)
        }
        nxt.style.opacity = '1'
        cur.style.opacity = '0'
        PET_STATE.layer = PET_STATE.layer ? 0 : 1
        PET_STATE.lastAnim = name
        if (cur.pause) cur.pause()
        if (nxt.play) { try { var playResult=nxt.play();if(playResult && playResult.catch)playResult.catch(function(){}) } catch (ePV) { } }
        var fxEl = box.querySelector('#dk-pet-fx')
        if (fxEl) {
          fxEl.textContent = fx || ''
          fxEl.style.opacity = fx ? '1' : '0'
          if (fx) setTimeout(function () { if (fxEl) fxEl.style.opacity = '0' }, 1300)
        }
      }
      function petIdleSoon(ms) {
        if (PET_STATE.timer) clearTimeout(PET_STATE.timer)
        PET_STATE.timer = setTimeout(function () {
          var i = petIdleState()
          if (i) { petPlay(i.anim, true, ''); petLabel('待机中') }
        }, ms)
      }
      function petFxFor(k) {
        return ({ pet: '💗', talk: '💬', wave: '✨', point: '👉', pickup: '😵' })[k] || ''
      }
      // ── 邀请共享（2026-11-01 主人要求：密钥版/免密钥版两个入口，密钥可见可复制）──
      function inviteRender(d) {
        var el = panel && panel.querySelector('#dk-invite')
        if (!el) return
        if (!d || !d.ok) {
          el.innerHTML = '<div class="dk-msg" style="font-size:11px;color:#888">🔗 邀请共享不可用：' + esc((d && d.message) || '网关未部署') + '</div>'
          return
        }
        var free = d.freeMode === true
        var modeBtn = free
          ? '<button class="dk-btn" id="dk-inv-free" style="font-size:12px;padding:2px 10px;background:#fff2f0;border-color:#dba;color:#c66">🔒 关闭免密钥（恢复验码）</button>'
          : '<button class="dk-btn" id="dk-inv-free" style="font-size:12px;padding:2px 10px">🔓 免密钥邀请（限 1 人直进）</button>'
        el.innerHTML = '<div class="dk-msg" style="font-size:12px;font-weight:700;margin:2px 0">🔗 邀请共享桌宠 <span style="font-weight:400;color:#888;font-size:11px">（在线 ' + (d.seatsUsed == null ? '?' : d.seatsUsed) + '/' + esc(String(d.seatsMax == null ? 1 : d.seatsMax)) + ' 人）</span></div>'
          + '<div class="dk-msg" style="font-size:11px;color:#556;line-height:1.7;margin:2px 0;word-break:break-all">链接：<a href="' + esc(d.url) + '" target="_blank" rel="noopener">' + esc(d.url) + '</a><br>访问码：<b id="dk-inv-key">' + esc(d.key || '（免密钥模式无需访问码）') + '</b></div>'
          + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;margin:4px 0">'
          + '<button class="dk-btn" id="dk-inv-copy" style="font-size:12px;padding:2px 10px">📋 复制有密钥邀请</button>'
          + modeBtn
          + '<button class="dk-btn" id="dk-inv-reset" style="font-size:12px;padding:2px 10px">♻️ 踢掉在线者</button>'
          + '</div>'
          + '<div class="dk-msg" style="font-size:11px;color:#99a;line-height:1.5;margin:2px 0 0">QQ 内打开受限时，请让对方长按链接选「浏览器打开」。免密钥模式下拿到链接即可进，仍限 1 人同时在线；随时可关闭恢复验码。</div>'
        el._data = d
      }
      function inviteRefresh() {
        fetch('/api/qqbot-settings/pet-share').then(function (r) { return r.json() }).then(function (d) { inviteRender(d) }).catch(function (e2) { inviteRender(null) })
      }
      function inviteCopy(d) {
        var t = '来看我的桌宠小蓝～（点右上角用浏览器打开）\n' + d.url + '\n访问码：' + (d.key || '（免密钥，直接进）')
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(t).then(function () { petShareMsg('已复制邀请（链接+访问码），发给对方即可') }, function () { fallbackCopy(t) })
        } else fallbackCopy(t)
      }
      function fallbackCopy(t) {
        try {
          var ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select()
          document.execCommand('copy'); document.body.removeChild(ta)
          petShareMsg('已复制邀请（链接+访问码），发给对方即可')
        } catch (e2) { petShareMsg('复制失败，请手动选中链接与访问码') }
      }
      function petShareMsg(t) {
        var el = panel && panel.querySelector('#dk-invite')
        if (!el) return
        var m = el.querySelector('.dk-msg:last-child')
        if (m) { m.textContent = t; m.style.color = '#2c8'; setTimeout(function () { inviteRefresh() }, 2600) }
      }
      function petRefresh(force) {
        if(!modOn('pet',true) || !panel || !panel.querySelector('#dk-pet-box')) return
        // 2026-11-01：8s 超时 + 4s 自动重试（以前 fetch 挂死就永远卡「加载中」，赶上宿主重启必现）
        // 2026-11-07：rev 不变就完全不重绘 —— 5 秒同步不再造成视频重建
        if (PET_STATE.inflight) return
        PET_STATE.inflight = true
        var ctl = (typeof AbortController === 'function') ? new AbortController() : null
        var timer = ctl && setTimeout(function () { try { ctl.abort() } catch (eRT) { } }, 8000)
        fetch('/api/qqbot-settings/pet-anim', ctl ? { signal: ctl.signal } : undefined).then(function (r) { return r.json() }).then(function (d) {
          if (timer) clearTimeout(timer)
          PET_STATE.inflight = false
          if (!d || !d.ok) {
            var emptyBox=panel && panel.querySelector('#dk-pet-box')
            if(emptyBox && !emptyBox.querySelector('#dk-pet-stage')){
              emptyBox.innerHTML='<div class="dk-msg">桌宠暂不可用，检查模块或宿主后再试。 <button class="dk-btn">重试</button></div>'
              emptyBox.querySelector('button').onclick=function(){petRefresh(true)}
            }else petStatus('桌宠接口没就绪（桌宠插件没跑起来）')
            return
          }
          var rev = d.rev || ''
          var sameRev = !force && PET_STATE.rev === rev
          var hasDom = !!(panel && panel.querySelector('#dk-pet-stage'))
          // key 才是注册表键（muu 的 petId 是 main，不能直接当 form 用）
          PET_STATE.form = (d.form && (d.form.key || d.form.id)) || 'xiaolan'
          PET_STATE.forms = d.forms || []
          PET_STATE.anims = d.anims || []
          PET_STATE.states = d.states || []
          PET_STATE.outfits = d.outfits || []
          PET_STATE.petOn = d.petOn
          PET_STATE.rev = rev
          var tg = panel && panel.querySelector('#dk-pet-toggle')
          if (tg) tg.textContent = (d.petOn === false) ? '⏻ 开启桌宠' : '⏻ 关闭桌宠'
          // 快照没变：不重建 DOM、不碰视频（旧版在这里整块重绘 → 闪）
          if (sameRev && hasDom) return
          petRender()
          var i = petIdleState()
          if (i && (!PET_STATE.lastAnim || force)) { petPlay(i.anim, true, ''); petLabel('待机中') }
          if (d.petOn === false) petStatus('桌宠当前处于关闭状态；点状态按钮会自动把它叫回来。')
        }).catch(function () {
          if (timer) clearTimeout(timer)
          PET_STATE.inflight = false
          var box = panel && panel.querySelector('#dk-pet-box')
          if (box && !box.querySelector('#dk-pet-stage')) {
            box.innerHTML = '<div class="dk-msg" style="font-size:11px;color:#b8860b;line-height:1.6">🐋 宿主连接中…（4 秒后自动重试；启动 DSH Desktop 后本面板自动恢复）</div>'
          } else {
            petStatus('宿主连接中…（4 秒后自动重试）')
          }
          if (panel) setTimeout(function () { petRefresh() }, 4000)
        })
      }
      var companionWindows = {}
      function showCompanionInside(url,name){
        var dlg=document.createElement('dialog')
        dlg.id='qqs-companion-view'
        dlg.style.cssText='width:min(1100px,96vw);height:92vh;max-width:96vw;max-height:96vh;padding:0;border:1px solid #326078;border-radius:16px;background:#091b2d;color:white;overflow:hidden;box-shadow:0 16px 80px #0007'
        dlg.innerHTML='<div style="display:flex;align-items:center;height:42px;gap:12px;padding:0 12px"><button type="button" style="color:inherit;background:#194762;border:none;border-radius:8px;padding:6px 12px;cursor:pointer">‹ 返回控制台</button><span>潮汐 · 陪伴</span><span role="status" style="margin-left:auto;font-size:12px">连接中…</span></div><iframe title="陪伴场景" style="display:block;border:0;width:100%;height:calc(100% - 42px)"></iframe>'
        var frame=dlg.querySelector('iframe')
        // 明确委托麦克风/摄像头/自动播放，避免内嵌页 getUserMedia 与朗读被权限策略拦下
        try{frame.setAttribute('allow','microphone; camera; autoplay; fullscreen')}catch(e){}
        dlg.querySelector('button').onclick=function(){dlg.close()}
        dlg.onclose=function(){
          if(companionWindows[name]===frame.contentWindow)delete companionWindows[name]
          // 离开场景先卸载内嵌页，立即释放麦克风/摄像头与在途 TTS
          try{frame.src='about:blank'}catch(e){}
          frame.remove()
          dlg.remove()
        }
        frame.onload=function(){
          var label=dlg.querySelector('[role=status]')
          try{
            var doc=frame.contentDocument
            label.textContent=doc && doc.querySelector('#app,#stage,#btnRecent')?'已打开':'页面未就绪，请检查模块或重载插件'
          }catch(e){label.textContent='请检查宿主页面权限'}
        }
        frame.src=url
        document.body.appendChild(dlg)
        dlg.showModal()
        companionWindows[name]=frame.contentWindow
      }
      function openCompanionPage(url,name,features) {
        var known=companionWindows[name]
        try {
          if(known && !known.closed && known.location.origin===location.origin && known.location.pathname===url.split(/[?#]/)[0]){
            if(name==='qqbot-face'){
              var recent=known.document.getElementById('recentPanel')
              var btn=known.document.getElementById('btnRecent')
              if(recent && btn && recent.hidden===(url.indexOf('panel=recent')>=0))btn.click()
            } else if(known.location.hash!==new URL(url,location.href).hash) {
              known.location.assign(url)
            }
            known.focus()
            return
          }
        }catch(e) {}
        var inside=typeof HTMLDialogElement!=='undefined' && HTMLDialogElement.prototype.showModal
        if(inside && /Electron\//i.test(navigator.userAgent)) return showCompanionInside(url,name)
        var win=null
        try {win=window.open(url,name,features)} catch(e) {}
        if(win){companionWindows[name]=win;win.focus();return}
        if(inside) return showCompanionInside(url,name)
        state.companionMsg='弹窗被拦截，请允许弹窗或使用手机打开。'
        renderCompanionRemoteBox()
      }
      function bindPetCompanion() {
        if (!panel) return
        if(modOn('pet',true) && panel.querySelector('#dk-pet-box')){
          petRefresh(true)
          inviteRefresh()
        }
        if (panel._petBound) return
        panel._petBound = 1
        // 事件委托挂 panel（仿 _modelsBound），body 重绘不丢
        panel.addEventListener('click', function (ev) {
          var t = ev.target
          if (!t || !t.getAttribute) return
          // ── 桌宠总开关（2026-11-01）──
          if (t.id === 'dk-pet-toggle') {
            if (t.disabled) return
            t.disabled = true
            var turningOn = (PET_STATE.petOn === false)
            apiPost('pet-anim', { action: 'pet-display', on: turningOn }, 15000).then(function (d) {
              t.disabled = false
              var stf = panel.querySelector('#dk-pet-status')
              if (stf) stf.textContent = (d && d.ok)
                ? (d.message || (turningOn ? '桌宠已开启' : '桌宠已关闭'))
                : ('✗ ' + ((d && (d.message || d.reason)) || '操作失败'))
              petRefresh()
            }).catch(function () { t.disabled = false })
            return
          }
          // ── 桌宠实时页：大屏看桌宠（沿用同一份 /pet 页面；手机走「📱 手机打开」或 /陪伴）──
          if (t.id === 'dk-pet-page') {
            var pu = '/api/qqbot-settings/pet'
            openCompanionPage(pu, 'qqbot-pet-page', 'width=760,height=860')
            return
          }
          // ── 面试官通话：独立窗口，走 interview-panel.mjs 的通话页（2026-11-08）──
          if (t.id === 'dk-interview-open') {
            var iu = '/api/qqbot-settings/interview'
            // 2026-12-24：固定 window name，连点两下只聚焦已有窗口，不开第二个
            var iw = window.open(iu, 'qqbot-interview', 'width=1000,height=780,menubar=no,toolbar=no,location=no,status=no')
            if (iw) { try { iw.focus() } catch (e) {} }
            else window.open(iu, '_blank')
            return
          }
          // ── 潮汐入口（2026-12-25）：继续练习 / 面对面 / 直播预演 / 日常 ──
          if (t.id === 'dk-tide-interview' || t.id === 'dk-tide-live') {
            var tu = '/api/qqbot-settings/interview' + (t.id === 'dk-tide-live' ? '#rehearsal' : '')
            openCompanionPage(tu, t.id==='dk-tide-live'?'qqbot-rehearsal':'qqbot-interview', 'width=1000,height=780')
            return
          }
          if (t.id === 'dk-tide-face' || t.id === 'dk-tide-daily') {
            var fu = '/api/qqbot-settings/interview/face' + (t.id === 'dk-tide-daily' ? '?panel=recent' : '')
            openCompanionPage(fu, 'qqbot-face', 'width=1000,height=780')
            return
          }
          var fm = t.getAttribute('data-pet-form')
          if (fm) {
            if (t.disabled) return
            t.disabled = true
            var stf = panel.querySelector('#dk-pet-status')
            var stage = panel.querySelector('#dk-pet-stage')
            if (stage) stage.style.opacity = '0.35'
            petStatus('换角中…')
            apiPost('pet-anim', { action: 'switch-form', target: fm }, 15000).then(function (d) {
              if (t) t.disabled = false
              if (stf) stf.textContent = (d && d.ok)
                ? ('✔ 已切换到 ' + (d.label || fm) + '（桌面换角中…）')
                : ('✗ ' + ((d && (d.message || d.reason)) || '切换失败'))
              // 等 dsh-pet 把 display 写回并重启 helper，再强制同步一次；期间视频保持旧帧，不闪白
              setTimeout(function () {
                if (stage) stage.style.opacity = '1'
                petRefresh(true)
              }, d && d.ok ? 900 : 0)
            }).catch(function () { if (t) t.disabled = false; if (stage) stage.style.opacity = '1' })
            return
          }
          // ── 邀请共享按钮（2026-11-01）──
          if (t.id === 'dk-inv-copy') {
            var inv = panel.querySelector('#dk-invite')
            if (inv && inv._data) inviteCopy(inv._data)
            return
          }
          if (t.id === 'dk-inv-free') {
            if (t.disabled) return
            t.disabled = true
            var turningFree = !(panel.querySelector('#dk-invite')._data && panel.querySelector('#dk-invite')._data.freeMode === true)
            apiPost('pet-share', { action: 'free-mode', on: turningFree }, 20000).then(function (d) {
              t.disabled = false
              petShareMsg((d && d.ok) ? (d.message || '已切换') : ('✗ ' + ((d && d.message) || '切换失败')))
              setTimeout(inviteRefresh, 1200)
            }).catch(function () { t.disabled = false })
            return
          }
          if (t.id === 'dk-inv-reset') {
            if (t.disabled) return
            t.disabled = true
            apiPost('pet-share', { action: 'reset-seat' }, 20000).then(function (d) {
              t.disabled = false
              petShareMsg((d && d.ok) ? (d.message || '已重置席位') : ('✗ ' + ((d && d.message) || '重置失败')))
              setTimeout(inviteRefresh, 1200)
            }).catch(function () { t.disabled = false })
            return
          }
          // 先换皮肤：只影响形象卡/预览，不动动画
          var outfit = t.getAttribute('data-pet-outfit')
          if (outfit) {
            if (t.disabled) return
            t.disabled = true
            apiPost('pet-anim', { action: 'switch-outfit', form: PET_STATE.form, outfit: outfit }, 12000).then(function (d) {
              if (t) t.disabled = false
              petStatus((d && d.ok) ? ('✔ 已换皮肤「' + (d.label || outfit) + '」') : ('✗ ' + ((d && (d.message || d.reason)) || '换皮肤失败')))
              if (d && d.ok) setTimeout(function () { petRefresh(true) }, 400)
            }).catch(function () { if (t) t.disabled = false })
            return
          }
          // 四态按钮：立即本地预览 + 同步桌面；结束 1.9s 自动回待机
          var stt = t.getAttribute('data-pet-state')
          var rnd = t.id === 'dk-pet-random'
          if (!stt && !rnd) return
          if (t.disabled) return
          t.disabled = true
          var label = rnd ? '随机动作' : petStateLabel(stt)
          petLabel(rnd ? '她在随便来一个…' : ('她在' + label + '…'))
          if (!rnd) {
            petPlay(t.getAttribute('data-pet-anim'), stt === 'idle', petFxFor(stt))
            if (stt !== 'idle') petIdleSoon(1900)
          }
          var p = rnd
            ? apiPost('pet-anim', { action: 'random' }, 8000)
            : apiPost('pet-anim', { action: 'state', state: stt, form: PET_STATE.form }, 8000)
          p.then(function (d) {
            if (t) t.disabled = false
            if (d && d.ok) {
              petStatus('✔ ' + label + ' 已同步到桌面')
              if (rnd && d.anim) { petPlay(d.anim, false, '✨'); petIdleSoon(2400) }
            } else {
              petStatus('✗ ' + ((d && (d.message || d.reason)) || '触发失败'))
            }
          }).catch(function () { if (t) t.disabled = false; petStatus('✗ 触发失败') })
        })
      }
      // ── 📱 手机打开（2026-12-25）：读写宿主 companion/* 路由；状态变了只重绘远程那块，不整页重绘 ──
      function companionCopyFallback(t, okMsg) {
        try {
          var ta = document.createElement('textarea')
          ta.value = t
          document.body.appendChild(ta)
          ta.select()
          document.execCommand('copy')
          document.body.removeChild(ta)
          state.companionMsg = okMsg
        } catch (e) { state.companionMsg = '复制失败，请长按链接手动复制' }
        renderCompanionRemoteBox()
      }
      function companionCopyText(t, okMsg) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(t).then(function () {
            state.companionMsg = okMsg
            renderCompanionRemoteBox()
          }, function () { companionCopyFallback(t, okMsg) })
        } else companionCopyFallback(t, okMsg)
      }
      function renderCompanionRemoteBox() {
        var el = panel && panel.querySelector('#dk-companion-remote-box')
        if (!el) return
        el.innerHTML = companionRemoteHtml()
        bindCompanionRemote()
      }
      function companionRefreshStatus() {
        api('companion/status').then(function (d) {
          if (d && d.ok) {
            state.companionStatus = d
            state.companionErr = ''
          } else {
            state.companionStatus = null
            state.companionErr = '远程打开状态读取失败：' + ((d && (d.message || d.error)) || '宿主还没加载陪伴面板（重启 DSH 后再试）')
          }
          renderCompanionRemoteBox()
        }).catch(function () {
          state.companionErr = '远程打开状态读取失败（宿主连接不上）'
          renderCompanionRemoteBox()
        })
      }
      function bindCompanionRemote() {
        var box = panel && panel.querySelector('#dk-companion-remote-box')
        if (!box) return
        var scene=box.querySelector('#dk-mobile-scene')
        if(scene) scene.onchange=function(){
          state.mobileScene=scene.value
          state.companionLink=null
          state.companionMsg='点击生成链接，或在手机 QQ 私聊发送 /陪伴 '+scene.options[scene.selectedIndex].text
          renderCompanionRemoteBox()
        }
        var save=box.querySelector('#dk-mobile-save')
        if(save) save.onclick=function(){
          save.disabled=true
          var origin=box.querySelector('#dk-mobile-origin').value.trim()
          apiPost('companion/config',{enabled:true,publicOrigin:origin},15000).then(function(d){
            if(d && d.ok){state.companionStatus=d;state.companionLink=null;state.companionMsg='地址已保存，请重新生成链接'}
            else state.companionMsg=(d&&d.message)||'地址保存失败'
            renderCompanionRemoteBox()
          }).catch(function(){state.companionMsg='未连接到宿主';renderCompanionRemoteBox()})
        }
        var rb = box.querySelector('#dk-companion-refresh')
        if (rb) rb.onclick = function () { state.companionMsg = ''; state.companionErr = ''; companionRefreshStatus() }
        var en = box.querySelector('#dk-companion-enable')
        var dis = box.querySelector('#dk-companion-disable')
        var toggle = en || dis
        if (toggle) toggle.onclick = function () {
          if (toggle.disabled) return
          toggle.disabled = true
          var want = !!en
          apiPost('companion/config', { enabled: want }, 20000).then(function (d) {
            toggle.disabled = false
            if (d && d.ok) {
              state.companionStatus = d
              state.companionErr = ''
              state.companionMsg = want ? '手机打开已开启' : '手机打开已关闭'
              if (!want) state.companionLink = null
            } else state.companionMsg = '切换失败：' + ((d && (d.message || d.error)) || '宿主没有响应')
            renderCompanionRemoteBox()
          }).catch(function () { toggle.disabled = false; state.companionMsg = '切换失败（宿主连接不上）'; renderCompanionRemoteBox() })
        }
        var lk = box.querySelector('#dk-companion-link')
        if (lk) lk.onclick = function () {
          if (lk.disabled || state.mobileBusy) return
          state.mobileBusy=true
          var generation=state.mobileGeneration=(state.mobileGeneration||0)+1
          lk.disabled = true
          state.companionMsg = '生成中…'
          renderCompanionRemoteBox()
          apiPost('companion/link', { kind: state.mobileScene || 'companion' }, 15000).then(function (d) {
            if(generation!==state.mobileGeneration) return
            if (d && d.ok) {
              state.companionLink = d
              clearTimeout(state.mobileExpiry)
              state.mobileExpiry=setTimeout(function(){if(state.companionLink===d)renderCompanionRemoteBox()},Math.max(0,d.exp-Date.now()+100))
              state.companionMsg = '已生成，' + Math.round(Number(d.ttlMs || 0) / 60000) + ' 分钟内有效'
            } else {
              state.companionLink = null
              state.companionMsg = '生成失败：' + ((d && (d.message || d.reason)) || '宿主没有响应')
            }
            renderCompanionRemoteBox()
          }).catch(function () { state.companionLink = null; state.companionMsg = '生成失败（宿主连接不上）'; renderCompanionRemoteBox() }).finally(function(){state.mobileBusy=false})
        }
        var cp = box.querySelector('#dk-companion-copy')
        if (cp) cp.onclick = function () {
          if (state.companionLink && state.companionLink.url) companionCopyText(state.companionLink.url, '已复制手机链接')
        }
        var rv = box.querySelector('#dk-companion-revoke')
        if (rv) rv.onclick = function () {
          if (rv.disabled) return
          state.mobileGeneration=(state.mobileGeneration||0)+1
          rv.disabled = true
          apiPost('companion/revoke', {}, 15000).then(function (d) {
            state.companionLink = null
            state.companionMsg = (d && d.ok) ? (d.message || '旧链接已失效') : ('取消失败：' + ((d && (d.message || d.error)) || '宿主没有响应'))
            renderCompanionRemoteBox()
          }).catch(function () { state.companionMsg = '取消失败（宿主连接不上）'; renderCompanionRemoteBox() })
        }
      }
      function bindGamesCard() {
        try { bindPetCompanion() } catch (eP) { console.warn('[qqbot] bindPetCompanion', eP && eP.message) }
        var rf = panel && panel.querySelector('#dk-games-refresh')
        if (rf) rf.onclick = loadGames
        var cl = panel && panel.querySelector('#dk-games-clear')
        if (cl) cl.onclick = async function () {
          // [qqbot-mod] arm-confirm：两段式
          return dkArmConfirm(cl, '⚠ 确认全部收摊？', async function () {
            cl.disabled = true
            try { await apiPost('games', { action: 'clear' }) } catch (e) { /* ignore */ }
            cl.disabled = false
            loadGames()
          })
        }
        Array.prototype.forEach.call(panel ? panel.querySelectorAll('[data-companion-goto]') : [], function (b) {
          b.onclick = function () { state.tab = b.getAttribute('data-companion-goto') || 'session'; try { paintBody(); loadModules() } catch (eG2) {} }
        })
        bindCompanionRemote()
        companionRefreshStatus()
        if (modOn('games', false)) loadGames()
      }

      // ═══ [[qqbot-mod] accounts] 账号管理 ═══
      // ═══ [[qqbot-mod] accounts2] 二维码常显 + 固定尺寸（不被 flex 压扁） ═══
      var ACCT_QR_PX = 172
      function acctBadge(st) {
        if (!st) return '<span style="color:#999">…</span>'
        if (st.loggedIn === true) return '<span style="color:#12b76a">● 已登录</span>'
        if (st.cooling || st.reason === 'cooldown') return '<span style="color:#f79009">◐ 冷却中</span>'
        if (st.reason === 'risk') return '<span style="color:#f04438">● 风控中</span>'
        if (st.loggedIn === null) return '<span style="color:#f79009">◐ 状态未知</span>'
        return '<span style="color:#98a2b3">○ 未登录</span>'
      }
      function acctPacing(st) {
        if (!st || !st.paced) return ''
        var p = st.paced
        var parts = []
        if (p.counts) {
          Object.keys(p.counts).forEach(function (k) {
            if (/At$/.test(k)) return
            parts.push(k + ' ' + p.counts[k] + '/' + ((p.caps && p.caps[k]) || 0))
          })
        }
        return parts.length ? parts.join(' · ') : '今天还没动过手'
      }
      function acctQrBox(title, url, tip, svg) {
        // [qqbot-mod] qr-svg-inline 2026-10-27：优先内联 SVG（随 login-qr-start 一起回来，不再多发一次 img 请求）；
        // img 加载失败时降级为可点链接，不再呈现白块
        if (!url) return ''
        const linkHtml = '<div style="font-size:10.5px;margin-top:4px"><a href="' + esc(url) + '" target="_blank">点开链接登录 ↗</a></div>'
        if (svg) {
          // [qqbot-mod] qr-svg-fit 2026-10-28：宿主生成的 SVG 是 220px 宽，塞进 172px 盒子会溢出
          //   压到下面的小字上（主人反馈"挡码"）——统一注入 100% 自适应样式
          const svgFit = String(svg).replace('<svg ', '<svg style="width:100%;height:100%;display:block" ')
          return '<div style="flex:0 0 auto;width:' + ACCT_QR_PX + 'px;text-align:center">'
            + '<div style="font-size:11.5px;color:#475467;margin-bottom:4px;font-weight:600">' + esc(title) + '</div>'
            + '<div style="width:' + ACCT_QR_PX + 'px;height:' + ACCT_QR_PX + 'px;background:#fff;border:1px solid #eaecf0;border-radius:8px;padding:4px;box-sizing:border-box;overflow:hidden">' + svgFit + '</div>'
            + (tip ? '<div style="font-size:10.5px;color:#98a2b3;margin-top:4px;line-height:1.35">' + esc(tip) + '</div>' : '')
            + '</div>'
        }
        return '<div style="flex:0 0 auto;width:' + ACCT_QR_PX + 'px;text-align:center">'
          + '<div style="font-size:11.5px;color:#475467;margin-bottom:4px;font-weight:600">' + esc(title) + '</div>'
          + '<img src="/api/qqbot-settings/qr-svg?text=' + encodeURIComponent(url) + '" width="' + ACCT_QR_PX + '" height="' + ACCT_QR_PX + '" alt="qr"'
          + ' onerror="this.style.display=\'none\'; this.parentElement.querySelector(\'[data-qr-fallback]\').style.display=\'block\'"'
          + ' style="display:block;width:' + ACCT_QR_PX + 'px !important;height:' + ACCT_QR_PX + 'px !important;'
          + 'max-width:none !important;min-width:' + ACCT_QR_PX + 'px;box-sizing:border-box;background:#fff;'
          + 'border:1px solid #eaecf0;border-radius:8px;padding:4px;image-rendering:pixelated">'
          + '<div data-qr-fallback style="display:none">' + linkHtml + '</div>'
          + (tip ? '<div style="font-size:10.5px;color:#98a2b3;margin-top:4px;line-height:1.35">' + esc(tip) + '</div>' : '')
          + '</div>'
      }
      // [qqbot-mod] acct-tabs 2026-10-27：B站/抖音改成「群聊/私聊」式可切换页签（主人提议）。
      // 学自 ops-handoff-design 06 号文档：片按耗时切的前端形态——每个平台独立请求、
      // 独立降级，一个平台核验失败只影响自己的页签，另一个完全不受影响。
      function acctAgo(ts) {
        if (!ts) return ''
        var s = Math.max(0, Math.round((Date.now() - ts) / 1000))
        if (s < 10) return '刚刚'
        if (s < 60) return s + ' 秒前'
        if (s < 3600) return Math.round(s / 60) + ' 分钟前'
        return Math.round(s / 3600) + ' 小时前'
      }
      function acctTabBadge(id, p, checkedAt) {
        var active = state.acctTab === id
        return '<button data-accttab="' + id + '" id="dk-acct-tab-' + id + '"'
          + ' style="border:1px solid ' + (active ? '#84caff' : '#e4e7ec') + ';background:' + (active ? '#eaf4ff' : '#fff') + ';border-radius:8px;padding:4px 10px;font-size:12.5px;cursor:pointer;display:inline-flex;gap:6px;align-items:center">'
          + '<b>' + (id === 'bili' ? '🔵 B 站' : '🎵 抖音（仅准备）') + '</b>' + acctBadge(p)
          + (checkedAt ? '<span style="color:#c0c6cf;font-size:10px">· 核验 ' + esc(acctAgo(checkedAt)) + '</span>' : '')
          + '</button>'
      }
      function biliPaneHtml(b) {
        return '<div style="flex:1 1 320px;min-width:300px;padding:8px;border:1px solid #f0f2f5;border-radius:8px;background:#fcfcfd">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px">'
          + '<b>B 站</b>' + acctBadge(b)
          + (b.nickname ? '<span style="color:#475467">' + esc(b.nickname) + '</span>' : '')
          + '<span style="margin-left:auto;font-size:11px;color:#98a2b3">' + esc(acctPacing(b)) + '</span>'
          + '<button class="qqs-btn" id="dk-acct-bili-refresh">🔄 只刷 B 站</button>'
          + '</div>'
          + '<div style="font-size:11.5px;color:#667085;margin:4px 0 6px">' + esc(b.hint || '') + '</div>'
          + '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-start">'
          + (b.loggedIn === true
            ? acctQrBox('已登录（要换号再扫）', state.biliQr && state.biliQr.url, '扫码后手机上点确认', state.biliQr && state.biliQr.svg)
            : acctQrBox('扫码登录 B 站', state.biliQr && state.biliQr.url, '手机 B 站 App 扫；扫完点下面的按钮', state.biliQr && state.biliQr.svg))
          + '</div>'
          // [qqbot-mod] 2026-10-28 主人反馈：两个按钮原来和二维码并排，窄窗口会挤到码上 —— 改成整行排在码下方
          + '<div style="font-size:11.5px;color:#475467;margin-top:8px">'
          + '<button class="qqs-btn" id="dk-acct-bili-check">✅ 我已确认，检查登录</button>'
          + '<button class="qqs-btn" id="dk-acct-bili-new" style="margin-left:10px">🔄 换一张码</button>'
          + '<div id="dk-acct-bili-msg" style="margin-top:6px;color:#667085"></div>'
          + '</div></div></div>'
      }
      function douyinPaneHtml(d) {
        return '<div style="flex:1 1 320px;min-width:300px;padding:8px;border:1px solid #f0f2f5;border-radius:8px;background:#fcfcfd">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px">'
          + '<b>抖音</b>' + acctBadge(d)
          + (d.nickname ? '<span style="color:#475467">' + esc(d.nickname) + '</span>' : '')
          + '<span style="margin-left:auto;font-size:11px;color:#98a2b3">' + esc(acctPacing(d)) + '</span>'
          + '<button class="qqs-btn" id="dk-dy-refresh">🔄 只刷抖音</button>'
          + '<button class="qqs-btn" id="dk-dy-open-ops">📂 产物目录</button>'
          + '</div>'
          + '<div style="font-size:11.5px;color:#667085;margin:4px 0 6px">' + esc(d.hint || '') + '</div>'
          + (d.loggedIn === true
            ? '<div style="font-size:11.5px;color:#344054;margin:0 0 6px">👤 ' + esc(d.nickname || '（无昵称）')
              + (d.uniqueId ? '（抖音号 ' + esc(d.uniqueId) + '）' : '')
              + (d.stats ? '　粉丝 ' + d.stats.follower + ' · 关注 ' + d.stats.following + ' · 作品 ' + d.stats.aweme : '')
              + '</div>'
            : '')
          + '<div style="font-size:11px;color:#475467;background:#f8f9fb;border:1px solid #eef0f3;border-radius:6px;padding:5px;margin:4px 0 6px;line-height:1.5">'
          + '① 电脑浏览器打开 <b>douyin.com</b> 并登录（抖音不开放扫码登录接口，硬算会被判风控）<br>'
          + '② 用 Cookie-Editor 点 <b>Export As</b> → <b>Header String</b>（或 JSON / Netscape）整段复制；没有插件就用 F12 → Network → 任意请求 → 复制 Cookie 值<br>'
          + '③ 粘到下面框里保存，我就能读到登录态与配额'
          + '</div>'
          + '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-start">'
          // [qqbot-mod] 2026-10-27 主人要求：抖音不做扫码导航码（没用），直接上可达链接
          + '<div style="flex:1 1 170px;min-width:160px;font-size:11.5px;color:#475467">'
          + '<textarea id="dk-acct-cookie" placeholder="粘这里：Header String（a=1; b=2 …）／Cookie-Editor 的 JSON／Netscape 制表符表格，三种都认" style="width:100%;height:58px;font-size:11px;border:1px solid #d0d5dd;border-radius:6px;padding:5px"></textarea>'
          + '<button class="qqs-btn" id="dk-acct-cookie-save" style="margin-top:5px">💾 保存抖音 Cookie</button>'
          + '<div id="dk-acct-cookie-msg" style="margin-top:5px;color:#667085"></div>'
          + '<a href="https://creator.douyin.com/creator-micro/home" target="_blank" style="display:inline-block;margin-top:6px">📤 打开创作者中心</a>'
          + '<a href="https://creator.douyin.com/creator-micro/content/manage" target="_blank" style="display:inline-block;margin-left:8px">🗂 内容管理</a>'
          + '<a href="https://creator.douyin.com/creator-micro/content/upload" target="_blank" style="display:inline-block;margin-left:8px">⬆ 上传视频</a>'
          + '</div></div>'
          // ── [qqbot-mod] douyin-comments 评论速览（只读，本地 a_bogus 签名） ──
          + '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:6px 0 2px;padding:6px;background:#f6fbff;border:1px solid #e0f0fb;border-radius:8px">'
          + '<span style="font-size:12px;color:#555">💬 评论速览:</span>'
          + '<input id="dk-dy-vid" class="qqs-txt" placeholder="抖音 App 分享链接 / www.douyin.com/video/… / 纯数字ID" style="flex:1;min-width:170px;font-size:12px">'
          + '<button id="dk-dy-pull" class="qqs-btn">⬇ 拉评论</button>'
          + '<span style="font-size:11px;color:#999">只读不代发</span>'
          + '</div>'
          + '<div id="dk-dy-comments" style="font-size:12px;line-height:1.7;max-height:260px;overflow:auto;padding-right:4px"></div>'
          + '<div id="dk-dy-queue" style="font-size:12px;line-height:1.6;margin:4px 0 0;border-top:1px dashed #e0f0fb;padding-top:4px"></div>'
          + '<div id="dk-dy-log" style="font-size:11px;color:#555;line-height:1.65;margin:4px 0 0">（发布日志加载中…）</div>'
          + '<div style="font-size:10.5px;color:#b54708;background:#fffaeb;border:1px solid #fedf89;border-radius:6px;padding:5px;margin-top:6px">'
+ '抖音评论读写在签名材料和当前账号匹配时可走本地：上面拉评论拿目标 cid → 写好进待审 → 审批后只认平台评论 cid 回执。结果不明会保留占位，先只读核对，不能重发或手工标已发。'
          + '</div></div>'
      }
      function accountsHtml() {
        var st = state.accounts
        var rows = (st && st.platforms) || []
        var byId = {}
        rows.forEach(function (p) { byId[p.platform] = p })
        if (!state.acctTab) state.acctTab = 'bili'
        if (!state.acctDetail) state.acctDetail = {}
        var html = '<div style="padding:10px;border:1px solid #e9ecef;border-radius:10px;background:#fff;margin-bottom:8px">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
          + '<div style="font-weight:700;font-size:14px">🔗 账号登录</div>'
          + '<span style="font-size:11px;color:#888">B 站 / 抖音 分页管理；一个平台出问题不拖累另一个</span>'
          + '<button id="dk-acct-refresh" class="qqs-btn" style="margin-left:auto">🔄 刷新</button>'
          + '</div>'
        if (!st) {
          html += '<div class="dk-empty" style="margin-top:6px">在读账号状态…</div>'
        } else if (st.ok === false) {
          html += '<div class="dk-empty" style="margin-top:6px">读取失败：' + esc(st.error || '') + ' <button class="qqs-btn" id="dk-acct-retry">🔄 重试</button></div>'
        } else {
          var b = byId.bili || {}
          var d = byId.douyin || {}
          html += '<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;align-items:center">'
          html += acctTabBadge('bili', b, st.checkedAt) + acctTabBadge('douyin', d, st.checkedAt)
          html += '</div>'
          // 页签体：先画总览缓存（秒开），单平台「只刷」才走 platforms-detail 独立请求
          html += '<div id="dk-acct-tabbody" style="margin-top:8px">'
          var det = state.acctDetail[state.acctTab]
          if (det && det.ok === false) {
            // [qqbot-mod] 06 号文档显示纪律：读不到就显示「不可探测 + 原因」，绝不显示假绿
            html += '<div style="padding:10px;border:1px solid #fedf89;background:#fffaeb;border-radius:8px;font-size:12px;color:#b54708">'
              + '◐ 这个平台暂时<b>不可探测</b>：' + esc(det.error || '核验失败')
              + '<button class="qqs-btn" id="dk-acct-tab-retry" style="margin-left:8px">🔄 重试本平台</button>'
              + '<span style="color:#98a2b3;font-size:11px;margin-left:8px">不影响另一个平台</span></div>'
          } else {
            var pane = state.acctTab === 'douyin'
              ? douyinPaneHtml((det && det.status) || d)
              : biliPaneHtml((det && det.status) || b)
            html += pane
          }
          html += '</div>'
        }
        html += '</div>'
        return '<div id="dk-acct-host">' + html + '</div>'
      }
      async function loadAccounts(force) {
        // [qqbot-mod] acct-tabs 2026-10-27：总览只负责「页签角标」，数据回来只刷角标不重绘整卡，
        // 避免把页签体里正在输入的内容冲掉；页签体数据来自总览缓存（秒开），
        // 单平台「只刷」才走 loadAcctTab → platforms-detail 独立请求（局部降级）
        if (state._acctBusy) return state.accounts
        if (!force && state.accounts && state.accounts.ok !== false) return state.accounts
        state._acctBusy = true
        try {
          var r = await api('platforms', force ? 'force=1' : '', 30000)
          state.accounts = r || { ok: false, error: '宿主没有按时回话（浮窗请求超时）；重启 DSH 或稍后点「🔄 刷新」再试' }
        } catch (e) {
          state.accounts = { ok: false, error: (e && e.message) || String(e) }
        } finally {
          state._acctBusy = false
        }
        if (state.tab === 'bili' && !state._acctPainted) {
          state._acctPainted = true
          try { paintBody() } catch (e2) {}
        } else if (state.tab === 'bili') {
          try { refreshAcctBadges() } catch (e3) {}
        }
        return state.accounts
      }
      // [qqbot-mod] acct-tabs：只更新页签角标（不动页签体，保输入）
      function refreshAcctBadges() {
        var panel = document.querySelector('#qqs-dock-panel')
        if (!panel) return
        var st = state.accounts
        var rows = (st && st.platforms) || []
        var byId = {}
        rows.forEach(function (p) { byId[p.platform] = p })
        ;['bili', 'douyin'].forEach(function (id) {
          var el = panel.querySelector('#dk-acct-tab-' + id)
          if (el) el.outerHTML = acctTabBadge(id, byId[id] || {}, st && st.checkedAt)
        })
        try { bindAccounts() } catch (eB) {}
      }
      // [qqbot-mod] acct-tabs：重画当前页签体（重试/只刷之后）
      function paintAcctTab() {
        var panel = document.querySelector('#qqs-dock-panel')
        if (!panel) return
        var body = panel.querySelector('#dk-acct-tabbody')
        if (!body) return
        var box = document.createElement('div')
        // 借 accountsHtml 重组：只取页签体那段（外壳不重建，输入不丢）
        var rows = ((state.accounts || {}).platforms) || []
        var byId = {}
        rows.forEach(function (p) { byId[p.platform] = p })
        var det = (state.acctDetail || {})[state.acctTab]
        var inner
        if (det && det.ok === false) {
          inner = '<div style="padding:10px;border:1px solid #fedf89;background:#fffaeb;border-radius:8px;font-size:12px;color:#b54708">'
            + '◐ 这个平台暂时<b>不可探测</b>：' + esc(det.error || '核验失败')
            + '<button class="qqs-btn" id="dk-acct-tab-retry" style="margin-left:8px">🔄 重试本平台</button>'
            + '<span style="color:#98a2b3;font-size:11px;margin-left:8px">不影响另一个平台</span></div>'
        } else {
          inner = state.acctTab === 'douyin'
            ? douyinPaneHtml((det && det.status) || byId.douyin || {})
            : biliPaneHtml((det && det.status) || byId.bili || {})
        }
        box.innerHTML = inner
        body.innerHTML = ''
        while (box.firstChild) body.appendChild(box.firstChild)
        try { bindAccounts() } catch (eP) {}
      }
      // [qqbot-mod] acct-tabs：单平台独立核验（局部降级——失败只影响这个页签）
      async function loadAcctTab(id, force) {
        if (!force) return
        if (state['_tabBusy_' + id]) return
        state['_tabBusy_' + id] = true
        var panel = document.querySelector('#qqs-dock-panel')
        var body = panel && panel.querySelector('#dk-acct-tabbody')
        var note = null
        if (body) {
          note = document.createElement('div')
          note.style.cssText = 'font-size:11px;color:#667085;margin:0 0 6px'
          note.textContent = '正在单独核验' + (id === 'bili' ? 'B 站' : '抖音') + '…（不影响另一个平台）'
          body.insertBefore(note, body.firstChild)
        }
        var r = await api('platforms-detail', 'id=' + id, 30000).catch(function (e) { return { ok: false, error: e.message } })
        state.acctDetail = state.acctDetail || {}
        if (r && r.ok && r.status) {
          state.acctDetail[id] = r
          if (state.accounts && Array.isArray(state.accounts.platforms)) {
            state.accounts.platforms.forEach(function (p) { if (p.platform === id) Object.assign(p, r.status) })
          }
          if (state.accounts) state.accounts.checkedAt = Date.now()
        } else {
          state.acctDetail[id] = { ok: false, error: (r && r.error) || '宿主没有按时回话（核验超时）' }
        }
        state['_tabBusy_' + id] = false
        try { paintAcctTab(); refreshAcctBadges() } catch (eR) {}
      }
      function renderAccountsInPlace() {
        var panel = document.querySelector('#qqs-dock-panel')
        if (!panel) return
        var host = panel.querySelector('#dk-acct-host')
        if (!host) return
        var box = document.createElement('div')
        box.innerHTML = accountsHtml()
        if (box.firstElementChild) host.outerHTML = box.firstElementChild.outerHTML
        try { bindAccounts() } catch (e4) {}
      }
      function bindAccounts() {
        var panel = document.querySelector('#qqs-dock-panel')
        if (!panel) return
        // ── [qqbot-mod] acct-tabs：页签切换（群聊/私聊式）──
        panel.querySelectorAll('[data-accttab]').forEach(function (btn) {
          btn.onclick = function () {
            var id = btn.getAttribute('data-accttab')
            if (!id || state.acctTab === id) return
            state.acctTab = id
            try { renderAccountsInPlace() } catch (eT) {}
          }
        })
        var retryAll = panel.querySelector('#dk-acct-retry')
        if (retryAll) retryAll.onclick = function () { loadAccounts(true) }
        var retryTab = panel.querySelector('#dk-acct-tab-retry')
        if (retryTab) retryTab.onclick = function () { loadAcctTab(state.acctTab, true) }
        var rf = panel.querySelector('#dk-acct-refresh')
        if (rf) rf.onclick = function () { loadAccounts(true) }
        var rfBili = panel.querySelector('#dk-acct-bili-refresh')
        if (rfBili) rfBili.onclick = function () { loadAcctTab('bili', true) }
        var startBiliQr = async function () {
          var msg = panel.querySelector('#dk-acct-bili-msg')
          try {
            var r = await apiPost('bili', { action: 'login-qr-start', jobId: '' })
            if (r && r.ok) {
              state.biliQr = { key: r.key, url: r.url, svg: r.svg || '' }
              try { renderAccountsInPlace() } catch (e) {}
              return
            }
            if (msg) msg.textContent = '码没生成来' + ((r && r.error) ? ('：' + r.error) : '（宿主可能是旧版本，重启 DSH 后再试）')
          } catch (e) {
            if (msg) msg.textContent = '码没生成来：' + ((e && e.message) || e)
          }
          try { renderAccountsInPlace() } catch (e2) {}
        }
        var newBtn = panel.querySelector('#dk-acct-bili-new')
        if (newBtn) newBtn.onclick = function () { state.biliQr = null; startBiliQr() }
        var chk = panel.querySelector('#dk-acct-bili-check')
        if (chk) chk.onclick = async function () {
          var msg = panel.querySelector('#dk-acct-bili-msg')
          if (!state.biliQr || !state.biliQr.key) { if (msg) msg.textContent = '还没有二维码，点「换一张码」'; return }
          if (msg) msg.textContent = '检查中…'
          var p = await apiPost('bili', { action: 'login-qr-poll', jobId: '', key: state.biliQr.key }).catch(function (e) { return { ok: false, error: e.message } })
          if (msg) msg.textContent = p && p.ok && p.state === 'ok' ? '登录成功 ✓' : ((p && (p.error || ('状态：' + (p.state || '未知')))) || '没成功')
          if (p && p.ok && p.state === 'ok') { state.biliQr = null; loadAccounts(true) }
        }
        var sv = panel.querySelector('#dk-acct-cookie-save')
        if (sv) sv.onclick = async function () {
          var ta = panel.querySelector('#dk-acct-cookie')
          var msg = panel.querySelector('#dk-acct-cookie-msg')
          var val = (ta && ta.value) || ''
          if (msg) msg.textContent = '保存中…'
          var r = await apiPost('platforms-cookie', { id: 'douyin', cookie: val }).catch(function (e) { return { ok: false, error: e.message } })
          if (msg) {
            msg.textContent = r && r.ok
              ? '已保存 ' + (r.count || '?') + ' 条 / ' + (r.bytes || r.headerLen || '?') + ' 字节（' + (r.format || 'header') + (r.hasSid ? '，含 sessionid ✓' : '，⚠ 没看到 sessionid，登录态可能不完整') + '）；已触发一次只读复检，旧任务迟到不会覆盖结果'
              : ('失败：' + ((r && r.error) || ''))
          }
          if (r && r.ok) loadAccounts(true)
        }
        // ── [qqbot-mod] douyin-comments：拉评论（只读） ──
        var dyPull = panel.querySelector('#dk-dy-pull')
        if (dyPull) dyPull.onclick = async function () {
          var inp = panel.querySelector('#dk-dy-vid')
          var box = panel.querySelector('#dk-dy-comments')
          var link = ((inp && inp.value) || '').trim()
          if (!box) return
          if (!link) { box.innerHTML = '<span style="color:#b54708">先把抖音 App 的分享链接（或 /video/ 链接、纯数字 ID）粘到上面的框里</span>'; return }
          box.innerHTML = '<span style="color:#888">在拉评论…（首次要本地算签名，可能要几秒）</span>'
          var r = await api('douyin-comments', 'link=' + encodeURIComponent(link)).catch(function (e) { return { ok: false, error: e.message } })
          if (!r || !r.ok) { box.innerHTML = '<span style="color:#b54708">' + esc((r && r.error) || '拉评论失败') + '</span>'; return }
          var cs = (r.comments || []).slice().sort(function (a, b) { return (b.digg || 0) - (a.digg || 0) })
          state._dyVideoUrl = r.videoUrl || ('https://www.douyin.com/video/' + (r.awemeId || ''))
          state._dyAwemeId = r.awemeId || ''
          var lines = cs.map(function (c, i) {
            return '<div style="margin:3px 0;padding-bottom:3px;border-bottom:1px dashed #eef0f3">'
              + '<b style="color:#475467">' + esc(c.nickname || '（匿名）') + '</b>'
              + '<span style="color:#98a2b3;font-size:11px">　👍 ' + (c.digg || 0) + (c.replies ? ' · 回复 ' + c.replies : '') + '</span>'
              + '<div style="color:#344054;white-space:pre-wrap">' + esc(c.text) + '</div>'
              + '<div style="display:flex;gap:4px;margin:3px 0 1px;align-items:center">'
              + '<input data-dyreply="' + i + '" placeholder="起草回复…" style="flex:1;min-width:150px;font-size:11.5px;padding:3px 5px;border:1px solid #d0d5dd;border-radius:5px">'
              + '<button class="qqs-btn" data-dyqueue="' + i + '">➕ 进待审</button>'
              + '<button class="qqs-btn" data-dycopy="' + i + '">📋 复制</button>'
              + '</div></div>'
          })
          box.innerHTML = '<div style="font-size:11px;color:#667085;margin-bottom:3px">共 ' + (r.total || 0) + ' 条，本页 ' + cs.length + ' 条（按赞排）'
            + ' · <a href="' + esc(state._dyVideoUrl) + '" target="_blank">打开视频页 ↗</a></div>'
            + (lines.join('') || '<span style="color:#98a2b3">（本页没有评论）</span>')
          box.querySelectorAll('[data-dycopy]').forEach(function (b) {
            b.onclick = function () {
              var i = Number(b.getAttribute('data-dycopy'))
              var inp = box.querySelector('[data-dyreply="' + i + '"]')
              var t = inp && inp.value.trim()
              if (!t) { inp && (inp.placeholder = '先写一句再复制'); return }
              try { navigator.clipboard.writeText(t); b.textContent = '✓ 已复制'; setTimeout(function () { b.textContent = '📋 复制' }, 1600) } catch (eC) { inp && inp.select() }
            }
          })
          box.querySelectorAll('[data-dyqueue]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-dyqueue'))
              var c = cs[i]
              var inp = box.querySelector('[data-dyreply="' + i + '"]')
              var t = inp && inp.value.trim()
              if (!c) return
              if (!t) { inp && (inp.placeholder = '先写一句再进待审'); return }
              b.disabled = true
var rq = await apiPost('douyin-replies', { action: 'draft', awemeId: state._dyAwemeId, cid: c.cid, nickname: c.nickname, comment: c.text, text: t, videoUrl: state._dyVideoUrl }).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (rq && rq.ok) { inp.value = ''; dyQueueLoad(); b.textContent = '✓ 已进'; setTimeout(function () { b.textContent = '➕ 进待审' }, 1600) } else { alert('失败：' + ((rq && rq.error) || '?')) }
            }
          })
        }
        // ── [qqbot-mod] douyin-queue：回复待审队列（可编辑/复制/标记已发，与 B 站待审评论同构） ──
        function dyQueueLoad() {
          var q = panel.querySelector('#dk-dy-queue')
          if (!q) return
          api('douyin-replies', '').then(function (r) {
var rs = (r && r.replies || []).filter(function (x) { return x.status === 'pending' && x.source === 'manual-queue' && x.cid })
var done = (r && r.replies || []).filter(function (x) { return x.status === 'sent' && x.receipt }).slice(0, 4)
var waiting = (r && r.replies || []).filter(function (x) { return x.status === 'pending' && !(x.source === 'manual-queue' && x.cid) }).length
            var row = function (x) {
              return '<div style="border:1px solid #eee;border-radius:6px;padding:5px;margin:4px 0">'
                + '<div style="font-size:11px;color:#888">回复 ' + esc(x.nickname || '?') + '：' + esc(String(x.comment || '').slice(0, 40)) + (x.videoUrl ? ' · <a href="' + esc(x.videoUrl) + '" target="_blank">去视频页 ↗</a>' : '') + '</div>'
                + '<textarea data-qid="' + esc(x.id) + '" style="width:100%;min-height:36px;font-size:12px;margin:3px 0">' + esc(x.text || '') + '</textarea>'
+ '<div style="display:flex;gap:4px;flex-wrap:wrap">'
+ '<button class="qqs-btn ok" data-qsend="' + esc(x.id) + '">🚀 审批并发送</button>'
+ '<button class="qqs-btn" data-qcopy="' + esc(x.id) + '">📋 复制去发</button>'
+ '<button class="qqs-btn" data-qsave="' + esc(x.id) + '">💾 存草稿</button>'
+ '</div></div>'
}
q.innerHTML = '<div style="font-weight:700;font-size:12px;margin:2px 0">💬 待审批回复（' + rs.length + ' 条 · 发出去只认平台回执，不能手工标已发）</div>'
+ (rs.map(row).join('') || '<span style="color:#98a2b3;font-size:11px">没有待发回复：在上方评论里写好点「进待审」</span>')
+ (waiting ? '<div style="font-size:11px;color:#b54708">另有 ' + waiting + ' 条旧稿/自动稿不在人工发送队列：旧稿缺目标 cid 的请重新从评论列表起草，结果不明只核对。</div>' : '')
+ (done.length ? '<div style="font-size:11px;color:#98a2b3;margin-top:3px">最近已处理：' + done.map(function (x) { return esc(x.nickname || '?') }).join('、') + '</div>' : '')
            q.querySelectorAll('[data-qcopy]').forEach(function (b) {
              b.onclick = function () {
                var ta = q.querySelector('[data-qid="' + b.getAttribute('data-qcopy') + '"]')
                var t = ta && ta.value.trim()
                if (!t) { ta && (ta.placeholder = '先写一句再复制'); return }
                try { navigator.clipboard.writeText(t); b.textContent = '✓ 已复制'; setTimeout(function () { b.textContent = '📋 复制去发' }, 1600) } catch (eC2) { ta && ta.select() }
              }
            })
            q.querySelectorAll('[data-qsave]').forEach(function (b) {
              b.onclick = async function () {
                var id = b.getAttribute('data-qsave')
                var ta = q.querySelector('[data-qid="' + id + '"]')
                var rr = await apiPost('douyin-replies', { action: 'update', id: id, text: ta ? ta.value : '' }).catch(function (e) { return { ok: false, error: e.message } })
                b.textContent = rr && rr.ok ? '✓ 已存' : '失败'; setTimeout(function () { b.textContent = '💾 存草稿' }, 1600)
              }
            })
            q.querySelectorAll('[data-qsend]').forEach(function (b) {
              b.onclick = async function () {
                var id = b.getAttribute('data-qsend')
                var one = rs.find(function (x) { return x.id === id }) || {}
                var ta = q.querySelector('[data-qid="' + id + '"]')
                var t = ta && ta.value.trim()
                if (!t) return
                if (!one.videoUrl) { b.textContent = '缺视频链接'; return }
if (!confirm('确认用本机评论签名回复这一条？' + String(t).slice(0, 80))) return
b.disabled = true; b.textContent = '发送中…'
var saved = await apiPost('douyin-replies', { action: 'update', id: id, text: t }).catch(function (e) { return { ok: false, error: e.message } })
if (!saved || !saved.ok) { b.disabled = false; b.textContent = '🚀 审批并发送'; alert('草稿没保存，未发送：' + ((saved && saved.error) || '?')); return }
var rr = await apiPost('douyin-reply-send', { draftId: id, awemeId: one.awemeId, cid: one.cid, text: t }).catch(function (e) { return { ok: false, code: 'network', error: e.message } })
b.disabled = false
if (rr && rr.ok) {
b.textContent = rr.idempotent ? '✓ 已有回执' : '✓ 平台已回执'
setTimeout(dyQueueLoad, 900)
} else {
b.textContent = rr && (rr.retainedReservation || rr.code === 'reply_already_reserved') ? '待核对，勿重发' : '✗ 没确认发出'
alert((rr && rr.retainedReservation ? '可能已发出，先核对，不要重试：' : '没确认发出：') + ((rr && rr.error) || '请先只读核对原评论'))
setTimeout(function () { b.textContent = '🚀 审批并发送' }, 2000)
dyQueueLoad()
}
}
})
}).catch(function () { q.textContent = '（待审队列读取失败）' })
        }
        dyQueueLoad()
        var dyRefresh = panel.querySelector('#dk-dy-refresh')
        if (dyRefresh) dyRefresh.onclick = function () { loadAcctTab('douyin', true) }
        var dyOpenOps = panel.querySelector('#dk-dy-open-ops')
        if (dyOpenOps) dyOpenOps.onclick = function () { apiPost('douyin', { action: 'open-ops' }) }
        // ── [qqbot-mod] douyin-log：抖音发布日志/历史操作（本地记录） ──
        var dyLogBox = panel.querySelector('#dk-dy-log')
        if (dyLogBox) {
          api('douyin-log', '').then(function (r) {
            var rs = (r && r.records) || []
            var label = { 'cookie-save': '🔑 存 Cookie', 'comments-pull': '💬 拉评论', 'reply-draft': '✍️ 起草回复', 'creator-open': '📤 开创作者中心', selftest: '· 自检' }
            dyLogBox.innerHTML = '<div style="font-weight:700;font-size:11.5px;color:#333;margin:2px 0">📋 抖音操作记录（本地，共 ' + ((r && r.total) || 0) + ' 条）</div>'
              + (rs.length
                ? rs.slice(0, 8).map(function (x) {
                    return '<div style="border-bottom:1px dashed #eee;padding:2px 0;font-size:11px"><span style="color:#888">' + esc(String(x.at || '').replace('T', ' ').slice(5, 16)) + '</span> '
                      + (label[x.type] || esc(x.type)) + (x.count ? ' · ' + x.count + ' 条' : '') + (x.total ? ' · 楼里共 ' + x.total + ' 条' : '') + (x.awemeId ? ' · 视频 ' + esc(String(x.awemeId).slice(-8)) : '') + '</div>'
                  }).join('')
                : '<span style="color:#98a2b3">还没有记录：存 Cookie、拉评论后这里会出现</span>')
          }).catch(function () { dyLogBox.textContent = '（日志读取失败）' })
        }
        // 没登录就自动备一张 B 站码（只备一次，不循环）
        if (!state.biliQr && !state._biliQrTried) {
          var b = null
          try {
            (state.accounts.platforms || []).forEach(function (p) { if (p.platform === 'bili') b = p })
          } catch (e) {}
          if (b && b.loggedIn !== true) { state._biliQrTried = true; startBiliQr() }
        }
      }
      // ═══ [[qqbot-mod] ops-center 2026-10-30] 运营中心新增两块 ═══
      // 评论中心：从创作台整体搬来（渲染），绑定仍在 bindVideoRadar（两页签共用）
      function commentCenterHtml() {
        function cwTabBtn(tab, label) {
          var act = (state._cwTab || 'feed') === tab
          return '<button class="dk-btn" data-ctab="' + tab + '" style="font-size:11.5px;padding:3px 12px;border-radius:14px 14px 0 0;border-bottom:none;'
            + (act ? 'background:#eef4ff;border-color:#1c7ed6;color:#1d4ed8;font-weight:700' : '') + '">' + label + '</button>'
        }
        var h = '<div class="dk-row" style="font-weight:700;font-size:13px;margin:10px 0 2px">💬 评论中心<span style="font-weight:400;font-size:11px;color:#888;margin-left:8px">自动回复在创作台分别开启。B站每30分钟巡检自有作品，抖音每45分钟巡检互动消息。手动巡检只留草稿。</span></div>'
        h += '<div class="dk-row" id="dk-vr-cw-tabs" style="gap:4px;margin:2px 0;align-items:flex-end">'
          + cwTabBtn('feed', '📬 B站收件箱')
          + cwTabBtn('list', '📺 B站视频评论')
          + cwTabBtn('dy', '🎵 抖音（仅准备）')
          + '</div>'
        // ── 页签①：B站收件箱（消息中心式「回复我的」）──
        h += '<div id="dk-vr-cw-pane-feed" class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin:2px 0;' + ((state._cwTab || 'feed') === 'feed' ? '' : 'display:none') + '">'
          + '<button class="dk-btn ok" id="dk-vr-cw-feed">🔄 刷新收件箱</button>'
          + '<button class="dk-btn" id="dk-vr-cw-list">📜 已回复台账</button>'
          + '<span style="font-size:10.5px;color:#98a2b3">别人回我的评论一条不漏；回过的带 [已回复] 徽标，不会重复回</span>'
          + '</div>'
        // ── 页签②：B站视频评论（巡检）──
        h += '<div id="dk-vr-cw-pane-list" style="' + (state._cwTab === 'list' ? '' : 'display:none') + '">'
        h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin:2px 0">'
          + '<button class="dk-btn" id="dk-vr-cw-show">💬 出评论列表</button>'
          + '<button class="dk-btn" id="dk-vr-cw-draft">📝 巡检（只出草稿）</button>'
          + '<button class="dk-btn ok" id="dk-vr-cw-auto">🚀 巡检并自动回复</button>'
          + '</div>'
        h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin:2px 0">'
          + '<span style="font-size:11px;color:#666">捞评论方向：</span>'
          + '<select class="qqs-sel" id="dk-vr-cw-sort" style="font-size:11px"><option value="latest">🕐 最新在前（利于抢前排）</option><option value="hot">🔥 按热度</option></select>'
          + '<select class="qqs-sel" id="dk-vr-cw-age" style="font-size:11px"><option value="0">时间窗：不限</option><option value="6">近 6 小时</option><option value="24" selected>近 24 小时</option><option value="72">近 3 天</option><option value="168">近 7 天</option></select>'
          + '<label style="font-size:11px;color:#666;display:inline-flex;gap:3px;align-items:center"><input type="checkbox" id="dk-vr-cw-sub" checked> 含楼中楼（回「评论的评论」）</label>'
          + '<span style="font-size:10.5px;color:#98a2b3">新评论在前排，回复它才有人看</span>'
          + '</div>'
        h += '</div>'
        // ── 页签③：抖音（互动消息 / 收件箱 / 链接出草稿）──
        h += '<div id="dk-vr-cw-pane-dy" style="' + (state._cwTab === 'dy' ? '' : 'display:none') + '">'
        h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin:2px 0">'
          + '<button class="dk-btn ok" id="dk-vr-dy-feed">💬 互动消息</button>'
          + '<button class="dk-btn" id="dk-vr-dy-patrol">⚡ 巡检并出草稿</button>'
          + '<button class="dk-btn" id="dk-vr-dy-inbox">📬 评论收件箱</button>'
          + '<button class="dk-btn" id="dk-vr-dy-recheck">🩺 重新检测</button>'
          + '<button class="dk-btn" id="dk-vr-dy-pending">📋 查看待处理</button>'
          + '<button class="dk-btn" id="dk-vr-dy-acct">🔑 去账号管理</button>'
          + '</div>'
        h += '<div class="dk-row" id="dk-vr-dy-status" style="font-size:10.5px;color:#667085;margin:1px 0 2px">账号状态：未检测——点「🩺 重新检测」分别看自检 / 读互动 / 发评论三项；读成功不代表可写</div>'
        h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin:2px 0">'
          + '<span style="font-size:10.5px;color:#98a2b3">读不到不等于登录失效：会区分凭据缺失 / 明确未登录 / 权限不足 / 风控限流 / 网络 / 非 JSON；自动巡检受创作台开关控制</span>'
          + '</div>'
        h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin:2px 0">'
          + '<input class="qqs-txt" id="dk-vr-dy-url" placeholder="抖音视频链接/分享文本（贴过一次就进收件箱关注清单）" style="flex:1;min-width:200px;font-size:11px">'
          + '<button class="dk-btn" id="dk-vr-dy-go">🔗 这条视频出草稿</button>'
          + '</div>'
        h += '</div>'
        // 表情包（全页签共用）
        h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin:4px 0 2px;border-top:1px dashed #e5e7eb;padding-top:4px">'
          + '<button class="dk-btn" id="dk-vr-cw-sticker">🎞 评论带表情包</button>'
          + '<span id="dk-vr-cw-sticker-st" style="font-size:10.5px;color:#98a2b3">未选 —— 选中后本页所有评论/回复都会带上这张图</span>'
          + '</div>'
        h += '<div id="dk-vr-cw-out" class="dk-msg" style="font-size:11.5px;line-height:1.6;margin:4px 0;max-height:320px;overflow:auto">（选上面的页签开始；这里显示评论/互动消息和回复框）</div>'
        return h
      }
      // 发动态：运营中心专属入口（以前只有聊天指令能发，浮窗一直发不了 —— 主人 2026-10-30 点名）
      function dynPostHtml() {
        return '<div class="dk-row" style="font-weight:700;font-size:13px;margin:10px 0 2px">📢 发动态<span style="font-weight:400;font-size:11px;color:#888;margin-left:8px">纯文字动态，写完点发送（发出去就是公开的）；发过的可在「📰 动态」里删</span></div>'
          + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:flex-start;margin:2px 0">'
          + '<textarea id="dk-dyn-text" rows="3" placeholder="想说的内容（≤2000 字）……" style="flex:1;min-width:240px;font-size:12px;padding:6px;border:1px solid #d0d5dd;border-radius:8px;box-sizing:border-box;resize:vertical"></textarea>'
          + '<button class="dk-btn ok" id="dk-dyn-post">📣 发送</button>'
          + '</div>'
          + '<div id="dk-dyn-hint" class="dk-msg" style="font-size:11.5px;color:#2f9e44;margin:2px 0"></div>'
      }
      // 私聊归档卡（2026-11-16）：家长/家人的私聊单独存，不进肥鱼常规记忆
      function privateArchiveHtml() {
        return '<div class="dk-card" style="padding:10px;border:1px solid #e9ecef;border-radius:10px;background:#fff;margin-top:8px">'
          + '<div style="font-weight:700;font-size:13px">🔒 私聊归档<span style="font-weight:400;font-size:11px;color:#888;margin-left:8px">家人/朋友的抖音私信、微信与 QQ 私聊，单独存独立库，带 private 标签；肥鱼常规记忆读不到，要读得先问你</span></div>'
          + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin:4px 0">'
          + '<button class="dk-btn" id="dk-pv-refresh">🔄 看统计</button>'
          + '<button class="dk-btn ok" id="dk-pv-import">⬇ 增量导入</button>'
          + '<span style="font-size:10.5px;color:#98a2b3">只写 .qqbot/private/private-chat.db，scope 按 平台:dm:会话ID + 时间戳</span>'
          + '</div>'
          + '<div id="dk-pv-out" class="dk-msg" style="font-size:11.5px;line-height:1.6;color:#555;max-height:200px;overflow:auto">点「看统计」看看入库情况</div>'
          + '</div>'
      }
      function bindPrivateArchive(panel) {
        var q = function (id) { return panel.querySelector('#' + id) }
        var out = q('dk-pv-out')
        var fmt = function (ts) { try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }) } catch (e) { return String(ts) } }
        var paint = function (d) {
          if (!d || d.ok === false) { out.textContent = '读不到：' + ((d && d.error) || '?'); return }
          if (!d.exists) { out.textContent = '还没导入过。点「增量导入」把三处私聊收进来。'; return }
          out.innerHTML = (d.scopes || []).map(function (s) {
            return '<div>' + esc(s.scope) + ' · ' + esc(s.conv_name || '') + ' · <b>' + s.n + '</b> 条 · ' + fmt(s.a) + ' → ' + fmt(s.b) + '</div>'
          }).join('') || '（空）'
        }
        var rf = q('dk-pv-refresh')
        if (rf) rf.onclick = async function () { paint(await api('private-archive').catch(function (e) { return { ok: false, error: e.message } })) }
        var im = q('dk-pv-import')
        if (im) im.onclick = async function () {
          im.disabled = true; out.textContent = '导入中…'
          try {
            var r = await apiPost('private-archive', { action: 'import' }).catch(function (e) { return { ok: false, error: e.message } })
            paint(await api('private-archive').catch(function () { return null }))
            if (r && r.ok && r.result) out.insertAdjacentHTML('afterbegin', '<div style="color:#2f9e44">导入完成：' + esc(JSON.stringify(r.result.douyin || {})) + ' / ' + esc(JSON.stringify(r.result.wechat || {})) + ' / ' + esc(JSON.stringify(r.result.qq || {})) + '</div>')
            else out.insertAdjacentHTML('afterbegin', '<div style="color:#e03131">导入失败：' + esc((r && (r.error || r.log)) || '?') + '</div>')
          } finally { im.disabled = false }
        }
        rf && rf.click()
      }
      // 双平台投稿卡（v24）：所有按钮走同一个 /publish-center 任务服务；默认只读，明确区分已上传/待确认/审核中/已公开。
      function publishCardHtml() {
        return '<div class="dk-card" style="padding:10px;border:1px solid #e9ecef;border-radius:10px;background:#fff;margin-top:8px">'
          + '<div style="font-weight:700;font-size:13px">📤 发布（B站 / 抖音）</div>'
          + '<div style="font-size:11px;color:#888;margin:2px 0 6px">先核对母版哈希、账号、文案/封面后「准备草稿」。抖音模式由运营者选择：仅草稿、上传后确认、授权后自动；平台本人验证仍需运营者完成。接口回执不等于已公开。</div>'
          + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center">'
          + '<select class="qqs-sel" id="dk-pub-plat" style="font-size:12px"><option value="douyin">抖音</option><option value="bili">B站</option></select>'
          + '<select class="qqs-sel" id="dk-pub-mode" title="抖音提交模式（仅运营者）" style="font-size:12px"><option value="confirm_after_upload">抖音·上传后确认</option><option value="auto_after_authorization">抖音·授权后自动</option><option value="draft_only">抖音·仅准备草稿</option></select>'
          + '<input class="qqs-txt" id="dk-pub-job" placeholder="B站任务 ID（只绑定，不重渲染）" style="flex:1;min-width:160px;font-size:12px">'
          + '<input class="qqs-txt" id="dk-pub-acct" placeholder="预期创作者账号 ID（必填，防错号）" style="flex:1;min-width:170px;font-size:12px">'
          + '</div>'
          + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin-top:4px">'
          + '<input class="qqs-txt" id="dk-pub-title" placeholder="标题" style="flex:1;min-width:160px;font-size:12px">'
          + '<input class="qqs-txt" id="dk-pub-tags" placeholder="标签，逗号分隔，不带 #" style="flex:1;min-width:150px;font-size:12px">'
          + '</div>'
          + '<textarea id="dk-pub-desc" rows="2" placeholder="简介 / 话题（#小蓝 #深海）" style="width:100%;font-size:12px;padding:5px;border:1px solid #d0d5dd;border-radius:8px;margin:4px 0;box-sizing:border-box"></textarea>'
          + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center">'
          + '<input class="qqs-txt" id="dk-pub-path" placeholder="成片绝对路径" style="flex:1;min-width:220px;font-size:12px">'
          + '<input class="qqs-txt" id="dk-pub-cover" placeholder="封面绝对路径（B站任务可省略）" style="flex:1;min-width:180px;font-size:12px">'
          + '<button class="dk-btn" id="dk-pub-recent">📂 最近成片</button>'
          + '<button class="dk-btn ok" id="dk-pub-go">📝 准备草稿</button>'
          + '</div>'
          + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin-top:4px">'
          + '<input class="qqs-txt" id="dk-pub-target" placeholder="抖音已绑定 targetId（留空用运行时绑定）" style="flex:1;min-width:200px;font-size:12px">'
          + '<label style="font-size:11px;color:#555"><input type="checkbox" id="dk-pub-upload"> 抖音空白页上传母版（不提交）</label>'
          + '<label style="font-size:11px;color:#555"><input type="checkbox" id="dk-pub-dedicated"> Windows 投稿专窗（持久登录、启动时选路，仅新稿）</label>'
          + '<label style="font-size:11px;color:#555"><input type="checkbox" id="dk-pub-save-cover"> 应用封面（失败时选视频帧）</label>'
          + '<label style="font-size:11px;color:#555"><input type="checkbox" id="dk-pub-apply"> 实际填写文案</label>'
          + '<button class="qqs-btn" id="dk-pub-refresh">🔄 刷新任务</button>'
          + '</div>'
          + '<div id="dk-pub-hint" class="dk-msg" style="font-size:11.5px;color:#2f9e44;margin:4px 0"></div>'
          + '<div id="dk-pub-tasks" style="font-size:11.5px;line-height:1.55;margin-top:4px">（发布任务读取中…）</div>'
          + '</div>'
      }
      function bindPublishCard(panel) {
        var q = function (id) { return panel.querySelector('#' + id) }
        var hint = q('dk-pub-hint')
        var say = function (t, bad) { if (hint) { hint.style.color = bad ? '#e03131' : '#2f9e44'; hint.textContent = t } }
        var tasks = {}
        var modeSel = q('dk-pub-mode')
        var modeLabels = { draft_only: '仅准备草稿', confirm_after_upload: '上传后等待确认', auto_after_authorization: '授权后自动发布' }
        var problemNames = { title_mismatch:'标题未写入/不一致', description_mismatch:'正文不一致', native_topics_missing:'原生话题未全部生效', cover_not_saved:'封面未保存', cover_detecting:'封面检测中', cover_failed:'封面检测失败', upload_or_transcode_pending:'上传/转码未完成', publishing_in_progress:'发布处理中', not_publish_page:'不在发布编辑页', title_control_missing:'找不到标题控件', editor_control_missing:'找不到正文控件' }
        function renderTasks(r) {
          var box = q('dk-pub-tasks'); if (!box) return
          tasks = {}
          if (!r || !r.ok) { box.innerHTML = '<span style="color:#e03131">' + esc((r && (r.error || r.msg)) || '任务读取失败') + '</span>'; return }
          var list = r.tasks || (r.task ? [r.task] : [])
          if (!list.length) { box.innerHTML = '<span style="color:#888">还没有发布任务。先核对再准备草稿，不会一上来就投。</span>'; return }
          box.innerHTML = list.slice(0, 12).map(function (t) {
            tasks[t.id] = t
            var diffs = (t.draftState && t.draftState.problems) || []
            var warn = diffs.length ? '<div style="color:#b45309">⚠ 差异：' + diffs.map(function (x) { return esc(problemNames[x] || x) }).join('、') + '</div>' : ''
            var err = t.lastError && t.lastError.message ? '<div style="color:#e03131">失败原因：' + esc(t.lastError.message) + '</div>' : ''
            var btn = ''
            if (t.platform === 'bili' && ['prepared','uploaded','upload_failed','failed'].indexOf(t.phase) >= 0) btn += '<button class="qqs-btn" data-pcact="submit" data-pctid="' + esc(t.id) + '">授权并提交</button>'
            if (t.lastQueryError && t.lastQueryError.message && t.lastQueryError.message !== t.lastError?.message) err += '<div style="color:#b45309">最近查询：'+esc(t.lastQueryError.message)+'</div>'
            if (t.platform === 'douyin' && t.submitAttempted && !t.platformId) err += '<div>已有提交记录，请先查询原稿，勿重复上传或提交。</div>'
            if (t.platform === 'douyin' && !t.submitAttempted && ['prepared','awaiting_operator_confirmation','uploaded','upload_failed','failed'].indexOf(t.phase) >= 0) {
              var dyMode = t.publishMode || ((r.publishModes && r.publishModes.douyin && r.publishModes.douyin.mode) || 'confirm_after_upload')
              if (dyMode !== 'draft_only') btn += '<button class="qqs-btn" data-pcact="submit" data-pctid="' + esc(t.id) + '">' + (dyMode === 'auto_after_authorization' ? '授权并自动发布' : '确认并发布') + '</button>'
            }
            if (t.phase === 'awaiting_operator_confirmation') btn += '<button class="qqs-btn" data-pcact="open-draft" data-pctid="' + esc(t.id) + '">打开正确草稿</button>'
            btn += '<button class="qqs-btn" data-pcact="status" data-pctid="' + esc(t.id) + '">查询状态</button>'
            btn += '<button class="qqs-btn" data-pcact="resume" data-pctid="' + esc(t.id) + '">继续上次</button>'
            return '<div style="border:1px dashed #d0d5dd;border-radius:8px;padding:6px;margin:4px 0">'
              + '<div><b>' + (t.platform === 'douyin' ? '🎵 抖音' : '📺 B站') + '</b> · ' + esc(t.phaseLabel || t.phase) + (t.publicVerified ? ' ✅' : '') + ' · ' + esc(t.accountMasked || t.accountRef || '') + (t.platform === 'douyin' ? ' · ' + esc(modeLabels[t.publishMode] || '') : '') + '</div>'
              + '<div>' + esc(t.copy && t.copy.title || '') + ' <span style="color:#888">母版 ' + esc(String(t.masterHash || '').slice(0, 12)) + '</span></div>'
              + (t.platformId ? '<div style="color:#2f9e44">平台 ID：' + esc(t.platformId) + '</div>' : '')
              + (t.url ? '<div><a href="' + esc(t.url) + '" target="_blank" rel="noopener">查看平台页面</a></div>' : '')
              + warn + err
              + '<div style="margin-top:3px;display:flex;gap:4px;flex-wrap:wrap">' + btn + '</div></div>'
          }).join('')
          Array.prototype.forEach.call(box.querySelectorAll('[data-pcact]'), function (b) {
            b.onclick = async function () {
              var act = b.getAttribute('data-pcact'), tid = b.getAttribute('data-pctid'); var t = tasks[tid] || {}
              if (act === 'submit') {
                if (t.phase === 'unknown' || t.submitAttempted) return say('提交结果未知或平台已有回执：只准查询，禁止重提', true)
                if (!window.confirm('授权并提交这条已核对的作品？只提交一次；结果不明只查询。\n' + (t.copy && t.copy.title || ''))) return
              }
              say((act === 'submit' ? '授权并提交中…' : act === 'open-draft' ? '定位草稿…' : '只读查询中…'))
              b.disabled = true
              try {
                var rr = await apiPost('publish-center', { action: act, taskId: tid, confirm: act === 'submit' ? true : undefined }, act === 'submit' ? 180000 : 45000).catch(function (e) { return { ok: false, error: e.message } })
                say((rr && (rr.msg || rr.error)) || '未返回结果', !(rr && rr.ok))
                await pcLoad(false)
              } finally { b.disabled = false }
            }
          })
        }
        if (modeSel) modeSel.onchange = async function () {
          var mode = modeSel.value
          if (!window.confirm('将抖音投稿模式设为「' + (modeLabels[mode] || mode) + '」？只改变后续提交策略，不会重投已有作品。')) return
          modeSel.disabled = true
          try {
            var rr = await apiPost('publish-center', { action: 'set-mode', mode: mode }).catch(function (e) { return { ok: false, error: e.message } })
            say((rr && (rr.message || rr.error)) || '未返回结果', !(rr && rr.ok))
            await pcLoad(false)
          } finally { modeSel.disabled = false }
        }
        async function pcLoad(show) {
          if (show) say('读取发布任务…')
          try {
            var r = await apiPost('publish-center', { action: 'inspect' }).catch(function (e) { return { ok: false, error: e.message } })
            renderTasks(r)
            if (modeSel && r && r.publishModes && r.publishModes.douyin) modeSel.value = r.publishModes.douyin.mode
          } catch (e) { renderTasks({ ok: false, error: '任务读取失败' }) }
        }
        var recent = q('dk-pub-recent')
        if (recent) recent.onclick = async function () {
          say('找最近的成片…')
          try {
            var r = await api('video-recent').catch(function (e) { return { ok: false, error: e.message } })
            if (r && r.ok && r.path) { q('dk-pub-path').value = r.path; say('用这个：' + r.path) } else say('没找到成片：' + ((r && r.error) || ''), true)
          } catch (e) { say('没找到成片', true) }
        }
        var refresh = q('dk-pub-refresh')
        if (refresh) refresh.onclick = function () { pcLoad(true) }
        var go = q('dk-pub-go')
        if (go) go.onclick = async function () {
          var plat = (q('dk-pub-plat') || {}).value || 'douyin'
          var path = String((q('dk-pub-path') || {}).value || '').trim()
          var jobId = String((q('dk-pub-job') || {}).value || '').trim()
          if (!path && !(plat === 'bili' && jobId)) return say('先填成片路径（B站也可只填任务 ID）', true)
          say('核对母版并准备草稿…')
          go.disabled = true
          try {
            var r = await apiPost('publish-center', { action: 'prepare', platform: plat, file: path, jobId: jobId,
              cover: (q('dk-pub-cover') || {}).value || '', title: (q('dk-pub-title') || {}).value || undefined,
              desc: (q('dk-pub-desc') || {}).value || undefined, tags: (q('dk-pub-tags') || {}).value || undefined,
              expectedAccountId: String((q('dk-pub-acct') || {}).value || '').trim(), targetId: String((q('dk-pub-target') || {}).value || '').trim() || undefined,
              dedicatedWindow: plat==='douyin' && !!q('dk-pub-dedicated')?.checked, applyCover: plat==='douyin' && !!((q('dk-pub-save-cover') || {}).checked), uploadVideo: plat==='douyin' && !!((q('dk-pub-upload') || {}).checked), apply: !!((q('dk-pub-apply') || {}).checked) }, 300000).catch(function (e) { return { ok: false, error: e.message } })
            if (r && r.ok) { say(r.msg || '草稿已准备，尚未提交'); await pcLoad(false) }
            else { say('没成：' + ((r && (r.error || r.msg)) || '未知原因'), true); if (r && r.task) renderTasks({ ok: true, tasks: [r.task] }) }
          } finally { go.disabled = false }
        }
        pcLoad(false)
      }
      function biliCardHtml() {
        return '<div class="dk-card" style="padding:10px;border:1px solid #e9ecef;border-radius:10px;background:#fff">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
          + '<div style="font-weight:700;font-size:14px">🎬 视频制作</div>'
          + '<span style="font-size:11px;color:#888">B站生成 / 图文 / 历史任务 · 账号登录在「🛰 运营中心」</span>'
          + '<div id="dk-bili-acct" style="font-size:12px;color:#555">未读取</div>'
          + '<div style="margin-left:auto;display:flex;gap:6px;align-items:center">'
          + '<select id="dk-bili-timer" class="qqs-sel" style="font-size:12px"><option value="0">不自动刷新</option><option value="30">每30秒</option><option value="60">每60秒</option><option value="300">每5分钟</option></select>'
          + '<button id="dk-bili-refresh" class="qqs-btn">🔄 刷新</button>'
          + '<button id="dk-bili-open-root" class="qqs-btn">📂 产物目录</button>'
          + '<button id="dk-bili-dyn" class="qqs-btn">📰 动态</button>'
          + '</div></div>'
          + '<details style="margin:6px 0 2px;padding:4px 6px;background:#fafbfc;border:1px solid #eef0f3;border-radius:8px">'
          + '<summary style="cursor:pointer;font-size:12px;color:#555;font-weight:600">⚙ 出片参数（出图 / 视频 / 画幅 / 屏数 / 路子 / 配音）</summary>'
          + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0 2px;font-size:12px;color:#555">'
          + '<span>🖼 出图</span>'
          + '<select id="dk-bili-img" class="qqs-sel" style="font-size:12px"><option value="auto">自动</option><option value="local">本地 SD</option><option value="cloud">云端</option></select>'
          + '<span>🎞 视频</span>'
          + '<select id="dk-bili-vstyle" class="qqs-sel" style="font-size:12px"><option value="auto">自动</option><option value="text">文字动效（本地）</option><option value="image">分镜图</option></select>'
          + '<span>⚙ 取向</span>'
          + '<select id="dk-bili-mode" class="qqs-sel" style="font-size:12px"><option value="local-first">本地优先</option><option value="cloud-first">云端优先</option></select>'
          + '<span>📐 画幅</span>'
          + '<select id="dk-bili-orient" class="qqs-sel" style="font-size:12px"><option value="vertical">竖屏 1080×1920</option><option value="horizontal">横屏 1280×720</option></select>'
          + '<span>🎬 屏数</span>'
          + '<input id="dk-bili-panels" class="qqs-txt" type="number" min="2" max="12" value="7" style="width:54px;font-size:12px" title="分镜屏数 2~12">'
          + '<span>🛤 路子</span>'
          + '<select id="dk-bili-vroute" class="qqs-sel" style="font-size:12px" title="出片路子：前端截图拼帧=分镜卡片；文字动画=金句歌词；程序化画画=氛围片头（零成本）"><option value="frames">A 截图拼帧</option><option value="text">B 文字动画</option><option value="art">C 程序化画画</option></select>'
          + '<span>🎙 配音</span>'
          + '<span>配音 · 已确认的视频旁白</span>'
          + '<span id="dk-bili-planstate" style="font-size:11px;color:#999"></span>'
          + '</div>'
          + '<div id="dk-bili-scheme" style="font-size:11px;color:#555;line-height:1.6;margin:2px 0 4px"></div>'
          + '</details>'
          + '<div id="dk-bili-state" style="font-size:11px;color:#888;margin:4px 0 6px">加载中…</div>'
          + '<div id="dk-bili-log" style="font-size:11px;color:#555;line-height:1.65;margin:2px 0 6px">（发布日志加载中…）</div>'

          + '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:flex-start;margin:6px 0">'
          + '<textarea id="dk-bili-cmd" class="qqs-txt" placeholder="输入要求，让她做视频/图文（例：做一期深海鱼爬上岸看见大树和星星的视频）" style="flex:1;min-width:240px;min-height:44px;font-size:12px"></textarea>'
          + '<div style="display:flex;flex-direction:column;gap:4px">'
          + '<button id="dk-bili-plan" class="qqs-btn">🎬 生成视频</button>'
          + '<button id="dk-bili-draft" class="qqs-btn">📝 生成图文草稿</button>'
          + '<button id="dk-bili-agent" class="qqs-btn" title="把需求整理成高质量视频工单，复制后粘到 DSH 对话框 —— 那边才能调用 HyperFrames/Remotion 技能渲染高规格成片">🧬 交给 DSH Agent（高清版）</button>'
          + '</div></div>'
          // [qqbot-mod] script-drafts 2026-10-28：文稿草稿箱 —— 灵感随手存、反复改思路、改好一键转视频
          + '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:2px 0 6px">'
          + '<button id="dk-bili-dsave" class="qqs-btn" title="把上面输入框里的想法存成草稿：来了灵感先记下，回头慢慢改思路，改好了直接转视频任务">💾 存为草稿</button>'
          + '<button id="dk-bili-dbox" class="qqs-btn">📋 草稿箱</button>'
          + '<span style="font-size:11px;color:#999">灵感没想好就先存草稿，想好了再转视频</span>'
          + '</div>'
          + '<div id="dk-bili-drafts" style="display:none;font-size:12px;line-height:1.6;margin:2px 0 6px;padding:6px;background:#fafaff;border:1px solid #eef0ff;border-radius:8px"></div>'
          + '<div id="dk-bili-list" style="font-size:12px;line-height:1.7;max-height:320px;overflow:auto;padding-right:4px"></div>'
          + '<details style="margin:6px 0;padding:5px 8px;background:#faf8ff;border-radius:8px">'
          + '<summary style="cursor:pointer;font-size:12px;color:#555;font-weight:600">📥 拉取高赞评论起草（只起草，不发送）</summary>'
          + '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:6px 0">'
          + '<span style="font-size:12px;color:#555">高赞评论:</span>'
          + '<input id="dk-bili-bvid" class="qqs-txt" placeholder="BV 号，如 BV1xx411c7mD" style="flex:1;min-width:180px;font-size:12px">'
          + '<select id="dk-bili-csort" class="qqs-sel" style="font-size:12px" title="最新=按时间，回复新评论利于抢占前排；热门=按点赞">'
          + '<option value="latest">🕐 最新在前</option><option value="hot">🔥 按热度</option></select>'
          + '<select id="dk-bili-cage" class="qqs-sel" style="font-size:12px" title="只看最近 N 小时的评论：把回复配额留给新评论，定向捞新比纯随机更容易占前排">'
          + '<option value="0">时间窗：不限</option><option value="6">近 6 小时</option><option value="24" selected>近 24 小时</option><option value="72">近 3 天</option><option value="168">近 7 天</option></select>'
          + '<button id="dk-bili-pull" class="qqs-btn">⬇ 拉取并起草回复</button>'
          + '<span style="font-size:11px;color:#999">一次最多2条</span>'
          + '</div>'
          + '<div id="dk-bili-crows" style="font-size:12px;line-height:1.6;margin-top:4px"></div>'
          + '</details>'
          + '<details style="margin:6px 0;padding:5px 8px;border:1px dashed #e2d9ff;border-radius:8px">'
          + '<summary style="cursor:pointer;font-size:12px;color:#555;font-weight:600">📋 会话消息 / 评论草稿 / 操作记录</summary>'
          + '<div id="dk-bili-msgs" style="margin-top:6px"></div>'
          + '<div id="dk-bili-comments" style="margin-top:8px;border-top:1px dashed #e2d9ff;padding-top:6px"></div>'
          + '<div id="dk-bili-dynbox" style="font-size:12px;line-height:1.7;margin-top:6px"></div>'
          + '</details>'
          + '</div>'
      }
      // [qqbot-mod] live 2026-11-07：直播（B 站社区长连；抖音只占位）—— 连接 / 回复策略 / 草稿与预算
      function liveCardHtml() {
        return '<div class="dk-card" style="padding:10px;border:1px solid #e9ecef;border-radius:10px;background:#fff;margin-top:10px">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
          + '<div style="font-weight:700;font-size:14px">📡 直播（B 站）</div>'
          + '<div id="dk-live-state" style="font-size:12px;color:#555">未读取</div>'
          + '<div style="margin-left:auto;display:flex;gap:6px;align-items:center">'
          + '<button id="dk-live-refresh" class="qqs-btn">🔄 刷新</button>'
          + '<button id="dk-live-start" class="qqs-btn ok">▶ 连接</button>'
          + '<button id="dk-live-stop" class="qqs-btn">⏹ 断开</button>'
          + '</div></div>'
          + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0 2px;font-size:12px;color:#555">'
          + '<span>房间号</span>'
          + '<input id="dk-live-room" class="qqs-txt" placeholder="短号/真实号；留空=按登录账号反查" style="width:160px;font-size:12px">'
          + '<button id="dk-live-save-room" class="qqs-btn">保存并重连</button>'
          + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="dk-live-always"> 未开播也连接</label>'
          + '</div>'
          + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:4px 0;font-size:12px;color:#555">'
          + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="dk-live-reply"> 开启自动回复</label>'
          + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="dk-live-dry"> 只出草稿（不真发）</label>'
          + '<span>弹幕抽样</span>'
          + '<input id="dk-live-rate" class="qqs-txt" type="number" min="0" max="1" step="0.02" value="0.12" style="width:64px;font-size:12px" title="普通弹幕被回复的概率；@/关键词/问句不受此限">'
          + '<span>关键词</span>'
          + '<input id="dk-live-keys" class="qqs-txt" placeholder="逗号隔开，命中必回" style="flex:1;min-width:160px;font-size:12px">'
          + '<button id="dk-live-save" class="qqs-btn">保存策略</button>'
          + '</div>'
          + '<div id="dk-live-budget" style="font-size:11px;color:#666;margin:2px 0 4px"></div>'
          + '<div id="dk-live-recent" style="font-size:11px;line-height:1.65;max-height:180px;overflow:auto;background:#fafafa;border:1px solid #eee;border-radius:8px;padding:6px;margin:4px 0">（事件加载中…）</div>'
          + '<div style="display:flex;gap:6px;align-items:center;margin-top:4px">'
          + '<input id="dk-live-say" class="qqs-txt" placeholder="手动发一条弹幕（8 秒间隔）" style="flex:1;font-size:12px">'
          + '<button id="dk-live-say-btn" class="qqs-btn">发送</button>'
          + '</div>'
          + '<div id="dk-live-hint" style="font-size:11px;color:#2f9e44;margin:3px 0"></div>'
          + '<div style="font-size:11px;color:#999;margin-top:4px">抖音直播仅保留 adapter 与事件映射，不实现具体逻辑。密钥只从 secrets/live 读取，房间号/uid/token 不进明文日志。</div>'
          + '</div>'
      }
      function liveStateText(st) {
        if (!st) return '未读取'
        var c = st.connection || {}
        var bits = [st.running ? '运行中' : '已停止', st.platform + '/' + (st.channel || '')]
        if (st.room && st.room.id) bits.push('房间 ' + st.room.id + (st.room.title ? '「' + st.room.title + '」' : ''))
        if (c.state) bits.push('连接 ' + c.state)
        if (st.dryRun) bits.push('仅草稿')
        return bits.join(' · ')
      }
      function renderLiveStatus(st) {
        var sEl = document.querySelector('#dk-live-state')
        if (sEl) sEl.innerHTML = esc(liveStateText(st))
        var b = st && st.budgets
        var bEl = document.querySelector('#dk-live-budget')
        if (bEl) {
          bEl.innerHTML = b
            ? ('回复 分钟 ' + b.sentLastMinute + '/' + b.maxPerMinute + ' · 小时 ' + b.sentLastHour + '/' + b.maxPerHour
              + ' · LLM 小时 ' + b.llmLastHour + '/' + b.maxLlmPerHour + ' · 今日 tokens ' + b.tokensToday + '/' + b.maxTokensPerDay
              + ((st && st.drop && st.drop.overflow) ? ' · <span style="color:#e8590c">队列丢弃 ' + st.drop.overflow + '</span>' : ''))
            : '预算未读取'
        }
        var rc = (st && st.replyConfig) || {}
        var cbs = { 'dk-live-reply': rc.enabled !== false, 'dk-live-dry': rc.dryRun !== false, 'dk-live-always': !!rc.alwaysConnect }
        Object.keys(cbs).forEach(function (id) { var el = document.querySelector('#' + id); if (el) el.checked = !!cbs[id] })
        var rateEl = document.querySelector('#dk-live-rate')
        if (rateEl && rc.chatSampleRate !== undefined) rateEl.value = String(rc.chatSampleRate)
        var kEl = document.querySelector('#dk-live-keys')
        if (kEl) kEl.value = (rc.keywords || []).join(',')
        var rEl = document.querySelector('#dk-live-recent')
        if (rEl) {
          var rs = (st && st.recent) || []
          if (!rs.length) rEl.innerHTML = '<span style="color:#999">（暂无事件：未连接或没人说话）</span>'
          else {
            var label = { danmaku: '💬', gift: '🎁', enter: '👋', follow: '➕', share: '↗', like: '👍', guard: '🛡', superchat: '💰', watch: '👀', manual: '✍' }
            rEl.innerHTML = rs.slice().reverse().map(function (r) {
              var t = new Date(Number(r.at) || Date.now()); var hh = ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2) + ':' + ('0' + t.getSeconds()).slice(-2)
              var act = r.action === 'draft' ? '草稿' : r.action === 'sent' ? '已发' : r.action === 'error' ? '失败' : '跳过'
              return '<div style="border-bottom:1px dashed #eee;padding:2px 0">'
                + '<span style="color:#999">' + hh + '</span> ' + (label[r.type] || '·') + ' ' + esc(r.name || r.type || '')
                + (r.text ? '：' + esc(String(r.text).slice(0, 40)) : '')
                + (r.rmb ? ' <span style="color:#d97706">¥' + r.rmb + '</span>' : '')
                + ' <span style="color:' + (r.action === 'sent' ? '#1f9e4f' : r.action === 'error' ? '#e03131' : '#888') + '">[' + act + (r.reason ? '·' + esc(String(r.reason).slice(0, 24)) : '') + ']</span>'
                + (r.reply ? ' → ' + esc(String(r.reply).slice(0, 30)) : '')
                + '</div>'
            }).join('')
          }
        }
        var h = st && st.lastError
        var hintEl = document.querySelector('#dk-live-hint')
        if (hintEl && h) { hintEl.style.color = '#e03131'; hintEl.innerHTML = esc(String(h).slice(0, 80)) }
      }
      function refreshLive() {
        return apiPost('live', { action: 'status' }, 15000).then(function (d) {
          if (d && d.ok) { renderLiveStatus(d); return d }
          var hEl = document.querySelector('#dk-live-hint')
          if (hEl && d && d.error) { hEl.style.color = '#e03131'; hEl.innerHTML = '读取失败：' + esc(String(d.error)); }
          return d
        })
      }
      function liveAct(payload, okMsg) {
        return apiPost('live', payload, 25000).then(function (d) {
          var hEl = document.querySelector('#dk-live-hint')
          if (!d || !d.ok) {
            if (hEl) { hEl.style.color = '#e03131'; hEl.innerHTML = (d && d.error) ? ('失败：' + esc(String(d.error))) : '失败：空返回' }
            return d
          }
          if (d.status) renderLiveStatus(d.status)
          if (hEl && (okMsg || d.msg)) { hEl.style.color = '#2f9e44'; hEl.innerHTML = esc(okMsg || d.msg) }
          return d
        })
      }
      function bindLiveCard() {
        var $ = function (id) { return document.querySelector('#' + id) }
        var on = function (id, fn) { var el = $(id); if (el) el.addEventListener('click', fn) }
        on('dk-live-refresh', function () { refreshLive() })
        on('dk-live-start', function () { liveAct({ action: 'start' }, '已发起连接') })
        on('dk-live-stop', function () { liveAct({ action: 'stop' }, '已断开') })
        on('dk-live-save-room', function () {
          var room = String(($('dk-live-room') || {}).value || '').replace(/\D/g, '')
          if (!room) { var h0 = $('dk-live-hint'); if (h0) { h0.style.color = '#e03131'; h0.innerHTML = '房间号只能是数字' } return }
          liveAct({ action: 'set-room', roomId: room }, '房间已保存，正在重连')
        })
        on('dk-live-save', function () {
          var rateEl = $('dk-live-rate'); var kEl = $('dk-live-keys')
          var payload = { action: 'set-reply' }
          var rEl = $('dk-live-reply'); if (rEl) payload.enabled = !!rEl.checked
          var dEl = $('dk-live-dry'); if (dEl) payload.dryRun = !!dEl.checked
          var aEl = $('dk-live-always'); if (aEl) payload.alwaysConnect = !!aEl.checked
          payload.chatSampleRate = rateEl ? Number(rateEl.value) : 0.12
          payload.keywords = kEl ? String(kEl.value || '').split(/[,，\s]+/).filter(Boolean).slice(0, 30) : []
          liveAct(payload, '策略已保存')
        })
        on('dk-live-say-btn', function () {
          var el = $('dk-live-say'); var t = String((el && el.value) || '').trim()
          if (!t) return
          liveAct({ action: 'say', text: t }, '已发送').then(function (d) { if (d && d.ok && el) el.value = '' })
        })
        refreshLive()
      }
      function biliRecordsRender(records) {
        var box = document.querySelector('#dk-bili-dynbox')
        if (!box) return
        var rs = (records || []).slice(0, 12)
        if (!rs.length) { box.innerHTML = '<div style="font-size:11px;color:#999">📋 还没有操作记录</div>'; return }
        var label = {
          render: '🎬 生成', publish: '📤 投稿', comment: '💬 评论', 'comment-failed': '❌ 评论失败',
          engage: '📊 运营', rename: '✏️ 改名', delete: '🗑 删除', apology: '🙇 道歉',
          'apology-failed': '❌ 道歉失败', dynamic: '📰 动态', 'publish-failed': '❌ 投稿失败',
        }
        box.innerHTML = '<div style="font-weight:700;font-size:12px;margin:6px 0 2px">📋 近期操作（本地记录，不是 B 站线上状态）</div>'
          + rs.map(function (r) {
            var t = String(r.at || r.ts || '').replace('T', ' ').slice(5, 16)
            var what = label[r.type] || ('· ' + esc(r.type || ''))
            var body = r.title || r.text || r.bvid || r.jobId || ''
            return '<div style="border-bottom:1px dashed #eee;padding:3px 0;font-size:11px">'
              + '<span style="color:#888">' + esc(t) + '</span> ' + what
              + (body ? ' · ' + esc(String(body).slice(0, 70)) : '')
              + (r.error ? ' · <span style="color:#e03131">' + esc(String(r.error).slice(0, 60)) + '</span>' : '')
              + '</div>'
          }).join('')
      }
      function biliCommentsRender(drafts, reload) {
        var box = document.querySelector('#dk-bili-comments')
        if (!box) return
        var all = (drafts || []).slice().sort(function (a, b) { return Number(b.ts || 0) - Number(a.ts || 0) })
        var pending = all.filter(function (d) { return d && d.status === 'pending' }).slice(0, 2)
        var history = all.filter(function (d) { return d && d.status !== 'pending' }).slice(0, 6)
        var html = ''
        if (pending.length) {
          html += '<div style="font-weight:700;font-size:12px;margin-bottom:4px">💬 待审评论（一次最多 2 条）</div>'
            + pending.map(function (d) {
              return '<div style="border:1px solid #eee;border-radius:6px;padding:6px;margin:4px 0">'
                + '<div style="font-size:11px;color:#888">' + esc(d.bvid || '') + ' · ' + esc(d.status || '') + ' · ' + esc(d.llm || '') + '</div>'
                + '<textarea data-cid="' + esc(d.id) + '" style="width:100%;min-height:44px;font-size:12px;margin:3px 0">' + esc(d.text || '') + '</textarea>'
                + '<input data-sug="' + esc(d.id) + '" placeholder="修改建议（本地改写，不花云端 token）" style="width:100%;font-size:11px;margin:2px 0;padding:3px">'
                + '<button class="qqs-btn" data-cact="revise" data-cid="' + esc(d.id) + '">按建议改</button> '
                + '<button class="qqs-btn" data-cact="approve" data-cid="' + esc(d.id) + '">同意发送</button> '
                + '<button class="qqs-btn" data-cact="reject" data-cid="' + esc(d.id) + '">拒绝</button>'
                + '</div>'
            }).join('')
        }
        if (history.length) {
          html += '<div style="font-weight:700;font-size:12px;margin:8px 0 2px">🗂 最近评论（含已发/失败）</div>'
            + history.map(function (d) {
              var color = d.status === 'sent' ? '#2f9e44' : (d.status === 'failed' ? '#e03131' : '#868e96')
              return '<div style="border-bottom:1px dashed #eee;padding:4px 0;font-size:11px">'
                + '<span style="color:' + color + ';font-weight:600">' + esc(d.status || '') + '</span>'
                + ' · ' + esc(d.bvid || '') + (d.rpid ? ' · rpid ' + esc(d.rpid) : '')
                + '<div style="color:#555;margin-top:2px">' + esc(String(d.text || '').slice(0, 160)) + '</div>'
                + (d.error ? '<div style="color:#e03131">' + esc(String(d.error).slice(0, 120)) + '</div>' : '')
                + '</div>'
            }).join('')
        }
        box.innerHTML = html || '<div style="font-size:11px;color:#999">💬 还没有评论记录</div>'
        box.querySelectorAll('[data-cact]').forEach(function (b) {
          b.onclick = async function () {
            var cid = b.getAttribute('data-cid'), act = b.getAttribute('data-cact')
            var ta = box.querySelector('textarea[data-cid="' + cid + '"]')
            var sg = box.querySelector('input[data-sug="' + cid + '"]')
            if (act === 'approve' && !confirm('同意并发送这条评论？')) return
            if (act === 'reject' && !confirm('拒绝并丢弃这条评论？')) return
            b.disabled = true
            try {
              var body = {
                action: act === 'revise' ? 'comment-revise' : (act === 'approve' ? 'comment-approve' : 'comment-reject'),
                draftId: cid,
              }
              if (act === 'revise') body.suggestion = (sg && sg.value) || ''
              if (act === 'approve') body.text = (ta && ta.value) || ''
              var r = await apiPost('bili', body)
              alert((r && r.ok ? '完成' : '失败') + (r && r.msg ? '：' + r.msg : (r && r.error ? '：' + r.error : '')))
              reload()
            } catch (e) {
              alert('失败：' + ((e && e.message) || e))
              b.disabled = false
            }
          }
        })
      }
      // [qqbot-mod] bili-qr-login 2026-10-27：浮窗内扫码登录 B 站（生成→展示→2s 轮询→存 cookie→刷新）
      async function biliQrFlow(btn) {
        var pre = panel ? panel.querySelector('#dk-bili-qr') : null
        var msg = panel ? panel.querySelector('#dk-bili-qrmsg') : null
        if (!pre || !msg) return
        btn.disabled = true; msg.textContent = '生成二维码…'; state._biliQrStop = 0
        var st = await apiPost('bili', { action: 'login-qr-start' })
        if (!st || !st.ok) { btn.disabled = false; msg.textContent = '失败：' + ((st && st.error) || '?'); return }
        if (st.svg) {
          // [qqbot-mod] qr-svg-fix：矢量码优先（清晰、稳定、好扫）
          pre.style.display = 'block'; pre.textContent = ''; pre.innerHTML = '<div style="background:#fff;padding:8px;border-radius:8px;display:inline-block">' + st.svg + '</div>'
          msg.textContent = '用手机 B 站 App 扫这个码（30 秒会过期，过期再点一次按钮）'
        } else if (st.ascii) {
          pre.style.display = 'block'; pre.textContent = st.ascii; msg.textContent = '用手机 B 站 App 扫这个码（30 秒会过期，过期再点一次按钮）'
        } else {
          // 宿主没有二维码库时退化为链接（点击用手机浏览器打开也一样登录）
          pre.style.display = 'none'; msg.innerHTML = '点开这个链接用 B 站 App 确认：<a href="' + esc(st.url) + '" target="_blank">登录链接</a>'
        }
        var key = st.key
        for (var i = 0; i < 45 && !state._biliQrStop; i++) {
          await new Promise(function (r2) { setTimeout(r2, 2000) })
          if (state._biliQrStop || !open) break
          var p = await apiPost('bili', { action: 'login-qr-poll', key: key })
          if (!p || !p.ok) { msg.textContent = '轮询失败：' + ((p && p.error) || '?'); break }
          if (p.state === 'scanned') msg.textContent = '已扫码，请在手机上确认…'
          if (p.state === 'expired') { msg.textContent = '二维码过期了，再点一次「扫码重新登录」'; break }
          if (p.state === 'ok') {
            msg.textContent = '✅ 登录成功' + (p.account ? ('：' + p.account.name) : '')
            btn.disabled = false
            var d0 = await api('bili', ''); state._bili = d0; if (state.tab === 'bili') { try { paintBody() } catch (eP2) {} }
            return
          }
        }
        btn.disabled = false
      }
      function bindBiliCard() {
        var list = document.querySelector('#dk-bili-list')
        var stateEl = document.querySelector('#dk-bili-state')
        var acctEl = document.querySelector('#dk-bili-acct')
        var timerEl = document.querySelector('#dk-bili-timer')
        var autoOnEl = document.querySelector('#dk-video-auto-reply')
        var autoViaEl = document.querySelector('#dk-video-auto-reply-via')
        var autoStEl = document.querySelector('#dk-video-auto-reply-st')
        var autoDyOnEl = document.querySelector('#dk-video-auto-reply-dy')
        var autoDyViaEl = document.querySelector('#dk-video-auto-reply-dy-via')
        var autoDyStEl = document.querySelector('#dk-video-auto-reply-dy-st')
        if (!list || !stateEl) return
        var tick = null
        function imgUrl(j, name) {
          return '/api/qqbot-settings/bili-file?jobId=' + encodeURIComponent(j.id) + '&name=' + name
            + (state.ns ? '&ns=' + encodeURIComponent(state.ns) : '')
        }
        async function load() {
          stateEl.textContent = '加载中…'
          try {
            var d = await api('bili')
            if (!d || d.ok === false) { stateEl.textContent = '读取失败：' + ((d && d.error) || '?'); return }
            if (acctEl) {
              var a = d.account
              if (a) {
                acctEl.innerHTML = '👤 ' + esc(a.name || '?') + ' · UID ' + esc(String(a.mid || '?')) + ' · Lv' + esc(String(a.level || '?'))
                state._biliQrStop = 1
              } else {
                // [qqbot-mod] bili-qr-login：未登录/失效都能在浮窗里直接扫码重登（本地任务/记录/凭据都还在）
                acctEl.innerHTML = '<span style="color:#e8590c">⚠ 未登录或登录已失效（本地任务/记录/凭据文件都还在，只是 B 站会话过期）</span> '
                  + '<button class="dk-btn ok" id="dk-bili-login" style="font-size:12px;padding:1px 10px">🔑 扫码重新登录</button>'
                  + '<pre id="dk-bili-qr" style="display:none;margin:6px 0 0;font-size:5px;line-height:1.05;letter-spacing:0;background:#fff;color:#111;padding:6px;border-radius:8px;user-select:none"></pre>'
                  + '<span id="dk-bili-qrmsg" style="font-size:11px;color:#888"></span>'
                var lb = acctEl.querySelector('#dk-bili-login')
                if (lb) lb.onclick = function () { biliQrFlow(lb) }
              }
            }
            applyOpts(d.options)
            // 2026-12-26 创作台「自动回复评论」开关：B站 / 抖音各自独立回显与保存
            var autoDefs = [
              { platform: 'bili', onEl: autoOnEl, viaEl: autoViaEl, stEl: autoStEl, cfg: d.commentAuto, field: 'commentAuto', maxKey: 'maxReply',
                confirm: '开启后模型会自动在 B 站评论区公开回复新评论（每 30 分钟巡检一次，单轮最多 3 条，已回复的不重复）。确定开启？' },
              { platform: 'douyin', onEl: autoDyOnEl, viaEl: autoDyViaEl, stEl: autoDyStEl, cfg: d.douyinAuto, field: 'douyinAuto', maxKey: 'maxNew',
                confirm: '开启后模型会自动回复抖音评论和 @（每 45 分钟巡检一次，单轮最多 3 条）。自动发送需要抖音登录态有效，被风控或失败会保留草稿。确定开启？' },
            ]
            autoDefs.forEach(function (def) {
              if (!def.onEl || !def.cfg) return
              var renderAuto = function (c) {
                var on = !!(c && c.enabled && c.auto)
                def.onEl.checked = on
                if (def.viaEl && c) def.viaEl.value = c.via === 'cloud' ? 'cloud' : 'local'
                if (def.stEl) {
                  var h = c && c.patrol
                  var stale = !h || !(Date.now()-h.checkedAt < 65*60000)
                  var state = !h ? '等待首次巡检' : ({
                    login_required:h.reason==='missing_credential'?'未配置评论授权':'评论接口明确未登录，请核对评论账号',
                    paused:h.reason==='write_auth_paused'?'互动可读，评论写入暂停，等待有效授权':'已暂停，请查看巡检详情',partial:'部分失败，请核对草稿和回执',
                    failed:'巡检异常',read_failed:'互动读取失败',ok:'巡检完成'
                  }[h.state] || '状态未知')
                  var stats = h ? ' · '+new Date(h.checkedAt).toLocaleString()+' · 检查 '+h.checked+' / 回执 '+h.sent+' / 留稿 '+h.drafts+(stale?' · 数据已过期':'') : ''
                  def.stEl.textContent = on ? ('已开启 · '+(c.via==='cloud'?'云端':'本地')+' · 近48小时 · 每轮最多 '+(Number(c[def.maxKey])||3)+' 条 · '+state+stats) : '已关闭'
                  def.stEl.style.color = !on ? '#888' : (!stale && h.auto && h.state==='ok' ? '#1f9e4f' : '#b66505')
                }
                return on
              }
              var saveAuto = async function (want, prevOn) {
                var via = def.viaEl ? def.viaEl.value : 'local'
                def.onEl.disabled = true
                if (def.viaEl) def.viaEl.disabled = true
                var rr = await apiPost('bili', { action: 'comment-auto-config', platform: def.platform, enabled: !!want, auto: !!want, via: via }).catch(function (e) { return { ok: false, error: e.message } })
                def.onEl.disabled = false
                if (def.viaEl) def.viaEl.disabled = false
                if (rr && rr.ok && rr[def.field]) { renderAuto(rr[def.field]); return }
                if (typeof prevOn === 'boolean') def.onEl.checked = prevOn
                if (def.stEl) { def.stEl.textContent = '保存失败：' + ((rr && rr.error) || '?'); def.stEl.style.color = '#e03131' }
              }
              renderAuto(def.cfg)
              if (def.stEl) {
                var check = document.getElementById('dk-access-'+def.platform)
                if (!check) {
                  check = document.createElement('button')
                  check.id = 'dk-access-'+def.platform
                  check.type = 'button'
                  check.className = 'dk-btn'
                  check.textContent = '只读检测'
                  def.stEl.after(check)
                }
                check.onclick = async function () {
                  check.disabled = true
                  var r = await apiPost('bili',{ action:'comment-access-check',platform:def.platform }).catch(function () {return {}})
                  check.disabled = false
                  check.textContent = !r || !r.ok ? (r && r.needLogin ? '需更新登录态 · 重测' : '读取失败 · 重测') :
                    (def.platform==='bili' ? '可读取 '+r.count+' 部作品' : '互动可读')+' · 重测'
                  check.style.color = r && r.ok ? '#147b45' : '#bd5100'
                }
              }
              def.onEl.onchange = function () {
                var want = !!def.onEl.checked
                if (want && !window.confirm(def.confirm)) { def.onEl.checked = false; return }
                saveAuto(want, !want)
              }
              if (def.viaEl) def.viaEl.onchange = function () {
                if (!def.onEl.checked) return
                saveAuto(true, true)
              }
            })
            var jobs = d.jobs || []
            stateEl.textContent = '共 ' + jobs.length + ' 个任务 · 记录 ' + ((d.records && d.records.length) || 0) + ' 条 · 评论草稿 ' + ((d.drafts && d.drafts.length) || 0) + ' 条'
            var dkJobStatusLabel = function (j) {
              var s = String(j.status || '')
              if (s === 'scripting') return '✍️ 正在写分镜'
              if (s === 'scripted') return '📝 分镜好了，准备出图'
              if (s === 'rendering') return '🎨 正在出图/配音'
              if (s === 'awaiting_review') return '✅ 待审核'
              if (s === 'publishing') return '📤 正在投稿'
              if (s === 'published') return '📤 已投稿'
              if (s === 'failed') return '❌ 失败'
              return s || '新建'
            }
            var jobRow = function (j) {
              var cover = j.cover ? '<img src="' + esc(imgUrl(j, 'cover.jpg')) + '" style="width:132px;height:74px;object-fit:cover;border-radius:6px;flex:none;background:#f0f0f0">' : ''
              var vid = j.video ? '<a href="' + esc(imgUrl(j, 'video.mp4')) + '" target="_blank" style="font-size:11px;color:#1971c2">▶ 看成片</a>' : ''
              return '<div style="display:flex;gap:8px;padding:7px 0;border-bottom:1px dashed #eee;align-items:flex-start">'
                + cover
                + '<div style="flex:1;min-width:0">'
                + '<div style="font-weight:600;font-size:12px">' + esc(j.title || j.id) + '</div>'
                + '<div style="font-size:11px;color:#888">' + esc(dkJobStatusLabel(j)) + (j.panels && j.panels.length ? ' · ' + j.panels.length + ' 屏' : '') + (j.durationSec ? ' · ' + j.durationSec + 's' : '') + (j.tts && j.tts.voice ? ' · 🔊 ' + esc(j.tts.voice) : '') + (j.warnings ? ' · ⚠' + (j.warnings.length || j.warnings) : '') + '</div>'
                + (j.error ? '<div style="font-size:11px;color:#e03131;line-height:1.5">❌ ' + esc(String(j.error).slice(0, 180)) + '</div>' : '')
                + (j.script && j.script.llm ? '<div style="font-size:11px;color:#adb5bd">脚本：' + esc(j.script.llm === 'template' ? '模板兜底（模型没回话）' : j.script.llm === 'cloud' ? '云端大模型' : j.script.llm === 'local' ? '本地模型' : j.script.llm) + '</div>' : '')
                + '<div style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap">'
                + (j.status === 'awaiting_review' ? '<button class="qqs-btn" data-bact="approve" data-bid="' + esc(j.id) + '">✅ 通过并投稿</button>' : '')
                + (j.status === 'awaiting_review' ? '<button class="qqs-btn" data-bact="delete" data-bid="' + esc(j.id) + '">🗑 删除</button>' : '')
                + (j.status === 'failed' ? '<button class="qqs-btn ok" data-bact="retry" data-bid="' + esc(j.id) + '">🔁 重试出片</button>' : '')
                + '<button class="qqs-btn" data-bact="open-folder" data-bid="' + esc(j.id) + '">📂 打开文件夹</button>'
                + vid
                + '</div></div></div>'
            }
            var pendingJobs = jobs.filter(function (j) { return j.status === 'awaiting_review' })
            var otherJobs = jobs.filter(function (j) { return j.status !== 'awaiting_review' })
            list.innerHTML = (pendingJobs.length
              ? '<div style="font-weight:700;font-size:13px;margin:8px 0 2px;color:#1c7ed6">🎬 待审核成片（' + pendingJobs.length + '）</div>' + pendingJobs.map(jobRow).join('')
              : '')
              + (otherJobs.length
                ? '<div style="font-weight:700;font-size:12px;margin:10px 0 2px;color:#555">📚 历史任务（' + otherJobs.length + '）</div>' + otherJobs.map(jobRow).join('')
                : '')
              + (!jobs.length ? '<div style="color:#999;padding:8px">还没有任务，上面输入要求点「生成视频」</div>' : '')
            biliCommentsRender(d.drafts || [], load)
            biliRecordsRender(d.records || [])
            list.querySelectorAll('[data-bact]').forEach(function (b) {
              b.onclick = async function () {
                var act = b.getAttribute('data-bact'), id = b.getAttribute('data-bid')
                // [qqbot-mod] arm-confirm：confirm 可能被 webview 吞掉，改两段式
                if (act === 'approve') return dkArmConfirm(b, '⚠ 确认投稿？', function () { biliAct(act, id, b) })
                if (act === 'delete') return dkArmConfirm(b, '⚠ 确认删除？', function () { biliAct(act, id, b) })
                biliAct(act, id, b)
              }
            })
            async function biliAct(act, id, b) {
              b.disabled = true
              try {
                var r = await apiPost('bili', { action: act, jobId: id })
                var extra = (r && (r.msg || r.error)) ? ('：' + (r.msg || r.error)) : ''
                var p = (r && r.path) ? ('\n\n' + r.path) : ''
                alert((r && r.ok ? '完成' : '失败') + extra + p)
              } catch (e) { alert('失败：' + ((e && e.message) || e)) }
              load()
            }
          } catch (e) { stateEl.textContent = '读取失败：' + ((e && e.message) || e) }
        }
        var _dkJobPoll = null
        function dkPollJobs(n) {
          if (_dkJobPoll) { clearTimeout(_dkJobPoll); _dkJobPoll = null }
          if (n > 150) return
          if (state._biliPollUntil && Date.now() > state._biliPollUntil) return
          _dkJobPoll = setTimeout(async function () {
            var d = null
            try { d = await api('bili') } catch (e) { return }
            if (!d || d.ok === false) return
            var active = (d.jobs || []).some(function (j) {
              return j.status === 'scripting' || j.status === 'rendering' || j.status === 'scripted'
            })
            try { load() } catch (e) {}
            if (active) dkPollJobs(n + 1)
          }, 6000)
        }
        var imgSel = document.querySelector('#dk-bili-img')
        var vsSel = document.querySelector('#dk-bili-vstyle')
        var mdSel = document.querySelector('#dk-bili-mode')
        var vrSel = document.querySelector('#dk-bili-vroute')
        var planEl = document.querySelector('#dk-bili-planstate')
        function applyOpts(o) {
          if (!o) return
          if (imgSel) imgSel.value = o.imageProvider || 'auto'
          if (vsSel) vsSel.value = o.videoStyle || 'auto'
          if (mdSel) mdSel.value = o.mode || 'local-first'
          if (vrSel) vrSel.value = o.videoRoute || 'frames'
          if (planEl && o.resolved) planEl.textContent = '→ 出图:' + (o.resolved.imageProvider || '?') + ' / 视频:' + (o.resolved.videoStyle || '?')
        }
        async function saveOpts() {
          try {
            var r = await apiPost('bili', {
              action: 'options',
              imageProvider: imgSel ? imgSel.value : undefined,
              videoStyle: vsSel ? vsSel.value : undefined,
              mode: mdSel ? mdSel.value : undefined,
              videoRoute: vrSel ? vrSel.value : undefined,
            })
            if (r && r.ok) applyOpts(r.options)
            else alert('保存失败：' + ((r && r.error) || '?'))
          } catch (e) { alert('保存失败：' + ((e && e.message) || e)) }
        }
        ;[imgSel, vsSel, mdSel, vrSel].forEach(function (el) { if (el) el.onchange = saveOpts })
        var rf = document.querySelector('#dk-bili-refresh')
        if (rf) rf.onclick = load
        loadBiliLog()
        loadDrawInfo()

        // [[qqbot-mod] panel-v3] ① 发布日志：把我发出去的动态/投稿记录摊在面板里，能点能复制
        async function loadBiliLog() {
          var box = document.querySelector('#dk-bili-log')
          if (!box) return
          try {
            var r = await api('bili-log', 'limit=12')
            if (!r || !r.ok) { box.innerHTML = '<span style="color:#c00">读发布日志失败：' + esc((r && r.error) || '?') + '</span>'; return }
            var rows = r.rows || []
            if (!rows.length) { box.innerHTML = '<span style="color:#999">还没有发布记录 —— 让她发一条动态试试（工具 action=post）</span>'; return }
            box.innerHTML = '<div style="font-weight:700;color:#333;margin:0 0 2px">📝 发布日志（最近 ' + rows.length + ' 条 · 共 ' + (r.total || rows.length) + '）</div>'
              + rows.map(function (it) {
                var t = new Date(Number(it.at) || Date.now())
                var hh = (t.getMonth() + 1) + '/' + t.getDate() + ' ' + ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2)
                var tagCol = it.src === 'dynamic' ? '#1971c2' : '#5f3dc4'
                var tag = it.src === 'dynamic' ? '动态' : (it.type || 'ops')
                return '<div style="border-bottom:1px dashed #eee;padding:3px 0">'
                  + '<span style="color:#adb5bd">' + hh + '</span> '
                  + '<b style="color:' + tagCol + '">' + esc(tag) + '</b> '
                  + '<span style="color:#495057">' + esc(String(it.text || it.err || '（无正文）').slice(0, 46)) + '</span>'
                  + (it.url ? ' <a href="' + esc(it.url) + '" target="_blank" style="color:#1971c2">打开 ↗</a>' : '')
                  + (it.jobId ? ' <span style="color:#868e96">' + esc(it.jobId) + '</span>' : '')
                  + '</div>'
              }).join('')
          } catch (e) { box.innerHTML = '<span style="color:#c00">读发布日志失败：' + esc((e && e.message) || e) + '</span>' }
        }
        // [[qqbot-mod] panel-v3] ③ 出图/视频方案：模型路径与大小写在面板上，别让人猜
        async function loadDrawInfo() {
          var box = document.querySelector('#dk-bili-scheme')
          if (!box) return
          try {
            var r = await api('draw-info', '')
            if (!r || !r.ok) { box.textContent = '方案信息读取失败：' + ((r && r.error) || '?'); return }
            var d = r.draw || {}
            var v = r.video || {}
        var plat = String(r.platform || v.platform || '').toLowerCase() // [qqbot-mod] 2026-10-28：platform 在外层 r 上，v.platform 一直是 undefined → B站拉取也显示抖音提示
            box.innerHTML = '<span style="color:#1971c2">🖼 本地 SD</span> '
              + esc(d.activeProfile || '?') + ' · ' + esc(d.modelPath ? String(d.modelPath).split('/').slice(-1)[0] : '未配置')
              + ' · ' + (d.modelSizeGB || 0) + 'GB · ' + (d.sdServer && d.sdServer.up ? '服务在线:7861' : '服务未起:7861')
              + '<br><span style="color:#5f3dc4">🎞 视频</span> 逐帧渲染 skill: ' + esc(String(v.skillFrameRender || ''))
              + ' · ffmpeg: ' + esc(String(v.ffmpeg || '').split('/').slice(-1)[0])
              + ' · 产物: ' + esc(String(v.jobsDir || '')) + '（' + (v.jobCount || 0) + ' 个任务）'
          } catch (e) { box.textContent = '方案信息读取失败：' + ((e && e.message) || e) }
        }
        state._loadBiliLog = loadBiliLog
        state._loadDrawInfo = loadDrawInfo
        var rootBtn = document.querySelector('#dk-bili-open-root')
        if (rootBtn) rootBtn.onclick = async function () {
          try {
            // [qqbot-mod] 2026-10-28: 不再猜路径 —— kind:'bili-jobs' 让宿主用 bili-ops.paths() 给真实产物根
            //   （之前写死 dshqqbot/.qqbot/bili-ops/jobs，真产物在 data/bili-ops/jobs）
            var r = await apiPost('open-dir', { kind: 'bili-jobs' })
            var p = (r && r.path) || 'data/bili-ops/jobs'
            var cnt = (r && typeof r.count === 'number') ? r.count : -1
            var cntText = cnt < 0 ? '项数未知' : (cnt === 0 ? '空目录：还没渲染过视频' : cnt + ' 项')
            var okText = (r && r.ok) ? ('已打开（' + ((r && r.via) || 'explorer') + '，' + cntText + '）') : ('没弹出来：' + ((r && r.error) || '未知原因'))
            try { await navigator.clipboard.writeText(p) } catch (e) { }
            alert(okText + '\n\n产物目录（已复制到剪贴板）：\n' + p)
          } catch (e) { alert('打开失败：' + ((e && e.message) || e)) }
        }
        var dynBtn = document.querySelector('#dk-bili-dyn')
        if (dynBtn) dynBtn.onclick = async function () {
          try {
            var r = await apiPost('bili', { action: 'dynamics' })
            var box = document.querySelector('#dk-bili-dynbox')
            if (!box) return
            if (!r || !r.ok) { box.innerHTML = '<div style="color:#c00">读动态失败：' + esc((r && r.error) || '?') + '</div>'; return }
            var items = r.items || []
            box.innerHTML = '<div style="font-weight:700;margin:2px 0">📰 最近动态</div>' + (items.length ? items.map(function (it) {
              return '<div style="border-bottom:1px dashed #eee;padding:4px 0">'
                + '<div style="font-size:11px;color:#888">' + esc(it.author || '') + ' · ' + (it.time ? new Date(it.time * 1000).toLocaleString() : '') + '</div>'
                + '<div style="font-size:12px">' + esc(it.text || it.title || '（无文字）').slice(0, 160) + '</div>'
                + (it.bvid ? '<a href="https://www.bilibili.com/video/' + esc(it.bvid) + '" target="_blank" style="font-size:11px;color:#1971c2">▶ ' + esc(it.bvid) + '</a>' : '')
                + '</div>'
            }).join('') : '<div style="color:#999">没有读到动态</div>')
          } catch (e) { alert('读动态失败：' + ((e && e.message) || e)) }
        }
        var planBtn = document.querySelector('#dk-bili-plan')
        var draftBtn = document.querySelector('#dk-bili-draft')
        var cmd = document.querySelector('#dk-bili-cmd')
        async function make(kind) {
          var topic = (cmd && cmd.value || '').trim()
          if (!topic) { alert('先写一句要求'); return }
          var orientEl = document.querySelector('#dk-bili-orient')
          var panelsEl = document.querySelector('#dk-bili-panels')
          var orientation = (orientEl && orientEl.value) || 'vertical'
          var panels = Number((panelsEl && panelsEl.value) || 0) || 7
          if (panels < 2 || panels > 12) { alert('屏数要在 2~12 之间'); return }
          try {
            var r = await apiPost('bili', { action: 'plan', topic: topic, orientation: orientation, panels: panels,
              dubbing:'voxcpm' })
            if (r && r.ok) {
              state._biliPollUntil = Date.now() + 15 * 60 * 1000
              dkPollJobs(0)
              alert('已开始（' + (orientation === 'vertical' ? '竖屏' : '横屏') + ' · ' + panels + ' 屏）：\n先写分镜脚本，再出图、配音、拼片。\n任务 ' + (r.jobId || '') + '，下面列表会自动刷新。')
            } else {
              alert('失败：' + ((r && r.error) || '?'))
            }
            load()
          } catch (e) { alert('失败：' + ((e && e.message) || e)) }
        }
        if (planBtn) planBtn.onclick = function () { make('video') }
        if (draftBtn) draftBtn.onclick = function () { make('draft') }
        // [qqbot-mod] hf-bridge 2026-10-28：HyperFrames/Remotion 是 DSH 智能体侧的技能（浮窗的本地快线
        //   调不到）—— 把需求+角色设定+质量要求整理成工单复制到剪贴板，主人粘进 DSH 对话即可
        var agentBtn = document.querySelector('#dk-bili-agent')
        if (agentBtn) agentBtn.onclick = async function () {
          var topic = (cmd && cmd.value || '').trim()
          if (!topic) { alert('先在输入框写一句要求，再点这个按钮'); return }
          var panelsEl2 = document.querySelector('#dk-bili-panels')
          var panels = Number((panelsEl2 && panelsEl2.value) || 0) || 7
          // [qqbot-mod] hf-bridge v2 2026-10-28：不再推 HyperFrames（DSH 侧调不通/质量不稳），
          //   改走本项目 bili_ops 工具的整条管线（脚本→分镜出图→固定参考音配音→字幕→拼片，全部修复可用）。
          //   让 DSH 主模型自己写 scriptJson（对象直传）——文案质量由它保证，比本地 7b 模板强得多。
          var brief = [
            '请用 bili_ops 工具生成一支视频（action=plan，走本项目整条管线：脚本→分镜出图→配音→字幕→拼片；不要用其它图文拼接路径）：',
            '',
            '选题：' + topic,
            '',
            '请你先把脚本想好，随 plan 一起传 scriptJson（直接传对象，不要转成字符串）：',
            '{',
            '  "title": "≤20字，有钩子",',
            '  "desc": "≤80字简介",',
            '  "tags": ["标签最多4个"],',
            '  "panels": [  // 屏数不限，按内容需要分屏',
            '    { "narration": "每屏≤26字口播；全片总字数≥280字（约60秒）",',
            '      "imagePrompt": "英文画面描述。只写场景/构图/氛围（如: underwater whale library, glowing jellyfish lamps, moonlight shafts through water），不要写人物外观——人物由管线按立绘自动合成" }',
            '  ]',
            '}',
            '',
            '【文案质量红线（比画面更重要）】：',
            '· 选题里点到的每件事（功能/数据/学习内容/参考文献/心情）都必须在至少一屏里讲具体：带数字、例子、进展；',
            '· 禁止空话凑屏——“昨天学会了，慢一点，说清楚”这种没有信息的句子不许出现；',
            '· 好旁白示范：“昨天把记忆库接回了主线，读到第三千四百条聊天记录，连主人爱听的歌单都记住了”——有数字、有事情、有结果；',
            '· 屏数 2~16 屏都行（管线已放开上限），把内容讲开比屏数好看重要得多；',
            '【黑话禁令（2026-10-30 新增，违者拒稿重写）】：口播/标题/简介里禁止工程词——出图、拼片、立绘、显存、显卡、管线、引擎、召回、向量、数据库、日志、索引、接口、参数、部署、API、GPU、适配层、缓存、工单、队列、帧率、编码、渲染、前端、后端；技术的事要翻译成生活比喻和具体时刻的小故事；',
            '画面硬规则（imagePrompt 必须遵守）：',
            '· 背景统一"深海蓝+月白"柔和色调，有景深层次与地面投影带；',
            '· 禁止空旷渐变底、禁止恐怖谷脸、禁手部特写；大字号短句排版由管线字幕负责，画面里不要塞文字；',
            '· 角色形象基准：设定/小蓝_2D三视图_建模基准.png；透明立绘两套：assets/char/pose/*.png（v1 720×980）与 assets/char-v2/pose-alpha/*.png（v2 已抠透明，动作渲染用这套）。',
            '',
            '规格：orientation=vertical（B站竖屏 1080×1920）。成片目标 ≥60 秒——管线会自动检查：总旁白不足 240 字会拒收重写，所以别拷电报体。',
            '音频：固定采用已确认的视频参考音，不传其他引擎。失败时报告具体镜头并保留任务。',
            '提交后用任务列表跟踪进度；失败了直接对那条任务发起重试。',
          ].join('\n')
          try {
            await navigator.clipboard.writeText(brief)
            agentBtn.textContent = '✓ 已复制，去 DSH 对话粘贴'
            setTimeout(function () { agentBtn.textContent = '🧬 交给 DSH Agent（高清版）' }, 2600)
          } catch (eC) {
            window.prompt('复制下面这段，粘到 DSH 对话框：', brief)
          }
        }
        var pullBtn = document.querySelector('#dk-bili-pull')
        var bvidEl = document.querySelector('#dk-bili-bvid')
        // [qqbot-mod] script-drafts 2026-10-28：文稿草稿箱 —— 灵感随手存、反复改思路、改好一键转视频。
        //   替代没用处的记事本：草稿会一直留着，转成视频任务后自动标注，不会丢。
        var draftsBox = document.querySelector('#dk-bili-drafts')
        async function renderDrafts() {
          if (!draftsBox) return
          var r = await apiPost('bili', { action: 'draft-list', limit: 20 }).catch(function (e) { return { ok: false, error: e.message } })
          var ds = (r && r.drafts) || []
          if (!ds.length) { draftsBox.innerHTML = '<div style="color:#999;font-size:11px">草稿箱还是空的 —— 在上面输入框写点灵感，点「💾 存为草稿」</div>'; return }
          draftsBox.innerHTML = '<div style="font-weight:700;font-size:12px;margin:1px 0 3px">📋 文稿草稿（' + ds.length + ' 条）<span style="font-weight:400;color:#98a2b3;font-size:10.5px;margin-left:6px">✏=填回输入框改思路　🎬=转视频任务　🗑=删</span></div>'
            + ds.map(function (d) {
              var when = d.editedAt ? new Date(d.editedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''
              return '<div style="border-bottom:1px dashed #eef0ff;padding:3px 0">'
                + '<div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap">'
                + '<b style="font-size:11.5px;color:#475467">' + esc(d.title || '未命名') + '</b>'
                + '<span style="color:#98a2b3;font-size:10.5px">' + esc(when) + (d.usedJobId ? ' · 已转任务 ' + esc(d.usedJobId) : '') + '</span>'
                + (d.usedJobId ? '' : '<button class="qqs-btn" data-dsub="' + esc(d.id) + '" style="font-size:10.5px;padding:0 6px">🎬 转视频</button>')
                + '<button class="qqs-btn" data-dedit="' + esc(d.id) + '" style="font-size:10.5px;padding:0 6px">✏ 填入</button>'
                + '<button class="qqs-btn" data-ddel="' + esc(d.id) + '" style="font-size:10.5px;padding:0 6px">🗑</button>'
                + '</div>'
                + '<div style="color:#475467;font-size:11px;white-space:pre-wrap;max-height:56px;overflow:auto">' + esc(String(d.text || '').slice(0, 300)) + '</div>'
                + '<div data-dst="' + esc(d.id) + '" style="font-size:10.5px;color:#667085"></div>'
                + '</div>'
            }).join('')
          draftsBox.querySelectorAll('[data-dsub]').forEach(function (b) {
            b.onclick = async function () {
              var id = b.getAttribute('data-dsub')
              if (!window.confirm('把这条草稿转成视频任务？（进渲染管线，几分钟出片）')) return
              b.disabled = true
              var st = draftsBox.querySelector('[data-dst="' + id + '"]')
              var r2 = await apiPost('bili', { action: 'draft-submit', draftId: id, dubbing:'voxcpm', orientation: (document.querySelector('#dk-bili-orient') || {}).value || 'vertical' }).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (st) st.textContent = r2 && r2.ok ? ('✓ 已转任务 ' + (r2.jobId || '') + '，下面列表会刷新进度') : ('失败：' + ((r2 && r2.error) || '?'))
              if (r2 && r2.ok) { state._biliPollUntil = Date.now() + 15 * 60 * 1000; if (typeof dkPollJobs === 'function') dkPollJobs(0); renderDrafts() }
            }
          })
          draftsBox.querySelectorAll('[data-dedit]').forEach(function (b) {
            b.onclick = async function () {
              var id = b.getAttribute('data-dedit')
              var r2 = await apiPost('bili', { action: 'draft-get', draftId: id }).catch(function (e) { return { ok: false } })
              if (r2 && r2.ok && r2.draft && cmd) { cmd.value = r2.draft.text; cmd.setAttribute('data-editing-draft', id); if (typeof cmd.focus === 'function') cmd.focus() }
            }
          })
          draftsBox.querySelectorAll('[data-ddel]').forEach(function (b) {
            b.onclick = async function () {
              if (!window.confirm('删除这条草稿？')) return
              await apiPost('bili', { action: 'draft-del', draftId: b.getAttribute('data-ddel') })
              renderDrafts()
            }
          })
        }
        var dsaveBtn = document.querySelector('#dk-bili-dsave')
        if (dsaveBtn) dsaveBtn.onclick = async function () {
          var text = (cmd && cmd.value || '').trim()
          if (!text) { alert('先在输入框写点灵感，再存草稿'); return }
          var editing = cmd.getAttribute('data-editing-draft')
          var firstLine = text.split(/\n|。/)[0] || ''
          var r = await apiPost('bili', { action: 'draft-save', draftId: editing || '', title: firstLine.slice(0, 30), text: text }).catch(function (e) { return { ok: false, error: e.message } })
          if (r && r.ok) {
            cmd.value = ''; cmd.removeAttribute('data-editing-draft')
            dsaveBtn.textContent = '✓ 已存'; setTimeout(function () { dsaveBtn.textContent = '💾 存为草稿' }, 2000)
            renderDrafts()
          } else { alert('存草稿失败：' + ((r && r.error) || '?')) }
        }
        var dboxBtn = document.querySelector('#dk-bili-dbox')
        if (dboxBtn) dboxBtn.onclick = function () {
          if (!draftsBox) return
          var show = draftsBox.style.display === 'none'
          draftsBox.style.display = show ? 'block' : 'none'
          if (show) renderDrafts()
        }
        if (pullBtn) pullBtn.onclick = async function () {
          var bvid = (bvidEl && bvidEl.value || '').trim()
          if (!bvid) { alert('先填 BV 号'); return }
          pullBtn.disabled = true
          try {
            var r = await apiPost('bili', { action: 'comment-from-video', bvid: bvid }, 300000)
            if (r && r.ok) {
              state._biliCrows = { bvid: bvid, rows: r.commentRows || [], myThreads: r.myThreads || null }
              renderBiliCrows()
              var mt = r.myThreads && r.myThreads.count
              alert('已起草 ' + ((r.drafts || []).length) + ' 条评论' + (r.video ? '（' + r.video + '）' : '') + (mt != null ? '；你在这个视频下有 ' + mt + ' 栋相关楼（含收到的回复），见下方「我的评论树」' : ''))
            } else {
              alert('失败：' + ((r && r.error) || '?'))
            }
            load()
          } catch (e) { alert('失败：' + ((e && e.message) || e)) }
          pullBtn.disabled = false
        }
        // [qqbot-mod] reply-thread：评论列表 + 单条「回复这条」（进待审管线，同意后真发为楼中楼）
        function renderBiliCrows() {
          var box = document.querySelector('#dk-bili-crows')
          var data = state._biliCrows
          if (!box) return
          var mt = data && data.myThreads
          if ((!data || !(data.rows || []).length) && !(mt && mt.ok)) { box.innerHTML = ''; return }
          // [qqbot-mod] my-threads 2026-10-29：我的评论树 —— 主人在别人视频下发过的评论 +
          //   收到的全部楼中楼回复（以前这条链路完全没有，别人的回复根本看不到）
          var h = ''
          if (mt && mt.ok && (mt.threads || []).length) {
            h += '<div style="font-weight:700;font-size:12px;margin:4px 0 2px">🌳 我的评论树（我发的评论 + 它收到的回复）</div>'
            mt.threads.forEach(function (t) {
              h += '<div style="border:1px solid #eef0f4;border-radius:6px;padding:4px 6px;margin:3px 0">'
                + (t.isMine ? '<span style="color:#1d4ed8;font-size:10.5px">[我的评论]</span> ' : '')
                + '<b style="color:#475467">' + esc(t.user || '') + '</b>'
                + '<span style="color:#98a2b3;font-size:11px">　👍 ' + (t.likes || 0) + '</span>'
                + '<div style="color:#344054;white-space:pre-wrap">' + esc(t.text) + '</div>'
                + (t.replies || []).map(function (s) {
                  return '<div style="margin-left:14px;border-left:2px solid #dbe2ea;padding-left:6px;margin-top:2px">'
                    + (s.isMine ? '<span style="color:#1d4ed8;font-size:10.5px">[我]</span> ' : '')
                    + '<b style="font-size:11.5px;color:#475467">' + esc(s.user || '') + '</b>'
                    + '<span style="color:#98a2b3;font-size:10.5px"> ' + (s.at ? new Date(s.at * 1000).toLocaleDateString() : '') + '</span>'
                    + '<div style="color:#344054;font-size:12px;white-space:pre-wrap">' + esc(s.text) + '</div></div>'
                }).join('')
                + (!(t.replies || []).length ? '<div style="color:#98a2b3;font-size:11px">　（还没有回复）</div>' : '')
                + '</div>'
            })
          } else if (mt && mt.ok && !(mt.threads || []).length) {
            h += '<div style="color:#98a2b3;font-size:11.5px;margin:3px 0">这个视频下没找到我发过的评论（确认 BV 号没贴错；手动发的评论 B 站可能有几分钟延迟）</div>'
          } else if (mt && !mt.ok) {
            h += '<div style="color:#c2410c;font-size:11.5px;margin:3px 0">我的评论树拉取失败：' + esc(mt.error || '?') + '</div>'
          }
          if (data && (data.rows || []).length) {
            h += '<div style="font-weight:700;font-size:12px;margin:4px 0 2px">💬 评论详情（可对单条写回复，进待审后发送为楼中楼）</div>'
              + data.rows.slice(0, 12).map(function (c, i) {
              return '<div style="border-bottom:1px dashed #eee;padding:3px 0">'
                + '<b style="color:#475467">' + esc(c.user || '（匿名）') + '</b>'
                + '<span style="color:#98a2b3;font-size:11px">　👍 ' + (c.likes || 0) + '</span>'
                + '<div style="color:#344054;white-space:pre-wrap">' + esc(c.text) + '</div>'
                + '<div style="display:flex;gap:4px;margin:3px 0;align-items:center">'
                + '<input data-breply="' + i + '" placeholder="写你的回复…" style="flex:1;min-width:170px;font-size:11.5px;padding:3px 5px;border:1px solid #d0d5dd;border-radius:5px">'
                + '<button class="qqs-btn" data-btofb="' + i + '">➕ 进待审</button>'
                + '</div></div>'
            }).join('')
          }
          box.innerHTML = h
          box.querySelectorAll('[data-btofb]').forEach(function (b) {
            b.onclick = async function () {
              var i = Number(b.getAttribute('data-btofb'))
              var c = (state._biliCrows && state._biliCrows.rows || [])[i]
              var inp = box.querySelector('[data-breply="' + i + '"]')
              var text = inp && inp.value.trim()
              if (!c || !c.rpid) { alert('这条评论没有 rpid，回不了'); return }
              if (!text) { inp && (inp.placeholder = '先写一句再进待审'); return }
              b.disabled = true
              var rr = await apiPost('bili', { action: 'comment-reply-draft', bvid: state._biliCrows.bvid, rpid: c.rpid, comment: c.text, user: c.user, text: text }).catch(function (e) { return { ok: false, error: e.message } })
              b.disabled = false
              if (rr && rr.ok) { inp.value = ''; alert('已进待审评论，去下面的待审区点「同意发送」即可真发为楼中楼回复') } else { alert('失败：' + ((rr && rr.error) || '?')) }
            }
          })
        }
        // [qqbot-mod] bili-msgs：私信收件箱（会话列表 → 线程 → 发送）
        var msgsBox = document.querySelector('#dk-bili-msgs')
        if (msgsBox) {
          msgsBox.innerHTML = '<div style="display:flex;gap:6px;align-items:center"><b style="font-size:12px">📨 私信</b>'
            + '<button class="qqs-btn" id="dk-bili-msgs-pull">拉会话</button>'
            + '<span style="font-size:11px;color:#999">能看到谁发来消息，能直接回复（文本）</span></div><div id="dk-bili-msgs-body" style="margin-top:4px"></div>'
          var mp = msgsBox.querySelector('#dk-bili-msgs-pull')
          var mbody = msgsBox.querySelector('#dk-bili-msgs-body')
          if (mp) mp.onclick = async function () {
            mp.disabled = true; mbody.innerHTML = '<span style="color:#888">在拉会话…</span>'
            var r = await apiPost('bili', { action: 'msgs' }).catch(function (e) { return { ok: false, error: e.message } })
            mp.disabled = false
            if (!r || !r.ok) { mbody.innerHTML = '<span style="color:#b54708">' + esc((r && r.error) || '读会话失败') + (r && r.needLogin ? '（先用上面的扫码重新登录）' : '') + '</span>'; return }
            var ss = r.sessions || []
            mbody.innerHTML = ss.length
              ? ss.map(function (s) {
                  return '<div style="display:flex;gap:6px;align-items:center;padding:4px 0;border-bottom:1px dashed #eee;flex-wrap:wrap">'
                    + '<b style="font-size:12px;color:#475467;min-width:90px">' + esc(s.name) + '</b>'
                    + (Number(s.unread) > 0 ? '<span style="background:#e03131;color:#fff;font-size:10px;border-radius:8px;padding:0 6px">' + s.unread + ' 未读</span>' : '')
                    + '<span style="flex:1;font-size:11.5px;color:#667085;min-width:140px">' + esc(String(s.lastText || '').slice(0, 60)) + '</span>'
                    + '<button class="qqs-btn" data-bmsgopen="' + esc(String(s.talkerId)) + '" data-bmsgname="' + esc(s.name) + '">打开</button>'
                    + '</div>'
                }).join('')
              : '<span style="color:#98a2b3">没有会话（或登录已失效）</span>'
            mbody.querySelectorAll('[data-bmsgopen]').forEach(function (b) {
              b.onclick = async function () {
                var tid = b.getAttribute('data-bmsgopen'), nm = b.getAttribute('data-bmsgname')
                mbody.innerHTML = '<span style="color:#888">在拉 ' + esc(nm) + ' 的消息…</span>'
                var rd = await apiPost('bili', { action: 'msgs-read', talkerId: tid }).catch(function (e) { return { ok: false, error: e.message } })
                if (!rd || !rd.ok) { mbody.innerHTML = '<span style="color:#b54708">' + esc((rd && rd.error) || '读消息失败') + '</span>'; return }
                var thread = (rd.messages || []).map(function (m) {
                  return '<div style="text-align:' + (m.fromMe ? 'right' : 'left') + ';margin:3px 0">'
                    + '<span style="display:inline-block;max-width:82%;font-size:12px;padding:4px 8px;border-radius:8px;white-space:pre-wrap;'
                    + (m.fromMe ? 'background:#d0ebff;color:#1864ab' : 'background:#f1f3f5;color:#343a40') + '">' + esc(m.text || '') + '</span></div>'
                }).join('')
                mbody.innerHTML = '<div style="display:flex;gap:6px;align-items:center;margin:2px 0"><b style="font-size:12px">💬 ' + esc(nm) + '</b>'
                  + '<button class="qqs-btn" id="dk-bili-msgs-back">← 返回会话列表</button></div>'
                  + '<div style="max-height:200px;overflow:auto;background:#fafafa;border:1px solid #eee;border-radius:6px;padding:6px">' + (thread || '<span style="color:#98a2b3">（暂无消息）</span>') + '</div>'
                  + '<div style="display:flex;gap:4px;margin-top:4px">'
                  + '<input id="dk-bili-msg-txt" class="qqs-txt" placeholder="回复 ' + esc(nm) + '…" style="flex:1;font-size:12px">'
                  + '<button class="qqs-btn" id="dk-bili-msg-send">发送</button></div>'
                var back = mbody.querySelector('#dk-bili-msgs-back')
                if (back) back.onclick = function () { mp.onclick() }
                var snd = mbody.querySelector('#dk-bili-msg-send')
                var inp2 = mbody.querySelector('#dk-bili-msg-txt')
                if (snd) snd.onclick = async function () {
                  var t = inp2 && inp2.value.trim()
                  if (!t) return
                  snd.disabled = true
                  var rs = await apiPost('bili', { action: 'msg-send', talkerId: tid, text: t }).catch(function (e) { return { ok: false, error: e.message } })
                  snd.disabled = false
                  if (rs && rs.ok) { inp2.value = ''; b.onclick() } else { alert('发送失败：' + ((rs && rs.error) || '?') + (rs && rs.needLogin ? '（先重新扫码登录）' : '')) }
                }
              }
            })
          }
        }
        if (timerEl) timerEl.onchange = function () {
          if (tick) { clearInterval(tick); tick = null }
          var sec = Number(timerEl.value) || 0
          if (sec > 0) tick = setInterval(load, sec * 1000)
        }
        load()
      }
  function applyModelDir(dir) {
        var hint = panel ? panel.querySelector('#dk-lm-hint') : null
        if (!dir) return
        if (hint) hint.textContent = '切换中…'
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          var cur = (d && d.value) || {}
          var lm = Object.assign({}, cur.localModel || {})
          lm.modelDir = String(dir)
          var patch = Object.assign({}, cur, { localModel: lm })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: d && d.revision }),
          }).then(function (r2) { return r2.json() })
        }).then(function (res) {
          if (res && !res.error) {
            var lm2 = Object.assign({}, state.lmCfg || {})
            lm2.modelDir = String(dir)
            state.lmCfg = lm2
            if (hint) hint.textContent = '已切到 ' + dir + ' ✓ 正在重载'
            paintBody()
            setTimeout(function () { loadLocalModel() }, 1500)
          } else if (hint) hint.textContent = '切换失败: ' + ((res && res.error) || '未知响应')
        }).catch(function (e) { if (hint) hint.textContent = '切换异常: ' + e.message })
      }
      function saveLocalModel() {
        var hint = panel ? panel.querySelector('#dk-lm-hint') : null
        var onEl = panel ? panel.querySelector('#dk-lm-on') : null
        var dirEl = panel ? panel.querySelector('#dk-lm-dir') : null
        var gateEl = panel ? panel.querySelector('input[name="dk-lm-gate"]:checked') : null
        var minEl = panel ? panel.querySelector('#dk-lm-min') : null
        var ovKey = curOvKey()
        // ⚠️ 2026-09-13 会话级(主人要求): 评分模式/门槛/启用 存进 **当前会话** 的覆盖项;
        //    模型目录是账号级(模型只有一份), 仍写账号默认。
        var _ovMissing = !ovKey
        var ovNext = {
          enabled: onEl ? !!onEl.checked : true,
          valueGate: gateEl ? gateEl.value : 'log',
          valueMinScore: minEl ? (parseFloat(minEl.value) || 0.5) : 0.5,
        }
        var apNext = null   // 附件唤醒新值(账号级): 保存成功后立刻写回本地缓存, 不等接口回读
        if (hint) hint.textContent = '保存中…'
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          var cur = (d && d.value) || {}
          var lm = Object.assign({}, cur.localModel || {})
          if (dirEl) lm.modelDir = String(dirEl.value || '').trim()      // 账号级
          {
            var fbEl = panel ? panel.querySelector('#dk-lm-fb') : null
            if (fbEl) lm.lexicalFallback = !!fbEl.checked                  // 账号级(程序兜底开关)
          }
          // 附件唤醒开关（账号级，2026-09-15）：勾了 = 该类附件无视分数直接唤醒
          {
            var apEls = panel ? panel.querySelectorAll('.dk-lm-ap') : []
            if (apEls.length) {
              lm.attachmentPassthrough = {}
              apEls.forEach(function (el) { lm.attachmentPassthrough[el.getAttribute('data-kind')] = !!el.checked })
              apNext = lm.attachmentPassthrough
            }
          }
          lm.overrides = Object.assign({}, (lm.overrides || {}))
          if (!_ovMissing) lm.overrides[ovKey] = ovNext                   // 会话级(未命中会话则不写)
          var patch = Object.assign({}, cur, { localModel: lm })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: d && d.revision }),
          }).then(function (r2) { return r2.json() })
        }).then(function (res) {
          if (res && !res.error) {
            if (hint) hint.textContent = _ovMissing
              ? '已保存 ✓(账号级·全局生效; 本会话未绑定 QQ, 评分项未改)'
              : '已保存 ✓(仅对本会话生效, live)'
            // 立刻把新值写进本地缓存并渲染(不等接口回读)
            var lm2 = Object.assign({}, state.lmCfg || {})
            lm2.overrides = Object.assign({}, (lm2.overrides || {}))
            if (!_ovMissing) lm2.overrides[ovKey] = ovNext
            if (dirEl) lm2.modelDir = String(dirEl.value || '').trim()
            if (apNext) lm2.attachmentPassthrough = apNext   // 附件唤醒(账号级): 保存后立刻回填, 否则重绘又跳回默认勾选
            state.lmCfg = lm2
            paintBody()
            setTimeout(function () { loadLocalModel() }, 2000)
          } else if (hint) hint.textContent = '保存失败: ' + ((res && res.error) || '未知响应')
        }).catch(function (e) { if (hint) hint.textContent = '保存异常: ' + e.message })
      }
      function bindLocalModel() {
        if (state.tab !== 'session' || !panel) return
        var hint = function (t) { var el = panel.querySelector('#dk-lm-hint'); if (el) el.textContent = t }
        var onEl = panel.querySelector('#dk-lm-on')
        if (onEl) onEl.onchange = function () { saveLocalModel() }
        // 评分模式 + 门槛: 改动即自动保存
        // ⚠️ 2026-09-13 修(主人反馈"低分不唤醒怎么保存不了"): 原来只有"启用"开关绑了 onchange,
        //    点三个评分模式单选按钮不会保存 → 看着像"选不了"; 现在 radio 与门槛都自动保存。
        panel.querySelectorAll('input[name="dk-lm-gate"]').forEach(function (r) {
          r.onchange = function () { saveLocalModel() }
        })
        var minInput = panel.querySelector('#dk-lm-min')
        if (minInput) minInput.onchange = function () { saveLocalModel() }
        // ↩ 恢复继承: 删掉本会话的覆盖项(2026-09-13 会话级)
        var resetBtn = panel.querySelector('#dk-lm-reset')
        if (resetBtn) resetBtn.onclick = function () {
          var h = panel.querySelector('#dk-lm-hint')
          var ovKey = curOvKey()
          if (!ovKey) return
          if (h) h.textContent = '恢复继承中…'
          fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
            var cur = (d && d.value) || {}
            var lm = Object.assign({}, cur.localModel || {})
            var ovs = Object.assign({}, (lm.overrides || {}))
            delete ovs[ovKey]
            lm.overrides = ovs
            var patch = Object.assign({}, cur, { localModel: lm })
            return fetch(UPDATE, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: d && d.revision }),
            }).then(function (r2) { return r2.json() })
          }).then(function (res) {
            if (res && !res.error) {
              if (h) h.textContent = '已恢复继承账号默认 ✓'
              if (state.lmCfg && state.lmCfg.overrides) {
                var o2 = Object.assign({}, state.lmCfg.overrides)
                delete o2[ovKey]
                state.lmCfg = Object.assign({}, state.lmCfg, { overrides: o2 })
              }
              paintBody()
              setTimeout(function () { loadLocalModel() }, 2000)
            } else if (h) h.textContent = '恢复失败: ' + ((res && res.error) || '未知')
          }).catch(function (e) { if (h) h.textContent = '异常: ' + e.message })
        }
        var saveBtn = panel.querySelector('#dk-lm-save')
        if (saveBtn) saveBtn.onclick = function () { saveLocalModel() }
        // ★ 本机新增(2026-10-23)：下拉直接生效 —— 之前只有 markup 没有监听，选了等于没选。
        var presetSel = panel.querySelector('#dk-lm-preset')
        if (presetSel) presetSel.onchange = function () {
          var pv = String(presetSel.value || '')
          if (pv === '__custom') { var de = panel.querySelector('#dk-lm-dir'); if (de) { de.focus(); de.select() } return }
          if (pv) applyModelDir(pv)
        }
        // 模型下拉 ↔ 目录输入框联动: 选中即写进输入框(复用原有保存逻辑), 选「自定义」则聚焦手填
        // 一键切换模型: 点按钮 → 写配置 → 重绘 → 重新加载(不用再点保存)
        panel.querySelectorAll('.dk-lm-pick').forEach(function (b) {
          b.onclick = function () { applyModelDir(b.getAttribute('data-dir')) }
        })
        bindExtCard()   // ★ 本机新增(2026-10-23): 本地代答 / 语音 面板卡片 —— U4 读配置 / 保存 / 显示服务状态
      bindToolErrCard()
      bindBiliCard()   // ★ 2026-10-24: B 站管理卡片
        var chkBtn = panel.querySelector('#dk-lm-check')
        if (chkBtn) chkBtn.onclick = function () { state.localModel = null; paintBody(); loadLocalModel() }
        var vsBtn = panel.querySelector('#dk-vs-reload')
        if (vsBtn) vsBtn.onclick = function () { refreshScoreList() }
        // ✍️ 样例库编辑区
        var vsToggle = panel.querySelector('#dk-vs-edit-toggle')
        if (vsToggle) vsToggle.onclick = function () {
          var box = panel.querySelector('#dk-vs-editor')
          if (!box) return
          state.vsOpen = !state.vsOpen            // 存进 state: 重绘后不缩回
          box.style.display = state.vsOpen ? 'block' : 'none'
          vsToggle.textContent = state.vsOpen ? '收起' : '展开编辑'
          if (state.vsOpen) loadValueSamplesEditor()
        }
        // 📊 最近评分 折叠（2026-09-14 主人要求：这两块默认收起，别占地方）
        var vsViewToggle = panel.querySelector('#dk-vs-view-toggle')
        if (vsViewToggle) vsViewToggle.onclick = function () {
          state.vsViewOpen = !state.vsViewOpen
          var b = panel.querySelector('#dk-vs-box')
          if (b) b.style.display = state.vsViewOpen ? 'block' : 'none'
          vsViewToggle.textContent = state.vsViewOpen ? '收起' : '展开'
        }
        // 🧠 熟识度 / 💗 好感度 折叠
        var famGo = panel.querySelector('#dk-fam-go')
        if (famGo) famGo.onclick = function (e) { e.preventDefault(); state.tab = 'memory'; paintBody() } // ── 熟识度统一入口（补丁 unify-fam-ui）
        var affToggle = panel.querySelector('#dk-aff-toggle')
        if (affToggle) affToggle.onclick = function () {
          state.affOpen = !state.affOpen
          var b = panel.querySelector('#dk-aff-box')
          if (b) b.style.display = state.affOpen ? 'block' : 'none'
          affToggle.textContent = state.affOpen ? '收起' : '展开'
        }
        // 📊 导出 Excel（2026-09-14 主人要"一键导出分享"）—— 直接走 GET，让浏览器下载
        var affExport = panel.querySelector('#dk-aff-export')
        if (affExport) affExport.onclick = function () {
          var url = '/api/qqbot-settings/export.xlsx' + (state.ns ? '?' + outNsQ() : '')
          var a = document.createElement('a')
          a.href = url
          a.download = ''
          document.body.appendChild(a)
          a.click()
          document.body.removeChild(a)
          affExport.textContent = '📊 已导出'
          setTimeout(function () { affExport.textContent = '📊 导出 Excel' }, 2500)
        }
        var vsSaveBtn = panel.querySelector('#dk-vs-save')
        if (vsSaveBtn) vsSaveBtn.onclick = function () { saveValueSamplesEditor() }
        // 🤖 让ai写(2026-09-13 主人要的): 模拟一条用户消息唤醒她 → 她自己读聊天记录写样例
        // 目标 = 面板「当前会话」命中的群/私聊(与群管理页一致); 未命中 QQ 会话则明确提示
        var aiWriteBtn = panel.querySelector('#dk-vs-aiwrite')
        if (aiWriteBtn) aiWriteBtn.onclick = function () {
          var h = panel.querySelector('#dk-vs-hint')
          var hit = state.detectedHit
          if (!hit || !hit.peerId) {
            if (h) h.textContent = '✗ 当前会话不是 QQ 会话(顶栏「当前会话」未命中群/私聊) —— 请先切到与 bot 的群/私聊会话'
            return
          }
          if (h) h.textContent = '发给 AI 中…(' + (hit.scope === 'group' ? '群' : '私聊') + '「' + (hit.name || '') + '」)'
          fetch('/api/qqbot-settings/value-samples/let-ai-write', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: hit.ns || state.ns, scope: hit.scope, peerId: hit.peerId }),
          }).then(function (r) { return r.json() }).then(function (d) {
            if (h) h.textContent = d && d.ok ? ('✓ ' + d.msg) : ('失败: ' + ((d && d.error) || (d && d.msg) || '未知'))
          }).catch(function (e) { if (h) h.textContent = '异常: ' + e.message })
        }
        // ⚙ 单会话设置: 次级标签切换(🧠 智能回复 / 📄 空白样板)
        panel.querySelectorAll('[data-sttab]').forEach(function (sb) {
          sb.onclick = function () {
            var v = sb.getAttribute('data-sttab')
            state.stTab = v
            paintBody()
            if (v === 'lm') loadLocalModel()
            if (v === 'cl') loadCtxless()
          }
        })
        var dlBtn = panel.querySelector('#dk-lm-dl')
        if (dlBtn) dlBtn.onclick = function () {
          dlBtn.disabled = true
          hint('下载中…(约 23MB, 1~2 分钟, 面板别关)')
          fetch('/api/qqbot-settings/local-model/download', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns }),
          }).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.ok) { hint('下载完成 ✓'); state.localModel = null; paintBody(); loadLocalModel() }
            else { hint('下载失败: ' + ((d && d.error) || JSON.stringify(d))); dlBtn.disabled = false }
          }).catch(function (e) { hint('下载异常: ' + e.message); dlBtn.disabled = false })
        }
      }
      // ⚙️ 出站方式: 读当前账号(ns)配置
      function loadOutMode() {
        // 2026-11-29：「出站方式」随联系方式一起并进了「群组与联络」页
        if (state.tab !== 'roster' && state.tab !== 'out') return
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          if (d && d.value) { state.outMode = (d.value.outboundMode === 'detail' || d.value.outboundMode === 'passive' || d.value.outboundMode === 'silent' || d.value.outboundMode === 'nothink' ? d.value.outboundMode : 'adaptive'); state.outRev = d.revision; paintBody() }
        }).catch(function () {})
      }
      // ⚙️ 出站方式: 保存(全量 patch 只带 outboundMode; settings.update 部分合并)
      function saveOutMode(m, attempt) {
        var hint = panel ? panel.querySelector('#dk-out-hint') : null
        var trySave = function (curVal, curRev) {
          if (hint) hint.textContent = '保存中…'
          // 合并当前全量 value + 新 outboundMode(settings update 是全量语义, 不能只发单字段)
          var patch = Object.assign({}, curVal || {}, { outboundMode: m })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: curRev }),
          }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
            if (d && d.value) { state.outMode = (d.value.outboundMode === 'detail' || d.value.outboundMode === 'passive' || d.value.outboundMode === 'silent' || d.value.outboundMode === 'nothink' ? d.value.outboundMode : 'adaptive'); state.outRev = d.revision; var h2 = panel ? panel.querySelector('#dk-out-hint') : null; if (h2) h2.textContent = '已保存 ✓ live 热更新已生效(不用重启)' }
            else {
              var conflicted = !!(d && d.error && String(d.error).indexOf('changed since it was read') >= 0)
              if (conflicted && !attempt) { refreshOutModeAndRetry(m) }
              else { var h3 = panel ? panel.querySelector('#dk-out-hint') : null; if (h3) h3.textContent = '保存失败: ' + ((d && d.error) || '未知错误') }
            }
          }).catch(function () { var h4 = panel ? panel.querySelector('#dk-out-hint') : null; if (h4) h4.textContent = '保存异常' })
        }
        var refreshOutModeAndRetry = function (mm) {
          fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (dd) {
            if (dd && dd.value) { trySave(dd.value, dd.revision) }
            else { var h5 = panel ? panel.querySelector('#dk-out-hint') : null; if (h5) h5.textContent = '保存失败: 无法重新读取最新设置'; }
          }).catch(function () { var h6 = panel ? panel.querySelector('#dk-out-hint') : null; if (h6) h6.textContent = '保存失败: 读取异常' })
        }
        // 首次: 先读最新 revision 再保存(避免 stale revision)
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d0) {
          if (d0 && d0.value) { trySave(d0.value, d0.revision) }
          else { var h7 = panel ? panel.querySelector('#dk-out-hint') : null; if (h7) h7.textContent = '保存失败: 无法读取当前设置' }
        }).catch(function () { var h8 = panel ? panel.querySelector('#dk-out-hint') : null; if (h8) h8.textContent = '保存失败: 读取异常' })
      }
      function refreshAll() {
        loadGroups(); loadC2cs()
      }
      // v39：版本请求带序号 + 面板生命周期；旧响应/关闭后响应不得回写。
      var VERSION_POLL_MS = 30000
      state._versionSeq = state._versionSeq || 0
      function loadVersion() {
        state._versionSeq = (state._versionSeq || 0) + 1
        var seq = state._versionSeq
        var gen = state._panelGen || 0
        // 服务端已 no-store；api() 对 version 也带 cache:'no-store'，避免陈旧缓存
        return Promise.resolve(api('version')).then(function (d) {
          if (seq !== state._versionSeq) return d
          if (gen !== (state._panelGen || 0)) return d
          if (!d || typeof d !== 'object' || d.ok === false || !(d.version || d.running || d.installed)) {
            state.versionError = (d && d.error) ? String(d.error) : '版本接口无返回'
            state.versionStale = true
            state.versionFailedAt = Date.now()
            if (open) paintHead()
            return d
          }
          state.pluginVersion = String(d.version || d.installed || d.running || '')
          state.installedVersion = d.installed ? String(d.installed) : ''
          state.runningVersion = d.running ? String(d.running) : ''
          state.installUnknown = d.installedUnknown === true || d.installExists === false
          state.needRestart = !!d.needRestart
          state.versionInSync = d.inSync !== false
          state.versionSummary = d.summary ? String(d.summary) : ''
          state.versionBanner = d.banner ? String(d.banner) : ''
          state.versionContentChanged = !!d.contentChanged
          state.versionBuildUnknown = !!d.buildUnknown
          state.versionDegraded = !!d.degraded
          state.versionUncertain = Array.isArray(d.uncertain) ? d.uncertain.map(String) : []
          state.versionEvidence = d.evidence && typeof d.evidence === 'object' ? d.evidence : null
          state.versionBuildId = d.buildId ? String(d.buildId) : ''
          state.versionRunningBuildId = d.runningBuildId ? String(d.runningBuildId) : ''
          state.versionInstalledBuildId = d.installedBuildId ? String(d.installedBuildId) : ''
          state.versionGeneration = Number(d.generation) || 0
          state.versionLoadedAt = d.loadedAt ? String(d.loadedAt) : ''
          state.versionAt = Date.now()
          state.versionStale = false
          state.versionError = ''
          if (d.remote && d.remote.latest) state.remoteVersion = String(d.remote.latest)
          if (d.remote && typeof d.remote.ok === 'boolean') state.remoteVersionOk = !!d.remote.ok
          if (d.components && typeof d.components === 'object') state.versionComponents = d.components
          if (open) paintHead()
          return d
        }).catch(function (e) {
          if (seq !== state._versionSeq) return null
          state.versionError = String((e && e.message) || e || '版本读取失败')
          state.versionStale = true
          state.versionFailedAt = Date.now()
          if (open) paintHead()
          return null
        })
      }
      function loadGroups() {
        state.groups = []
        var gen = (state._viewGen || 0) + '|' + (state.ns || '')   // P0-B：记下发起时的代次+账号
        var q = state.ns ? 'ns=' + encodeURIComponent(state.ns) : ''
        api('group/accounts', q).then(function (d) {
          if (gen !== ((state._viewGen || 0) + '|' + (state.ns || ''))) return   // 已经切过账号了，这份数据属于旧账号，丢弃
          state.groups = (d && Array.isArray(d.groups) ? d.groups : []).map(function (g) { return { gid: g.gid, name: g.name || '', from: g.from || '', lastAt: (g && g.lastAt) || 0 } })
          // 期望目标(wantPeer)命中则选中它, 否则回落第一个
          var wantGid = (state.wantPeer && state.wantPeer.scope === 'group') ? state.wantPeer.peerId : ''
          if (state.groups.some(function (g) { return g.gid === state.gid })) { /* 保持现选 */ }
          else if (wantGid && state.groups.some(function (g) { return g.gid === wantGid })) state.gid = wantGid
          else if (state.groups.length) state.gid = state.groups[0].gid
          else state.gid = ''
          paintBody()
        })
      }
      function loadC2cs() {
        var dd = curDataDir()
        state.c2cs = []
        if (!dd) { paintBody(); return }
        var gen = (state._viewGen || 0) + '|' + (state.ns || '')   // P0-B
        // 目标候选 = 真·私聊台账(known-chats scope=c2c, 即"与该机器人私聊过/开过会话"的人)。
        // ⚠️ 不能混入 group-members(群成员≠私聊对象: 群 member_openid 与 c2c openid 不同域,
        //    且 dsh 里一个 QQ 会话只绑定一个对象, 仅群里见过的人没有可私聊会话 → 发不出去)。
        var qNs = state.ns ? ('?ns=' + encodeURIComponent(state.ns)) : ''
        var qDD = dd ? ('?dataDir=' + encodeURIComponent(dd)) : ''
        // 2026-12-23 P0-B：known-chats 以前只传 dataDir、不传 ns —— 多账号共用同一个 dataDir 时，
        //   它会把所有账号的私聊对象都吐回来，于是 B 的私聊列表里混着 A 的人。
        //   现在两个参数一起带：dataDir 定位目录，ns 限定到具体账号。
        var qChats = []
        if (dd) qChats.push('dataDir=' + encodeURIComponent(dd))
        if (state.ns) qChats.push('ns=' + encodeURIComponent(state.ns))
        Promise.all([
          api('known-chats', qChats.join('&')),
          api('group/members_local', qNs.replace('?', '')),
        ]).then(function (rs) {
          if (gen !== ((state._viewGen || 0) + '|' + (state.ns || ''))) return   // 切号了，丢弃
          var known = ((rs[0] && rs[0].chats) || [])
          // 群成员表仅用于给同 id 的私聊对象补昵称(不同域通常不命中, 无副作用)
          var nameByMid = {}
          ;((rs[1] && rs[1].members) || []).forEach(function (m) {
            if (m.mid && m.name) {
              var old = nameByMid[m.mid]
              if (!old || m.lastSeen > old.ts) nameByMid[m.mid] = { name: m.name, ts: m.lastSeen || 0 }
            }
          })
          var c2c = []
          var seen = {}
          known.forEach(function (c) {
            if (c.scope !== 'c2c' || !c.id || seen[c.id]) return
            seen[c.id] = 1
            var nm = c.name || (nameByMid[c.id] && nameByMid[c.id].name) || ''
            c2c.push({ id: c.id, name: nm, lastSeen: c.lastSeen || 0, count: c.count || 0 })
          })
          c2c.sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0) })
          state.c2cs = c2c
          // 期望目标(wantPeer)是私聊 → 自动选中该对象
          if (state.wantPeer && state.wantPeer.scope === 'c2c') {
            var hit = null
            state.c2cs.forEach(function (c) { if (c.id === state.wantPeer.peerId) hit = c })
            if (hit) { state.sendTo = hit.id; state.sendName = hit.name || '' }
            else if (state.wantPeer.peerId) { state.sendTo = state.wantPeer.peerId; state.sendName = state.wantPeer.peerId }
          } else if (!state.sendTo && state.c2cs.length && state.sendScope === 'c2c') {
            state.sendTo = state.c2cs[0].id; state.sendName = state.c2cs[0].name || ''
          }
          paintBody()
        })
      }
      function fmtDeadline(ts) {
        var left = Math.max(0, Math.ceil((ts - Date.now()) / 1000))
        return left > 60 ? Math.ceil(left / 60) + ' 分钟' : left + ' 秒'
      }
      function groupSelName() {
        var g = null; state.groups.forEach(function (x) { if (x.gid === state.gid) g = x })
        if (g) return g.name || state.gid.slice(0, 10)
        // 2026-10-01: gid 有值但没在台账里(群未登记/刚切实例还没拉到列表)时, 别硬显示"(未选群)"
        //   —— 那会让人以为没选中目标; 退化成 gid 前段更好定位
        return state.gid ? state.gid.slice(0, 10) : '(未选群)'
      }
      function c2cSelName() {
        if (state.sendName) return state.sendName
        var c = null; state.c2cs.forEach(function (x) { if (x.id === state.sendTo) c = x })
        return c ? (c.name || c.id.slice(0, 10)) : '(未选)'
      }
      // ── 📇 群组管理 M1: 会话台账勾选(群 = 群会话; 个人 = 真私聊过的人(c2c 会话), 复用 state.groups+state.c2cs) ──
      function rosterRows() {
        var rows = []
        state.groups.forEach(function (g) { rows.push({ key: 'group:' + g.gid, scope: 'group', id: g.gid, name: g.name || '', lastSeen: (g && g.lastAt) || 0, count: 0 }) })
        state.c2cs.forEach(function (c) { rows.push({ key: 'c2c:' + c.id, scope: 'c2c', id: c.id, name: c.name || '', lastSeen: (c && c.lastSeen) || 0, count: (c && c.count) || 0 }) })
        var sel = state.rosterScope
        var q = String(state.rosterQ || '').trim().toLowerCase()
        return rows.filter(function (r) {
          if (sel !== 'all' && r.scope !== sel) return false
          if (!q) return true
          return (r.name || '').toLowerCase().indexOf(q) >= 0 || r.id.toLowerCase().indexOf(q) >= 0
        }).sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0) })
      }
      function fmtRosterTime(ts) {
        if (!ts) return ''
        try { var d = new Date(ts); var mm = d.getMonth() + 1; var hh = d.getHours() < 10 ? '0' + d.getHours() : d.getHours(); var mi = d.getMinutes() < 10 ? '0' + d.getMinutes() : d.getMinutes(); return mm + '/' + d.getDate() + ' ' + hh + ':' + mi } catch (e) { return '' }
      }
      function rosterSelN() { var n = 0; for (var k in state.rosterSel) { if (state.rosterSel[k]) n++ } return n }
      function renderRosterList() {
        if (!panel || !open) return
        var box = panel.querySelector('#dk-roster-list')
        if (!box) return
        var rows = rosterRows()
        // 🗂 分组筛选(仅"选目标"页生效): 选中某分组 → 只列该组成员(2026-09-10)
        if (state.tab === 'send' && state.tgCur) {
          var curG = (state.tgGroups || []).filter(function (g2) { return g2 && g2.id === state.tgCur })[0]
          var mem = (curG && curG.members) || []
          rows = rows.filter(function (r) { return mem.indexOf(r.key) >= 0 })
        }
        var stat = panel.querySelector('#dk-roster-stat')
        if (stat) stat.textContent = '共 ' + rows.length + ' 条 · 已选 ' + rosterSelN()
        if (!rows.length) {
          box.innerHTML = '<div class="dk-empty">' + ((state.rosterScope === 'all' && !String(state.rosterQ || '').trim()) ? '没有会话记录: 机器人被拉进群/有人私聊过后会自动累积(仅这些对象可被直接投递)。' : '没有匹配项。') + '</div>'
          return
        }
        var html = ''
        rows.forEach(function (r) {
          var on = !!state.rosterSel[r.key]
          var tail = r.id.length > 10 ? '…' + r.id.slice(-6) : r.id
          var nm = r.name || '(未知名)'
          html += '<label class="dk-item" style="cursor:pointer;background:' + (on ? '#f1ecff' : 'transparent') + '">'
            + '<input type="checkbox" data-rkey="' + r.key + '"' + (on ? ' checked' : '') + ' style="accent-color:#7c6cf0;flex:none">'
            + '<span style="flex:1;min-width:0;display:flex;gap:6px;align-items:baseline;flex-wrap:wrap"><b>' + esc(nm) + '</b>'
            + '<span style="color:#aaa;font-size:11px">' + (r.scope === 'group' ? '👥 群' : '👤 私聊') + ' · ' + esc(tail) + '</span></span>'
            + '<span style="color:#9aa0a8;font-size:11px;flex:none">' + fmtRosterTime(r.lastSeen) + '</span></label>'
        })
        box.innerHTML = html
      }
      function rosterToggle(key) {
        if (!key) return
        if (state.rosterSel[key]) delete state.rosterSel[key]
        else state.rosterSel[key] = true
        try { localStorage.setItem(rosterSelKey(state.ns), JSON.stringify(state.rosterSel)) } catch (e) {}
        renderRosterList()
      }
      function bindRosterEvents() {
        if (!panel) return
        var qEl = panel.querySelector('#dk-roster-q')
        if (qEl) qEl.oninput = function (e) { state.rosterQ = e.target.value; renderRosterList() }
        var scopes = panel.querySelectorAll('input[name="dk-rscope"]')
        scopes.forEach(function (r) { r.onchange = function () { state.rosterScope = r.value; renderRosterList() } })
        var ref = panel.querySelector('#dk-roster-refresh')
        if (ref) ref.onclick = function () {
          var q2 = panel.querySelector('#dk-roster-q'); if (q2) q2.value = ''
          state.rosterQ = ''; refreshAll(); loadHubState()
        }
        var allB = panel.querySelector('#dk-roster-all')
        if (allB) allB.onclick = function () {
          rosterRows().forEach(function (r) { state.rosterSel[r.key] = true })
          try { localStorage.setItem(rosterSelKey(state.ns), JSON.stringify(state.rosterSel)) } catch (e) {}
          renderRosterList()
        }
        var clr = panel.querySelector('#dk-roster-clear')
        if (clr) clr.onclick = function () {
          state.rosterSel = {}
          try { localStorage.setItem(rosterSelKey(state.ns), JSON.stringify(state.rosterSel)) } catch (e) {}
          renderRosterList()
        }
        var box = panel.querySelector('#dk-roster-list')
        if (box) box.onclick = function (e) {
          var cb = e.target
          while (cb && cb !== box && !(cb.tagName === 'INPUT' && cb.type === 'checkbox')) cb = cb.parentNode
          if (!cb || cb === box) return
          rosterToggle(cb.getAttribute('data-rkey'))
        }
        // 🗂 分组管理(仿 QQ 分组, 2026-09-10 主人要求; 选择器页专属元素, 不在时自动跳过)
        var tgCurGroup = function () { return (state.tgGroups || []).filter(function (g2) { return g2 && g2.id === state.tgCur })[0] }
        var tgPersistSel = function () { try { localStorage.setItem(rosterSelKey(state.ns), JSON.stringify(state.rosterSel)) } catch (e) {} }
        var tgSel = panel.querySelector('#dk-tg-sel')
        if (tgSel) tgSel.onchange = function () { state.tgCur = tgSel.value; paintBody(); bindBodyEvents() }
        var tgNew = panel.querySelector('#dk-tg-new')
        if (tgNew) tgNew.onclick = function () {
          var nm = window.prompt('新建分组名称:', '新分组')
          if (!nm) return
          var id = 'tg' + Date.now().toString(36).slice(-5)
          state.tgGroups.push({ id: id, name: String(nm).slice(0, 20), members: [] })
          state.tgCur = id
          saveTgGroups(); paintBody(); bindBodyEvents()
        }
        var tgRen = panel.querySelector('#dk-tg-rename')
        if (tgRen) tgRen.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          var nm = window.prompt('改名:', cur.name || '')
          if (!nm) return
          cur.name = String(nm).slice(0, 20)
          saveTgGroups(); paintBody(); bindBodyEvents()
        }
        var tgDel = panel.querySelector('#dk-tg-del')
        if (tgDel) tgDel.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          if (!window.confirm('删除分组「' + (cur.name || '') + '」? (只删分组, 不影响目标本身)')) return
          state.tgGroups = (state.tgGroups || []).filter(function (g2) { return g2.id !== state.tgCur })
          state.tgCur = ''
          saveTgGroups(); paintBody(); bindBodyEvents()
        }
        var tgAdd = panel.querySelector('#dk-tg-add')
        if (tgAdd) tgAdd.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          var sel = Object.keys(state.rosterSel || {}).filter(function (k) { return state.rosterSel[k] })
          if (!sel.length) { window.alert('先在下面勾选目标, 再点加入本组'); return }
          var mem = cur.members || (cur.members = [])
          var n = 0
          sel.forEach(function (k) { if (mem.indexOf(k) < 0) { mem.push(k); n++ } })
          saveTgGroups(); paintBody(); bindBodyEvents()
          window.alert('已加入 ' + n + ' 个(本组共 ' + mem.length + ' 个)')
        }
        var tgRm = panel.querySelector('#dk-tg-remove')
        if (tgRm) tgRm.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          var sel = Object.keys(state.rosterSel || {}).filter(function (k) { return state.rosterSel[k] })
          var before = (cur.members || []).length
          cur.members = (cur.members || []).filter(function (k) { return sel.indexOf(k) < 0 })
          saveTgGroups(); paintBody(); bindBodyEvents()
          window.alert('已移出 ' + (before - cur.members.length) + ' 个')
        }
        var tgPickAll = panel.querySelector('#dk-tg-pickall')
        if (tgPickAll) tgPickAll.onclick = function () {
          var cur = tgCurGroup(); if (!cur) return
          ;(cur.members || []).forEach(function (k) { state.rosterSel[k] = true })
          tgPersistSel(); paintBody(); bindBodyEvents()
        }
        var tgGoto = panel.querySelector('#dk-pick-goto')
        if (tgGoto) tgGoto.onclick = function () { state.tab = 'broadcast'; paintBody(); bindBodyEvents() }
        // 🎯 群组管理器: 设本会话/取消(走 settings groupAdmin.hubSessionId, live 热更)
        var hubSet = panel.querySelector('#dk-hub-set')
        if (hubSet) hubSet.onclick = function () {
          var sid = readCurrentSessionId()
          if (!sid) { hubHint('未识别到当前 web 会话(稍后再试)'); return }
          saveHub(sid)
        }
        var hubClr = panel.querySelector('#dk-hub-clear')
        if (hubClr) hubClr.onclick = function () { saveHub('') }
        // ⚙ 群组设置(轮询等): 读控件 → 保存到 settings groupAdmin(live 热更)
        var gaSave = panel.querySelector('#dk-ga-save')
        if (gaSave) gaSave.onclick = function () {
          var read = function (id) { var el = panel.querySelector(id); return el ? el.checked : false }
          var num = function (id, dft) {
            var el = panel.querySelector(id)
            var v = parseInt(el ? el.value : '', 10)
            return isNaN(v) || v < 1 ? dft : v
          }
          state.gaEnabled = read('#dk-ga-enabled')
    state.gaWatch = read('#dk-ga-watch')
          state.gaPoll = read('#dk-ga-poll')
          state.gaPollWake = read('#dk-ga-pollwake')
          state.gaHubNotify = read('#dk-ga-hubnotify')
          state.gaNotifyGroup = read('#dk-ga-notifygroup')
          state.gaWakeGroup = read('#dk-ga-wakegroup')
          state.gaInterval = num('#dk-ga-interval', 5)
          state.gaMinCount = num('#dk-ga-mincount', 1)
          saveGroupAdmin()
        }
        // M3 群发(自动审批策略已按主人要求移除 2026-09-10)
        bindBroadcastEvents()
      }
      function hubStatusText() {
        if (state.hubSid) return '已设: 会话 ' + state.hubSid.slice(0, 8) + '… ← 各群群事件(入群申请/新成员/被拉群)汇总注入这里'
        return '未设置: 群事件只在原群内提醒'
      }
      function hubHint(t) {
        state.hubMsg = t || ''
        var el = panel && panel.querySelector('#dk-hub-hint')
        if (el) el.textContent = state.hubMsg
      }
      function loadHubState() {
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          if (!d || !d.value) return
          var ga = d.value.groupAdmin || {}
          state.hubSid = ga.hubSessionId || ''
          state.hubRev = d.revision
          var st = panel && panel.querySelector('#dk-hub-status')
          if (st) st.textContent = hubStatusText()
          var clr = panel && panel.querySelector('#dk-hub-clear')
          if (clr) clr.disabled = !state.hubSid
          // ⚙ 群组设置: 载入轮询/开关当前值
          var poll = ga.pollJoinRequests || {}
          state.gaEnabled = ga.enabled === true
      state.gaWatch = ga.watchJoinRequests === true   // 实时入群事件（需平台开通，重启生效）
          state.gaPoll = poll.enabled === true
          state.gaPollWake = poll.wakeLlm !== false
          state.gaHubNotify = poll.hubNotify !== false
          state.gaNotifyGroup = poll.notifyGroup !== false
          state.gaWakeGroup = poll.wakeGroup === true
          state.gaInterval = poll.intervalMin || 5
          state.gaMinCount = poll.minCount || 1
          var e1 = panel && panel.querySelector('#dk-ga-enabled'); if (e1) e1.checked = state.gaEnabled
      var ew = panel && panel.querySelector('#dk-ga-watch'); if (ew) ew.checked = state.gaWatch
          var e2 = panel && panel.querySelector('#dk-ga-poll'); if (e2) e2.checked = state.gaPoll
          var e3 = panel && panel.querySelector('#dk-ga-pollwake'); if (e3) e3.checked = state.gaPollWake
          var e4 = panel && panel.querySelector('#dk-ga-hubnotify'); if (e4) e4.checked = state.gaHubNotify
          var e4b = panel && panel.querySelector('#dk-ga-notifygroup'); if (e4b) e4b.checked = state.gaNotifyGroup
          var e4c = panel && panel.querySelector('#dk-ga-wakegroup'); if (e4c) e4c.checked = state.gaWakeGroup
          var e5 = panel && panel.querySelector('#dk-ga-interval'); if (e5) e5.value = state.gaInterval
          var e6 = panel && panel.querySelector('#dk-ga-mincount'); if (e6) e6.value = state.gaMinCount
          // 🔨 自动撤回(2026-10-20): 载入 autoRecall 当前值
          var ar = ga.autoRecall || {}
          state.arOn = ar.enabled === true
          state.arMode = ar.mode === 'drop' ? 'drop' : 'keep'
          state.arKws = (ar.keywords || []).join('\n')
          state.arKinds = (ar.kinds || []).slice()
          state.arMute = Number(ar.muteSeconds) || 0
          state.arDry = ar.dryRun === true
          var a1 = panel && panel.querySelector('#dk-ar-on'); if (a1) a1.checked = state.arOn
          var a2 = panel && panel.querySelector('#dk-ar-mode'); if (a2) a2.value = state.arMode
          var a3 = panel && panel.querySelector('#dk-ar-kws'); if (a3) a3.value = state.arKws
          var a4 = panel && panel.querySelector('#dk-ar-mute'); if (a4) a4.value = state.arMute
          var a5 = panel && panel.querySelector('#dk-ar-dry'); if (a5) a5.checked = state.arDry
          ;['text', 'image', 'voice', 'video', 'file'].forEach(function (k) {
            var el = panel && panel.querySelector('#dk-ar-k-' + k)
            if (el) el.checked = state.arKinds.indexOf(k) >= 0
          })
        }).catch(function () {})
      }
      function gaHint(t) {
        state.gaMsg = t || ''
        var el = panel && panel.querySelector('#dk-ga-hint')
        if (el) el.textContent = state.gaMsg
      }
      // 自动撤回页自己的提示行（保存反馈也写这里，2026-10-20）
      function arHint(t) {
        state.arMsg = t || ''
        var el = panel && panel.querySelector('#dk-ar-hint')
        if (el) el.textContent = state.arMsg
      }
      /**
       * 只保存 autoRecall（2026-10-20 修 BUG）:
       * 之前复用 saveGroupAdmin，会把 enabled/轮询这些**不在本页的字段**用 state 旧值一起提交（state.gaEnabled 本页无控件回读）
       * → 保存自动撤回时顺手把「群管理」关掉了。改为只 patch 本页字段。
       */
      function saveAutoRecallOnly() {
        arHint('保存中…')
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          if (!d || !d.value) { arHint('✗ 保存失败: 读取当前设置失败'); return }
          var cur = d.value
          var patch = Object.assign({}, cur)
          patch.groupAdmin = Object.assign({}, cur.groupAdmin || {}, {
            autoRecall: {
              enabled: state.arOn === true,
              mode: state.arMode === 'drop' ? 'drop' : 'keep',
              keywords: String(state.arKws || '').split(String.fromCharCode(10)).map(function (x) { return x.trim() }).filter(Boolean),
              kinds: (state.arKinds || []).slice(),
              muteSeconds: Math.max(0, parseInt(state.arMute, 10) || 0),
              dryRun: state.arDry === true,
            },
          })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: d.revision }),
          }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d2) {
            if (d2 && d2.value) { state.hubRev = d2.revision; arHint('✓ 自动撤回已保存(live 生效，立刻按新规则执行)') }
            else arHint('✗ 保存失败: ' + ((d2 && d2.error) || '未知错误'))
          }).catch(function () { arHint('✗ 保存异常') })
        }).catch(function () { arHint('✗ 读取当前设置失败') })
      }
      function saveGroupAdmin() {
        state.gaBusy = 'ga'; gaHint('保存中…'); arHint('保存中…')
        var doSave = function () {
          var trySave = function (cur, rev) {
            var patch = Object.assign({}, cur || {})
            var ga = Object.assign({}, (cur && cur.groupAdmin) || {}, {
              enabled: state.gaEnabled,
          watchJoinRequests: state.gaWatch === true,
              pollJoinRequests: {
                enabled: state.gaPoll,
                intervalMin: state.gaInterval,
                minCount: state.gaMinCount,
                wakeLlm: state.gaPollWake,
                hubNotify: state.gaHubNotify,
                notifyGroup: state.gaNotifyGroup,
                wakeGroup: state.gaWakeGroup,
              },
              // 🔨 自动撤回(2026-10-20 主人定): 命中关键词/附件类型 → 立刻撤; mode 决定是否进 AI
              autoRecall: {
                enabled: state.arOn === true,
                mode: state.arMode === 'drop' ? 'drop' : 'keep',
                keywords: String(state.arKws || '').split('\n').map(function (s) { return s.trim() }).filter(Boolean),
                kinds: (state.arKinds || []).slice(),
                muteSeconds: Math.max(0, parseInt(state.arMute, 10) || 0),
                dryRun: state.arDry === true,
              },
            })
            patch.groupAdmin = ga
            return fetch(UPDATE, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: rev }),
            }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d2) {
              state.gaBusy = ''
              if (d2 && d2.value) {
                state.hubRev = d2.revision
                gaHint('✓ 群组设置已保存(live 生效, 轮询无需重启)')
                arHint('✓ 自动撤回已保存(live 生效，立刻按新规则执行)')
              } else {
                gaHint('保存失败: ' + ((d2 && d2.error) || '未知错误') + (d2 && String(d2.error || '').indexOf('changed since') >= 0 ? '(冲突, 请重试)' : ''))
                arHint('✗ 保存失败: ' + ((d2 && d2.error) || '未知错误'))
              }
            }).catch(function () { state.gaBusy = ''; gaHint('保存异常'); arHint('✗ 保存异常') })
          }
          fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.value) trySave(d.value, d.revision)
            else { state.gaBusy = ''; gaHint('保存失败: 无法读取当前设置') }
          }).catch(function () { state.gaBusy = ''; gaHint('保存异常: 读取失败') })
        }
        doSave()
      }
      function saveHub(sid) {
        state.hubBusy = 'hub'; hubHint('保存中…')
        var doSave = function () {
          var trySave = function (cur, rev) {
            var patch = Object.assign({}, cur || {})
            var ga = Object.assign({}, (cur && cur.groupAdmin) || {}, { hubSessionId: sid || '' })
            patch.groupAdmin = ga
            return fetch(UPDATE, {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: rev }),
            }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d2) {
              state.hubBusy = ''
              if (d2 && d2.value) {
                var ga2 = d2.value.groupAdmin || {}
                state.hubSid = ga2.hubSessionId || ''
                state.hubRev = d2.revision
                hubHint(sid ? '✓ 已设为本会话为群组管理器(live 生效): 各群群事件将注入此会话' : '✓ 已取消群组管理器')
                var st = panel && panel.querySelector('#dk-hub-status')
                if (st) st.textContent = hubStatusText()
                var clr = panel && panel.querySelector('#dk-hub-clear')
                if (clr) clr.disabled = !state.hubSid
              } else {
                hubHint('保存失败: ' + ((d2 && d2.error) || '未知错误') + (d2 && String(d2.error || '').indexOf('changed since') >= 0 ? '(冲突, 请重试)' : ''))
              }
            }).catch(function () { state.hubBusy = ''; hubHint('保存异常') })
          }
          // 先读最新 revision 再存(避免陈旧冲突)
          fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
            if (d && d.value) trySave(d.value, d.revision)
            else { state.hubBusy = ''; hubHint('保存失败: 无法读取当前设置') }
          }).catch(function () { state.hubBusy = ''; hubHint('保存异常: 读取失败') })
        }
        // 预校验(防呆): 群事件按 hubSessionId 反查本 bot 的 QQ 会话——纯 web(未绑群/私聊)的会话注不进去
        if (!sid) { doSave(); return }
        api('session-lookup', 'sessionId=' + encodeURIComponent(sid)).then(function (d) {
          var hits = (d && d.ok && Array.isArray(d.hits)) ? d.hits : []
          if (!hits.length) {
            state.hubBusy = ''
            hubHint('⚠️ 当前会话未绑定任何 QQ 群/私聊: 群事件注入不进去。请先切到与 bot 的某个群/私聊会话(顶栏「当前会话」会显示命中)再点设置')
            return
          }
          doSave()
        }).catch(function () { doSave() })
      }
      // ── M3 群发(勾选集合 → 草稿 → 二次确认 → 任务列表) ──
      function rosterSelectedTargets() {
        var out = []
        rosterRows().forEach(function (r) {
          if (state.rosterSel[r.key]) out.push({ ns: state.ns, scope: r.scope, peerId: r.id, name: r.name || '' })
        })
        return out
      }
      function openBroadcastDraft(text) {
        var tg = rosterSelectedTargets()
        if (!tg.length) { state.msg = '请先勾选至少一个目标'; paintBody(); return }
        state.bcDraft = { text: text || '', targets: tg }
        paintBody()
        var ta = panel && panel.querySelector('#dk-bc-text')
        if (ta) ta.focus()
      }
      /**
       * 撤回"勾选目标"最近一条广播消息(2026-09-12 主人要求): **不必去任务列表翻 task_id** ——
       * 服务端自己找该目标最新的、已成功且有 message_id 的广播记录(2 分钟窗口内)。
       * 主人原话: "直接在勾选里面加撤回按钮, 无条件发送撤回"。
       */
      function recallSelectedLast() {
        var tg = rosterSelectedTargets()
        if (!tg.length) { rosterHint('先勾选要撤回的目标'); return }
        if (!window.confirm('撤回这些目标**最近一条广播消息**?\n\n' + tg.slice(0, 8).map(function (t) { return '· ' + (t.name || t.peerId) }).join('\n') + (tg.length > 8 ? '\n…' : '') + '\n\n(发出超过 2 分钟的会失败)')) return
        rosterHint('撤回中…')
        apiPost('group/recall-last', { ns: state.ns || undefined, targets: tg.map(function (t) { return { scope: t.scope, peerId: t.peerId } }) }).then(function (d) {
          if (!d || !d.ok) { rosterHint('❌ ' + ((d && d.error) || '撤回失败')); return }
          var rs = d.results || []
          var okN = rs.filter(function (r) { return r.ok }).length
          var fails = rs.filter(function (r) { return !r.ok })
          rosterHint('✅ 已撤回 ' + okN + '/' + rs.length + ' 个' + (fails.length ? '；失败 ' + fails.length + ' 个: ' + fails.slice(0, 2).map(function (r) { return (r.err || '未知') }).join(' / ') : ''))
        }).catch(function () { rosterHint('❌ 撤回异常') })
      }
      /** 选目标页的提示行(与 bcHint 同款, 元素 id 不同) */
      function rosterHint(t) {
        state.msg = t || ''
        var el = panel && panel.querySelector('#dk-roster-hint')
        if (el) el.textContent = t || ''
      }
      function bcHint(t) {
        state.msg = t || ''
        var el = panel && panel.querySelector('.dk-msg#dk-bc-hint')
        if (el) el.textContent = t || ''
      }
      /**
       * 拉取群发任务列表。
       * ⚠️ 2026-09-10 修复死循环: 本函数原本无条件 paintBody(), 而 paintBody() 内又会调用本函数
       *    (roster / broadcast 两个 tab) → 请求返回即重绘、重绘又请求 → 无限重建 DOM,
       *    表现为 dock 卡死、按钮刚绑定就被替换掉点不动。
       * 现: ①防重入(bcTaskLoading); ②silent=true 时只更新 state 不重绘(paintBody 内一律用 silent)。
       */
      var bcTaskLoading = false
      function loadBroadcastTasks(advance, silent) {
        // advance=true 是"推进任务"(会真的发消息), 必须执行, 不被防重入挡
        // (2026-09-10 修复: 原实现一律挡, paintBody 的静默请求在飞时用户点"确认群发"会被吞 → 任务一直 queued 发不出去)
        //
        // 2026-12-23 P0-C: 推进改成 POST 专用端点。以前推进是搭在 GET list 上的(host 一看到 gc
        // 就无条件 advance), 结果任何一次列表刷新/轮询都会真的往群里发一条 —— 用户没点任何东西,
        // 消息就出去了。现在 GET 永远只读, 推进只能走 POST broadcast/tick。
        if (advance) {
          apiPost('group/broadcast/tick', { ns: state.ns }).then(function (d) {
            if (d && d.ok && Array.isArray(d.tasks)) {
              state.bcTasks = d.tasks
              if (silent !== true) paintBody()
            }
          }).catch(function () {}).then(function () {
            // tick 之后仍要拉一次只读列表, 让界面与真实状态对齐
            refreshBroadcastListOnly(silent)
          })
          return
        }
        refreshBroadcastListOnly(silent)
      }
      // 纯只读: 绝不推进, 用于界面刷新
      function refreshBroadcastListOnly(silent) {
        if (bcTaskLoading) return
        bcTaskLoading = true
        api('group/broadcast/list').then(function (d) {
          if (d && d.ok && Array.isArray(d.tasks)) {
            state.bcTasks = d.tasks
            if (silent !== true) paintBody()
          }
        }).catch(function () {}).then(function () { bcTaskLoading = false })
      }
      // 广播子页: 有活跃任务时自动推进(每 3s 一次, 直到无 queued/sending) —— 2026-09-10
      // 任务推进靠 list 请求驱动(host 侧串行 advanceTask 天然限频), 所以必须有节奏地拉取
      var bcAdvTimer = null
      function startBroadcastAdvance() {
        if (bcAdvTimer) return
        bcAdvTimer = setInterval(function () {
          var tasks = state.bcTasks || []
          var active = tasks.some(function (t) { return t.state === 'queued' || t.state === 'sending' })
          if (!active) { clearInterval(bcAdvTimer); bcAdvTimer = null; return }
          loadBroadcastTasks(true, false)
        }, 3000)
      }
      function bindBroadcastEvents() {
        if (!panel) return
        var sendB = panel.querySelector('#dk-roster-send')
        if (sendB) sendB.onclick = function () { openBroadcastDraft('') }
        // ↩ 撤回勾选项最近消息(2026-09-12): 选目标页与广播页共用同一个按钮 id(tab 互斥渲染)
        var recallB = panel.querySelector('#dk-roster-recall')
        if (recallB) recallB.onclick = function () { recallSelectedLast() }
        // 广播子页: 跳去「📇 群组管理」勾选目标(2026-09-10)
        var gotoB = panel.querySelector('#dk-bc-goto')
        if (gotoB) gotoB.onclick = function () { state.tab = 'roster'; paintBody(); bindBodyEvents() }
        var cc = panel.querySelector('#dk-bc-cancel')
        if (cc) cc.onclick = function () { state.bcDraft = null; paintBody() }
        var cf = panel.querySelector('#dk-bc-confirm')
        if (cf) cf.onclick = function () {
          if (!state.bcDraft) return
          var ta = panel.querySelector('#dk-bc-text')
          var text = ta ? ta.value.trim() : state.bcDraft.text
          if (!text) { bcHint('内容不能为空'); return }
          var targets = state.bcDraft.targets
          bcHint('发送中…')
          apiPost('group/broadcast/create', { ns: state.ns || undefined, type: 'text', text: text, targets: targets }).then(function (d) {
            if (!d || !d.ok || !d.task) { bcHint('❌ ' + ((d && d.error) || '创建失败')); return }
            // 二次确认: 已弹「确认群发」按钮, 这里直接 confirm 入队
            return apiPost('group/broadcast/confirm', { ns: state.ns || undefined, task_id: d.task.task_id }).then(function (d2) {
              state.bcDraft = null
              if (d2 && d2.ok) {
                // 2026-09-12 修: 确认后**切到「📢 广播」子页** —— 任务列表(含逐目标撤回)只在该页渲染,
                // 以前留在「🎯 选目标」页: 界面毫无变化(主人以为没反应/是 bug), 也从来没见过撤回按钮。
                state.tab = 'broadcast'
                state.msg = '✅ 已确认群发 ' + targets.length + ' 个目标(逐目标发送中, 2 分钟内可逐目标撤回)'
                paintBody(); bindBodyEvents()
                loadBroadcastTasks(true)
                startBroadcastAdvance()
              } else { bcHint('❌ ' + ((d2 && (d2.msg || d2.error)) || '确认失败')) }
            })
          }).catch(function () { bcHint('❌ 创建异常') })
        }
        var refreshB = panel.querySelector('#dk-bc-refresh')
        if (refreshB) refreshB.onclick = function () { loadBroadcastTasks(true) }
        var tlist = panel.querySelector('#dk-bc-tasks')
        if (tlist) tlist.onclick = function (e) {
          var b = e.target
          var cn = b.getAttribute && b.getAttribute('data-bccancel')
          if (cn) { apiPost('group/broadcast/cancel', { ns: state.ns || undefined, task_id: cn }).then(function () { loadBroadcastTasks(true) }); return }
          // 逐目标撤回(2026-09-12 重做): 任务卡片里每个"已发出"的目标自带「↩ 撤回」按钮, 点一下直接撤 ——
          // 不再弹 window.prompt 让主人手填 peerId 后 6 位(旧交互隐蔽又别扭, 主人根本没找到过)。
          var r1 = b.getAttribute && b.getAttribute('data-bcrecall1')
          if (r1) {
            var parts = String(r1).split('|')
            var t1 = (state.bcTasks || []).find(function (x) { return x.task_id === parts[0] })
            // 2026-12-23: 第 3 段是 scope —— 群和私聊可能同一个 id，不带 scope 会撤错路由
            var sc1 = parts[2] === 'c2c' ? 'c2c' : (parts[2] === 'group' ? 'group' : '')
            var who = t1 && t1.targets.find(function (t2) { return t2.peerId === parts[1] && (!sc1 || t2.scope === sc1) })
            bcHint('撤回中…')
            apiPost('group/broadcast/recall', { ns: state.ns || undefined, task_id: parts[0], peerId: parts[1], scope: sc1 || undefined }).then(function (d) {
              bcHint(d && d.ok ? ('✅ 已撤回 ' + ((who && who.name) || parts[1])) : ('❌ ' + ((d && d.err) || '撤回失败')))
              loadBroadcastTasks(false)
            })
            return
          }
        }
      }
      // ── 📝 Markdown 卡片编辑器(2026-09-10): 源码+实时预览+按钮 → send-card 发送 ──
      function mdEscapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
      function mdRender(src) {
        var s = String(src || '')
        // 代码块(先保护)
        var codeBlocks = []
        s = s.replace(/```([\s\S]*?)```/g, function (_, c) { codeBlocks.push(c); return '\u0000CODE' + (codeBlocks.length - 1) + '\u0000' })
        var lines = s.split('\n')
        var html = '', inList = false, inTable = false, table = []
        function closeList() { if (inList) { html += '</ul>'; inList = false } }
        function closeTable() { if (inTable) { html += '</table>'; inTable = false } }
        lines.forEach(function (line) {
          var t = line.trim()
          if (t === '') { closeList(); closeTable(); html += '<div style="height:6px"></div>'; return }
          if (/^```/.test(t)) return
          if (/^\u0000CODE\d+\u0000$/.test(t)) { closeList(); closeTable(); var i = parseInt(t.replace(/\D/g, ''), 10); html += '<pre style="background:#f6f8fa;border-radius:4px;padding:6px;font-size:11px;overflow:auto;margin:2px 0">' + mdEscapeHtml(codeBlocks[i]) + '</pre>'; return }
          var inline = function (x) {
            x = x.replace(/!\[([^\]]*)\]\(([^)\s]+)(?: #(\d+)px #(\d+)px)?\)/g, function (_, alt, url, w, h) { var st = w ? ' style="width:' + w + 'px;height:' + (h || 'auto') + 'px"' : ''; return '<img src="' + mdEscapeHtml(url) + '" alt="' + mdEscapeHtml(alt || '') + '"' + st + ' style="max-width:100%;border-radius:6px;margin:2px 0">' })
            x = x.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="' + '$2' + '" target="_blank" style="color:#4b7bec">$1</a>')
            x = x.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/\*([^*]+)\*/g, '<i>$1</i>').replace(/`([^`]+)`/g, '<code style="background:#f1f3f5;border-radius:3px;padding:0 3px">$1</code>')
            return x
          }
          if (/^###\s+/.test(t)) { closeList(); closeTable(); html += '<div style="font-weight:700;font-size:13px;margin:4px 0 2px">' + inline(t.replace(/^###\s+/, '')) + '</div>' }
          else if (/^##\s+/.test(t)) { closeList(); closeTable(); html += '<div style="font-weight:700;font-size:15px;margin:4px 0 2px">' + inline(t.replace(/^##\s+/, '')) + '</div>' }
          else if (/^#\s+/.test(t)) { closeList(); closeTable(); html += '<div style="font-weight:700;font-size:17px;margin:4px 0 2px">' + inline(t.replace(/^#\s+/, '')) + '</div>' }
          else if (/^>\s*/.test(t)) { closeList(); closeTable(); html += '<div style="border-left:3px solid #4b7bec;padding:2px 8px;color:#666;background:#f4f7ff;border-radius:0 4px 4px 0;margin:2px 0">' + inline(t.replace(/^>\s*/, '')) + '</div>' }
          else if (/^[-*]\s+/.test(t)) { closeTable(); if (!inList) { inList = true; html += '<ul style="margin:2px 0;padding-left:18px">' } html += '<li>' + inline(t.replace(/^[-*]\s+/, '')) + '</li>' }
          else if (/^\d+\.\s+/.test(t)) { closeTable(); if (!inList) { inList = true; html += '<ul style="margin:2px 0;padding-left:18px">' } html += '<li>' + inline(t.replace(/^\d+\.\s+/, '')) + '</li>' }
          else if (/^\|/.test(t)) {
            closeList()
            var cells = t.replace(/^\||\|$/g, '').split('|').map(function (c) { return c.trim() })
            if (/^[-:]+$/.test(cells.join('')) && table.length) { return } // 分隔行跳过
            if (!inTable) { inTable = true; table = []; html += '<table style="border-collapse:collapse;font-size:11px;margin:2px 0"><tr>' }
            html += '<tr>' + cells.map(function (c) { return '<td style="border:1px solid #dde;padding:2px 6px">' + inline(c) + '</td>' }).join('') + '</tr>'
          }
          else { closeList(); closeTable(); html += '<div style="margin:2px 0">' + inline(t) + '</div>' }
        })
        closeList(); closeTable()
        return html
      }
      // 按钮动作判定(2026-09-10 主人要求: 卡片按钮要能写「回文本 / 跳链接 / 执行命令」):
      //   第三段显式指定 → url/链接 | cmd/命令 | text/回复; 不写则智能判断:
      //     以 http(s) 开头 = 跳链接; 以 / 开头 = 执行命令; 其余 = 回文本
      function cardBtnAction(typeRaw, data, hasType) {
        var t = String(typeRaw || '').toLowerCase()
        if (hasType) {
          if (t === 'url' || t === 'link' || t === '跳转') return 'url'
          if (t === 'cmd' || t === 'command' || t === '命令') return 'cmd'
          if (t === 'text' || t === 'reply' || t === '文本') return 'text'
        }
        if (/^https?:\/\//i.test(data)) return 'url'
        if (String(data).charAt(0) === '/') return 'cmd'
        return 'text'
      }
      function parseCardButtons(text) {
        // 每行: 文字|内容 或 文字|内容|url|cmd|text
        var out = []
        var rows = String(text || '').split('\n').map(function (s) { return s.trim() }).filter(Boolean)
        for (var i = 0; i < rows.length; i++) {
          var parts = rows[i].split('|').map(function (s) { return s.trim() })
          if (parts.length < 2 || !parts[0]) continue
          var label = parts[0], data = parts[1]
          var action = cardBtnAction(parts.length >= 3 ? parts[2] : '', data, parts.length >= 3)
          out.push({ id: 'btn' + (i + 1), label: label, data: data, action: action, isUrl: action === 'url' })
        }
        return out
      }
      function bindCardEvents() {
        if (!panel) return
        var q = function (sel) { return panel.querySelector(sel) }
        var mdEl = q('#dk-card-md')
        var prevEl = q('#dk-card-preview')
        var render = function () { if (mdEl && prevEl) prevEl.innerHTML = mdRender(mdEl.value) }
        if (mdEl) mdEl.oninput = function () { state.cardMd = mdEl.value; render() }
        var btnsEl = q('#dk-card-btns')
        if (btnsEl) btnsEl.oninput = function () { state.cardBtns = btnsEl.value }
        var gsel = q('#dk-card-gid')
        if (gsel) {
          // 默认目标同步: 避免"没手动选过"就报未选目标(2026-09-10 修复)
          if (gsel.value && !state.cardGid) state.cardGid = gsel.value
          gsel.onchange = function () { state.cardGid = gsel.value }
        }
        // 目标搜索(2026-09-10 主人要求): 输入即过滤群/私聊列表
        var cq = q('#dk-card-q')
        if (cq) {
          cq.value = state.cardQ || ''
          cq.oninput = function () { state.cardQ = cq.value }
          cq.onchange = function () { state.cardQ = cq.value; paintBody() }
          cq.onkeydown = function (e) { if (e && e.key === 'Enter') { state.cardQ = cq.value; paintBody() } }
        }
        render()
        var chHint = function (t) { var h = q('#dk-card-hint'); if (h) h.textContent = t || '' }
        // 实时读当前值: DOM 可能被 paintBody 重建, 不能依赖绑定时捕获的引用(2026-09-10 修复发送无反应)
        var readCard = function () {
          var m = q('#dk-card-md'), b = q('#dk-card-btns'), g = q('#dk-card-gid')
          var md = m ? m.value.trim() : String(state.cardMd || '').trim()
          var btns = parseCardButtons(b ? b.value : (state.cardBtns || ''))
          var raw = String((g && g.value) || state.cardGid || '')
          var isC2c = raw.indexOf('c2c:') === 0
          return { md: md, btns: btns, raw: raw, gid: isC2c ? '' : raw, openid: isC2c ? raw.slice(4) : '' }
        }
        var sendB = q('#dk-card-send')
        if (sendB) sendB.onclick = function () {
          var v = readCard()
          if (!v.md) { chHint('markdown 内容不能为空'); return }
          if (!v.raw) { chHint('请先选目标(群或私聊)'); return }
          state.cardBusy = 'card'; sendB.disabled = true; chHint(v.openid ? '发送中(私聊)…' : '发送中(群)…')
          // 按钮走结构化路径交给 host: host 生成 cardId + 回调表(回文本/执行命令靠它), 并编好 bpk: 键盘
          var cardButtons = v.btns.map(function (b) { return { label: b.label, action: b.action, payload: b.data } })
          apiPost('chat/send-card', { ns: state.ns || undefined, gid: v.gid || undefined, openid: v.openid || undefined, markdown: v.md, cardButtons: cardButtons.length ? cardButtons : undefined }).then(function (d) {
            state.cardBusy = ''; sendB.disabled = false
            chHint(d && d.ok ? ((d.msg || '✅ 卡片已发送!')) : ((d && d.err && d.err.human) || (d && d.error) || '发送失败'))
          }).catch(function () { state.cardBusy = ''; sendB.disabled = false; chHint('发送异常') })
        }
        // 💾 存为事件: 当前 markdown+按钮 → botplay 事件(独立文件, /botplay 一键发卡)
        var saveB = q('#dk-card-save')
        if (saveB) saveB.onclick = function () {
          var v = readCard()
          if (!v.md) { chHint('markdown 内容不能为空'); return }
          if (!v.btns.length) { chHint('请至少配一个按钮(存为事件需要按钮)'); return }
          state.cardBusy = 'save'; saveB.disabled = true; chHint('保存中…')
          api('group/botplay-events', state.ns ? 'ns=' + encodeURIComponent(state.ns) : '').then(function (d) {
            var events = (d && d.ok && Array.isArray(d.events)) ? d.events : []
            var ev = {
              id: 'card' + Date.now().toString(36).slice(-6),
              name: v.md.replace(/^#+\s*/, '').split('\n')[0].slice(0, 12) || '卡片',
              contentText: v.md, maxClicks: 0, expireSec: 600, buttonsPerRow: 1,
              perm: { type: 'all', userIds: [] },
              buttons: v.btns.map(function (b, i) {
                // 三型动作 → botplay 的 botAction(回文本/命令/跳转), 与卡片发送行为一致
                var act = b.action === 'url' ? { type: 'jump_url', text: '', url: b.data }
                  : (b.action === 'cmd' ? { type: 'command', text: b.data.replace(/^\//, ''), url: '' }
                    : { type: 'reply_text', text: b.data, url: '' })
                return { id: 'b' + (i + 1), label: b.label, style: 1, botAction: act, llmEffect: { mode: 'no_append', contextText: '' } }
              }),
            }
            events.push(ev)
            return apiPost('group/botplay-events', { ns: state.ns || 'im-qqbot', events: events }).then(function (d2) {
              state.cardBusy = ''; saveB.disabled = false
              chHint(d2 && d2.ok ? ('✅ 已存为事件「' + ev.name + '」(id=' + ev.id + '), 群内发 /botplay ' + ev.id + ' 可一键发卡') : '保存失败: ' + ((d2 && (d2.error || d2.msg)) || '未知错误'))
            })
          }).catch(function () { state.cardBusy = ''; saveB.disabled = false; chHint('保存异常') })
        }
        // 📤 卡片群发(2026-09-10 主人要求): 把当前卡片群发到「🎯 选目标」勾选的全部目标(二次确认)
        var bcB = q('#dk-card-broadcast')
        if (bcB) bcB.onclick = function () {
          var v = readCard()
          if (!v.md) { chHint('markdown 内容不能为空'); return }
          var tg = (typeof rosterSelectedTargets === 'function') ? rosterSelectedTargets() : []
          if (!tg.length) { chHint('先在「🎯 选目标」里勾选要群发的目标'); return }
          if (!window.confirm('确认把这卡片群发到 ' + tg.length + ' 个目标?\n\n' + tg.slice(0, 8).map(function (t2) { return '· ' + (t2.name || t2.peerId) }).join('\n') + (tg.length > 8 ? '\n…' : '') + '\n\n(高影响操作, 发送后 2 分钟内可逐目标撤回)')) return
          state.cardBusy = 'bc'; bcB.disabled = true; chHint('创建群发任务…')
          var cardButtons2 = v.btns.map(function (b) { return { label: b.label, action: b.action, payload: b.data } })
          apiPost('group/broadcast/create', { ns: state.ns || undefined, type: 'card', text: v.md, cardButtons: cardButtons2.length ? cardButtons2 : undefined, targets: tg }).then(function (d) {
            if (!d || !d.ok || !d.task) { state.cardBusy = ''; bcB.disabled = false; chHint((d && d.error) || '创建失败'); return }
            return apiPost('group/broadcast/confirm', { ns: state.ns || undefined, task_id: d.task.task_id }).then(function (d2) {
              state.cardBusy = ''; bcB.disabled = false
              chHint(d2 && d2.ok ? ('✅ 已确认群发卡片到 ' + tg.length + ' 个目标(后台逐条发送)') : ((d2 && (d2.msg || d2.error)) || '确认失败'))
              loadBroadcastTasks(false, true)
            })
          }).catch(function () { state.cardBusy = ''; bcB.disabled = false; chHint('群发异常') })
        }
      }
      function sendNow() {
        var t = (state.sendText || '').trim()
        if (!t) { state.msg = '先输入内容'; paintBody(); return }
        state.busy = 'send'; paintBody()
        var body = { text: t, ns: state.ns || undefined, insertContext: state.insertCtx === true }
        if (state.sendScope === 'c2c') {
          if (!state.sendTo) { state.msg = '先选私聊对象'; state.busy = ''; paintBody(); return }
          body.openid = state.sendTo
        } else {
          if (!state.gid) { state.msg = '先选群'; state.busy = ''; paintBody(); return }
          body.gid = state.gid
        }
        // P0-B：记代次。只用来决定要不要显示回执，绝不用来取消发送 —— 消息已经真发出去了，
        //   切号改变不了这个事实，只是不该把 A 的回执贴到 B 的界面上。
        var gen = (state._viewGen || 0) + '|' + (state.ns || '')
        apiPost(state.sendScope === 'c2c' ? 'chat/send' : 'group/send', body).then(function (d) {
          if (gen !== ((state._viewGen || 0) + '|' + (state.ns || ''))) return   // 已切号：别动新账号的草稿和提示
          state.busy = ''
          state.msg = (d && (d.msg || (d.err && d.err.human))) || (d && d.error) || '发送结果未知'
          if (d && d.ok) state.sendText = ''
          paintBody()
        })
      }
      function loadJoins() {
        state.joins = null; paintBody()
        if (!state.gid) { state.joins = []; paintBody(); return }
        var q = 'gid=' + encodeURIComponent(state.gid) + (state.ns ? '&ns=' + encodeURIComponent(state.ns) : '')
        api('group/join_requests', q).then(function (d) {
          state.joins = (d && d.ok && Array.isArray(d.list) ? d.list : []).map(function (j) { return { member_openid: j.member_openid, username: j.username || '(未知昵称)', verify: j.verify_human || (j.verify_info && (j.verify_info.verify_message || j.verify_info.method)) || '', risk: j.risk_tips || '', source: j.apply_source === 'invited' ? '被邀请' : '主动申请' } })
          paintBody()
        })
      }
      function doApprove(mid, op) {
        var reason = op === 'decline' ? window.prompt('拒绝理由(可留空)') : '-'
        if (op === 'decline' && reason === null) return
        state.busy = 'ap-' + mid; paintBody()
        apiPost('group/approve', { ns: state.ns || undefined, gid: state.gid, member_openid: mid, op: op, reason: reason || '' }).then(function (d) {
          state.busy = ''
          state.msg = (d && (d.msg || (d.err && d.err.human))) || '审批结果未知'
          refreshBadge(); loadJoins()
        })
      }
      function loadMutes() {
        state.mutes = null; state.members = null; paintBody()
        if (!state.gid) { state.mutes = []; state.members = []; paintBody(); return }
        var q = 'gid=' + encodeURIComponent(state.gid) + (state.ns ? '&ns=' + encodeURIComponent(state.ns) : '')
        api('group/mute_state', q).then(function (d) {
          var ms = (d && d.ok && d.data && Array.isArray(d.data.members) ? d.data.members : [])
          state.mutes = ms.map(function (m) { return { member_openid: m.member_openid, username: m.username || '', expire: m.mute_expire_at || '' } })
          paintBody()
        })
        api('group/members_local', q).then(function (d) {
          state.members = (d && d.ok && Array.isArray(d.members) ? d.members : []).map(function (m) { return { mid: m.mid, name: m.name || '' } })
          paintBody()
        })
      }
      function doMute(mid, action, seconds) {
        var secs = action === 'mute' ? Math.max(1, Math.round(Number(seconds || 600))) : 0
        state.busy = 'm-' + mid; paintBody()
        apiPost('group/mute', { ns: state.ns || undefined, gid: state.gid, member_openid: mid, action: action, seconds: secs }).then(function (d) {
          state.busy = ''
          state.msg = (d && (d.msg || (d.err && d.err.human))) || '操作结果未知'
          loadMutes(); refreshBadge()
        })
      }
      function doBind() {
        var g = (state.bindGid || '').trim()
        if (!g) { state.msg = '先粘贴 group_openid'; paintBody(); return }
        apiPost('group/bind', { ns: state.ns || undefined, gid: g, name: (state.bindName || '').trim() }).then(function (d) {
          if (d && d.ok) { state.msg = '已登记群 ✓'; state.bindGid = ''; state.bindName = ''; loadGroups() }
          else state.msg = (d && d.error) || '绑定失败'
          paintBody()
        })
      }

      function versionHeadText() {
        var run = state.runningVersion || ''
        var inst = state.installedVersion || state.pluginVersion || ''
        var staleNote = state.versionStale
          ? (' · 版本信息过期' + (state.versionAt ? '（上次 ' + esc(new Date(state.versionAt).toLocaleTimeString()) + '）' : '') + (state.versionError ? '：' + esc(state.versionError) : ''))
          : ''
        var degradedNote = state.versionDegraded ? ' · 部分组件证据待确认' : ''
        if (state.installUnknown) {
          return '运行 v' + esc(run || '?') + ' · 安装目标未知（查不到有效安装副本）' + degradedNote + staleNote
        }
        if (state.needRestart) {
          if (state.versionContentChanged && run && inst && run === inst) return '⚠ 已安装 v' + esc(inst) + ' 内容已更新，仍运行 v' + esc(run) + '，需重启' + degradedNote + staleNote
          return '⚠ 已安装 v' + esc(inst || '?') + '，运行 v' + esc(run || '?') + '，需重启' + degradedNote + staleNote
        }
        if (!run && state.versionSummary === 'running-unknown') return '版本状态未知（运行版本未确认）' + (inst ? ' · 已安装 v' + esc(inst) : '') + degradedNote + staleNote
        return '直连 QQ 官方 · 面板操作 = 主人直发' + (run ? ' · v' + esc(run) : (inst ? ' · v' + esc(inst) : '')) + degradedNote + staleNote
      }
      function paintHead() {
        if (!panel || !open) return
        var h = panel.querySelector('.dk-h')
        if (!h) return
        var acctSig = (state.accts || []).map(function (a) { return a.ns + ':' + (a.appId || '') + ':' + (a.disabled ? 1 : 0) }).join(',') + '|' + (state.ns || '')
        var msgHtml = versionHeadText()
        var msgColor = (state.needRestart || state.versionStale) ? '#c27c00' : '#888'
        var oldMsg = h.querySelector('#dk-headmsg')
        // 只改标题/状态，不重建 header（保留输入、焦点、滚动与工作区）
        if (oldMsg && h._qqsHeadSig === acctSig) {
          oldMsg.innerHTML = msgHtml
          oldMsg.style.color = msgColor
          return
        }
        h._qqsHeadSig = acctSig
        var opts = state.accts.map(function (a) { return '<option value="' + esc(a.ns) + '"' + (a.ns === state.ns ? ' selected' : '') + '>' + esc(a.ns) + (a.appId ? ' (' + a.appId + ')' : '') + (a.disabled ? ' [停用]' : '') + '</option>' }).join('')
        h.innerHTML = '<img src="data:image/png;base64,' + QQS_WHALE_B64 + '" alt="" style="width:22px;height:22px;border-radius:50%;object-fit:cover;flex:none;background:#e3f4ff"><span>小蓝 · 控制台</span>'
          + '<select class="qqs-sel" id="dk-ns" style="max-width:220px">' + (opts || '<option value="">无账号(去账号页添加)</option>') + '</select>'
          + '<span style="flex:1"></span>'
          + '<span class="dk-msg" id="dk-headmsg" style="color:' + msgColor + ';font-size:12px">' + msgHtml + '</span>'
          + '<button class="dk-btn" id="dk-ver-refresh" title="立即刷新版本（只查本地，不轮询 npm）" style="font-size:11px;padding:1px 6px">🔄</button>'
          + '<span title="面板资源版本，独立于插件包版本" style="font-size:11px;color:#16818b">陪伴 R18</span>'
          + '<button class="dk-btn" id="dk-full" title="全屏/还原">⛶</button>'
          + '<button class="dk-btn" id="dk-close" title="收回成球">➖</button>'
        var fb = h.querySelector('#dk-full')
        if (fb) fb.onclick = function (e) { e.stopPropagation(); var fs = panel.classList.toggle('dk-full'); fb.textContent = fs ? '🗗' : '⛶'; setTimeout(layoutPanel, 0) }
        h.querySelector('#dk-close').onclick = function () { closePanel(); ball.style.display = 'block' }
        var vrb = h.querySelector('#dk-ver-refresh')
        if (vrb) vrb.onclick = function (e) { e.stopPropagation(); loadVersion() }
        h.querySelector('#dk-ns').onchange = function (e) {
          // 先把当前账号的勾选存到它自己的键下，再换出目标账号的勾选（cookie/账号 A 的勾不许跟到账号 B）
          try { localStorage.setItem(rosterSelKey(state.ns), JSON.stringify(state.rosterSel || {})) } catch (err) {}
          // 2026-12-23 P0-B：先 bump 代次 —— 这一步必须发生在改 state.ns 之前。
          //   之后所有在飞的旧账号请求回来时会发现自己 stale，直接丢弃，不会再往新账号头上写数据。
          bumpViewGen()
          resetAccountScopedState()
          state.ns = e.target.value
          try { var _rs2 = localStorage.getItem(rosterSelKey(state.ns)); if (_rs2) { var _rso2 = JSON.parse(_rs2); if (_rso2 && typeof _rso2 === 'object') state.rosterSel = _rso2 } } catch (err) {}
          refreshAll(); paintHead()
        }
      }
      // 切账号时必须清空的所有「属于某个账号」的字段。
      //   2026-12-23 P0-B：以前这里是手写一串赋值，切一次号补一次，永远漏（草稿、草稿回执、群列表、
      //   私聊列表、广播任务都漏过）。现在集中一处，新加账号相关字段只改这里。
      function resetAccountScopedState() {
        state.careRequest = null
        state.careNs = state.careTiers = state.careData = state.memPanel = null
        state.careError = ''
        state.gid = ''
        state.sendTo = ''
        state.sendName = ''
        state.wantPeer = null
        state.msg = ''
        state.rosterSel = {}
        // 群/私聊/成员列表：不清就会把上一个账号的群名、对象 id 显示在新账号页面上
        state.groups = []
        state.c2cs = []
        state.members = null
        state.mutes = null
        state.joins = null
        // 广播：任务列表与草稿都绑账号，草稿回执尤其不能跨号残留
        state.bcTasks = null
        state.bcDraft = null
        // 当前打开的会话内容
        state.chatItems = []
        state.chatMore = false
        state.chatOldest = 0
        state.chatErr = ''
        // 别处按群缓存的东西也要清，否则切号后还显示上一个群的成员/留言
        state.qunGroups = []
        state.qunGc = ''
        state.qunMembers = []
        state.tgGroups = []
        state.tgCur = ''
        // 版本号是全局的，保留；accts 是全局账号表，保留
        // needRestart / runningVersion 同理：和账号无关，切号不能影响"要不要重启"的提示
      }
      function applyTargetFilter(panel, state) {
        var q = String(state.targetQ || '').trim().toLowerCase()
        var scope = state.sendScope
        var sel = scope === 'c2c' ? panel.querySelector('#dk-c2c') : panel.querySelector('#dk-gid')
        if (!sel) return
        var selVal = scope === 'c2c' ? state.sendTo : state.gid
        var opts = sel.querySelectorAll('option')
        var shown = 0, total = 0
        for (var i = 0; i < opts.length; i++) {
          var o = opts[i]
          total++
          var keep = !q || o.textContent.toLowerCase().indexOf(q) >= 0 || o.value === selVal
          o.hidden = !keep
          if (keep) shown++
        }
        var cnt = panel.querySelector('#dk-target-count')
        if (cnt) cnt.textContent = q ? ('匹配 ' + shown + '/' + total) : ''
      }
      // 📤 群发 次级标签栏(2026-09-10 主人要求: 互动事件/卡片并入主级「群发」)
      // 四个子页共享此栏: ✉️发送消息(send) / 📢广播(broadcast) / 🎮互动事件(bp) / 📝卡片(card)
      function sendSubTabs() {
        return '<div class="dk-row" style="gap:4px;margin:4px 0 6px;flex-wrap:wrap;border-bottom:1px dashed #e2d9ff;padding-bottom:6px">'
          + [['send', '🎯 选目标'], ['broadcast', '📢 广播'], ['bp', '🎮 互动事件'], ['card', '📝 卡片']]
            .map(function (s) {
              return '<button class="dk-btn' + (state.tab === s[0] ? ' on' : '') + '" data-subtab="' + s[0] + '">' + s[1] + '</button>'
            }).join('')
          + '</div>'
      }
      // ⚙ 单会话设置 · 次级标签栏(2026-09-13 主人要求: 智能回复独立成子标签, 另留一个空标签当样板)
      function sessionSubTabs() {
        var st = state.stTab || 'lm'
        return '<div class="dk-row" style="gap:4px;margin:4px 0 6px;flex-wrap:wrap;border-bottom:1px dashed #e2d9ff;padding-bottom:6px">'
          + [['lm', '🧠 智能回复']]
            .map(function (s) {
              return '<button class="dk-btn' + (st === s[0] ? ' on' : '') + '" data-sttab="' + s[0] + '">' + s[1] + '</button>'
            }).join('')
          + '</div>'
      }
      // 🚀 M3 群发面板(确认草稿 + 任务列表); 「📇群组管理」与「📤群发·广播」共用(2026-09-10 抽函数)
      function broadcastPanel() {
        if (!state.bcDraft && !(state.bcTasks && state.bcTasks.length)) return ''
        var out = '<div style="border:1px solid #d3f0d3;border-radius:8px;padding:6px 8px;margin:6px 0;background:#f6fdf6">'
        if (state.bcDraft) {
          var bc = state.bcDraft
          out += '<div class="dk-row"><b style="font-size:13px">🚀 群发确认(M3)</b>'
            + '<span class="dk-msg" style="flex:1;text-align:right;color:#666;font-size:11px">' + bc.targets.length + ' 个目标</span></div>'
          out += '<textarea class="qqs-txt" id="dk-bc-text" style="width:100%;box-sizing:border-box;min-height:64px;font-size:12px;margin:2px 0" placeholder="要群发的内容…">' + esc(bc.text) + '</textarea>'
          out += '<div class="dk-item" style="border:1px solid #eef7ee;border-radius:6px;margin:1px 0;padding:3px 6px;max-height:14vh;overflow:auto">'
          bc.targets.forEach(function (t2) {
            out += '<div style="font-size:11px;color:#555;line-height:1.5">' + (t2.scope === 'group' ? '👥' : '👤') + ' ' + esc(t2.name || String(t2.peerId).slice(0, 12)) + ' <span style="color:#aaa">…' + esc(String(t2.peerId).slice(-6)) + '</span></div>'
          })
          out += '</div>'
          out += '<div class="dk-row" style="gap:8px">'
            + '<button class="dk-btn no" id="dk-bc-cancel">✕ 取消</button>'
            + '<button class="dk-btn ok" id="dk-bc-confirm">✅ 确认群发(发 ' + bc.targets.length + ' 个目标)</button>'
            + '<span class="dk-msg" style="flex:1;text-align:right;font-size:11px;color:#c23131">⚠️ 高影响操作: 发送后 2 分钟内可逐目标撤回</span></div>'
        }
        // 反馈行(2026-09-12 修): bcHint() 一直在找 `#dk-bc-hint`, 但本面板从未渲染过这个元素
        // → 点「确认群发」后界面**零反馈**(消息其实已经发出去了, 主人以为没反应/是 bug)。
        out += '<div class="dk-row"><span class="dk-msg" id="dk-bc-hint" style="color:#2f9e44;font-size:12px;margin:2px 0"></span></div>'
        if (state.bcTasks && state.bcTasks.length) {
          out += '<div class="dk-row"><b style="font-size:12px">📋 群发任务</b>'
            + '<button class="dk-btn" id="dk-bc-refresh" style="margin-left:auto">🔄 刷新进度</button></div>'
          state.bcTasks.forEach(function (tk) {
            var stc = { draft: '#888', queued: '#1971c2', sending: '#f08c00', partial_failed: '#e03131', done: '#2f9e44', cancelled: '#868e96' }[tk.state] || '#888'
            // 2026-12-23: 结果格子是 scope:peerId（群和私聊可能同一个 id）。老任务的 key 只有 peerId，
            //   只有在"该 id 在这份任务里唯一"时才认，避免把群的已发冒充成私聊的已发。
            var bcRes = function (task, tg) {
              var rs = (task && task.results) || {}
              var hit = rs[tg.scope + ':' + tg.peerId]
              if (hit) return hit
              if (!rs[tg.peerId]) return null
              var same = (task.targets || []).filter(function (y) { return y.peerId === tg.peerId })
              return same.length === 1 ? rs[tg.peerId] : null
            }
            var okN = tk.targets.filter(function (t2) { return !!bcRes(tk, t2) && bcRes(tk, t2).ok }).length
            // 2 分钟撤回窗口(以服务端为准): 从任务完成时刻起算的剩余秒数
            var left = ''
            if ((tk.state === 'done' || tk.state === 'partial_failed') && tk.done_at) {
              var sec = Math.floor((tk.done_at + 120000 - Date.now()) / 1000)
              left = sec > 0 ? ('可撤 ' + sec + 's') : '已过撤回窗口'
            }
            out += '<div class="dk-item" style="border:1px solid #eee;border-radius:6px;margin:2px 0;padding:4px 6px;display:block">'
              + '<div style="display:flex;align-items:center;gap:6px">'
              + '<span style="font-size:11px;font-weight:700;color:' + stc + '">' + ({ draft: '草稿', queued: '排队中', sending: '发送中', partial_failed: '部分失败', done: '已完成', cancelled: '已中止' }[tk.state] || tk.state) + '</span>'
              + '<span style="flex:1;font-size:11px;color:#555;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"> ' + esc(String(tk.payload.content || '').slice(0, 30)) + '</span>'
              + '<span style="font-size:11px;color:#666">' + okN + '/' + tk.targets.length + (left ? ' · ' + left : '') + '</span>'
              + (tk.state === 'queued' || tk.state === 'sending' ? '<button class="dk-btn no" data-bccancel="' + esc(tk.task_id) + '" style="margin-left:6px">⏹ 中止</button>' : '')
              + '</div>'
            // 逐目标明细 + 该目标的「↩ 撤回」(2026-09-12): 谁发出去了、谁失败了、谁能撤, 一眼看清
            tk.targets.forEach(function (t2) {
              var r2 = bcRes(tk, t2)
              var mark = !r2 ? '⏳ 待发' : (r2.ok ? '✅ 已发' : ('❌ ' + esc(String(r2.err || '失败'))))
              out += '<div style="display:flex;align-items:center;gap:6px;font-size:11px;color:#555;padding-left:6px">'
                + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + (t2.scope === 'group' ? '👥' : '👤') + ' ' + esc(t2.name || String(t2.peerId).slice(0, 12)) + ' <span style="color:#aaa">…' + esc(String(t2.peerId).slice(-4)) + '</span> ' + mark + '</span>'
                + (r2 && r2.ok ? '<button class="dk-btn no" data-bcrecall1="' + esc(tk.task_id) + '|' + esc(t2.peerId) + '|' + esc(t2.scope === 'c2c' ? 'c2c' : 'group') + '" style="font-size:11px">↩ 撤回</button>' : '')
                + '</div>'
            })
            out += '</div>'
          })
        }
        out += '</div>'
        return out
      }

      // ── 群组管理子标签（补丁 merge-group-tabs）
      function groupSubTabsHtml() {
        var t = state.tab
        var cur = t === 'mute' ? 'mute'
          : (t === 'join' ? 'join'
            : ((['send', 'broadcast', 'bp', 'card'].indexOf(t) >= 0) ? 'send' : 'roster'))
        var items = [
          ['roster', '📇 目标', ''],
          ['mute', '🔨 锤子', ''],
          ['send', '📤 群发', ''],
          ['join', '📥 入群审批', '<span class="dk-join-badge" style="display:none;background:#ff4d4f;color:#fff;border-radius:8px;font-size:11px;padding:0 5px;margin-left:4px">0</span>']
        ]
        return '<div class="dk-row" style="gap:6px;margin:2px 0 6px;flex-wrap:wrap">'
          + items.map(function (it) {
            return '<button class="dk-btn' + (cur === it[0] ? ' ok' : '') + '" data-gsub="' + it[0] + '">' + it[1] + it[2] + '</button>'
          }).join('')
          + '</div>'
      }


      // ── 🧠 记忆页（补丁 add-memory-panel）：台账/提炼/印象/关系/分身日志/召回轨迹 ──
      function fmtMemAgo(ts) {
        try {
          if (!ts) return '未知'
          var n = Date.now() - Number(ts)
          if (n < 0) n = 0
          if (n < 60000) return '刚刚'
          if (n < 3600000) return Math.floor(n / 60000) + ' 分钟前'
          if (n < 86400000) return Math.floor(n / 3600000) + ' 小时前'
          var d = new Date(Number(ts))
          return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
        } catch (e) { return '' }
      }
      function memScopeLabel(s) {
        s = String(s || '')
        if (s.indexOf('c2c:') === 0) return '私聊'
        if (s.indexOf('group:') === 0) return '群聊'
        return '会话'
      }
      function bondPhase(a, t) {
        var v = (Number(a) || 0) * 0.6 + (Number(t) || 0) * 0.4
        if (v >= 80) return '很亲近'
        if (v >= 60) return '亲近'
        if (v >= 40) return '熟悉'
        if (v >= 20) return '认识'
        return '刚认识'
      }
      function memChip(label, n, color) {
        return '<div class="q-card">'
          + '<b class="q-num" style="color:' + color + '">' + (Number(n) || 0) + '</b>'
          + '<i class="q-cap">' + label + '</i></div>'
      }
      function memBar(label, v, color) {
        var n = Math.max(0, Math.min(100, Number(v) || 0))
        return '<div style="display:flex;align-items:center;gap:6px;margin:2px 0;font-size:11px;color:var(--q-text-2)">'
          + '<span style="width:30px;flex:none">' + label + '</span>'
          + '<span class="q-track" style="flex:1"><i style="width:' + n + '%;background:' + color + '"></i></span>'
          + '<b style="width:26px;text-align:right;color:var(--q-text);font-variant-numeric:tabular-nums">' + n + '</b></div>'
      }
      function memSection(title, inner, note, open) {
        return '<details class="q-sec"' + (open ? ' open' : '') + '>'
          + '<summary>' + title
          + (note ? '<span class="q-note">' + note + '</span>' : '') + '</summary>'
          + '<div style="margin-top:7px">' + inner + '</div></details>'
      }
      function renderMemoryPanel() {
        try {
          return renderMemoryPanelInner()
        } catch (eMB) {
          return '<div class="dk-empty">记忆页渲染出错：' + esc(String((eMB && eMB.message) || eMB)) + '（把这句话发给主人就能定位）</div>'
        }
      }
      function renderMemoryPanelInner() {
        if (state.memBusy && !state.memPanel) return '<div class="dk-empty">正在读取数据库记忆…</div>'
        if (state.memErr && !state.memPanel) return '<div class="dk-empty">' + esc(state.memErr) + '</div>'
        var d = state.memPanel
        if (!d) return '<div class="dk-empty">还没有读取 · 点「刷新」</div>'
        if (!d.ok) return '<div class="dk-empty">读取失败：' + esc(((d.errors || []).join('; ')) || '未知') + '</div>'
        // [qqbot-mod] panel-blank：后端返回体可能缺字段（读库超时/刚重启），先补齐再用，避免整页抛错变白
        if (!d.stats || typeof d.stats !== 'object') d.stats = { chatTotal: 0, memTotal: 0, scopes: [] }
        if (!Array.isArray(d.stats.scopes)) d.stats.scopes = []
        if (typeof d.stats.chatTotal !== 'number') d.stats.chatTotal = 0
        if (typeof d.stats.memTotal !== 'number') d.stats.memTotal = 0
        if (d.agent && typeof d.agent !== 'object') d.agent = {}
        if (d.bedrock && !Array.isArray(d.bedrock)) d.bedrock = []
        if (d.insights && !Array.isArray(d.insights)) d.insights = []
        var h = '<div class="dk-row" style="justify-content:space-between;align-items:center">'
          + '<span class="dk-msg">🗄 数据库记忆 · ' + esc(fmtMemAgo(d.ts)) + '更新</span>'
          + '<button class="dk-btn" id="dk-mem-refresh">🔄 刷新</button></div>'
        h += '<div class="dk-row" style="gap:6px;flex-wrap:wrap;margin:6px 0">'
          + '<input class="dk-inp" id="dk-imp-file" placeholder="QQ 导出 txt/json 的完整路径" style="flex:1;min-width:220px">'
          + '<input class="dk-inp" id="dk-imp-peer" placeholder="对方 QQ/昵称（可选）" style="width:150px">'
          + '<input class="dk-inp" id="dk-imp-openid" placeholder="对方 openid（可选，推荐）" style="width:220px">'
          + '<button class="dk-btn" id="dk-imp-go">📥 导入历史</button>'
          + '</div>'
          + '<div class="q-hint" style="margin:0 0 6px">📦 支持 QQ「消息管理器 → 导出消息记录」得到的 <b>.txt</b>，或任意 <b>.json</b>。'
          + '<b>不支持 nt_msg.db / .bak</b>：那是 QQ 的加密数据库，密钥只在 QQ 运行时进程内存里，本插件不解密也不该去拿 —— 请在 QQ 里导出文本后再导入。</div>'
          + '<div style="display:flex;gap:6px;margin:6px 0 2px">'
          + memChip('台账条数', d.stats.chatTotal, '#7c5cff')
          + memChip('提炼记忆', d.stats.memTotal, '#2f9e44')
          + memChip('印象卡', (d.cards || []).length, '#e8590c')
          + memChip('熟识度', (d.familiarity || []).length, '#e64980')
          + memChip('历史切片', (d.digest || []).length, '#1c7ed6')
          + '</div>'
        h += '<div class="q-hint" style="margin:0 0 6px">共 ' + ((d.stats.scopes || []).length) + ' 个会话；点标题可展开/收起；这里看的是数据库里真实存下的内容，不是模型临时编的。</div>'

        // 分身状态
        var ag = d.agent || {}
        var log = (ag.log || [])[0]
        var agTxt = ''
        if (log) {
          agTxt = (log.ok ? '✅ 跑了' : '⚠️ 没跑成')
            + ' · ' + (log.newMessages || 0) + ' 条新消息'
            + ' · 事实 ' + (log.facts || 0) + ' / 印象 ' + (log.cards || 0)
            + (log.relation && (log.relation.delta || log.relation.note) ? ' · 关系 ' + (log.relation.delta > 0 ? '+' : '') + log.relation.delta + (log.relation.note ? '（' + log.relation.note + '）' : '') : '')
            + ' · ' + (log.ms || 0) + 'ms · ' + fmtMemAgo(log.ts)
        } else if (ag.enabled === false) {
          agTxt = '已关闭（memory-config.json → memoryAgent.enabled=false）'
        } else {
          agTxt = '还没有运行记录；攒够 ' + (ag.minNewMessages || 3) + ' 条新消息、间隔 ' + Math.round((ag.intervalMs || 45000) / 1000) + 's 后自动跑'
        }
        var agInner = '<div style="font-size:11px;color:#555;line-height:1.6">'
          + '<div>模型：<b>' + esc(ag.model || '未配置') + '</b>' + (ag.provider ? ' · ' + esc(ag.provider) : '') + '</div>'
          + '<div>最近一次：' + esc(agTxt) + '</div>'
          + ((ag.states || []).length ? '<div style="color:#999">上次尝试：' + esc(fmtMemAgo(ag.states[0].lastAttempt)) + ' · 上次成功：' + esc(ag.states[0].lastRun ? fmtMemAgo(ag.states[0].lastRun) : '还没成功过') + '</div>' : '')
          + '</div>'
        // 🧬 归纳与认知稳定度（类海马体：回放巩固 + 人格漂移护栏）
        // 数据来自 lib/memory-hippo.mjs：gists=归纳片段数，beliefs=信念条目数，
        // stability=100*(1-加权漂移)，越接近 100 说明"对她的认知"没被少数几次对话带跑。
        var hpS = d.hippo || {}
        var drS = d.drift || {}
        var hpRows = (drS.rows || hpS.drift || [])
        var stab = Number(drS.stability != null ? drS.stability : hpS.stability)
        if (!isFinite(stab)) stab = 100
        var alarmN = Number(drS.alarm != null ? drS.alarm : hpS.alarm) || 0
        var lvCls = alarmN > 0 ? 'bad' : (stab >= 82 ? 'ok' : 'warn')
        var lvTxt = alarmN > 0 ? '偏离偏大' : (stab >= 82 ? '稳定' : '需要留意')
        var hpInner = '<div class="q-cards">'
          + '<div class="q-card"><b class="q-num">' + (Number(hpS.gists) || 0) + '</b><i class="q-cap">归纳片段</i></div>'
          + '<div class="q-card"><b class="q-num">' + (Number(hpS.links) || 0) + '</b><i class="q-cap">记忆链接</i></div>'
          + '<div class="q-card"><b class="q-num">' + (Number(hpS.beliefs) || 0) + '</b><i class="q-cap">信念条目</i></div>'
          + '</div>'
          + '<div class="q-meter"><div class="q-meter-t"><span>认知稳定度</span>'
          + '<b class="q-pill ' + lvCls + '">' + Math.round(stab) + ' · ' + lvTxt + '</b></div>'
          + '<div class="q-track"><i class="' + lvCls + '" style="width:' + Math.max(0, Math.min(100, stab)) + '%"></i></div></div>'
        if (hpRows.length) {
          hpInner += '<div class="q-list">'
          for (var hi = 0; hi < Math.min(6, hpRows.length); hi += 1) {
            var hr = hpRows[hi] || {}
            var hv = Number(hr.drift) || 0
            var hc = Math.abs(hv) >= 0.45 ? 'bad' : (Math.abs(hv) >= 0.25 ? 'warn' : 'ok')
            hpInner += '<div class="q-row"><span class="q-k">' + esc(String(hr.key || '')) + '</span>'
              + '<span class="q-v">' + (Number(hr.value) || 0).toFixed(2) + '</span>'
              + '<b class="q-d ' + hc + '">' + (hv > 0 ? '+' : '') + hv.toFixed(2) + '</b></div>'
          }
          hpInner += '</div>'
        } else {
          hpInner += '<div class="q-hint">还没有信念条目 · 多聊几轮（每 12 轮会回放巩固一次）后才会沉淀出来</div>'
        }
        hpInner += '<div class="q-hint">'
          + (Number(hpS.lastReplay) ? '上次回放：' + esc(fmtMemAgo(hpS.lastReplay)) + (hpS.lastReplayDetail ? ' · ' + esc(hpS.lastReplayDetail) : '')
            : '还没有回放过（每 12 轮对话自动跑，或在记忆页手动触发）')
          + '</div>'
        h += memSection('🧬 归纳与认知稳定度', hpInner)
        h += memSection('🧠 记忆分身（本地模型整理）', agInner)

        // 召回轨迹
        var recall = d.recall || []
        var rInner = ''
        if (!recall.length) rInner = '<div style="font-size:11px;color:#999">还没有召回记录（重启后每条消息会记一条）</div>'
        else {
          rInner = recall.slice(0, 6).map(function (r) {
            var st = r.ok ? (r.hits > 0 ? '✅ 命中 ' + r.hits + ' / ' + r.raw : '✅ 查库了，但没命中') : '⚠️ 失败'
            var q = r.query ? ' · "' + esc(r.query) + '"' : ''
            return '<div style="font-size:11px;color:#555;line-height:1.55;border-bottom:1px dashed #f0ecff;padding:3px 0">'
              + st + (r.rewritten ? ' · 本地改写' : '') + ' · ' + (r.ms || 0) + 'ms · ' + esc(fmtMemAgo(r.ts))
              + '<div style="color:#999">' + memScopeLabel(r.scope) + q + '</div></div>'
          }).join('')
        }
        h += memSection('🔎 最近召回（是否真的查了库）', rInner)

        // 提炼记忆
        var mems = d.memories || []
        var mInner = mems.length ? mems.slice(0, 10).map(function (m) {
          return '<div style="font-size:11px;line-height:1.5;border-bottom:1px dashed #f0ecff;padding:3px 0">'
            + '<span style="display:inline-block;background:#eef7ee;color:#2f9e44;border-radius:5px;padding:0 5px;margin-right:4px">' + esc(m.kind) + '</span>'
            + esc(m.text)
            + '<span style="color:#aaa"> · ' + esc(m.subj || memScopeLabel(m.scope)) + ' · ' + esc(fmtMemAgo(m.ts)) + '</span></div>'
        }).join('') : '<div style="font-size:11px;color:#999">还没有提炼出记忆</div>'
        h += memSection('🗂 数据库里的提炼记忆', mInner, '近 ' + mems.length + ' 条')

        // 🔐 隐私与数据主权（2026-10-25）：字段级加密 / 导出 / 彻底删除 / 审计
        // 数据来自 hooks/memory-panel.mjs 的 privacyState/readAudit/exportScope/purgeScope/setEncryption
        var pv = d.privacy || {}
        var aud = d.audit || []
        var pvInner = '<div class="q-hint" style="margin:0 0 4px">落盘状态：<b>' + (pv.encryptAtRest ? '🔒 已加密（AES-256-GCM）' : '未加密（明文）') + '</b>'
          + (pv.keyReady ? ' · 密钥就绪' : '') + '。开关即刻全库转换；密钥在 <b>' + esc(pv.keyFile || '.qqbot/secrets/memory.key') + '</b> —— 丢了密钥 = 记忆读不回来，请勿移动或删除。</div>'
          + '<div class="dk-row" style="gap:6px;margin:4px 0;flex-wrap:wrap">'
          + '<button class="dk-btn ' + (pv.encryptAtRest ? 'no' : 'ok') + '" id="dk-pv-enc" data-on="' + (pv.encryptAtRest ? '1' : '0') + '">' + (pv.encryptAtRest ? '🔓 关闭加密（解回明文）' : '🔒 开启落盘加密') + '</button>'
          + '<input class="dk-inp" id="dk-pv-exp-scope" placeholder="导出的 scope（如 c2c:xxx / group:xxx）" style="flex:1;min-width:180px">'
          + '<button class="dk-btn" id="dk-pv-exp">📤 导出该会话记忆</button>'
          + '</div>'
          + '<div class="dk-row" style="gap:6px;margin:4px 0;flex-wrap:wrap">'
          + '<input class="dk-inp" id="dk-pv-purge-scope" placeholder="要彻底删除的 scope（不可恢复！）" style="flex:1;min-width:180px">'
          + '<button class="dk-btn no" id="dk-pv-purge">🗑 彻底删除该会话</button>'
          + '</div>'
        pvInner += aud.length
          ? '<div style="font-size:11px;color:#555;margin-top:4px">最近操作审计：</div><div style="max-height:120px;overflow:auto;font-size:11px;color:#555;line-height:1.6">'
            + aud.slice(0, 12).map(function (a) {
              return '<div style="border-bottom:1px dashed #f0ecff;padding:2px 0">' + esc(fmtMemAgo(a.at))
                + ' · <b>' + esc(a.action || '') + '</b>' + (a.scope ? ' · ' + esc(a.scope) : '')
                + (a.count ? ' · ' + a.count + ' 条' : '') + '</div>'
            }).join('') + '</div>'
          : '<div class="q-hint">还没有审计记录（导出 / 彻底删除 / 开关加密 / 忘掉单条都会记一笔）</div>'
        h += memSection('🔐 隐私与数据主权', pvInner)

        // 熟识度（与印象卡同源：persona.fam 是唯一事实源）
        var fams = d.familiarity || []
        var bInner = fams.length ? fams.slice(0, 8).map(function (b) {
          return '<div style="margin:5px 0;padding-bottom:5px;border-bottom:1px dashed #f0ecff">'
            + '<div style="font-size:12px;color:#333;font-weight:600">' + esc(b.name || '某人')
            + (b.role ? '<span style="font-weight:400;color:#7048e8;font-size:10px"> · ' + esc(String(b.role).split('·')[0]) + '</span>' : '')
            + '<span style="font-weight:400;color:#e64980;margin-left:6px">' + esc(b.levelLabel || bondPhase(b.a, b.t)) + ' · ' + (b.s || 0) + '/100</span>'
            + '<span style="float:right;font-size:10px;color:#bbb">' + esc(b.source === 'fam' ? '统一记录' : '旧bond迁移') + '</span></div>'
            + memBar('亲近', b.a, 'linear-gradient(90deg,#ff9ec4,#e64980)')
            + memBar('信任', b.t, 'linear-gradient(90deg,#a5d8ff,#4dabf7)')
            + (b.note ? '<div style="font-size:11px;color:#888;margin-top:2px">最近：' + esc(b.note) + '</div>' : '')
            + '</div>'
        }).join('') : '<div style="font-size:11px;color:#999">还没有熟识度记录（聊几轮后由分身更新）</div>'
        h += memSection('💞 熟识度（与印象卡统一存储）', bInner, 'persona.fam，原生 affinity/attitude 只做导入')

        // 历史印象（全库切片）
        var dig = d.digestStates || []
        var dgInner = dig.length ? dig.map(function (x) {
          return '<div style="margin:4px 0;padding-bottom:4px;border-bottom:1px dashed #f0ecff;font-size:11px;color:#555">'
            + '<b style="color:#1c7ed6">' + esc(x.name || x.senderId) + '</b>'
            + (x.scope ? '<span style="color:#aaa;margin-left:4px">' + memScopeLabel(x.scope) + '</span>' : '')
            + ' · ' + (x.sliceCount || x.slices || 0) + ' 片 / 覆盖 ' + (x.covered || 0) + ' 条'
            + ' · 上次 ' + esc(fmtMemAgo(x.lastOk))
            + (x.lastError ? '<span style="color:#c92a2a"> · ' + esc(x.lastError) + '</span>' : '')
            + '<button class="dk-btn" style="float:right;padding:0 6px;height:20px;font-size:10px" data-digest="' + esc(x.senderId) + '" data-scope="' + esc(x.scope || '') + '">重建</button></div>'
        }).join('') : '<div style="font-size:11px;color:#999">还没有历史切片；点下面按钮，用本地模型把全部聊天切片归纳</div>'
        dgInner += '<div class="dk-row" style="margin-top:6px"><button class="dk-btn" id="dk-mem-digest-all">🧩 重建历史印象（主人优先）</button>'
          + '<span style="font-size:10px;color:#aaa;margin-left:6px">' + ((d.jobs && d.jobs.digest && d.jobs.digest.running) ? '正在整理…' : '全库切片，本地模型') + '</span></div>'
        h += memSection('🧩 历史印象（全库高维抽象）', dgInner, '每 60 条一片，可切片保存')

        // 检索模型
        var models = d.models || {}
        var ret = models.retrieval || {}
        var hlt = d.health || {}
        var oms = (hlt.ollamaModels || [])
        function memOpts(cur) {
          var arr = ['local'].concat(oms.map(function (m) { return 'ollama:' + m }))
          if (cur && arr.indexOf(cur) < 0) arr.push(cur)
          return arr.map(function (v) {
            return '<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' + esc(v) + '</option>'
          }).join('')
        }
        var em = d.embedder || {}
        var mdInner = '<div style="font-size:11px;color:#555;line-height:1.7">'
          + '<div>记忆检索：<select id="dk-mem-emb" style="font-size:11px;max-width:230px">' + memOpts(ret.embeddingModel || 'local') + '</select></div>'
          + '<div>表情检索：<select id="dk-mem-sticker-emb" style="font-size:11px;max-width:230px">' + memOpts(ret.stickerEmbeddingModel || ret.embeddingModel || 'local') + '</select></div>'
          + '<div>记忆分身：<select id="dk-mem-agent-model" style="font-size:11px;max-width:230px">' + memOpts(models.agentModel || (models.llm && models.llm.model) || '') + '</select></div>'
          + '<div style="color:#888">当前向量：<b>' + esc(em.model || '未知') + '</b> · ' + esc(em.mode || '') + ' · ' + (em.dim || 0) + ' 维'
          + (em.error ? ' · <span style="color:#e8590c">' + esc(em.error) + '</span>' : '')
          + (models.indexed ? ' · 库内：' + esc(models.indexed.model || '') : '') + '</div>'
          + '<div class="dk-row" style="margin-top:4px"><button class="dk-btn" id="dk-mem-save-models">保存模型</button>'
          + '<button class="dk-btn" id="dk-mem-rebuild">重建向量</button>'
          + '<span style="font-size:10px;color:#aaa;margin-left:6px">' + ((d.jobs && d.jobs.rebuild && d.jobs.rebuild.running) ? '正在重嵌…' : '换模型后需重建') + '</span></div>'
          + '<div style="font-size:10px;color:#aaa">本地 = 插件 ONNX bge-small-zh；ollama:* = 本机 Ollama（nomic-embed-text / bge-m3 等）</div>'
          + '</div>'
        h += memSection('⚙️ 检索与整理模型', mdInner)

        // 印象卡 + 心情
        // [qqbot-mod] impression-v6：我是谁、档案里认的人（host 端 collectMemoryPanel 已按档案归并）
        var per = d.persona || {}
        var perRel = (per.relations || []).filter(function (r) { return r && r.who && r.role && r.who !== '熟人' && r.who !== '陌生人' && r.who !== '饲养员' })
        var cards = d.cards || []
        var moods = d.moods || []
        var cInner = ''
        if (per.name || perRel.length) {
          cInner += '<div style="font-size:10.5px;color:#666;margin-bottom:3px">🫧 我是 ' + esc(per.display || per.name || '小蓝')
            + (perRel.length ? ' · 认的人：' + perRel.map(function (r) { return esc(r.who) + '=' + esc(String(r.role || '').split('·')[0]) }).join('、') : '')
            + (d.cardsMerged ? ' · 已合并 ' + d.cardsMerged + ' 条重复卡' : '')
            + '</div>'
        }
        var _fr = d.freshness || {}
        var _frByName = {}
        ;((_fr.cards) || []).forEach(function (x) { if (x && x.name) _frByName[String(x.name).trim()] = x })
        if (cards.length) cInner += cards.slice(0, 6).map(function (c) {
          var isGlobal = String(c.scope || '') === '__global__'
          return '<div style="font-size:11px;line-height:1.5;border-bottom:1px dashed #f0ecff;padding:2px 0">'
            + '<b style="color:#e8590c">' + esc(c.name || '某人') + '</b>'
            + (c.role ? '<span style="color:#7048e8;font-size:10px"> · ' + esc(String(c.role).split('·')[0]) + '</span>' : '')
            + '：' + esc(c.text)
            + '<span style="color:#aaa"> · ' + (isGlobal ? '个人（跨群统一）' : esc(memScopeLabel(c.scope))) + ' · ' + esc(fmtMemAgo(c.ts))
          + (((_frByName[String(c.name || '').trim()] || {}).stale) ? ' · <span style="color:#e8590c">⚠ ' + esc(_frByName[String(c.name || '').trim()].why || '该更新了') + '</span>' : '')
          + '</span></div>'
        }).join('')
        if (moods.length) {
          var _curMood = moods[0]
          for (var _mi = 0; _mi < moods.length; _mi++) {
            if (String(moods[_mi].scope || '') === String(state.memScope || '')) { _curMood = moods[_mi]; break }
          }
          if (!_curMood.expired && _curMood.scope !== String(state.memScope || '') && moods[0] && moods[0].expired) _curMood = moods[0]
          var _mAge = fmtMemAgo(_curMood.ts)
          cInner += '<div style="font-size:11px;color:#666;margin-top:4px">'
            + (_curMood.expired ? '🌤 上次状态：' + esc(_curMood.text) : '🌤 当前状态：' + esc(_curMood.text))
            + ' <span style="color:#aaa">· ' + esc(_mAge) + '</span>'
            + (_curMood.expired ? ' <span style="color:#e8590c">· 已过期，下次聊完会刷新</span>' : '')
            + '</div>'
        }
        if (!cInner) cInner = '<div style="font-size:11px;color:#999">还没有印象卡</div>'
        // 🧠 保鲜行：卡片该不该更新一眼看见（主人 2026-10-27）
        var _staleN = Number(_fr.staleCount || 0)
        var _moodAge = (_fr.mood && Number(_fr.mood.ageMs) >= 0) ? fmtMemAgo(_fr.mood.ts) : '无'
        cInner += '<div class="dk-row" style="margin-top:6px;align-items:center;gap:6px">'
          + '<span style="font-size:11px;color:' + (_staleN ? '#e8590c' : '#2f9e44') + '">🧠 记忆保鲜：'
          + (_staleN ? _staleN + ' 张卡待更新' : '卡都是新的') + '</span>'
          + '<span style="font-size:10.5px;color:#aaa">状态 ' + esc(_moodAge) + '</span>'
          + '<button class="dk-btn" id="dk-fresh-go" style="height:22px;font-size:11px">🔄 更新印象</button>'
          + '<span id="dk-fresh-hint" style="font-size:10.5px;color:#888"></span>'
          + '</div>'
        h += memSection('🪪 印象卡 / 当下状态', cInner, '', true)

        // B站分享档（主人 2026-10-24：分享要一张卡片；发不出去的也在这里留档）
        var bs = d.biliShares || []
        var bsInner = bs.length ? bs.slice(0, 10).map(function (s) {
          return '<div style="font-size:11px;line-height:1.55;border-bottom:1px dashed #f0ecff;padding:3px 0">'
            + '<b style="color:#1c7ed6">' + esc(s.title || s.bvid || '(视频)') + '</b>'
            + (s.sent ? '<span style="color:#2f9e44;margin-left:6px">已发</span>' : '<span style="color:#e8590c;margin-left:6px">未发（已留档）</span>')
            + '<span style="float:right;color:#bbb">' + esc(fmtMemAgo(s.ts)) + '</span>'
            + '<div style="color:#888">' + (s.owner ? 'UP：' + esc(s.owner) : '') + (s.afterComment ? ' · 评论后分享' : '') + (s.via ? ' · ' + esc(s.via) : '') + '</div>'
            + '<div style="color:#5c7cfa;word-break:break-all">' + esc(s.url || ('https://www.bilibili.com/video/' + (s.bvid || ''))) + '</div>'
            + '</div>'
        }).join('') : '<div style="font-size:11px;color:#999">还没有分享记录；用 bili 工具 action=share 分享一条就会出现在这里</div>'
        h += memSection('📺 B站分享档', bsInner, '每次分享一行；发失败的也留着，方便补发')

        // 最近台账
        var chat = d.chat || []
        var chInner = chat.length ? chat.slice(0, 8).map(function (c) {
          return '<div style="font-size:11px;line-height:1.5;border-bottom:1px dashed #f0ecff;padding:2px 0">'
            + '<b style="color:' + (c.dir === 'out' ? '#2f9e44' : '#555') + '">' + esc(c.sender) + '</b>：' + esc(c.text)
            + '<span style="color:#aaa"> · ' + esc(memScopeLabel(c.scope)) + ' · ' + esc(fmtMemAgo(c.ts)) + '</span></div>'
        }).join('') : '<div style="font-size:11px;color:#999">台账里还没有消息</div>'
        h += memSection('💬 最近聊天台账', chInner, '近 ' + chat.length + ' 条')

        // [qqbot-mod] contact-move（主人 2026-10-27）：群等级列表从记忆页删掉——
        //   特别关心在「💬 聊天」页一键设，清单和 B 站学习记录一起挪到「💠 联系方式」。
        var tiers = d.tiers || {}
        var pri = tiers.priority || []

        // [qqbot-mod] tier-ui-removed：特别关心的编辑入口只在「💬 聊天」页（每条消息 ☆ / 顶部群开关）。
        // ── 🪨 底层信条（主人 2026-10-26）：刻写在她底层的的东西，LLM 只读不可改 ──
        // 数据 d.bedrock；增删必须 confirm:'human'（浮窗是唯一写入口）
        try {
          var _bk = d.bedrock || []
          var _bkInner = _bk.length ? _bk.map(function (b) {
            return '<div style="font-size:11px;line-height:1.6;border-bottom:1px dashed #f0ecff;padding:3px 0;display:flex;gap:6px;align-items:flex-start">'
              + '<span style="flex:1">🪨 ' + esc(b.text) + '</span>'
              + '<a data-bedrock-del="' + esc(b.id) + '" style="color:#c92a2a;cursor:pointer;flex:none" title="删除信条（需确认）">×</a></div>'
          }).join('') : '<div style="font-size:11px;color:#999">（还没刻写）</div>'
          _bkInner += '<div style="font-size:10px;color:#aaa;margin-top:4px">信条存在 secrets/bedrock.json（与密钥同目录），免疫记忆淘汰/去重/误删；她自己学到的东西进下面的学习心得，审查后可「刻为信条」。'
            + '<div style="margin-top:3px">手动刻写：<input id="dk-bedrock-txt" placeholder="一句话信条…" style="font-size:11px;width:56%">'
            + ' <button class="dk-btn" id="dk-bedrock-add" style="padding:0 6px;height:20px;font-size:10px">🪨 刻入</button></div></div>'
          h += memSection('🪨 底层信条（刻写）', _bkInner, 'LLM 只读', true)
        } catch (eBK) {}
        // [qqbot-mod] contact-move：学习心得挪到「💠 联系方式」页（和 B 站学习记录放一起）
        var scopesAll = d.stats.scopes || []
        var btInner = '<div style="font-size:11px;color:#555;display:flex;gap:6px;align-items:center;flex-wrap:wrap">'
          + '模式 <select id="dk-bt-gate" style="font-size:11px"><option value="log">log 只记录</option><option value="block">block 低分不唤醒</option><option value="off">off 关闭评分</option></select>'
          + '门槛 <input id="dk-bt-min" type="number" step="0.05" min="0" max="1" value="0.5" style="width:56px;font-size:11px">'
          + '<button class="dk-btn" id="dk-bt-apply" style="font-size:10px;padding:0 8px;height:22px">应用到选中</button>'
          + '<button class="dk-btn" id="dk-bt-clear" style="font-size:10px;padding:0 8px;height:22px">清除选中覆盖</button>'
          + '<button class="dk-btn" id="dk-bt-all" style="font-size:10px;padding:0 8px;height:22px">全选</button>'
          + '<button class="dk-btn" id="dk-bt-none" style="font-size:10px;padding:0 8px;height:22px">清空</button>'
          + '<span id="dk-bt-hint" style="font-size:10px;color:#888"></span>'
          + '</div><div style="max-height:150px;overflow:auto;margin-top:4px">'
          + (scopesAll.length ? scopesAll.map(function (s) {
            return '<label style="display:flex;align-items:center;gap:6px;font-size:11px;padding:2px 0;border-bottom:1px dashed #f0ecff">'
              + '<input type="checkbox" class="dk-bt-key" value="' + esc(s.scope) + '">'
              + '<span style="flex:1;color:#555">' + memScopeLabel(s.scope) + ' · ' + esc(String(s.scope).replace(/^(group:|c2c:)/, '').slice(0, 12)) + '</span>'
              + '<span style="color:#aaa">' + (s.n || 0) + ' 条</span></label>'
          }).join('') : '<div style="font-size:11px;color:#999">还没有会话记录</div>')
          + '</div><div style="font-size:10px;color:#aaa;margin-top:4px">勾选会话 → 一次写入各自的会话级覆盖（不影响其他会话）。</div>'
        h += memSection('🎚 批量回复门槛（按会话）', btInner, '低分不唤醒，省 token')
        return h
      }
      function memPost(body) {
        return fetch('/api/qqbot-settings/memory-panel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body || {})
        }).then(function (r) { return r.json() }).catch(function () { return null })
      }
      function saveBatchThresholds(clear) {
        var hint = panel ? panel.querySelector('#dk-bt-hint') : null
        var gateEl = panel ? panel.querySelector('#dk-bt-gate') : null
        var minEl = panel ? panel.querySelector('#dk-bt-min') : null
        var keys = []
        Array.prototype.forEach.call(panel ? panel.querySelectorAll('.dk-bt-key:checked') : [], function (el) {
          var v = String(el.value || '').trim()
          if (v) keys.push(v)
        })
        if (!keys.length) { if (hint) hint.textContent = '先勾选会话'; return }
        if (hint) hint.textContent = '保存中…'
        fetch(READ + (state.ns ? '?' + outNsQ() : '')).then(function (r) { return r.json() }).then(function (d) {
          var cur = (d && d.value) || {}
          var lm = Object.assign({}, cur.localModel || {})
          lm.overrides = Object.assign({}, (lm.overrides || {}))
          for (var i = 0; i < keys.length; i += 1) {
            if (clear) delete lm.overrides[keys[i]]
            else lm.overrides[keys[i]] = {
              enabled: true,
              valueGate: gateEl ? gateEl.value : 'log',
              valueMinScore: minEl ? (parseFloat(minEl.value) || 0.5) : 0.5,
            }
          }
          var patch = Object.assign({}, cur, { localModel: lm })
          return fetch(UPDATE, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ns: state.ns || undefined, patch: patch, expectedRevision: d && d.revision }),
          }).then(function (r2) { return r2.json() })
        }).then(function (res) {
          if (res && !res.error) {
            if (hint) hint.textContent = (clear ? '已清除 ' : '已应用 ') + keys.length + ' 个会话 ✓'
          } else if (hint) hint.textContent = '保存失败：' + ((res && res.error) || '未知响应')
        }).catch(function (e) { if (hint) hint.textContent = '保存异常：' + (e && e.message ? e.message : e) })
      }
      function bindMemoryPanel() {
        try {
          var _fb = panel.querySelector('#dk-fresh-go')
          if (_fb) _fb.onclick = function () {
            var hint = panel.querySelector('#dk-fresh-hint')
            if (hint) hint.textContent = '正在更新…（自我卡立刻好，别人的卡要走本地模型，慢一点）'
            _fb.disabled = true
            memPost({ action: 'fresh-refresh', mode: 'stale', budget: 2 }, function (r) {
              _fb.disabled = false
              if (hint) hint.textContent = r && r.ok ? '已交给后台，稍后刷新看结果 ✓' : ('没成功：' + ((r && r.error) || '未知'))
              setTimeout(function () { loadMemoryPanel(true) }, 2500)
            })
          }
        } catch (eFB) {}
        if (!panel) return
        var btn = panel.querySelector('#dk-mem-refresh')
        if (btn) btn.onclick = function () { loadMemoryPanel(true) }
        var imp = panel.querySelector('#dk-imp-go')
        if (imp) imp.onclick = async function () {
          var f = panel.querySelector('#dk-imp-file')
          var p = panel.querySelector('#dk-imp-peer')
          var o = panel.querySelector('#dk-imp-openid')
          var file = (f && f.value || '').trim()
          if (!file) { alert('先填 QQ 导出文件的完整路径'); return }
          imp.disabled = true; imp.textContent = '导入中…'
          try {
            var r = await apiPost('memory-import', { file: file, peer: (p && p.value || '').trim(), peerOpenid: (o && o.value || '').trim() })
            alert((r && r.ok ? '导入完成' : '导入失败') + (r ? ('：' + (r.error || ('新增 ' + (r.added || 0) + ' 条，归档 ' + (r.archived || 0) + ' 条'))) : ''))
            loadMemoryPanel(true)
          } catch (e) { alert('导入异常：' + ((e && e.message) || e)) }
          imp.disabled = false; imp.textContent = '📥 导入历史'
        }
        var all = panel.querySelector('#dk-mem-digest-all')
        if (all) all.onclick = function () {
          all.disabled = true
          all.textContent = '正在切片整理…'
          memPost({ action: 'digest' }).then(function (r) {
            if (!r || !r.ok) { state.memErr = '启动失败：' + ((r && r.error) || '接口没有返回，扩展需 /bot-restart'); paintBody(); return }
            setTimeout(function () { loadMemoryPanel(true) }, 1500)
          })
        }
        Array.prototype.forEach.call(panel.querySelectorAll('[data-digest]'), function (b) {
          b.onclick = function () {
            b.disabled = true
            b.textContent = '…'
            memPost({ action: 'digest', senderId: b.getAttribute('data-digest'), scope: b.getAttribute('data-scope') || '' }).then(function (r) {
              if (!r || !r.ok) { state.memErr = '启动失败：' + ((r && r.error) || '接口没有返回'); paintBody(); return }
              setTimeout(function () { loadMemoryPanel(true) }, 1200)
            })
          }
        })
        var save = panel.querySelector('#dk-mem-save-models')
        if (save) save.onclick = function () {
          var emb = panel.querySelector('#dk-mem-emb')
          var stk = panel.querySelector('#dk-mem-sticker-emb')
          var agt = panel.querySelector('#dk-mem-agent-model')
          memPost({
            action: 'set-models',
            retrieval: {
              embeddingModel: emb ? emb.value : undefined,
              stickerEmbeddingModel: stk ? stk.value : undefined
            },
            agentModel: agt ? agt.value : undefined
          }).then(function (r) {
            if (!r || !r.ok) { state.memErr = '保存失败：' + ((r && r.error) || '接口没有返回'); paintBody(); return }
            loadMemoryPanel(true)
          })
        }
        var reb = panel.querySelector('#dk-mem-rebuild')
        if (reb) reb.onclick = function () {
          reb.disabled = true
          reb.textContent = '重嵌中…'
          memPost({ action: 'rebuild' }).then(function (r) {
            if (!r || !r.ok) { state.memErr = '重建失败：' + ((r && r.error) || '接口没有返回'); paintBody(); return }
            setTimeout(function () { loadMemoryPanel(true) }, 2000)
          })
        }
        // 🔐 隐私卡：开关加密 / 导出 / 彻底删除（双重确认）
        var encBtn = panel.querySelector('#dk-pv-enc')
        if (encBtn) encBtn.onclick = function () {
          var turningOn = encBtn.getAttribute('data-on') !== '1'
          if (!confirm(turningOn
            ? '开启后，记忆正文将以 AES-256-GCM 加密落盘并立即全库转换。\n密钥生成在 .qqbot/secrets/memory.key —— 丢了密钥记忆就读不回。继续？'
            : '关闭后，全部记忆将解密为明文落盘。继续？')) return
          encBtn.disabled = true
          encBtn.textContent = '转换中…'
          memPost({ action: 'encrypt-toggle', on: turningOn }).then(function (r) {
            if (!r || !r.ok) { state.memErr = '操作失败：' + ((r && (r.error || r.reason)) || '接口没有返回'); paintBody(); return }
            state.msg = turningOn ? '已开启落盘加密（全库已转换）' : '已关闭落盘加密（全库已解密）'
            loadMemoryPanel(true)
          })
        }
        var expBtn = panel.querySelector('#dk-pv-exp')
        if (expBtn) expBtn.onclick = function () {
          var el = panel.querySelector('#dk-pv-exp-scope')
          var scope = (el && el.value || '').trim()
          if (!scope) { alert('先填要导出的 scope（在上方「台账」列表里能看到，形如 group:xxx / c2c:xxx）'); return }
          expBtn.disabled = true
          expBtn.textContent = '导出中…'
          memPost({ action: 'export-scope', scope: scope }).then(function (r) {
            expBtn.disabled = false
            expBtn.textContent = '📤 导出该会话记忆'
            if (!r || !r.ok) { alert('导出失败：' + ((r && r.error) || '接口没有返回')); return }
            alert('已导出 ' + (r.total || 0) + ' 条记忆到：\n' + (r.file || ''))
            loadMemoryPanel(true)
          })
        }
        var pgBtn = panel.querySelector('#dk-pv-purge')
        if (pgBtn) pgBtn.onclick = function () {
          var el = panel.querySelector('#dk-pv-purge-scope')
          var scope = (el && el.value || '').trim()
          if (!scope) { alert('先填要彻底删除的 scope（整个会话的记忆/画像/图谱全删，不可恢复）'); return }
          if (!confirm('⚠️ 将彻底删除「' + scope + '」的全部记忆、画像与图谱。\n此操作不可恢复（不进回收站）。确定？')) return
          if (!confirm('再次确认：真的要彻底删除「' + scope + '」吗？')) return
          pgBtn.disabled = true
          pgBtn.textContent = '删除中…'
          memPost({ action: 'purge-scope', scope: scope, confirm: 'purge' }).then(function (r) {
            pgBtn.disabled = false
            pgBtn.textContent = '🗑 彻底删除该会话'
            if (!r || !r.ok) { alert('删除失败：' + ((r && r.error) || '接口没有返回')); return }
            alert('已彻底删除 ' + (r.total || 0) + ' 条记录（审计已记录）')
            loadMemoryPanel(true)
          })
        }
        // 🏷 群等级：一键在「特别关心 / 普通」之间切换
        Array.prototype.forEach.call(panel.querySelectorAll('[data-tier]'), function (b) {
          b.onclick = function () {
            var id = b.getAttribute('data-tier')
            var to = b.getAttribute('data-to') || 'priority'
            b.disabled = true
            memPost({ action: 'set-tier', ids: [id], tier: to }).then(function (r) {
              if (!r || !r.ok) { state.memErr = '设置失败：' + ((r && r.error) || '接口没有返回'); paintBody(); return }
              loadMemoryPanel(true)
            })
          }
        })
        // ── 🪨/📖 自我学习（主人 2026-10-26）：信条增删 + 心得审查 + 自我反思 ──
        Array.prototype.forEach.call(panel.querySelectorAll('[data-bedrock-del]'), function (a) {
          a.onclick = function () {
            if (!confirm('删除这条信条？删了她底层就少一条刻写（不可恢复）。')) return
            memPost({ action: 'bedrock-del', id: a.getAttribute('data-bedrock-del'), confirm: 'human' }).then(function (r) {
              if (!r || !r.ok) { state.memErr = '删除失败：' + ((r && r.error) || '?'); paintBody(); return }
              loadMemoryPanel(true)
            })
          }
        })
        var _bkAdd = panel.querySelector('#dk-bedrock-add')
        if (_bkAdd) _bkAdd.onclick = function () {
          var el = panel.querySelector('#dk-bedrock-txt')
          var txt = String((el && el.value) || '').trim()
          if (!txt) { state.memErr = '先写一句信条'; paintBody(); return }
          if (!confirm('刻入信条：「' + txt + '」？\n信条会常驻她的底层，只有这里能改。')) return
          memPost({ action: 'bedrock-add', text: txt, confirm: 'human' }).then(function (r) {
            if (!r || !r.ok) { state.memErr = '没刻成：' + ((r && (r.reason || r.error)) || '?'); paintBody(); return }
            state.msg = '已刻入'
            loadMemoryPanel(true)
          })
        }
        Array.prototype.forEach.call(panel.querySelectorAll('[data-insight-del]'), function (a) {
          a.onclick = function () {
            if (!confirm('删除这条学习心得？')) return
            memPost({ action: 'insight-del', id: a.getAttribute('data-insight-del'), scope: '__global__' }).then(function (r) {
              if (!r || !r.ok) { state.memErr = '删除失败'; paintBody(); return }
              loadMemoryPanel(true)
            })
          }
        })
        Array.prototype.forEach.call(panel.querySelectorAll('[data-insight-to-bedrock]'), function (a) {
          a.onclick = function () {
            var txt = a.getAttribute('data-text') || ''
            if (!confirm('把这条心得刻为信条？\n「' + txt + '」\n\n刻入后进入她底层（LLM 不可改），确定是你要的吗？')) return
            memPost({ action: 'bedrock-add', text: txt, confirm: 'human' }).then(function (r) {
              if (!r || !r.ok) { state.memErr = '没刻成：' + ((r && (r.reason || r.error)) || '?'); paintBody(); return }
              state.msg = '已刻为信条'
              loadMemoryPanel(true)
            })
          }
        })
        var _reflectBtn = panel.querySelector('#dk-insight-reflect')
        if (_reflectBtn) _reflectBtn.onclick = function () {
          _reflectBtn.disabled = true
          _reflectBtn.textContent = '反思中…'
          memPost({ action: 'self-reflect' }).then(function (r) {
            _reflectBtn.disabled = false
            _reflectBtn.textContent = '🌿 自我反思'
            if (!r || !r.ok) { state.memErr = '反思失败：' + ((r && (r.reason || r.error)) || '模型可能没醒'); paintBody(); return }
            state.msg = '她写下了：「' + String(r.text || '').slice(0, 60) + '」'
            loadMemoryPanel(true)
          })
        }
        // 🎚 批量回复门槛
        // [qqbot-mod] tier-v2：按名字加、候选与聊天行 ⭐ 用事件委托（重渲染不丢绑定）
        try {
          var _tierAsk = function (action, payload) {
            var body = { action: action }
            for (var k in payload) body[k] = payload[k]
            return memPost(body)
          }
          var _afterTier = function (r, okText) {
            var hint = panel.querySelector('#dk-tier-hint')
            if (!r || !r.ok) {
              state.memErr = '没加成：' + ((r && (r.reason || r.error)) || '接口没有返回')
              paintBody()
              return false
            }
            if (hint) hint.textContent = okText || '已保存'
            loadMemoryPanel(true)
            return true
          }
          var _addG2 = panel.querySelector('#dk-tier-add-group')
          if (_addG2) _addG2.onclick = function () {
            var el = panel.querySelector('#dk-tier-group')
            var txt = String((el && el.value) || '').trim()
            if (!txt) { state.memErr = '先填群名（或者从下面的候选里点）'; paintBody(); return }
            _tierAsk('add-tier-by-name', { kind: 'group', text: txt }).then(function (r) { _afterTier(r, '已加入群名单') })
          }
          var _addP2 = panel.querySelector('#dk-tier-add-person')
          if (_addP2) _addP2.onclick = function () {
            var el = panel.querySelector('#dk-tier-person')
            var txt = String((el && el.value) || '').trim()
            if (!txt) { state.memErr = '先填昵称（或者从下面的候选里点）'; paintBody(); return }
            _tierAsk('add-tier-by-name', { kind: 'person', text: txt }).then(function (r) { _afterTier(r, '已加入人名单') })
          }
          if (!panel._tierV2Bound) {
            panel._tierV2Bound = 1
            panel.addEventListener('click', function (ev) {
              var t = ev.target
              var node = t
              for (var i = 0; i < 6 && node && node !== panel; i++) {
                if (node.getAttribute) {
                  var del = node.getAttribute('data-tier-del')
                  if (del) {
                    var kind = node.getAttribute('data-kind') || 'group'
                    ev.preventDefault()
                    _tierAsk(kind === 'person' ? 'set-person-tier' : 'set-tier', { ids: [del], tier: 'clear' })
                      .then(function (r) { _afterTier(r, '已移除') })
                    return
                  }
                  var star = node.getAttribute('data-person-star')
                  if (star) {
                    var k2 = node.getAttribute('data-kind') || (node.getAttribute('data-chat-star') ? 'person' : 'group')
                    var on = node.getAttribute('data-on') === '1'
                      || node.className.indexOf(' on') >= 0
                      || node.textContent.indexOf('★') >= 0
                    ev.preventDefault()
                    _tierAsk(k2 === 'group' ? 'set-tier' : 'set-person-tier', { ids: [star], tier: on ? 'clear' : 'priority' })
                      .then(function (r) {
                        if (!r || !r.ok) { _afterTier(r); return }
                        var hint = panel.querySelector('#dk-tier-hint')
                        if (hint) hint.textContent = on ? '已取消特别关心' : '已设为特别关心'
                        if (node.getAttribute('data-chat-star')) {
                          node.textContent = on ? '☆' : '★'
                          node.className = 'dk-star' + (on ? '' : ' on')
                        } else {
                          node.className = 'dk-tier-cand' + (on ? '' : ' on')
                          node.textContent = (on ? '☆ ' : '★ ') + String(node.textContent || '').replace(/^[★☆]s*/, '')
                        }
                      })
                    return
                  }
                }
                node = node.parentNode
              }
            })
          }
        } catch (eTB) {}
        var btApply = panel.querySelector('#dk-bt-apply')
        if (btApply) btApply.onclick = function () { saveBatchThresholds(false) }
        var btClear = panel.querySelector('#dk-bt-clear')
        if (btClear) btClear.onclick = function () { saveBatchThresholds(true) }
        var btAll = panel.querySelector('#dk-bt-all')
        if (btAll) btAll.onclick = function () {
          Array.prototype.forEach.call(panel.querySelectorAll('.dk-bt-key'), function (el) { el.checked = true })
        }
        var btNone = panel.querySelector('#dk-bt-none')
        if (btNone) btNone.onclick = function () {
          Array.prototype.forEach.call(panel.querySelectorAll('.dk-bt-key'), function (el) { el.checked = false })
        }
      }
      function loadMemoryPanel(force) {
        if (state.memBusy) return
        state.memBusy = true
        state.memErr = ''
        if (state.tab === 'memory') paintBody()
        api('memory-panel', 'limit=30').then(function (d) {
          state.memBusy = false
          if (!d) {
            state.memErr = '接口没有返回：扩展还没重载，请 /bot-restart 后再刷新'
          } else if (!d.ok) {
            state.memPanel = d
            state.memErr = '读取失败：' + (((d.errors || []).join('; ')) || '未知')
          } else {
            state.memPanel = d
          }
          if (state.tab === 'memory') paintBody()
        })
      }
      // ── 模块开关 → 浮窗标签（2026-11-28）────────────────────────────────────
      // 标签清单的唯一来源是 host 的 /api/qqbot-settings/modules（= config/modules.json）。
      // 规则：模块关掉 ⇒ 它的标签**不显示**（不是置灰）；接口读不到时全部显示，
      //   绝不因为接口没起来把浮窗变成空白（兼容旧实例/后端还没重启的情况）。
      var DOCK_TABS = [
        // 2026-11-29 合并（主人要求）：📇 群组管理 + 💠 联系方式 → 一个「群组与联络」；
        //   🎚 模块 → 并入「⚙ 会话设置」。浮窗标签从 10 个减到 7 个，关掉的模块不再留空壳。
        { key: 'roster', label: '📇 群组与联络' },
        { key: 'chat', label: '💬 聊天' },
        { key: 'games', label: '🐋 陪伴' },
        { key: 'memory', label: '🧠 记忆' },
        { key: 'session', label: '⚙ 会话与模块' },
        { key: 'bili', label: '🛰 运营中心' },
        { key: 'video', label: '🎬 创作台' },
        { key: 'llm', label: '🖥 本地模型' },
      ]
      var dockHidden = {}
      var moduleOn = {}          // moduleId -> 是否开启（浮窗内部卡片级显隐用：桌宠/小游戏/面试官）
      // ★ U2-GROUP 2026-12-20：这两个也**不能全局共用一个键**。
      //   它们是 applyModules() 从服务端算出来的"投影缓存"，正常情况下每次打开浮窗都会被重算覆盖，
      //   所以危害只是"切账号瞬间闪一下别人的标签"；但一旦 ns 切了而 /modules 没回来（离线/接口挂），
      //   屏幕上就留着上一个账号的标签和卡片 —— 那已经不是闪一下了。
      //   键名带账号；读不到带账号的键时**不回落到旧全局键**（旧键属于"不知道是谁的"，宁可从空开始）。
      function dockCacheKey(base) { return base + (state.ns ? ':' + state.ns : '') }
      try { var _dh = localStorage.getItem(dockCacheKey('qqs-dock-hidden-tabs')); if (_dh) dockHidden = JSON.parse(_dh) || {} } catch (e) {}
      try { var _mo = localStorage.getItem(dockCacheKey('qqs-dock-modules-on')); if (_mo) moduleOn = JSON.parse(_mo) || {} } catch (e) {}
      function dockTabVisible(k) { return k==='games' || !dockHidden[k] }
      // 模块 → 标签：**同一个标签可能挂多个模块**（桌宠和小游戏都挂在「陪伴」上）。
      // 规则：只要还有一个挂在这个标签上的模块是开的，标签就留着 —— 别因为关掉小游戏把桌宠也弄没了。
      function applyModules(j) {
        if (!j || !j.ok || !Array.isArray(j.modules)) return false
        var declared = {}, onTabs = {}, on = {}
        j.modules.forEach(function (m) {
          if (!m || !m.id) return
          on[m.id] = !!m.enabled
          ;(m.dock || []).forEach(function (k) {
            declared[k] = true
            if (m.enabled) onTabs[k] = true
          })
        })
        var next = {}
        DOCK_TABS.forEach(function (t) {
          if (t.key!=='games' && declared[t.key] && !onTabs[t.key]) next[t.key] = true
        })
        dockHidden = next
        moduleOn = on
        try { localStorage.setItem(dockCacheKey('qqs-dock-hidden-tabs'), JSON.stringify(next)) } catch (e) {}
        try { localStorage.setItem(dockCacheKey('qqs-dock-modules-on'), JSON.stringify(on)) } catch (e) {}
        try { if (state && next[state.tab]) state.tab = 'chat' } catch (e) {}
        return true
      }
      /** 浮窗内部卡片级开关：读不到模块清单时按 fallback 走（不因为接口没起来把卡片全藏了） */
      function modOn(id, fallback) {
        return Object.prototype.hasOwnProperty.call(moduleOn, id) ? moduleOn[id] === true : !!fallback
      }
      function loadModules() {
        // ★ U1-STORE 2026-12-20：模块开关是**每个账号一份**的（.qqbot/modules.state.json
        //   在各自的数据根下）。这里以前不带 ns → 浮窗切到 B 账号，看到和改的都是默认账号。
        return api('modules' + (state.ns ? '?ns=' + encodeURIComponent(state.ns) : '')).then(function (j) {
          if (j && j.ok && Array.isArray(j.modules)) state.modulesData = j
          if (applyModules(j) && open) { try { paintBody() } catch (e) {} }
          return j
        })
      }
      try { loadModules() } catch (eLM) {}

      // ── 🎚 模块页（2026-11-29）：开关必须在浮窗里也点得到 ─────────────────────
      //  主人反馈"根本没有对应的开关"：设置页 ⑬ 在最底下，浮窗里又只有标签显隐。
      //  这里直接把注册表渲染成开关列表（同一份 /modules，不新增数据源）。
      function modulesCardHtml() {
        var d = state.modulesData
        var head = '<div class="dk-row" style="font-weight:700;font-size:13px;gap:8px;align-items:center;flex-wrap:wrap">'
          + '<span>🎚 模块总闸</span>'
          + '<span class="dk-msg" id="dk-mod-state" style="font-size:11px;color:#888">' + (d ? ((d.modules || []).filter(function (m) { return m.enabled }).length + ' / ' + (d.modules || []).length + ' 已开') : '（读取中…）') + '</span>'
          + '<button class="dk-btn" id="dk-mod-reload" style="font-size:11px;padding:1px 8px">🔄 重新读</button>'
          + '<span class="dk-msg" id="dk-mod-hint" style="font-size:11px"></span>'
          + '</div>'
        if (!d || !Array.isArray(d.modules) || !d.modules.length) {
          return head + '<div class="dk-empty">读不到模块清单（host 没重启？重启 DSH 后 /api/qqbot-settings/modules 才有）</div>'
        }
        var groups = (d.groups && d.groups.length) ? d.groups : [{ id: 'core', name: '全部' }]
        var h2 = head + '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.6;margin:2px 0 6px">清单在 config/modules.json（唯一来源）。关掉 = 整块不工作，浮窗标签一起消失（不是置灰）；改完立刻生效，不用重启。外部插件（微信/小天才）在宿主插件页启停。</div>'
        h2 += groups.map(function (g) {
          var list = (d.modules || []).filter(function (m) { return (m.group || 'core') === g.id })
          if (!list.length) return ''
          return '<div style="margin:6px 0 10px">'
            + '<div style="font-size:12px;font-weight:700;color:#495057;margin:0 0 2px">' + esc((g.icon ? g.icon + ' ' : '') + (g.name || g.id)) + '</div>'
            + list.map(function (m) {
              var locked = !m.toggleable
              var on = !!m.enabled
              return '<label style="display:flex;gap:8px;align-items:flex-start;padding:5px 0;border-bottom:1px dashed #f0ecff;cursor:' + (locked ? 'not-allowed' : 'pointer') + ';opacity:' + (locked ? '.72' : '1') + '">'
                + '<input type="checkbox" data-mod="' + esc(m.id) + '"' + (on ? ' checked' : '') + (locked ? ' disabled' : '') + ' style="margin-top:3px">'
                + '<span style="flex:1;min-width:0">'
                + '<span style="font-size:12.5px;font-weight:' + (on ? '600' : '400') + '">' + esc((m.icon ? m.icon + ' ' : '') + m.name) + '</span>'
                + (locked ? ' <span style="font-size:10px;color:#868e96;border:1px solid #dee2e6;border-radius:4px;padding:0 4px">' + (m.managed === 'external' ? '外部插件' : '常开') + '</span>' : '')
                + '<div style="font-size:11px;color:#868e96;line-height:1.5">' + esc(m.desc || '') + '</div>'
                + (m.effect ? '<div style="font-size:10px;color:' + (on ? '#868e96' : '#e8590c') + ';line-height:1.5">' + (on ? '开启时：' : '关掉后：') + esc(m.effect) + '</div>' : '')
                + '</span></label>'
            }).join('')
            + '</div>'
        }).join('')
        return h2
      }
      function bindModules() {
        var hint = panel ? panel.querySelector('#dk-mod-hint') : null
        var rb = panel ? panel.querySelector('#dk-mod-reload') : null
        if (rb) rb.onclick = function () { try { loadModules() } catch (e) {} }
        Array.prototype.forEach.call(panel ? panel.querySelectorAll('[data-mod]') : [], function (cb) {
          if (cb.disabled) return
          cb.onchange = function () {
            var id = cb.getAttribute('data-mod')
            var want = !!cb.checked
            cb.disabled = true
            if (hint) { hint.style.color = '#868e96'; hint.textContent = '切换中…' }
            apiPost('modules', state.ns ? { id: id, enabled: want, ns: state.ns } : { id: id, enabled: want }).then(function (j) {
              cb.disabled = false
              if (!j || !j.ok) {
                cb.checked = !want
                if (hint) { hint.style.color = '#e03131'; hint.textContent = '失败：' + ((j && j.error) || '未知') }
                return
              }
              // ★ U1-STORE：服务端现在把「写进去了」和「真生效了」分开报（applied / pending）。
              //   以前不管怎样都写"立刻生效"—— pending 时这句就是假话，主人会以为已经关了。
              var real = (typeof j.enabled === 'boolean') ? j.enabled : want
              if (real !== want) { cb.checked = real }
              if (hint) {
                var label = (real ? '已开启 ' : '已关闭 ') + id
                if (real !== want) { hint.style.color = '#e03131'; hint.textContent = '没落盘：磁盘上还是' + (real ? '开' : '关') }
                else if (j.pending) { hint.style.color = '#e8590c'; hint.textContent = label + ' · 已保存，等待重启生效' }
                else if (j.applied === false) { hint.style.color = '#e8590c'; hint.textContent = label + ' · 已保存，运行时未确认' }
                else { hint.style.color = '#2f9e44'; hint.textContent = label + ' · 立刻生效' }
              }
              var st = panel ? panel.querySelector('#dk-mod-state') : null
              api('modules' + (state.ns ? '?ns=' + encodeURIComponent(state.ns) : '')).then(function (nj) {
                if (nj && nj.ok) {
                  state.modulesData = nj
                  applyModules(nj)
                  if (st) st.textContent = ((nj.modules || []).filter(function (m) { return m.enabled }).length + ' / ' + (nj.modules || []).length + ' 已开')
                  try { paintBody() } catch (e) {}
                }
              })
            }).catch(function (e) {
              cb.disabled = false; cb.checked = !want
              if (hint) { hint.style.color = '#e03131'; hint.textContent = '失败：' + ((e && e.message) || e) }
            })
          }
        })
      }
      // [qqbot-mod] panel-crash 渲染兜底：paintBody 里任何一处 undefined 都会让整个 dock 变空白
      function paintBody() {
        try {
          // 断路器：2 秒内重绘超过 8 次，判定为死循环，直接停手（宁可画面旧，也不刷屏）
          var _now = Date.now()
          if (!state._paintMarks) state._paintMarks = []
          state._paintMarks = state._paintMarks.filter(function (t) { return _now - t < 2000 })
          state._paintMarks.push(_now)
          if (state._paintMarks.length > 8) {
            if (!state._paintWarned) {
              state._paintWarned = true
              try { console.warn('[qqbot] paintBody 疑似死循环，已临时停手：' + state._paintMarks.length + ' 次/2s') } catch (eW) {}
            }
            return
          }
          state._paintWarned = false
          return paintBodyInner()
        } catch (ePB) {
          try {
            var _pb = panel.querySelector('.dk-b')
            var _pbMsg = String((ePB && (ePB.stack || ePB.message)) || ePB || '未知错误')
            if (_pb) {
              _pb.innerHTML = '<div class="dk-empty" style="white-space:pre-wrap;line-height:1.5">'
                + '这块渲染出错了（不是数据没了）：\n' + esc(_pbMsg.slice(0, 600))
                + '\n\n把这段发给主人就能修。</div>'
            }
            try { console.error('[qqbot-mod] panel-crash', ePB) } catch (e1) {}
          } catch (e2) {}
          return
        }
      }
      function paintBodyInner() {
        if (!panel || !open) return
        var b = panel.querySelector('.dk-b')
        if (!b) return
        var groupOpts = state.groups.map(function (g) {
          var tail = g.gid.length > 8 ? '…' + g.gid.slice(-6) : g.gid
          var label = g.name ? (g.name + ' (' + tail + ')') : ('群 ' + tail)
          return '<option value="' + esc(g.gid) + '"' + (g.gid === state.gid ? ' selected' : '') + '>' + esc(label) + (g.from ? ' [' + g.from + ']' : '') + '</option>'
        }).join('')
        var groupSelHtml = '<select class="qqs-sel" id="dk-gid" style="min-width:220px">' + (groupOpts || '<option value="">暂无群(可于下方登记)</option>') + '</select>'
        var c2cOpts = state.c2cs.map(function (c) {
          var tail = c.id.length > 8 ? '…' + c.id.slice(-6) : c.id
          var label = c.name ? (c.name + ' (' + tail + ')') : ('私聊 ' + tail)
          return '<option value="' + esc(c.id) + '"' + (c.id === state.sendTo ? ' selected' : '') + '>' + esc(label) + '</option>'
        }).join('')
        // 标签由模块注册表驱动：关掉的模块不渲染标签（chat 恒在，最少留一个可用页）
        if (!dockTabVisible(state.tab)) state.tab = 'chat'
        var tabs = '<div class="dk-tab">'
          + DOCK_TABS.filter(function (t) { return dockTabVisible(t.key) }).map(function (t) {
            return '<button data-t="' + t.key + '" class="' + (state.tab === t.key ? 'on' : '') + '">' + t.label + '</button>'
          }).join('')
          + '</div>'
        var body = tabs
        var status = state.msg ? '<div class="dk-msg" style="color:#2f9e44;margin:4px 0">' + esc(state.msg) + '</div>' : ''
        if (!state.ns || state.accts.length === 0) {
          body += '<div class="dk-empty">还没有配置机器人账号 → 到「账号与预设」页添加后再回来</div>'
        } else if (state.tab === 'send') {
          // 🎯 选目标(2026-09-10 主人要求): 把原「发送消息」改成勾选式的目标选择器,
          // 分组(群/私聊)+搜索, 与「📇 群组管理」共用同一份勾选(state.rosterSel) → 供 📢 广播 群发。
          body += groupSubTabsHtml()
          body += sendSubTabs()
          body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:4px 0 2px">🎯 选目标(勾选后到「📢 广播」群发)</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;line-height:1.5">勾选要群发的 <b>👥群 / 👤私聊</b> 对象(与「📇 群组管理」共用同一份勾选)。可用 <b>🗂 分组</b> 把常用目标归组(仿 QQ 分组), 选好切到 <b>📢 广播</b> 发送。</span></div>'
          // 🗂 分组栏(仿 QQ 下拉分组 + 编辑, 2026-09-10 主人要求)
          var tg = (state.tgGroups || []).filter(function (g2) { return g2 && g2.id })
          body += '<div class="dk-row" style="gap:6px;margin:2px 0;flex-wrap:wrap">'
            + '<span style="font-size:12px;color:#666;flex:none">🗂 分组:</span>'
            + '<select class="qqs-sel" id="dk-tg-sel" style="min-width:140px">'
            + '<option value="">全部目标</option>'
            + tg.map(function (g2) { return '<option value="' + esc(g2.id) + '"' + (state.tgCur === g2.id ? ' selected' : '') + '>' + esc(g2.name || g2.id) + '（' + ((g2.members || []).length) + '）</option>' }).join('')
            + '</select>'
            + '<button class="dk-btn" id="dk-tg-new">➕ 新建分组</button>'
            + '<button class="dk-btn" id="dk-tg-rename"' + (state.tgCur ? '' : ' disabled') + '>✏️ 改名</button>'
            + '<button class="dk-btn no" id="dk-tg-del"' + (state.tgCur ? '' : ' disabled') + '>🗑 删除</button>'
            + '</div>'
          // ★ U2-GROUP：同步状态要能看见。以前这里永远是"分组已存到 host"，
          //   而实际 POST 打到了 "[object Promise]" —— 一次都没成功过，主人却毫不知情。
          body += '<div class="dk-row"><span class="dk-msg" id="dk-tg-sync" style="font-size:11px;'
            + (state.tgSyncErr ? 'color:#e03131' : 'color:#868e96;display:none') + '">' + esc(state.tgSyncErr || '') + '</span></div>'
          body += '<div class="dk-row" style="gap:6px;margin:0 0 4px;flex-wrap:wrap">'
            + '<button class="dk-btn ok" id="dk-tg-add"' + (state.tgCur ? '' : ' disabled') + ' title="把上面勾选的目标加入当前分组">➕ 勾选的加入本组</button>'
            + '<button class="dk-btn" id="dk-tg-remove"' + (state.tgCur ? '' : ' disabled') + ' title="把勾选的从当前分组移出">➖ 从本组移出</button>'
            + '<button class="dk-btn" id="dk-tg-pickall"' + (state.tgCur ? '' : ' disabled') + ' title="勾选当前分组的全部成员">☑ 选中本组</button>'
            + '<span class="dk-msg" style="font-size:11px;color:#888">分组已存到 host(与 AI 共用): 直接说"发给【分组名】"即可群发</span>'
            + '</div>'
          body += '<div class="dk-row">范围: '
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="radio" name="dk-rscope" value="all"' + (state.rosterScope === 'all' ? ' checked' : '') + '> 全部</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="radio" name="dk-rscope" value="c2c"' + (state.rosterScope === 'c2c' ? ' checked' : '') + '> 👤 私聊过的人</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="radio" name="dk-rscope" value="group"' + (state.rosterScope === 'group' ? ' checked' : '') + '> 👥 群</label>'
            + '<span style="flex:1"></span>'
            + '<button class="dk-btn" id="dk-roster-refresh" title="重新拉取群注册表+聊天台账">🔄 刷新</button></div>'
          body += '<div class="dk-row" style="margin:2px 0 4px">'
            + '<input class="qqs-txt" id="dk-roster-q" placeholder="🔍 搜群名/昵称/ID…" value="' + esc(state.rosterQ || '') + '" style="flex:1;box-sizing:border-box;font-size:12px;padding:4px 8px">'
            + '<span class="dk-msg" id="dk-roster-stat" style="white-space:nowrap"></span></div>'
          body += '<div class="dk-row" style="margin:0 0 4px">'
            + '<button class="dk-btn" id="dk-roster-all">全选(当前范围)</button>'
            + '<button class="dk-btn" id="dk-roster-clear">清空</button>'
            + '<span class="dk-msg" style="flex:1;text-align:right;color:#2f9e44">已选 ' + rosterSelN() + ' 个</span>'
            + '<button class="dk-btn ok" id="dk-pick-goto">📢 去广播 →</button></div>'
          body += '<div class="dk-list" id="dk-roster-list"></div>'
        } else if (state.tab === 'chat') {
          body += '<div class="dk-row">目标类型: '
            + '<label style="display:inline-flex;align-items:center;gap:4px"><input type="radio" name="dk-scope" value="group"' + (state.sendScope !== 'c2c' ? ' checked' : '') + '> 群聊</label> '
            + '<label style="display:inline-flex;align-items:center;gap:4px"><input type="radio" name="dk-scope" value="c2c"' + (state.sendScope === 'c2c' ? ' checked' : '') + '> 私聊</label></div>'
          body += '<div class="dk-row" style="margin:2px 0 4px">'
            + '<input class="qqs-txt" id="dk-target-search" placeholder="' + (state.sendScope === 'c2c' ? '🔍 搜私聊对象(昵称/ID)…' : '🔍 搜群(备注/昵称/ID)…') + '" value="' + esc(state.targetQ || '') + '" style="width:100%;box-sizing:border-box;font-size:12px;padding:4px 8px">'
            + '<span class="dk-msg" id="dk-target-count"></span></div>'
          var chatTargetSel = state.sendScope === 'c2c'
            ? '<select class="qqs-sel" id="dk-c2c" style="min-width:220px">' + (c2cOpts || '<option value="">暂无私聊对象</option>') + '</select>'
            : groupSelHtml
          body += '<div class="dk-row" id="dk-target-row">' + chatTargetSel + '</div>'
          body += '<div class="dk-chat-wrap">'
            + '<div class="dk-chat-head">'
            + '<button class="dk-btn ok" id="dk-chat-refresh">🔄 刷新</button>'
            + '<button class="dk-btn" id="dk-chat-companion" title="打开陪伴，不自动带入聊天记录">🐋 陪伴</button>'
            + (modOn('interview',false)?'<button class="dk-btn" id="dk-chat-face" title="打开面对面闲聊">面对面</button>':'')
            + '<button class="dk-btn" id="dk-chat-grouptier" disabled>读取权限…</button>'
            + '<button class="dk-btn" id="dk-care-list">⭐ 群 / 人</button>'
            + '<span class="dk-msg" id="dk-chat-status" style="flex:1">QQ 会话记录(注入/系统文本已滤)</span>'
            + '</div>'
            + '<div id="dk-care-info" style="max-height:120px;overflow:auto;flex:none;font-size:12px;line-height:1.8" aria-live="polite"></div>'
            + '<div class="dk-chat-box" id="dk-chat-box"></div>'
            + '<button class="dk-jump-latest" id="dk-jump-latest" title="跳到最新消息">↓ 最新</button>'
            + '</div>'
          // QQ 风格输入栏: 文本发送; bbcode [MEDIA:图片|路径/链接] 支持本地图与网络图
          body += '<div class="dk-composer">'
            + '<div class="dk-at-pop" id="dk-at-pop"></div>'
            + '<textarea id="dk-chat-input" rows="2" placeholder="输入文字发送(群聊敲 @ 可搜成员); 📷插图/📎文件 把本地路径或网络链接变成 [MEDIA:图片|来源]">' + esc(state.chatText) + '</textarea>'
            + '<div class="dk-cbar">'
            + '<button class="dk-btn" id="dk-chat-ins" title="发送后写一条「用户代你发送」模拟消息进 bot 上下文(web 流可见)">🧠 ' + (state.chatIns ? '记入上下文' : '不记上下文') + '</button>'
            + '<span class="dk-msg" id="dk-chat-cnt" style="color:#b3b7bd">0/2000</span>'
            + '<span style="flex:1"></span>'
            + '<input type="file" id="dk-chat-file" multiple hidden>'
            + '<button class="dk-btn" id="dk-chat-add-file" title="选择本机文件(小文件自动上传, 大文件请直接输入本机路径)">📎 文件</button>'
            + '<button class="dk-btn" id="dk-chat-add-img" title="插入图片: 弹窗输入本机路径或网络图片地址 → 自动变成 [MEDIA:图片|来源]">📷 插图</button>'
            + '<button class="dk-send" id="dk-chat-send">发送</button>'
            + '</div>'
            + '</div>'
        } else if (state.tab === 'memory') {
          // 🧠 记忆页：数据来自 hooks/memory-panel.mjs（只读接口）
          body += renderMemoryPanel()
        } else if (state.tab === 'join') {
          body += groupSubTabsHtml()
          body += '<div class="dk-row">目标群: ' + groupSelHtml
            + '<button class="dk-btn" id="dk-refresh-join">🔄 刷新</button>'
            + '<span class="dk-msg">机器人需为群管理员; 通过/拒绝直接生效</span></div>'
          body += '<div class="dk-list" id="dk-join-list"></div>'
        } else if (state.tab === 'mute') {
          // 🔨 锤子（2026-10-02 主人定）：原「禁言」升级成一个锤子，下面分两个子标签
          var hsub = state.hammerSub || 'mute'
          body += groupSubTabsHtml()
          body += '<div class="dk-row" style="gap:6px;margin:2px 0">'
            + '<button class="dk-btn' + (hsub === 'mute' ? ' ok' : '') + '" data-hsub="mute">🔇 禁言</button>'
            + '<button class="dk-btn' + (hsub === 'kick' ? ' ok' : '') + '" data-hsub="kick">👢 踢人</button>'
            + '<button class="dk-btn' + (hsub === 'auto' ? ' ok' : '') + '" data-hsub="auto">♻️ 自动撤回</button>'
            + '</div>'
          if (hsub === 'mute') {
            body += '<div class="dk-row">目标群: ' + groupSelHtml
              + '<button class="dk-btn" id="dk-refresh-mute">🔄 刷新</button></div>'
            body += '<div class="dk-msg">全员禁言: 官方接口未开放 · 只能操作普通成员(群主/管理员不可禁)</div>'
            body += '<div style="font-weight:700;font-size:13px;margin:8px 0 4px">① 禁言成员(机器人见过的)</div>'
            body += '<div class="dk-list" id="dk-member-list"></div>'
            body += '<div style="font-weight:700;font-size:13px;margin:8px 0 4px">② 正在禁言中</div>'
            body += '<div class="dk-list" id="dk-mute-list"></div>'
          } else if (hsub === 'kick') {
            body += hammerKickHtml()
          } else {
            body += hammerAutoRecallHtml()
          }
        } else if (state.tab === 'roster') {
          body += groupSubTabsHtml()
          body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:2px 0">📇 会话台账:机器人聊过的对象</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;line-height:1.5">👤 = 私聊过的人(有 c2c 会话,可直接发消息) · 👥 = 群(群成员≠私聊对象: 群里见过≠能私聊,只能群内@)</span></div>'
          body += '<div style="border:1px solid #e2d9ff;border-radius:8px;padding:6px 8px;margin:2px 0 6px;background:#faf8ff">'
            + '<div class="dk-row" style="margin:0"><b style="font-size:13px">🎯 群组管理器(M2)</b>'
            + '<span class="dk-msg" style="flex:1" id="dk-hub-status">' + hubStatusText() + '</span>'
            + '<button class="dk-btn ok" id="dk-hub-set"' + (state.hubBusy ? ' disabled' : '') + ' title="把当前 web 会话设为群组管理器: 各群群事件(入群申请/新成员加入/被拉群)将汇总注入此会话">📌 设为本会话</button>'
            + '<button class="dk-btn" id="dk-hub-clear"' + (state.hubSid ? '' : ' disabled') + '>取消</button></div>'
            + '<div class="dk-msg" id="dk-hub-hint" style="color:#2f9e44"></div></div>'
          // ⚙ 群组设置(热更新): 群管理开关 + 入群申请轮询 —— 集中在此, 保存即 live 生效
          body += '<div style="border:1px solid #e2d9ff;border-radius:8px;padding:6px 8px;margin:2px 0 6px;background:#faf8ff">'
            + '<div class="dk-row" style="margin:0"><b style="font-size:13px">⚙ 群组设置(热更新)</b>'
            + '<span class="dk-msg" style="flex:1" id="dk-ga-hint"></span></div>'
            + '<div class="dk-row" style="gap:8px;flex-wrap:wrap">'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="checkbox" id="dk-ga-enabled"' + (state.gaEnabled ? ' checked' : '') + '> 群管理</label>'
  + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px" title="实时接收入群申请事件(GROUP_JOIN_REQUEST)；需先在 QQ 开放平台开通该事件，否则机器人会连不上；打开后需重启生效"><input type="checkbox" id="dk-ga-watch"' + (state.gaWatch ? ' checked' : '') + '>实时入群事件(需平台开通·重启生效)</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="checkbox" id="dk-ga-poll"' + (state.gaPoll ? ' checked' : '') + '> 轮询审批</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="checkbox" id="dk-ga-pollwake"' + (state.gaPollWake ? ' checked' : '') + '> 唤醒AI</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="checkbox" id="dk-ga-hubnotify"' + (state.gaHubNotify ? ' checked' : '') + '> 注入群管会话</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px" title="取消勾选=只注入群组管理器会话, 普通群会话不再收到审批提醒"><input type="checkbox" id="dk-ga-notifygroup"' + (state.gaNotifyGroup ? ' checked' : '') + '> 通知普通群</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px" title="唤醒申请所在群会话的AI处理审批(与「唤醒AI」分开设置, 2026-09-11 主人要求)"><input type="checkbox" id="dk-ga-wakegroup"' + (state.gaWakeGroup ? ' checked' : '') + '> 唤醒普通群AI</label>'
            + '</div>'
            + '<div class="dk-row" style="gap:8px;flex-wrap:wrap">'
            + '<span style="font-size:12px;color:#666;display:inline-flex;align-items:center;gap:4px">间隔 <input type="number" id="dk-ga-interval" min="1" value="' + (state.gaInterval || 5) + '" style="width:52px;font-size:12px;padding:2px 4px"> 分钟</span>'
            + '<span style="font-size:12px;color:#666;display:inline-flex;align-items:center;gap:4px">攒够<input type="number" id="dk-ga-mincount" min="1" value="' + (state.gaMinCount || 1) + '" style="width:44px;font-size:12px;padding:2px 4px">个才提醒</span>'
            + '<button class="dk-btn ok" id="dk-ga-save" style="margin-left:auto">💾 保存设置</button>'
            + '</div>'
            + '<div class="dk-msg" style="line-height:1.5;color:#888">轮询=定时拉各群审批列表, 有新增就唤醒AI提醒你(默认1个也报, 不攒死); 大量申请靠轮询周期自然攒批。保存即热更新, 不用重启。</div>'
            + '</div>'
          body += '<div class="dk-row">范围: '
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="radio" name="dk-rscope" value="all"' + (state.rosterScope === 'all' ? ' checked' : '') + '> 全部</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="radio" name="dk-rscope" value="c2c"' + (state.rosterScope === 'c2c' ? ' checked' : '') + '> 👤 私聊过的人</label>'
            + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="radio" name="dk-rscope" value="group"' + (state.rosterScope === 'group' ? ' checked' : '') + '> 👥 群</label>'
            + '<span style="flex:1"></span>'
            + '<button class="dk-btn" id="dk-roster-refresh" title="重新拉取群注册表+聊天台账">🔄 刷新</button></div>'
          body += '<div class="dk-row" style="margin:2px 0 4px">'
            + '<input class="qqs-txt" id="dk-roster-q" placeholder="🔍 搜昵称/群名/ID…" value="' + esc(state.rosterQ || '') + '" style="flex:1;box-sizing:border-box;font-size:12px;padding:4px 8px">'
            + '<span class="dk-msg" id="dk-roster-stat" style="white-space:nowrap"></span></div>'
          body += '<div class="dk-row" style="margin:0 0 4px">'
            + '<button class="dk-btn" id="dk-roster-all">全选(当前范围)</button>'
            + '<button class="dk-btn" id="dk-roster-clear">清空</button>'
            + '<span class="dk-msg" style="flex:1;text-align:right;color:#2f9e44">已选 ' + rosterSelN() + ' 个</span>'
            + '<button class="dk-btn ok" id="dk-roster-send">🚀 群发勾选项</button>'
            + '<button class="dk-btn no" id="dk-roster-recall" title="撤回这些目标最近一条广播消息(2 分钟内有效); 不用去任务列表翻 task_id">↩ 撤回勾选项最近消息</button></div>'
          body += '<div class="dk-row"><span class="dk-msg" id="dk-roster-hint" style="color:#2f9e44;font-size:12px"></span></div>'
          body += '<div class="dk-list" id="dk-roster-list"></div>'
          // ── M3 群发面板(与「📤 群发 · 广播」子页共用, 2026-09-10 抽成 broadcastPanel) ──
          body += broadcastPanel()
          // ── 2026-11-29：原「💠 联系方式」页整块并进来（群组管理 + 联络 = 一页） ──
          var om = state.outMode || 'adaptive'
          if (om === 'nothink') body += '<div class="dk-msg" style="color:#c23131;margin:2px 0">⚠️ 当前为「完全不思考」(设置页开启): QQ 入站不唤醒 AI。发 /outmode adaptive 可唤醒。</div>'
          body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:12px 0 2px">⇄ 出站方式(保存即热更新,不用重启)</div>'
          body += '<div class="dk-row">'
            + ['adaptive','detail','passive','silent'].map(function (m2) { return '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px;color:#333"><input type="radio" name="dk-outmode" value="' + m2 + '"' + (om === m2 ? ' checked' : '') + '> ' + (m2==='adaptive' ? '适配主动(推荐默认)' : (m2==='detail' ? '详细主动(连工具调用一起推)' : (m2==='passive' ? '被动(只回最后一句)' : '完全不出站(静默)'))) + '</label>' }).join('')
            + '</div>'
          body += '<div class="dk-msg" style="line-height:1.6">适配主动=和QQ有关的会话回复都发到QQ: 刚收到真人消息时前5条带引用回你(能看到回的是哪句), 第6条起自动转独立新消息, 连发不被QQ吞; 定时/后台等没有新真人消息的主动推送也走独立消息。'
          body += '详细主动=聊天行为与适配主动完全一样, 但额外把 AI 的工具调用(🔧 工具调用)与工具结果也推到 QQ —— 能在 QQ 上看她正在干什么; 消息会明显变多, 看完记得切回适配主动。'
          body += '被动=始终以「回复你那条」发出, 连发约4~5条后会被QQ吞掉。完全不出站=本机静默, 不向QQ发任何回复(AI 可用工具随时切回)。本开关对纯web(没绑QQ)的会话不生效。</div>'
          body += '<span class="dk-msg" id="dk-out-hint" style="color:#2f9e44;margin:4px 0"></span>'
          body += contactHtml()
        } else if (state.tab === 'broadcast') {
          // 📢 广播子页(2026-09-10 主人要求: 群发并入「📤 群发」主标签; 目标复用 📇群组管理 的勾选)
          body += sendSubTabs()
          body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:4px 0 2px">📢 群发广播</div>'
          var btg = rosterSelectedTargets()
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;line-height:1.5">目标来自「📇 群组管理」里勾选的对象(当前已选 <b>' + btg.length + '</b> 个)。群发<b>一律二次确认</b>, 发送后 2 分钟内可逐目标撤回; 任务后台串行推进(天然限频)。</span></div>'
          body += '<div class="dk-row" style="gap:6px;flex-wrap:wrap">'
            + '<button class="dk-btn" id="dk-bc-goto">📇 去勾选目标</button>'
            + '<button class="dk-btn ok" id="dk-roster-send"' + (btg.length ? '' : ' disabled') + ' title="把勾选的目标纳入群发">🚀 群发勾选项</button>'
            + '<button class="dk-btn no" id="dk-roster-recall" title="撤回这些目标最近一条广播消息(2 分钟内有效)">↩ 撤回勾选项最近消息</button>'
            + '</div>'
          body += '<div class="dk-row"><span class="dk-msg" id="dk-roster-hint" style="color:#2f9e44;font-size:12px"></span></div>'
          if (btg.length) {
            body += '<div class="dk-item" style="border:1px solid #eef7ee;border-radius:6px;margin:4px 0;padding:3px 6px;max-height:16vh;overflow:auto">'
            btg.forEach(function (t2) {
              body += '<div style="font-size:11px;color:#555;line-height:1.5">' + (t2.scope === 'group' ? '👥' : '👤') + ' ' + esc(t2.name || String(t2.peerId).slice(0, 12)) + ' <span style="color:#aaa">…' + esc(String(t2.peerId).slice(-6)) + '</span></div>'
            })
            body += '</div>'
          }
          body += broadcastPanel()
        } else if (state.tab === 'bili') {
          // [qqbot-mod] ops-vs-creator 2026-11-16：出图/视频/历史任务/投稿搬去「🎬 创作台」
          body += accountsHtml()
          body += '<div class="dk-msg" style="font-size:11.5px;color:#667085;margin:4px 0">🖼 出图 · 🎞 视频 · 📚 历史任务 · 📤 投稿都搬到「🎬 创作台」了；这一页只留账号、评论、动态、直播。</div>'
          // [qqbot-mod] live 2026-11-07：直播（B 站社区长连）卡片
          body += liveCardHtml()
          // [qqbot-mod] ops-center 2026-10-30：评论中心并入运营中心 + 发动态入口
          body += commentCenterHtml()
          body += dynPostHtml()
          body += privateArchiveHtml()
        } else if (state.tab === 'video') {
          // 2026-12-26 创作台布局整理：只留主流程在前（评论创作 → 自动回复 → 视频制作），
          //   发布表单与出片参数折叠收纳；账号登录只在「🛰 运营中心」渲染，不再重复塞进创作台。
          body += '<div class="dk-row" style="font-weight:700;font-size:13px">🎬 创作台<span style="font-weight:400;font-size:11px;color:#888;margin-left:8px">贴链接出评论/笔记 · 自动回复评论在这里开关 · 账号登录在「🛰 运营中心」</span></div>'
          // ① 视频评论创作
          body += '<div style="border:1px solid #e9ecef;border-radius:10px;background:#fff;padding:9px 10px;margin:6px 0">'
            + '<div style="font-weight:700;font-size:12.5px;margin-bottom:5px">🎞 视频评论创作</div>'
            + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center">'
            + '<select class="qqs-sel" id="dk-vr-plat" style="min-width:90px"><option value="bili">B站</option><option value="douyin">抖音</option></select>'
            + '<input class="qqs-txt" id="dk-vr-url" placeholder="视频链接 / 分享文本整段粘 / 留空点🎲随机(仅B站)" style="flex:1;min-width:200px;font-size:12px">'
            + '<button class="dk-btn ok" id="dk-vr-go">⬇ 拉取</button>'
            + '<button class="dk-btn" id="dk-vr-random">🎲 随机</button>'
            + '</div>'
            + '<div id="dk-vr-out" class="dk-msg" style="font-size:12px;line-height:1.6;margin:4px 0">（还没拉过视频）</div>'
            + '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center;margin-top:2px">'
            + '<span style="font-size:11px;color:#666">分享到群(群ID,逗号隔开):</span>'
            + '<input class="qqs-txt" id="dk-vr-gids" placeholder="如 group:29CE14…,group:xx（留空=不分享）" style="flex:1;min-width:180px;font-size:11px">'
            + '<button class="dk-btn" id="dk-vr-notes-btn">📝 笔记本</button>'
            + '</div>'
            + '<div id="dk-vr-notes" style="font-size:11px;color:#555;line-height:1.5;margin-top:4px;display:none;max-height:180px;overflow:auto"></div>'
            + '</div>'
          // ② 自动回复评论开关（2026-12-26：B站评论 / 抖音评论和@ 各自独立开关）
          body += '<div style="border:1px solid #e9ecef;border-radius:10px;background:#fff;padding:9px 10px;margin:6px 0">'
            + '<div style="font-weight:700;font-size:12.5px;margin-bottom:4px">🤖 自动回复评论</div>'
            + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0">'
            + '<span style="font-size:12px;font-weight:600;min-width:104px">📺 B 站评论</span>'
            + '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer"><input type="checkbox" id="dk-video-auto-reply"> 让模型自动回复</label>'
            + '<span style="font-size:11px;color:#666">模型</span>'
            + '<select class="qqs-sel" id="dk-video-auto-reply-via" style="font-size:11px"><option value="local">本地模型（不花 token）</option><option value="cloud">云端模型</option></select>'
            + '<span id="dk-video-auto-reply-st" style="font-size:11px;color:#888">读取中…</span>'
            + '</div>'
            + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0">'
            + '<span style="font-size:12px;font-weight:600;min-width:104px">🎵 抖音评论 / @</span>'
            + '<label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer"><input type="checkbox" id="dk-video-auto-reply-dy"> 让模型自动回复</label>'
            + '<span style="font-size:11px;color:#666">模型</span>'
            + '<select class="qqs-sel" id="dk-video-auto-reply-dy-via" style="font-size:11px"><option value="local">本地模型（不花 token）</option><option value="cloud">云端模型</option></select>'
            + '<span id="dk-video-auto-reply-dy-st" style="font-size:11px;color:#888">读取中…</span>'
            + '</div>'
            + '<div style="font-size:10.5px;color:#98a2b3;line-height:1.5;margin-top:3px">B 站：每 30 分钟巡检自家视频新评论并直接公开回复（单轮最多 3 条，已回复不重复，不回自己）。抖音：每 45 分钟巡检评论和 @我（单轮最多 3 条），自动发送需要抖音登录态有效；被风控或失败会保留草稿并写巡检日志。两边关闭后立即停止自动巡检/回复；评论列表与台账在「🛰 运营中心 → 评论中心」。</div>'
            + '</div>'
          // ③ 视频/图文制作（B站管理）
          body += biliCardHtml()
          // ④ 发布表单折叠收纳
          body += '<details style="border:1px solid #e9ecef;border-radius:10px;background:#fff;margin:8px 0;padding:8px 10px">'
            + '<summary style="cursor:pointer;font-weight:700;font-size:13px">📤 发布作品 <span style="font-weight:400;font-size:11px;color:#888;margin-left:6px">B站 / 抖音 · 先核对再准备草稿</span></summary>'
            + '<div style="margin-top:6px">' + publishCardHtml() + '</div></details>'
          // 评论中心整体在「🛰 运营中心」页；渲染见 commentCenterHtml()，绑定走 bindVideoRadar。
        } else if (state.tab === 'games') {
          body += gamesCardHtml()
        } else if (state.tab === 'llm') {
          // [qqbot-mod] panel-llm 「本地模型」页 = 本地代答 / 语音两张卡（llmCardHtml 从没定义过，点了会白屏）
          body += '<div class="dk-msg" style="font-size:11px;color:#888;line-height:1.5">这一页放的是本机代答与语音的设置（和「扩展」页同源）；模型显存/唤醒策略在下面「模型常驻」块里。</div>'
          body += (typeof llmStatusHtml === 'function' ? '<div id="dk-llm-wrap">' + llmStatusHtml() + '</div>' : '')
          body += (typeof auditionHtml === 'function' ? auditionHtml() : '')
          body += (typeof extCardHtml === 'function' ? extCardHtml() : '')
        } else if (state.tab === 'session') {
          // ⚙ 单会话设置(2026-09-13 主人定): 放"每个会话单独生效"的设置。
          // 次级标签: 🧠 智能回复 / 📄 空白样板(留作以后加新设置的模板)。
          body += sessionSubTabs()
          // 2026-11-29：模块开关并入本页顶部（原来单独一个 🎚 标签，主人说冗余）
          body += modulesCardHtml()
          var st = (state.stTab === 'cl' || state.stTab === 'blank') ? 'lm' : (state.stTab || 'lm')
          if (st === 'cl') {
            // ── 🚫 无上下文模式(2026-09-27 主人定): 每个会话单独生效 ──
            //    开启后该会话每轮**丢掉历史对话**(系统规则照旧)，只带「@ 之前 N 条群消息」。
            var ctxHit = curHitLabel()
            body += '<div class="dk-msg" style="line-height:1.6">开启后, 本会话每轮<b>不继承历史对话</b>(系统规则照旧), 只带上「@ 之前 N 条群消息」—— 群聊省 token 的利器。</div>'
            body += ''
            var _smartOn = !!(state.ctxless && state.ctxless.smart === true)
            var _winVal = (state.ctxless && typeof state.ctxless.window === 'number') ? state.ctxless.window : 5
            body += '<div class="dk-row" style="gap:8px;flex-wrap:wrap;align-items:center">'
              + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:13px"><input type="checkbox" id="dk-ctxless-on"' + (state.ctxless && state.ctxless.enabled ? ' checked' : '') + '>无上下文模式</label>'
              + '<button class="dk-btn ok" id="dk-ctxless-save" style="margin-left:auto">💾 保存(本会话)</button>'
              + '<span class="dk-msg" id="dk-ctxless-hint" style="color:#2f9e44"></span></div>'
            // 2026-10-01: 两种模式**互斥**（单参数是死参数、智能判断交给 AI），所以做成单选
            body += '<div style="margin:4px 0 0 22px;display:flex;flex-direction:column;gap:8px">'
              + '<label style="display:flex;align-items:flex-start;gap:6px;cursor:pointer;font-size:13px">'
                + '<input type="radio" name="dk-ctxless-mode" value="window"' + (_smartOn ? '' : ' checked') + ' style="margin-top:3px">'
                + '<span>按条数保留&nbsp;<span style="font-size:12px;color:#666">带 @ 前 <input type="number" id="dk-ctxless-win" min="0" value="' + _winVal + '"' + (_smartOn ? ' disabled' : '') + ' style="width:56px"> 条</span>'
                + '<div style="font-size:12px;color:#888;line-height:1.4">不管在聊什么，每轮都只带「@ 前 N 条」。简单、可预期；但<b>同一话题接着聊可能断片</b>，<b>换了话题又会多带</b>。</div></span></label>'
              + '<label style="display:flex;align-items:flex-start;gap:6px;cursor:pointer;font-size:13px">'
                + '<input type="radio" name="dk-ctxless-mode" value="smart"' + (_smartOn ? ' checked' : '') + ' style="margin-top:3px">'
                + '<span>智能判断（推荐）'
                + '<div style="font-size:12px;color:#888;line-height:1.4">由 AI <b>每轮自己判断话题是否结束</b>：结束了它就压缩旧历史（可留最近几条）或整段丢弃，<b>只留下自己总结的要点</b> —— 省 token 最狠，也不容易断片。要点存在独立文件里，<b>压缩永远碰不到</b>。</div></span></label>'
              + '</div>'
            // 备忘条数上限（面板可设；超出自动丢最旧）
            body += '<div class="dk-row" style="gap:6px;align-items:center;margin:4px 0 2px 22px;font-size:13px">'
              + '<span>备忘条数上限 <input type="number" id="dk-ctxless-memomax" min="1" max="500" value="' + ((state.ctxless && typeof state.ctxless.memoMax === 'number') ? state.ctxless.memoMax : 20) + '" style="width:60px"> 条</span>'
              + '<span style="font-size:12px;color:#888">（超出自动丢最旧的；AI 每轮的提示已要求它写精简）</span></div>'
            body += '<div class="dk-msg" style="line-height:1.5;color:#888">0 条 = 完全不带群消息(只剩系统规则 + 当前这句)。智能判断模式下条数不生效。开关存在插件数据目录, 重启不丢；<b>面板保存即时生效</b>，直接改文件则需重启。</div>'
          } else if (st === 'blank') {
            body += '<div style="border:1px dashed #cfc7ee;border-radius:8px;padding:20px 14px;margin:8px 0;text-align:center;line-height:2">'
              + '<div style="font-size:15px;font-weight:700">📄 空白样板</div>'
              + '<div style="font-size:12px;color:#888">这块先空着 —— 以后要加"每个会话单独生效"的设置, 照这个子标签加就行。<br>'
              + '(做法: 加一个子标签值 + 一段渲染分支 + 需要的 host API, 就能长出一个新的子页)</div>'
              + '</div>'
          } else {
          var lm = state.localModel
          // [qqbot-mod] 单会话顶部模型说明已移除'
          if (!lm) {
            body += '<div class="dk-empty">读取中…(若长时间不动, 点「🔄 重新检测」)</div>'
          } else {
            var lmMb = lm.bytes ? (Math.round((lm.bytes / 1048576) * 10) / 10) : 0
            var lmState = lm.available ? ('✅ 已就绪' + (lmMb ? ' · ' + lmMb + ' MB' : '')) : ('⚠️ 未安装(缺 ' + (lm.missing || []).length + ' 个文件) —— 点右边「⬇️ 下载模型」即可')
            // ⚠️ 2026-09-13 会话级: 评分模式/门槛/启用 **优先取当前会话的覆盖项**(overrides[group:xxx]),
            //    没有则继承账号级默认; 界面用"继承/已单独设置"标出来。
            var lmCfg = state.lmCfg || {}
            var ovKeyV = curOvKey()
            var ov = (ovKeyV && lmCfg.overrides && lmCfg.overrides[ovKeyV]) || {}
            var hasOv = !!(typeof ov.enabled === 'boolean' || ov.valueGate || typeof ov.valueMinScore === 'number')
            var pickGate = function (v) { return (v === 'off' || v === 'log' || v === 'block') ? v : '' }
            var gateV = pickGate(ov.valueGate) || pickGate(lmCfg.valueGate) || pickGate(lm.valueGate) || 'log'
            var minV = (typeof ov.valueMinScore === 'number') ? ov.valueMinScore
              : ((typeof lmCfg.valueMinScore === 'number') ? lmCfg.valueMinScore
                : (typeof lm.valueMinScore === 'number' ? lm.valueMinScore : 0.5))
            var fbV = (lmCfg.lexicalFallback === true) || (lm.lexicalFallback === true)
            var onV = (typeof ov.enabled === 'boolean') ? ov.enabled
              : ((typeof lmCfg.enabled === 'boolean') ? lmCfg.enabled : (lm.enabled !== false))
            var _mp = String((lm && lm.modelDir) || '')
            var _mi = Math.max(_mp.lastIndexOf('/'), _mp.lastIndexOf(String.fromCharCode(92)))
            var lmName = _mi >= 0 ? _mp.slice(_mi + 1) : _mp
            body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:10px 0 2px">🧠 智能回复（本地小模型）' + (lmName ? ' · ' + lmName : '') + '</div>'
            // 本会话标识 + 继承状态(让"单会话"名副其实: 一眼看出这套值是谁的)
            body += '<div class="dk-row" style="gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 4px">'
              + ''
              + '<span class="dk-msg" style="font-size:11px;color:' + (hasOv ? '#2f9e44' : '#999') + '">'
              + (hasOv ? '✔ 已单独设置' : '（暂用账号默认）') + '</span>'
              + (hasOv ? '<button class="dk-btn" id="dk-lm-reset" style="font-size:11px;padding:1px 6px" title="删除本会话的单独设置, 恢复继承账号默认">↩ 恢复继承</button>' : '')
              + '</div>'
            body += '<div class="dk-row" style="gap:8px;flex-wrap:wrap;align-items:center">'
              + '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer"><input type="checkbox" id="dk-lm-on"' + (onV ? ' checked' : '') + '> 启用智能回复(省 token)</label>'
              + '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer" title="本地小模型跑不起来时(例如安卓缺 ONNX 原生后端)的兜底: 用纯程序按字符 n-gram 算向量 —— 零依赖、微秒级; 只衡量字面相似(不是真语义), 门槛建议先用「只记录」观察"><input type="checkbox" id="dk-lm-fb"' + (fbV ? ' checked' : '') + '> 🧮 程序兜底(不依赖小模型)</label>'
              + '<span class="dk-msg" style="font-size:12px;color:' + (lm.available ? '#2f9e44' : '#c23131') + '">' + esc(lmState) + '</span>'
              + '</div>'
            body += '<div class="dk-row" style="gap:6px;margin:4px 0;flex-wrap:wrap">'
              + (function () {
                // 2026-08 改版: 模型从"只能手敲路径"变成**下拉可点选**(用户反复反馈"模型选不了")
                var _presets = [['bge-small-zh', 'bge-small-zh · 23MB 最快'], ['bge-base-zh', 'bge-base-zh · 98MB 更准'], ['bge-large-zh', 'bge-large-zh · 330MB 最准']]
                var _isPreset = false
                for (var _i = 0; _i < _presets.length; _i++) { if (_presets[_i][0] === lmName) _isPreset = true }
                if (!lmName) _isPreset = true
                var _curName = lmName || 'bge-small-zh'
                var _opt = ''
                for (var _j = 0; _j < _presets.length; _j++) {
                  _opt += '<option value="' + _presets[_j][0] + '"' + (_presets[_j][0] === _curName ? ' selected' : '') + '>' + _presets[_j][1] + '</option>'
                }
                _opt += '<option value="__custom"' + (_isPreset ? '' : ' selected') + '>自定义路径…</option>'
                return '<select class="qqs-inp" id="dk-lm-preset" style="min-width:170px" title="选一个现成的模型, 或选「自定义路径」手填">' + _opt + '</select>'
                  + '<input class="qqs-inp" id="dk-lm-dir" style="flex:1;min-width:200px" placeholder="模型目录/别名(留空=默认 bge-small-zh)" value="' + esc(lm.modelDir || '') + '">'
              })()
              + '<button class="dk-btn" id="dk-lm-save">💾 保存</button>'
              + '<button class="dk-btn" id="dk-lm-check">🔄 重新检测</button>'
              + (lm.available ? '' : '<button class="dk-btn ok" id="dk-lm-dl">⬇️ 下载模型(自动)</button>')
              + '</div>'
            // 评分模式 + 门槛(2026-09-13): off=不评分 / log=只记录(默认观察期) / block=低分不唤醒
            body += '<div class="dk-row" style="gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0 2px">'
              + '<span style="font-size:12px;color:#666">评分模式:</span>'
              + [['off', '不评分'], ['log', '只记录(先观察)'], ['block', '低分不唤醒']].map(function (m2) {
                return '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer"><input type="radio" name="dk-lm-gate" value="' + m2[0] + '"' + (gateV === m2[0] ? ' checked' : '') + '> ' + m2[1] + '</label>'
              }).join('')
              + '<span style="font-size:12px;color:#666">门槛:</span>'
              + '<input class="qqs-inp" id="dk-lm-min" type="number" step="0.01" min="0" max="1" style="width:78px" value="' + minV + '">'
              + '</div>'
            // 🎬 附件唤醒开关（2026-09-15 主人定）：按类型决定"是否**无视分数**直接唤醒"
            //   勾上 = 该类附件不管分多低都唤醒；没勾 = 交给评分决定（没文字没分 → 不唤醒）
            {
              // ⚠️ 2026-09-15 修(主人反馈"关掉图片唤醒, 保存后又跳回勾选"):
              //   根因=这里只读 status 接口(lm)的字段, 而该接口的 bot.cfg 解析不到实例配置(实测一律
              //   fallback: valueGate=log / 无 attachmentPassthrough) → 永远按默认渲染 → 看着像没保存。
              //   实际 settings 里早就是 image:false(读接口 ?ns= 已证实)。所以**以 lmCfg(直读配置)为准**,
              //   status 只兜底 —— 与 09-13 修 valueGate 同一个教训: 前端别依赖需要重启才对的 host 字段。
              var apCfg = ((lmCfg && lmCfg.attachmentPassthrough) || lm.attachmentPassthrough || {})
              var apDef = { image: true, video: false, voice: false, file: false }
              body += '<div class="dk-row" style="gap:12px;flex-wrap:wrap;align-items:center;margin:4px 0 2px">'
                + '<span style="font-size:12px;color:#666" title="勾上的类型：不管分数都唤醒她；没勾的按评分判（没文字就没分 → 不唤醒）">附件唤醒:</span>'
                + [['image', '🖼 图片'], ['video', '🎬 视频'], ['voice', '🎤 语音'], ['file', '📎 文件']].map(function (k) {
                    var on = apCfg[k[0]] === undefined ? apDef[k[0]] : apCfg[k[0]] === true
                    return '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer"><input type="checkbox" class="dk-lm-ap" data-kind="' + k[0] + '"' + (on ? ' checked' : '') + '> ' + k[1] + '</label>'
                  }).join('')
                + '</div>'
            }
            body += '<span class="dk-msg" id="dk-lm-hint" style="color:#2f9e44;margin:2px 0"></span>'
            // [qqbot-mod] contact-move：本地代答 / 语音两张卡只在「🖥 本地模型」页出现，这里不再重复
            // 📊 最近评分(观察期): 让主人直接看到"她是怎么被叫醒的"
            // 2026-09-13 二次修: 列表抽成 scoreListHtml + 独立 div, 由 refreshScoreList 做**局部刷新**
            // (只换这个 div 的内容, 不整块 paintBody) → 既不闪, 又能自动更新。
            body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:10px 0 2px;gap:8px;align-items:center;flex-wrap:wrap">'
              + '<span>📊 最近评分(观察期)</span>'
              + '<button class="dk-btn" id="dk-vs-view-toggle" style="font-size:12px;padding:1px 8px">' + (state.vsViewOpen ? '收起' : '展开') + '</button>'
              + '<button class="dk-btn" id="dk-vs-reload" style="font-size:12px;padding:1px 8px">🔄 刷新</button>'
              + '<span class="dk-msg" style="font-size:11px;color:#999">每 10 秒自动更新</span>'
              + '</div>'
            body += '<div id="dk-vs-box" style="display:' + (state.vsViewOpen ? 'block' : 'none') + '">' + scoreListHtml(state.valueScores) + '</div>'
            // [qqbot-mod] 2026-10-28: 「📋 最近判定（谁在答）」从「🖥 本地模型」页挪过来（主人指定），
            //   同时去掉死梗直答（该环节已整体移除，历史 gag 记录不再展示）
            body += '<div class="dk-row" style="gap:8px;align-items:center;margin:12px 0 2px;font-size:13px;font-weight:700">'
              + '<span>📋 最近判定（谁在答）</span>'
              + '<button class="dk-btn" id="dk-llm-reflog" style="font-size:11px;padding:0 8px">🔄 刷新</button>'
              + '<span class="dk-msg" id="dk-llm-recent-note" style="font-size:11px;color:#999;font-weight:400"></span>'
              + '</div>'
            body += '<div id="dk-llm-mix" style="font-size:13px;font-weight:700;margin:2px 0 6px;padding:5px 9px;background:#f8f9fa;border-radius:6px">（暂无记录）</div>'
            body += '<div class="dk-msg" id="dk-llm-recent" style="font-size:12px;color:#555;line-height:1.6;max-height:190px;overflow:auto">（点刷新读最近 8 条）</div>'
            body += '<div class="dk-msg" style="font-size:12px;color:#888;line-height:1.6">'
              + (lm.available
                ? '模型加载是懒加载: 第一次用到(有群消息需要评分)才载入, 约 0.3 秒, 之后常驻内存(~150MB)。'
                : '点「⬇️ 下载模型」自动拉取(约 23MB, hf-mirror 优先/官方兜底, 1~2 分钟); 也可以自己下载后放进上面目录: '
                  + '<code>onnx/model_quantized.onnx</code> · <code>tokenizer.json</code> · <code>tokenizer_config.json</code> · <code>config.json</code>')
              + '</div>'
          }
          }
        } else if (state.tab === 'card') {
          // 📝 自定义 markdown 卡片(2026-09-10): 源码 + 实时预览 + 按钮配置 → 发送到选中群/私聊
          body += sendSubTabs()
          body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:4px 0 2px">📝 Markdown 卡片编辑器(自定义互动卡)</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;line-height:1.5">写 markdown(支持 <b>![图 #宽px #高px](网络图URL)</b> 嵌图) → 加按钮(每行一个, 格式 <b>文字|指令</b> 或 <b>文字|url|跳转</b>) → 选目标发送。markdown 图只能用<b>公网直链图</b>(带扩展名/有 Content-Length 的图床最稳)。</span></div>'
          // 目标: 群 + 私聊(c2c: 前缀) + 搜索过滤(2026-09-10 主人要求)
          // ⚠️ 字段名: 群对象用 gid(state.groups = {gid,name,from,lastAt}), 私聊对象用 id(state.c2cs)。
          //    2026-09-10 修复: 原写成 g.id → String(undefined)="undefined" → 请求打到
          //    /v2/groups/undefined/messages → 11255 invalid request(群里发不出去)。
          var cTargets = (state.groups || []).map(function (g) {
            var gid = String((g && (g.gid || g.id)) || '')
            return { v: gid, n: (g && g.name) || gid.slice(0, 8), kind: 'group' }
          }).filter(function (t) { return t.v && t.v !== 'undefined' && t.v !== 'null' })
          ;(state.c2cs || []).forEach(function (c) {
            var cid = String((c && (c.id || c.peerId || c.openid)) || '')
            if (!cid || cid === 'undefined' || cid === 'null') return
            cTargets.push({ v: 'c2c:' + cid, n: (c.name || ('私聊 ' + cid.slice(0, 8))) + '（私聊）', kind: 'c2c' })
          })
          var cq = String(state.cardQ || '').toLowerCase()
          if (cq) cTargets = cTargets.filter(function (t) { return (t.n + ' ' + t.v).toLowerCase().indexOf(cq) >= 0 })
          if (!state.cardGid && cTargets.length) state.cardGid = cTargets[0].v   // 默认选中第一项, 避免"未选目标"
          body += '<div class="dk-row" style="gap:6px;margin:2px 0">目标: <select class="qqs-sel" id="dk-card-gid" style="flex:1;min-width:0">'
          body += cTargets.map(function (t) { return '<option value="' + esc(t.v) + '"' + (t.v === state.cardGid ? ' selected' : '') + '>' + esc(t.n) + '</option>' }).join('')
            || '<option value="">(无可选目标)</option>'
          body += '</select>'
            + '<input class="qqs-txt" id="dk-card-q" placeholder="🔍 搜群/私聊…" value="' + esc(state.cardQ || '') + '" style="width:120px;font-size:12px;padding:3px 6px">'
            + '</div>'
          body += '<div style="display:flex;gap:6px;margin:2px 0">'
            + '<textarea id="dk-card-md" placeholder="# 标题&#10;&#10;正文 **加粗**&#10;&#10;![图 #208px #160px](https://example.com/img.png)" style="flex:1;min-height:140px;font-size:12px;font-family:monospace;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(state.cardMd) + '</textarea>'
            + '<div id="dk-card-preview" style="flex:1;min-height:140px;max-height:200px;overflow:auto;border:1px dashed #c9d8ff;border-radius:6px;padding:6px;font-size:12px;background:#fafbff;box-sizing:border-box"></div>'
            + '</div>'
          body += '<div class="dk-row" style="gap:6px;margin:2px 0 0"><span style="font-size:12px;color:#888;flex:none">按钮:</span>'
            + '<textarea id="dk-card-btns" placeholder="每行一个: 文字|内容|类型&#10;先回文本: ✅ 签到|✅ 签到成功 +1 🎉&#10;执行命令: 查天气|/weather|cmd&#10;跳转链接: 🔗官网|https://qq.com|url" style="flex:1;min-height:72px;font-size:12px;font-family:monospace;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(state.cardBtns) + '</textarea></div>'
          // 常显格式说明(2026-09-10 主人要求: 文本怎么写按钮要有说明; 三型动作 2026-09-10 晚扩充)
          body += '<div class="dk-msg" style="font-size:11px;line-height:1.6;color:#666;background:#f8f6ff;border:1px solid #eee7ff;border-radius:6px;padding:4px 8px;margin:2px 0">'
            + '<b>按钮写法</b>(上面框里一行一个, 竖线 <code>|</code> 分隔, 第三段可省):<br>'
            + '· <b>回文本</b> — <code>文字|要回的文本</code>　例: <code>✅ 签到|✅ 签到成功 +1 🎉</code>(点击后机器人直接回这句, 不吵 AI)<br>'
            + '· <b>执行命令</b> — <code>文字|/指令</code>　例: <code>查天气|/weather</code>(点击后执行该斜杠命令)<br>'
            + '· <b>跳转链接</b> — <code>文字|网址</code>　例: <code>🔗官网|https://qq.com</code>(点击直接跳网页)<br>'
            + '· 想写死类型就加第三段: <code>|text</code>(回文本) / <code>|cmd</code>(命令) / <code>|url</code>(跳转)<br>'
            + '· 每行一个按钮, 最多 25 个(5行×5列, 由"每行按钮"控制布局)</div>'
          body += '<div class="dk-row" style="gap:8px">'
            + '<button class="dk-btn ok" id="dk-card-send"' + (state.cardBusy ? ' disabled' : '') + '>🚀 发送卡片</button>'
            + '<button class="dk-btn" id="dk-card-save"' + (state.cardBusy ? ' disabled' : '') + '>💾 存为事件</button>'
            + '<button class="dk-btn" id="dk-card-broadcast"' + (state.cardBusy ? ' disabled' : '') + ' title="群发到「🎯 选目标」里勾选的全部目标(二次确认)">📤 群发到勾选目标(' + rosterSelN() + ')</button>'
            + '<span class="dk-msg" style="flex:1;text-align:right;font-size:11px;color:#888">最多 25 按钮(5行×5列)</span></div>'
          body += '<div class="dk-msg" id="dk-card-hint" style="color:#2f9e44;margin:2px 0"></div>'
        } else if (state.tab === 'bp') {
          body += sendSubTabs()
          body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:4px 0 2px">🎮 互动事件装配器(/botplay 触发)</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1">定义事件与按钮 → 保存即热更 → QQ 里发 <b>/botplay 事件名</b> 发卡。点击按钮走 bot 行为(回文本等)并可选影响 AI。</span></div>'
          // 事件列表
          body += '<div class="dk-list" id="dk-bp-list" style="max-height:16vh">'
          if (!state.bpEvents.length) body += '<div class="dk-empty">还没有事件。点「➕ 新建事件」开始装配。</div>'
          state.bpEvents.forEach(function (ev, i) {
            var sel = state.bpSel === i
            var btnN = (ev.buttons || []).length
            var rowc = bpRowCount(ev)
            var overL = rowc.rows > 5
            // 🤖 自定义事件(带 file): 编辑器不适用 → 列表上标出来, 并显示模块文件与加载状态
            var isExt = !!(ev.file && String(ev.file).trim())
            var extSt = isExt ? bpExtOf(ev.file) : null
            var extBad = extSt && extSt.error
            body += '<div class="dk-item" style="cursor:pointer;background:' + (sel ? '#f1ecff' : 'transparent') + '" data-bpidx="' + i + '">'
              + '<span style="flex:1"><b>' + (isExt ? '🤖 ' : '') + esc(ev.name || '(未命名)') + '</b> <span style="color:#888;font-size:11px">/ ' + esc(ev.id || '?') + ' · ' + (isExt
                ? ('AI 模块 ' + esc(String(ev.file)) + (extSt ? (extSt.exists === false ? ' <b style="color:#e03131">文件缺失</b>' : (extBad ? ' <b style="color:#e03131">加载失败</b>' : ' <b style="color:#2f9e44">OK</b>')) : ''))
                : (btnN + ' 按钮·每行' + rowc.per + ' → ' + rowc.rows + '行' + (overL ? ' <b style="color:#e03131">⚠超限</b>' : ''))) + ' · ' + (ev.perm && ev.perm.type ? esc(ev.perm.type) : 'all') + ' · ' + (ev.expireSec || 600) + 's</span></span>'
              + '<button class="dk-btn" data-bp2card="' + i + '" title="把此事件的卡片预设(正文+按钮)复制进「📝 卡片」编辑器">📋</button>'
              + '<button class="dk-btn no" data-bpdel="' + i + '">🗑</button></div>'
          })
          body += '</div>'
          body += '<div class="dk-row"><button class="dk-btn ok" id="dk-bp-new">➕ 新建事件</button>'
          body += '<button class="dk-btn ok" id="dk-bp-save">💾 保存全部(live 热更)</button>'
          body += '<span class="dk-msg" id="dk-bp-hint" style="color:#2f9e44"></span></div>'
          // 🤖🤖 让 AI 写(2026-10-05 主人要求): 描述需求 → 拼成一条消息唤醒当前会话的 AI,
          // 它按契约把模块写进 {dataRoot}/.qqbot-extensions/botplay/ 并登记事件。
          // 走面板既有的"用户代你发送/唤醒 AI"通道(与「让ai写样例库」同一条路, 不新开渠道)。
          body += '<div style="border-top:1px dashed #e2d9ff;margin-top:8px;padding-top:8px">'
          body += '<div class="dk-row" style="font-weight:700;font-size:13px;margin:2px 0 2px;color:#4a3a9f">🤖 让 AI 写自定义事件</div>'
          body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:11px;color:#777">直接用大白话描述你想要的互动事件(谁点、点了干什么、谁能点、要不要统计…)，'
            + '点下面按钮就会把你的需求 + QQ 官方接口文档 + 自定义事件契约一起发给<b>当前会话的 AI</b>，由它写成一个模块并登记成 botplay 事件。</span></div>'
          body += '<div class="dk-row" style="align-items:flex-start"><textarea id="dk-bp-req" placeholder="例：我要一个签到人数统计。按钮1 签到，所有人都能点，每人只能点一次；按钮2 结束，只有我能点。我点结束后 bot 在群里发消息，列出签到人数和所有签到者的名字。" style="flex:1;min-height:72px;font-size:12px;font-family:inherit;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(state.bpReq || '') + '</textarea></div>'
          body += '<div class="dk-row"><button class="dk-btn ok" id="dk-bp-aiwrite">🤖 让 AI 写</button>'
            + '<span class="dk-msg" style="flex:1;font-size:11px;color:#888">'
            + (state.detectedHit && state.detectedHit.peerId
              ? ('目标: ' + (state.detectedHit.scope === 'group' ? '群' : '私聊') + '「' + esc(state.detectedHit.name || state.detectedHit.peerId.slice(-6)) + '」(顶栏「当前会话」)')
              : '⚠ 请先把顶栏「当前会话」切到与 bot 的群/私聊 —— 不然不知道把需求发给谁')
            + '</span></div>'
          body += '<div class="dk-msg" id="dk-bp-aihint" style="color:#2f9e44;margin:2px 0 2px">' + esc(state.bpReqHint || '') + '</div>'
          body += '</div>'
          // 编辑器
          if (state.bpDraft) {
            var D = state.bpDraft
            var DIsExt = !!(D.file && String(D.file).trim())
            body += '<div style="border-top:1px dashed #e2d9ff;margin-top:8px;padding-top:8px">'
            if (DIsExt) {
              // ── 自定义事件: **不显示**下面的编辑表单(那些字段对模块驱动的卡片没有意义), 换成模块提示区 ──
              var st = bpExtOf(D.file)
              var mt = st && st.exists && st.mtime ? new Date(st.mtime) : null
              var mtStr = mt ? (mt.getFullYear() + '-' + String(mt.getMonth() + 1).padStart(2, '0') + '-' + String(mt.getDate()).padStart(2, '0') + ' ' + String(mt.getHours()).padStart(2, '0') + ':' + String(mt.getMinutes()).padStart(2, '0') + ':' + String(mt.getSeconds()).padStart(2, '0')) : ''
              body += '<div style="font-weight:700;font-size:12px;margin:2px 0 4px;color:#4a3a9f">🤖 自定义事件（由 AI 写的模块驱动）</div>'
              body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:12px;color:#555">此事件由 AI 编写的 JS 模块驱动，编辑器不适用。'
                + '模块文件位于数据根下的 .qqbot-extensions 目录（插件升级/重装不会覆盖）。</span></div>'
              body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:11px;color:#333;word-break:break-all">'
                + '<b>事件名</b> ' + esc(D.name || '(未命名)') + '　<b>id</b> ' + esc(D.id || '?') + '<br>'
                + '<b>模块文件</b> <code>' + esc(pickPath(st && st.path, state) || '(路径待取)') + '</code><br>'
                + '<b>状态</b> ' + (st
                  ? ((st.exists === false ? '<b style="color:#e03131">文件不存在</b>' : '<b style="color:#2f9e44">文件存在</b>')
                    + (mtStr ? '　最后修改 ' + mtStr : '')
                    + (st.size ? '　' + st.size + ' 字节' : '')
                    + (st.hooks && st.hooks.length ? '　导出: ' + esc(st.hooks.join(',')) : '')
                    + (st.loadedMtime && st.mtime && st.loadedMtime === st.mtime ? '　<b style="color:#2f9e44">已加载</b>' : (st.loadedMtime ? '　<b style="color:#e8590c">已改动, 需重载</b>' : '　<b style="color:#868e96">尚未加载</b>')))
                  : '(插件未就绪或正在读取…)')
                + '</span></div>'
              // 加载失败 / 目录不存在 / 插件未就绪 的错误摘要(红色)
              if (st && st.error) body += '<div class="dk-msg" style="color:#e03131;font-size:11px;word-break:break-all">✗ 模块加载失败: ' + esc(st.error) + '</div>'
              if (state.bpExt && state.bpExt.dirExists === false && state.bpExt.dir) body += '<div class="dk-msg" style="color:#e8590c;font-size:11px">⚠ 扩展目录还不存在: ' + esc(state.bpExt.dir) + '（让 AI 写一个模块时它会自动创建）</div>'
              if (state.bpExt && state.bpExt.note) body += '<div class="dk-msg" style="color:#e8590c;font-size:11px">⚠ ' + esc(state.bpExt.note) + '</div>'
              body += '<div class="dk-row" style="gap:8px">'
                + '<button class="dk-btn ok" id="dk-bp-extreload"' + (state.bpExtBusy ? ' disabled' : '') + ' title="热重载模块: 清掉插件内存里的缓存, 下次发卡/点击就用新代码(不用重启宿主)">🔄 重载模块</button>'
                + '<button class="dk-btn" id="dk-bp-extsrc" title="读取该模块源码(在下面文本域里显示, 可全选复制)">📄 查看源码</button>'
                + '<button class="dk-btn" id="dk-bp-extdir" title="把扩展目录路径复制到剪贴板(方便用编辑器/VSCode 打开)">📁 复制路径</button>'
                + '</div>'
              body += '<div class="dk-msg" id="dk-bp-exthint" style="color:#2f9e44;font-size:11px;margin:2px 0">' + esc(state.bpExtBusy || '') + '</div>'
              if (state.bpSrcText !== undefined && state.bpSrcText !== null) {
                body += '<div class="dk-row" style="align-items:flex-start"><textarea id="dk-bp-src" readonly style="flex:1;min-height:150px;font-size:11px;font-family:monospace;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(state.bpSrcText) + '</textarea></div>'
                body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:11px;color:#888">' + esc(state.bpSrcPath || '') + '　(只读; 想改就让 AI 改, 或自己用编辑器打开)</span><button class="dk-btn" id="dk-bp-srcclose">收起</button></div>'
              }
              body += '<div class="dk-row"><span class="dk-msg" style="flex:1;font-size:11px;color:#777">想让这个事件回到普通编辑器？把事件 JSON 里的 <code>file</code> 字段删掉即可（或让 AI 改）。</span></div>'
              body += '<div class="dk-row"><button class="dk-btn" id="dk-bp-extevents" title="打开 botplay-events.json 所在目录路径(复制到剪贴板)">📋 复制事件文件路径</button>'
                + '<span class="dk-msg" style="flex:1;font-size:11px;color:#888">事件登记: botplay-events.json 里的 <code>' + esc(D.id || '?') + '</code> → file <code>' + esc(String(D.file)) + '</code></span></div>'
              body += '</div>'
            } else {
            body += '<div class="dk-row"><label style="font-size:12px;color:#555;width:56px">事件名</label><input class="qqs-txt" id="dk-bp-name" value="' + esc(D.name) + '" style="flex:1" placeholder="如: 签到"></div>'
            body += '<div class="dk-row"><label style="font-size:12px;color:#555;width:56px">id</label><input class="qqs-txt" id="dk-bp-id" value="' + esc(D.id) + '" style="flex:1" placeholder="英文/数字/_- (触发用)"></div>'
            body += '<div class="dk-row" style="align-items:flex-start"><label style="font-size:12px;color:#555;width:56px;padding-top:4px">卡片正文</label>'
              + '<textarea id="dk-bp-content" placeholder="markdown 模板(可嵌网络图 ![text #宽px #高px](url)); 留空=默认模板(## 🎮 事件名 + 引导)。支持 {name} 占位。" style="flex:1;min-height:64px;font-size:12px;font-family:monospace;box-sizing:border-box;padding:6px;border:1px solid #ddd;border-radius:6px;resize:vertical">' + esc(D.contentText || '') + '</textarea></div>'
            body += '<div class="dk-row"><label style="font-size:12px;color:#555;width:56px">权限</label>'
              + '<select class="qqs-sel" id="dk-bp-perm">' + ['all','triggerer','owner','users'].map(function (p) { return '<option value="' + p + '"' + (D.perm && D.perm.type === p ? ' selected' : '') + '>' + ({ all: '所有人', triggerer: '仅触发者本人(推荐)', owner: '主人白名单', users: '指定openid' }[p]) + '</option>' }).join('') + '</select>'
              + (D.perm && D.perm.type === 'users'
                ? '<input class="qqs-txt" id="dk-bp-users" value="' + esc(((D.perm.userIds) || []).join(', ')) + '" placeholder="指定 openid(逗号分隔)" style="flex:1;min-width:160px">'
                : '')
              + '<label style="font-size:12px;color:#555">有效期(s)</label><input class="qqs-txt" id="dk-bp-expire" type="number" min="30" value="' + (D.expireSec || 600) + '" style="width:70px">'
              + '<label style="font-size:12px;color:#555">总次数(0不限)</label><input class="qqs-txt" id="dk-bp-max" type="number" min="0" value="' + (D.maxClicks || 0) + '" style="width:60px">'
              + '<label style="font-size:12px;color:#555">每行按钮</label><input class="qqs-txt" id="dk-bp-perrow" type="number" min="1" max="5" value="' + (D.buttonsPerRow || 1) + '" style="width:50px" title="每行几个按钮(1~5); QQ 键盘≤5行×每行≤5, 行数=按钮数÷每行"></div>'
            var rowc2 = bpRowCount(D)
            body += '<div style="font-weight:700;font-size:12px;margin:6px 0 2px;color:#4a3a9f">按钮 <span id="dk-bp-layout" style="font-weight:400;color:' + (rowc2.rows > 5 ? '#e03131' : '#2f9e44') + '">共 ' + rowc2.n + ' 个 · 每行 ' + rowc2.per + ' 个 → ' + rowc2.rows + ' 行' + (rowc2.rows > 5 ? '(超 QQ 上限 5 行, 发卡会报错!)' : '(≤5 行 ✅)') + '</span></div>'
            ;(D.buttons || []).forEach(function (b, bi) {
              var bt = (b.botAction && b.botAction.type) || 'reply_text'
              var md = (b.llmEffect && b.llmEffect.mode) || 'no_append'
              var ctx = (b.llmEffect && b.llmEffect.contextText) || ''
              // 视觉隔离: 每加一个按钮, 与上一个之间加一条虚线 + 按钮序号, 一眼分清几组配置
              body += '<div style="font-size:11px;color:#8b7cc7;margin:' + (bi > 0 ? '6px 0 0' : '2px 0 0') + '">── 按钮 ' + (bi + 1) + '</div>'
              body += '<div class="dk-item" style="border:1px solid #f0ecff;border-radius:8px;margin:1px 0;padding:4px 6px">'
                + '<input class="qqs-txt" data-bplabel="' + bi + '" value="' + esc(b.label) + '" placeholder="按钮文字" style="flex:1;min-width:90px">'
                + '<select class="qqs-sel" data-bpact="' + bi + '">' + ['reply_text','jump_url','callback','command'].map(function (t) { return '<option value="' + t + '"' + (bt === t ? ' selected' : '') + '>' + ({ reply_text: '回文本', jump_url: '跳链接', callback: '仅结算', command: '执行命令' }[t]) + '</option>' }).join('') + '</select>'
                + '<select class="qqs-sel" data-bpmode="' + bi + '">' + ['no_append','append_silent','append_wake'].map(function (m) { return '<option value="' + m + '"' + (md === m ? ' selected' : '') + '>' + ({ no_append: '不影响AI', append_silent: '记录不唤醒', append_wake: '记录并唤醒AI' }[m]) + '</option>' }).join('') + '</select>'
                + '<button class="dk-btn no" data-bpdelbtn="' + bi + '">✕</button></div>'
                // 动作参数行: 按类型给出对应输入(jump_url → 链接 URL; command → 命令名; 其余 → 回复文本)
                + (bt === 'jump_url'
                  ? '<input class="qqs-txt" data-bpurl="' + bi + '" value="' + esc((b.botAction && b.botAction.url) || '') + '" placeholder="🔗 链接地址, 如 https://www.baidu.com(QQ 点按钮直接跳转)" style="width:calc(100% - 8px);box-sizing:border-box;margin:0 0 4px 4px">'
                  : '<input class="qqs-txt" data-bpacttext="' + bi + '" value="' + esc((b.botAction && b.botAction.text) || '') + '" placeholder="' + ({ reply_text: '点按钮后 bot 回复的内容', command: '执行的命令名(如 bot-status, 不带/)', callback: '(仅结算, 无需文本)' }[bt] || '') + '" style="width:calc(100% - 8px);box-sizing:border-box;margin:0 0 4px 4px">')
                + '<input class="qqs-txt" data-bpctx="' + bi + '" value="' + esc(ctx) + '" placeholder="(记录/唤醒AI时)对AI说的话, 支持 {name} 事件名 {label} 按钮名; 空=默认" style="width:calc(100% - 8px);box-sizing:border-box;margin:0 0 2px 4px">'
            })
            body += '<div class="dk-row"><button class="dk-btn" id="dk-bp-addbtn">➕ 加按钮</button>'
              + '<span class="dk-msg" id="dk-bp-addmsg">每行 ' + rowc2.per + ' 个 × 最多 5 行 = 上限 ' + (rowc2.per * 5) + ' 个(QQ 键盘: ≤5行 × 每行≤5)</span></div>'
            body += '</div>'
            }
          }
        }
        body += status
        body += '<div class="dk-row" style="border-top:1px solid #f0ecff;padding-top:8px;margin-top:8px"><span class="dk-msg">登记群(官方无群列表,手动粘贴):</span>'
          + '<input class="qqs-txt" id="dk-bindgid" placeholder="group_openid" value="' + esc(state.bindGid) + '" style="width:200px">'
          + '<input class="qqs-txt" id="dk-bindname" placeholder="备注(可选)" value="' + esc(state.bindName) + '" style="width:110px">'
          + '<button class="dk-btn" id="dk-bind">绑定</button></div>'
        b.innerHTML = body
        // [qqbot-mod] panel-v8 tab-delegate：标签点击走一次性事件委托，bindBodyEvents 挂了也能切页
        try {
          if (!panel._dkTabDelegate) {
            panel._dkTabDelegate = true
            panel.addEventListener('click', function (ev) {
              var t = ev.target
              var btn = (t && t.closest) ? t.closest('.dk-tab button') : null
              if (!btn || !panel.contains(btn)) return
              var want = btn.getAttribute('data-t')
              // 2026-11-29：'out' / 'modules' 两个标签已并入 roster / session。
              //   旧缓存或老书签里如果还留着这俩 key，这里做一次兼容重定向。
              if (want === 'out') want = 'roster'
              if (want === 'modules') want = 'session'
              if (!want || want === state.tab) return
              state.tab = want; state.msg = ''
              if (want === 'roster') { try { loadOutMode() } catch (e) {} try { loadContact() } catch (e) {} }
              if (want === 'bili') { try { state._loadBiliLog && state._loadBiliLog() } catch (e) {} try { state._loadDrawInfo && state._loadDrawInfo() } catch (e) {} }
              if (want === 'session') { try { loadModules() } catch (e) {} }
              if (want === 'llm') { try { loadLlmChoices() } catch (e) {} }
              try { paintBody() } catch (e) {}
            })
          }
        } catch (eTD) {}
        // ★ 2026-10-24: B 站 tab 是后渲染的，bindBiliCard 必须在这里绑定（否则一直"加载中…"）
        // [qqbot-mod] tab-lock（主人 2026-10-27）：这三个 bind 任一抛错，后面的 bindBodyEvents 就不执行，
        //   标签按钮就再也点不动（"进了本地模型页切不到别的页"）。逐个兜住，出错只记一笔。
        if (state.tab === 'bili' || state.tab === 'video') { try { bindBiliCard() } catch (eB) { console.warn('[qqbot] bindBiliCard', eB && eB.message) } }
        if (state.tab === 'video') { try { bindPublishCard(document) } catch (eP) { console.warn('[qqbot] bindPublishCard', eP && eP.message) } }
        if (state.tab === 'bili') { try { bindPrivateArchive(document) } catch (ePA) { console.warn('[qqbot] bindPrivateArchive', ePA && ePA.message) } }
        if (state.tab === 'bili') { try { bindLiveCard() } catch (eLv) { console.warn('[qqbot] bindLiveCard', eLv && eLv.message) } }
        if (state.tab === 'bili') { try { bindAccounts() } catch (eAB) {} try { loadAccounts(false) } catch (eAC) {} }
        if (state.tab === 'games') { try { bindGamesCard() } catch (eG) { console.warn('[qqbot] bindGamesCard', eG && eG.message) } }
        // [qqbot-mod] video-radar 2026-10-27：视频雷达页绑定
        // [qqbot-mod] ops-center 2026-10-30：评论中心搬进运营中心页，绑定两页都要跑
        if (state.tab === 'video' || state.tab === 'bili') { try { bindVideoRadar() } catch (eV) { console.warn('[qqbot] bindVideoRadar', eV && eV.message) } }
        if (state.tab === 'session') { try { bindModules() } catch (eM) { console.warn('[qqbot] bindModules', eM && eM.message) } }
        if (state.tab === 'llm') { try { bindLlmCard() } catch (eL) { console.warn('[qqbot] bindLlmCard', eL && eL.message) } if (!state.voices) try { loadVoices()  } catch (eV) { } try { bindAudition() } catch (eA) { console.warn('[qqbot] bindAudition', eA && eA.message) }
          // [qqbot-mod] llm-tab-extbind 2026-10-27：本页也渲染了 extCardHtml（本地代答/语音/工具报错三张卡），
          //   但 bindExtCard/bindToolErrCard 原先只在「单会话」页的 bindLocalModel 里调用 ——
          //   本地模型页的卡片永远停在初始占位「（读取中…）/（加载中…）」，语音方案表也出不来
          //   （表现为"不调用本地语音合成"——其实是方案表没加载，看不到也切不了引擎）。
          try { bindExtCard() } catch (eX) { console.warn('[qqbot] bindExtCard', eX && eX.message) }
          try { bindToolErrCard() } catch (eT) { console.warn('[qqbot] bindToolErrCard', eT && eT.message) } }
        bindBodyEvents()
        bindPanelDrag()
        if (state.tab === 'send') applyTargetFilter(panel, state)
        if (state.tab === 'out') { try { bindContact() } catch (eC3) { console.warn('[qqbot] bindContact', eC3 && eC3.message) } }
        if (state.tab === 'roster') { try { bindContact() } catch (eC4) { console.warn('[qqbot] bindContact', eC4 && eC4.message) } }
        if (state.tab === 'chat') renderChatList()
        try { if (state.tab === 'chat') b.classList.add('dk-b-chat'); else b.classList.remove('dk-b-chat') } catch (eC2) {}
        try { ensureDockGrip(); layoutPanel() } catch (eL2) {}
        if (state.tab === 'join') renderJoinList()
        if (state.tab === 'mute') {
          if ((state.hammerSub || 'mute') === 'kick') {
            // 首次进踢人页：先查一次登录状态（qunLogged 为 null 表示还没查过，查完会被置成 true/false，不会循环）
            if (state.qunLogged === null) loadQunStatus(true)
            renderQunMemberList()
          } else {
            renderMemberList(); renderMuteList()
          }
        }
        if (state.tab === 'roster' || state.tab === 'send') { renderRosterList(); bindRosterEvents(); loadHubState(); loadBroadcastTasks(false, true) }
        // 📝 卡片: 必须在 paintBody 内绑定(2026-09-10 修复: 原在 tab 点击处先 bind 后 paintBody,
        // 绑的是即将被替换的旧 DOM → 发送/存为事件无反应、预览不渲染)
        if (state.tab === 'card') bindCardEvents()
        if (state.tab === 'session') bindLocalModel()   // ⚠️ 只绑定: 加载由切 tab 时触发(防重绘循环)
        if (state.tab === 'memory') bindMemoryPanel()
        // 📤 广播子页: 绑定群发按钮 + 刷新任务列表(任务列表静默拉取, 不重绘 → 防死循环)
        if (state.tab === 'broadcast') { bindBroadcastEvents(); loadBroadcastTasks(false, true); startBroadcastAdvance() }
        // 分组(host 持久化, 与 AI 共用): 进选目标/广播页时拉一次, 保证多浏览器与 AI 侧看到的是同一份
        if (state.tab === 'roster' || state.tab === 'broadcast') loadTgGroupsFromHost()
        // 注: 📤 群发子标签栏的点击绑定由上面 bindBodyEvents() 统一处理(它含 [data-subtab])
        // 首次进入聊天 tab 自动拉最新一页
        if (state.tab === 'chat' && !state.chatItems.length && !state.chatBusy) loadChat(true)
        setTimeout(layoutPanel, 0)
      }
      // ── 🔨 锤子 · 踢人（2026-10-02 主人定）──
      //   登录态与 AI **共享**：两边读写同一个 {dataRoot}/qun-cookie.json，
      //   所以面板登录完 AI 立刻能用、AI 登录完面板也立刻显示已登录。
      // ── 🔨 锤子 · 自动撤回（2026-10-20 主人定）──
      function hammerAutoRecallHtml() {
        var kinds = [['text', '文本'], ['image', '图片'], ['voice', '语音'], ['video', '视频'], ['file', '文件']]
        var box = kinds.map(function (k) {
          return '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="checkbox" id="dk-ar-k-' + k[0] + '"' + (state.arKinds.indexOf(k[0]) >= 0 ? ' checked' : '') + '> ' + k[1] + '</label>'
        }).join('')
        return '<div class="dk-row" style="gap:8px;flex-wrap:wrap">'
          + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px"><input type="checkbox" id="dk-ar-on"' + (state.arOn ? ' checked' : '') + '> 启用自动撤回</label>'
          + '<span style="font-size:12px;color:#666">命中后:</span>'
          + '<select id="dk-ar-mode" style="font-size:12px;padding:2px 4px">'
          + '<option value="keep"' + (state.arMode !== 'drop' ? ' selected' : '') + '>仍进 AI（只撤回聊天记录）</option>'
          + '<option value="drop"' + (state.arMode === 'drop' ? ' selected' : '') + '>直接吞掉（AI 也不看）</option>'
          + '</select>'
          + '<label style="display:inline-flex;align-items:center;gap:4px;cursor:pointer;font-size:12px" title="只记日志, 不真撤"><input type="checkbox" id="dk-ar-dry"' + (state.arDry ? ' checked' : '') + '> 演练</label>'
          + '</div>'
          + '<div style="font-weight:700;font-size:13px;margin:8px 0 4px">① 关键词（一行一个，命中任一即撤）</div>'
          + '<textarea id="dk-ar-kws" rows="4" style="width:100%;box-sizing:border-box;font-size:12px;padding:6px;border:1px solid #e2d9ff;border-radius:6px" placeholder="例如：加我微信">' + (state.arKws || '') + '</textarea>'
          + '<div style="font-weight:700;font-size:13px;margin:8px 0 4px">② 按附件类型（勾上=这类消息直接被撤）</div>'
          + '<div class="dk-row" style="gap:10px;flex-wrap:wrap">' + box + '</div>'
          + '<div class="dk-row" style="gap:8px;margin-top:8px;align-items:center">'
          + '<span style="font-size:12px;color:#666">顺带禁言 <input type="number" id="dk-ar-mute" min="0" value="' + (state.arMute || 0) + '" style="width:64px;font-size:12px;padding:2px 4px"> 秒（0=不禁言）</span>'
          + '<button class="dk-btn ok" id="dk-ar-save" style="margin-left:auto">💾 保存</button>'
          + '</div>'
          + '<div class="dk-msg" style="line-height:1.5;color:#888">执行点在「入站扩展之后」：选"仍进 AI"=扩展与 AI 都照常收到、只是聊天记录里消失；选"直接吞掉"=扩展照常执行、但这条不进 AI。机器人需为群管理员，且官方撤回窗口只有 2 分钟。</div>'
          + '<div class="dk-msg" id="dk-ar-hint" style="color:#2f9e44">' + (state.arMsg || '') + '</div>'
      }
      function hammerKickHtml() {
        if (state.qunLogged !== true) {
          var h = '<div class="dk-msg">踢人需要先登录 QQ 群管理（扫码一次，之后长期免扫；登录态与 AI 共享）。</div>'
          h += '<div class="dk-row" style="gap:6px;align-items:center">'
            + '<button class="dk-btn ok" id="dk-qun-login"' + (state.qunBusy ? ' disabled' : '') + '>'
            + (state.qunBusy ? '⏳ 处理中…' : '📱 刷新二维码') + '</button>'
            + '<button class="dk-btn" id="dk-qun-status">🔄 查登录状态</button>'
            + '</div>'
          if (state.qunQr) {
            h += '<div class="dk-row" style="justify-content:center;margin:8px 0">'
              + '<img src="/api/qqbot-settings/qun-qr?t=' + Date.now() + '" alt="二维码" '
              + 'style="width:230px;height:230px;border:1px solid #e2d9ff;border-radius:8px;background:#fff;object-fit:contain">'
              + '</div>'
              + '<div class="dk-msg" style="text-align:center">用手机 QQ「扫一扫」，摄像头对着<b>这块屏幕</b>扫'
              + '（腾讯只认摄像头；相册 / 长按识别会被拒）</div>'
          }
          if (state.qunMsg) h += '<div class="dk-msg">' + esc(state.qunMsg) + '</div>'
          return h
        }
        var groups = state.qunGroups || []
        var opts = groups.map(function (g) {
          return '<option value="' + esc(g.gc) + '"' + (g.gc === state.qunGc ? ' selected' : '') + '>'
            + esc(g.gn || g.gc) + '（' + esc(g.role || '') + '）</option>'
        }).join('')
        var out = '<div class="dk-row" style="gap:6px;flex-wrap:wrap;align-items:center">'
          + '<span style="font-size:12px;color:#666">群:</span>'
          + '<select class="qqs-sel" id="dk-qun-gc" style="min-width:200px">' + (opts || '<option value="">（没有可管理的群）</option>') + '</select>'
          + '<input class="qqs-txt" id="dk-qun-kw" placeholder="uin 或昵称（留空=全量）" value="' + esc(state.qunKw || '') + '" style="width:170px">'
          + '<button class="dk-btn" id="dk-qun-search">🔍 搜索成员</button>'
          + '<button class="dk-btn no" id="dk-qun-logout" title="清掉本地凭据（下次要重新扫码）">🚪 退出登录</button>'
          + '</div>'
        out += '<div class="dk-msg">✅ 已登录 uin=' + esc(state.qunUin || '?')
          + (state.qunCount ? ' · 该群共 ' + state.qunCount + ' 人' : '') + '</div>'
        out += '<div class="dk-list" id="dk-qun-member-list"></div>'
        return out
      }
      function renderQunMemberList() {
        var box = panel.querySelector('#dk-qun-member-list')
        if (!box) return
        var ms = state.qunMembers || []
        if (state.qunLoading) { box.innerHTML = '<div class="dk-empty">加载中…</div>'; return }
        if (!ms.length) { box.innerHTML = '<div class="dk-empty">还没有成员数据 —— 点「🔍 搜索成员」拉取</div>'; return }
        box.innerHTML = ms.map(function (m) {
          return '<div style="display:flex;align-items:center;gap:8px;padding:4px 2px;border-bottom:1px solid #f0ebff">'
            + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.nick || '(无昵称)') + '</span>'
            + '<span style="flex:none;font-family:monospace;font-size:11px;color:#888">' + esc(m.uin) + '</span>'
            + '<button class="dk-btn no" style="flex:none" data-kick="' + esc(m.uin) + '" data-knick="' + esc(m.nick || '') + '">👢 踢</button>'
            + '</div>'
        }).join('')
        box.querySelectorAll('button[data-kick]').forEach(function (btn) {
          btn.onclick = function () {
            var uin = btn.getAttribute('data-kick')
            var nick = btn.getAttribute('data-knick') || uin
            if (!window.confirm('确定把「' + nick + '」(uin ' + uin + ') 移出群 ' + state.qunGc + ' ？')) return
            doQunKick([uin])
          }
        })
      }
      function loadQunStatus(repaint) {
        api('qun/status').then(function (d) {
          state.qunLogged = !!(d && d.logged)
          if (d && d.uin) state.qunUin = d.uin
          if (d && d.groups && d.groups.length) {
            state.qunGroups = d.groups
            var has = d.groups.some(function (g) { return g.gc === state.qunGc })
            if (!state.qunGc || !has) state.qunGc = d.groups[0].gc
          }
          if (repaint) paintBody()
        }).catch(function () { state.qunLogged = false; if (repaint) paintBody() })
      }
      function doQunLogin() {
        state.qunBusy = true; state.qunMsg = ''
        paintBody()
        apiPost('qun/login', {}).then(function (d) {
          state.qunBusy = false
          if (d && d.logged) {
            state.qunLogged = true; state.qunUin = d.uin || ''
            state.qunMsg = '✅ 已登录（免扫码）'
            loadQunStatus(false); paintBody()
            return
          }
          state.qunQr = !!(d && d.needScan)
          state.qunMsg = (d && d.msg) || (state.qunQr ? '' : '没能生成二维码')
          paintBody()
          if (state.qunQr) startQunPoll()
        }).catch(function (e) { state.qunBusy = false; state.qunMsg = '异常: ' + e.message; paintBody() })
      }
      var qunPollTimer = null
      function startQunPoll() {
        if (qunPollTimer) return
        qunPollTimer = setInterval(function () {
          api('qun/poll').then(function (d) {
            if (d && d.logged) {
              clearInterval(qunPollTimer); qunPollTimer = null
              state.qunLogged = true; state.qunUin = d.uin || ''
              state.qunQr = false; state.qunMsg = '✅ 登录成功'
              loadQunStatus(false); paintBody()
            }
          }).catch(function () { /* ignore */ })
        }, 2500)
      }
      function doQunKick(uins) {
        state.qunMsg = '正在踢…'
        paintBody()
        apiPost('qun/kick', { gc: state.qunGc, uins: uins }).then(function (d) {
          var rs = (d && d.results) || []
          state.qunMsg = (d && d.msg ? d.msg : '完成') + '：' + rs.map(function (x) {
            return x.uin + (x.ec === 0 ? ' ✅' : ' ❌' + x.msg)
          }).join('；')
          loadQunMembers()
        }).catch(function (e) { state.qunMsg = '踢人异常: ' + e.message; paintBody() })
      }
      function loadQunMembers() {
        if (!state.qunGc) { state.qunMsg = '先选一个群'; paintBody(); return }
        state.qunLoading = true
        paintBody()
        // ⚠️ api(path, q) 的 q 是**字符串 query**，不是对象（传对象会变成 ?[object Object]）
        var qs = 'gc=' + encodeURIComponent(state.qunGc) + '&q=' + encodeURIComponent(state.qunKw || '')
        api('qun/members', qs).then(function (d) {
          state.qunLoading = false
          if (d && d.ok) {
            state.qunMembers = d.members || []
            state.qunCount = d.count || 0
            state.qunMsg = '共拉取 ' + state.qunMembers.length + ' 人' + (d.note ? '（' + d.note + '）' : '')
          } else {
            state.qunMembers = []
            state.qunMsg = (d && d.error) || '加载失败'
          }
          paintBody()
        }).catch(function (e) { state.qunLoading = false; state.qunMsg = '异常: ' + e.message; paintBody() })
      }

      function bindBodyEvents() {
        // ── 🚫 无上下文模式（2026-09-27）──
        // 照抄本文件既有模式：paintBody() 渲染完 → 调 bindBodyEvents() 统一绑事件
        // （DOM 每次重绘都是新的，所以必须绑在"渲染后"，而不是 loadCtxless 里）。
        var ctxSaveBtn = panel.querySelector('#dk-ctxless-save')
        if (ctxSaveBtn) ctxSaveBtn.onclick = function () { saveCtxless() }
        var ctxOnBox = panel.querySelector('#dk-ctxless-on')
        if (ctxOnBox) ctxOnBox.onchange = function () { saveCtxless() }
        if (state.tab === 'session' && (state.stTab || 'lm') === 'cl') loadCtxless()
        // 🔨 锤子 · 子标签 + 踢人页按钮（2026-10-02）
        panel.querySelectorAll('[data-hsub]').forEach(function (sb) {
          sb.onclick = function () {
            state.hammerSub = sb.getAttribute('data-hsub')
            paintBody()
          }
        })
        // 🔨 自动撤回 · 保存（2026-10-20）
        var arSaveBtn = panel.querySelector('#dk-ar-save')
        if (arSaveBtn) arSaveBtn.onclick = function () {
          var kv = panel.querySelector('#dk-ar-kws')
          state.arKws = kv ? kv.value : ''
          var on = panel.querySelector('#dk-ar-on'); state.arOn = on ? on.checked : false
          var md = panel.querySelector('#dk-ar-mode'); state.arMode = (md && md.value === 'drop') ? 'drop' : 'keep'
          var dr = panel.querySelector('#dk-ar-dry'); state.arDry = dr ? dr.checked : false
          var mu = panel.querySelector('#dk-ar-mute')
          state.arMute = Math.max(0, parseInt(mu ? mu.value : '0', 10) || 0)
          var arr = []
          ;['text', 'image', 'voice', 'video', 'file'].forEach(function (k) {
            var el = panel.querySelector('#dk-ar-k-' + k)
            if (el && el.checked) arr.push(k)
          })
          state.arKinds = arr
          state.arMsg = '保存中…'
          saveGroupAdmin()
        }
        var qLoginBtn = panel.querySelector('#dk-qun-login')
        if (qLoginBtn) qLoginBtn.onclick = function () { doQunLogin() }
        var qStatusBtn = panel.querySelector('#dk-qun-status')
        if (qStatusBtn) qStatusBtn.onclick = function () { state.qunMsg = '正在查询…'; paintBody(); loadQunStatus(true) }
        var qSearchBtn = panel.querySelector('#dk-qun-search')
        if (qSearchBtn) {
          qSearchBtn.onclick = function () {
            var kwEl = panel.querySelector('#dk-qun-kw')
            state.qunKw = kwEl ? kwEl.value : state.qunKw
            loadQunMembers()
          }
        }
        var qGcSel = panel.querySelector('#dk-qun-gc')
        if (qGcSel) {
          qGcSel.onchange = function () { state.qunGc = qGcSel.value; loadQunMembers() }
        }
        var qLogoutBtn = panel.querySelector('#dk-qun-logout')
        if (qLogoutBtn) {
          qLogoutBtn.onclick = function () {
            if (!window.confirm('清掉本地登录凭据？下次要重新扫码。')) return
            apiPost('qun/logout', {}).then(function () {
              state.qunLogged = false; state.qunUin = ''; state.qunMembers = []
              state.qunGroups = []; state.qunGc = ''; state.qunMsg = '已退出登录'
              paintBody()
            }).catch(function () { state.qunLogged = false; paintBody() })
          }
        }
        var tbs = panel.querySelectorAll('.dk-tab button')
        tbs.forEach(function (btn) {
          btn.onclick = function () {
            state.tab = btn.getAttribute('data-t'); state.msg = ''
            if (state.tab === 'join') loadJoins(); else if (state.tab === 'mute') loadMutes()
            else if (state.tab === 'roster') { loadOutMode(); loadContact() }
            else if (state.tab === 'session') { loadLocalModel(); bindLocalModel(); loadModules() }
            // The companion tab binds after paintBody creates its controls.
            else if (state.tab === 'bp') loadBotplay()
            else if (state.tab === 'chat') { state.chatItems = []; state.chatErr = ''; }
            else if (state.tab === 'memory') loadMemoryPanel()
            paintBody()
          }
        })
        // 📤 群发 · 次级标签切换(2026-09-10)
        panel.querySelectorAll('[data-subtab]').forEach(function (sb) {
          sb.onclick = function () {
            var v = sb.getAttribute('data-subtab')
            state.tab = v; state.msg = ''
            if (v === 'bp') loadBotplay()
            paintBody()
          }
        })
        // ── 群组管理子标签（补丁 merge-group-tabs）：点子标签 = 切旧 tab，保证旧逻辑/旧状态都能用
        panel.querySelectorAll('[data-gsub]').forEach(function (sb) {
          sb.onclick = function () {
            var v = sb.getAttribute('data-gsub')
            state.tab = v; state.msg = ''
            if (v === 'join') loadJoins(); else if (v === 'mute') loadMutes()
            paintBody()
          }
        })
        var gsel = panel.querySelector('#dk-gid')
        if (gsel) gsel.onchange = function (e) {
          state.gid = e.target.value; state.msg = ''
          if (state.tab === 'join') loadJoins(); else if (state.tab === 'mute') loadMutes()
          else if (state.tab === 'chat') { state.chatItems = []; state.chatErr = ''; state.chatBusy = ''; paintBody(); loadChat(true) }
          else paintBody()
        }
        var rads = panel.querySelectorAll('input[name="dk-scope"]')
        rads.forEach(function (r) {
          r.onchange = function () {
            state.sendScope = r.value; state.msg = ''
            if (r.value !== 'c2c') state.sendTo = ''
            if (state.tab === 'chat') { state.chatItems = []; state.chatErr = ''; state.chatBusy = ''; paintBody(); loadChat(true) }
            else paintBody()
          }
        })
        var c2c = panel.querySelector('#dk-c2c')
        if (c2c) c2c.onchange = function (e) {
          state.sendTo = e.target.value; state.msg = ''
          if (state.tab === 'chat') { state.chatItems = []; state.chatErr = ''; state.chatBusy = ''; paintBody(); loadChat(true) }
          else paintBody()
        }
        var srch = panel.querySelector('#dk-target-search')
        if (srch) srch.oninput = function (e) { state.targetQ = e.target.value; applyTargetFilter(panel, state) }
        var txt = panel.querySelector('#dk-text')
        if (txt) { txt.oninput = function (e) { state.sendText = e.target.value; var n = panel.querySelector('.dk-msg'); if (n) n.textContent = '已输 ' + state.sendText.length + '/2000' } }
        var ins = panel.querySelector('#dk-insctx')
        if (ins) { ins.onchange = function (e) { state.insertCtx = !!e.target.checked } }
        var omrad = panel.querySelectorAll('input[name="dk-outmode"]')
        if (omrad) omrad.forEach(function (r2) { r2.onchange = function () { saveOutMode(r2.value) } })
        var snd = panel.querySelector('#dk-send')
        if (snd) snd.onclick = sendNow
        var rj = panel.querySelector('#dk-refresh-join')
        if (rj) rj.onclick = loadJoins
        var rm = panel.querySelector('#dk-refresh-mute')
        if (rm) rm.onclick = loadMutes
        var crf = panel.querySelector('#dk-chat-refresh')
        var goCompanion=panel.querySelector('#dk-chat-companion')
        if(goCompanion) goCompanion.onclick=function(){state.tab='games';paintBody()}
        var goFace=panel.querySelector('#dk-chat-face')
        if(goFace) goFace.onclick=function(){openCompanionPage('/api/qqbot-settings/interview/face','qqbot-face','width=1000,height=780')}
        if (crf) crf.onclick = function () { state.chatItems = []; state.chatErr = ''; state.chatBusy = ''; loadChat(true) }
        if (panel.querySelector('#dk-care-list')) {
          panel.querySelector('#dk-care-list').onclick = function () {
            state.careOpen = !state.careOpen
            requestCare()
          }
          if (!panel._careBound) {
            panel._careBound = true
            panel.addEventListener('click', function (ev) {
              var el = ev.target.closest('[data-chat-star],[data-care-remove],#dk-chat-grouptier,#dk-care-refresh')
              if (!el || el.disabled || state.tab !== 'chat' || state.careRequest) return
              ev.preventDefault()
              if (el.id === 'dk-care-refresh' || !state.careData) { requestCare(); return }
              var kind = el.getAttribute('data-kind')
              var id = el.getAttribute('data-chat-star') || el.getAttribute('data-care-remove') || el.getAttribute('data-care-id')
              if (!id || !kind || state.careNs !== state.ns) return
              var d = state.careData, group = kind === 'group'
              var on = d.tiers[group?'priority':'priorityPeople'].indexOf(id) < 0
              var label = el.getAttribute('data-name') || d.names[kind][id] || (group?'该群':'该用户')
              if (!window.confirm(state.ns + ' · ' + (on?'加入':'移出') + (group?'特别关心群':'特别关心的人') + ' · ' + label + ' (#' + id.slice(-4) + ')？ 当前' + (group?'群聊':'私聊') + '模式 ' + (group?d.groupMode:d.personMode) + '。care 模式下会影响准入，还可能影响记忆与主动互动。其他白名单和委托独立生效。' + (d.shared?'注意：多机器人共用此名单。':''))) return
              requestCare({kind:kind,id:id,on:on,ns:state.ns,revision:d.revision})
            })
          }
          if (!state.careRequest && (state.careNs !== state.ns || Date.now()-state.careAt>15000)) requestCare()
          else syncCare()
        }
        var cbox = panel.querySelector('#dk-chat-box')
        // 「↓ 最新」跳转按钮（2026-10-04 主人要求）：往上翻历史后一键回到最新。
        //   显示条件 = 距底部超过 40px；点一下滚到底、并顺手拉一次更新的消息。
        var jumpLatest = function () {
          var b = panel.querySelector('#dk-chat-box')
          var jb = panel.querySelector('#dk-jump-latest')
          if (b) { b.scrollTop = b.scrollHeight }
          if (jb) jb.classList.remove('on')
          if (state.tab === 'chat' && !state.chatBusy) { try { loadChatNewer() } catch (e) { /* 还没加载过也没关系 */ } }
        }
        var syncJumpLatest = function (b) {
          try {
            var jb = panel.querySelector('#dk-jump-latest')
            if (!jb || !b) return
            if ((b.scrollHeight - b.scrollTop - b.clientHeight) > 40) jb.classList.add('on')
            else jb.classList.remove('on')
          } catch (e) { /* ignore */ }
        }
        state._syncJumpLatest = syncJumpLatest
        if (cbox) cbox.onscroll = function () {
          // ⚠️ 必须放在下面的 early return **之前** —— 否则 tab 不是 chat / 加载中就永远不显示按钮
          syncJumpLatest(cbox)
          if (state.tab !== 'chat' || !state.chatMore || state.chatBusy) return
          if (cbox.scrollTop <= 4) loadChat(false) // 顶部 → 加载更早
        }
        var jbtn = panel.querySelector('#dk-jump-latest')
        if (jbtn) jbtn.onclick = jumpLatest
        // 2026-10-01 主人要求：「滚轮向下滚一次就刷新一下」——**不管有没有滚动成功**
        //   （已经停在底部也刷：方便随时确认有没有新消息，比每个来回点 🔄 刷新省事）。
        //   向上滚不拦（交给上面的"到顶部加载更早"，两个功能不打架）。
        //   ⚠️ 一次滚轮会连发多个 wheel 事件 → 按 400ms 时间窗合并成一次，避免刷爆；
        //   ⚠️ 加载中(busy)直接跳过，别打断正在进行的请求。
        if (cbox) cbox.onwheel = function (e) {
          if (state.tab !== 'chat') return
          if (e && e.deltaY <= 0) return
          var now = Date.now()
          if (now - (state.chatWheelAt || 0) < 400) return
          state.chatWheelAt = now
          if (state.chatBusy) return
          loadChatNewer()   // ★ 增量: 只把新消息接在下面, 不重绘不闪不跳位置
        }
        var cinput = panel.querySelector('#dk-chat-input')
        if (cinput) {
          cinput.oninput = function (e) {
            state.chatText = e.target.value
            var n = panel.querySelector('#dk-chat-cnt'); if (n) n.textContent = state.chatText.length + '/2000'
            if (state.sendScope !== 'c2c') chatAtScan() // 输入 @ 弹成员候选
          }
          cinput.onkeydown = function (e) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              if (atM.open) {
                e.preventDefault()
                var lst = chatAtList()
                if (lst.length) { atM.idx = (atM.idx + (e.key === 'ArrowDown' ? 1 : -1) + lst.length) % lst.length; chatAtRender() }
              }
              return
            }
            if (e.key === 'Enter') {
              if (atM.open) {
                var l2 = chatAtList()
                if (l2.length) { e.preventDefault(); chatAtPick(l2[atM.idx >= l2.length ? 0 : atM.idx].mid); return }
              }
              if (!e.shiftKey) { e.preventDefault(); chatSend('auto') }
              return
            }
            if (e.key === 'Escape' && atM.open) { chatAtClose(); return }
          }
          // 粘贴/拖拽图片 → 自动转 [MEDIA:kind|来源] 追加进文本框(有本机路径直用, 否则小文件上传到 dock-uploads)
          cinput.onpaste = function (e) {
            var files = (e.clipboardData && e.clipboardData.files) ? Array.from(e.clipboardData.files) : []
            // 截图/复制位图时 clipboardData.files 常为空 → 从 items 里捞图片
            if (!files.length && e.clipboardData && e.clipboardData.items) {
              for (var i = 0; i < e.clipboardData.items.length; i++) {
                var it = e.clipboardData.items[i]
                if (it.kind === 'file' || String(it.type).indexOf('image/') === 0) {
                  var f = (it.getAsFile && it.getAsFile()) || null
                  if (f) files.push(f)
                }
              }
            }
            if (files.length) { e.preventDefault(); chatIngestFiles(files) }
          }
          cinput.addEventListener('dragover', function (e) { e.preventDefault() })
          cinput.ondrop = function (e) {
            e.preventDefault()
            var files = (e.dataTransfer && e.dataTransfer.files) ? Array.from(e.dataTransfer.files) : []
            if (files.length) chatIngestFiles(files)
          }
        }
        // 群聊目标: 预热 @ 成员表(输入 @ 时已缓存)
        if (state.sendScope !== 'c2c' && state.gid) chatLoadAtMembers()
        else chatAtClose()
        var cins = panel.querySelector('#dk-chat-ins')
        if (cins) cins.onclick = function () { state.chatIns = !state.chatIns; cins.textContent = '🧠 ' + (state.chatIns ? '记入上下文' : '不记上下文') }
        var csend = panel.querySelector('#dk-chat-send')
        if (csend) csend.onclick = function () { chatSend('auto') }
        var fadd = panel.querySelector('#dk-chat-add-file')
        var fpick = panel.querySelector('#dk-chat-file')
        if (fadd && fpick) fadd.onclick = function () { fpick.value = ''; fpick.click() }
        if (fpick) fpick.onchange = function () { var files = Array.from(fpick.files || []); if (files.length) chatIngestFiles(files, true) }
        var iadd = panel.querySelector('#dk-chat-add-img')
        if (iadd) iadd.onclick = function () {
          // 弹小窗输入本机路径或网络图片 → 插入 [MEDIA:image|src](追加, 不清空已有文本)
          var src = window.prompt('输入图片来源: 本机绝对路径(D:\\xxx\\a.jpg) 或 http(s) 图片地址', '')
          if (src === null) return
          src = String(src || '').trim()
          if (!src) return
          chatInsertMedia('image', src)
        }
        var bd = panel.querySelector('#dk-bind')
        if (bd) bd.onclick = function () { state.bindGid = (panel.querySelector('#dk-bindgid') || {}).value || ''; state.bindName = (panel.querySelector('#dk-bindname') || {}).value || ''; doBind() }
        // ── 🎮 互动事件装配器: 列表选择/删除/新建/保存/编辑器字段 ──
        var bpList = panel.querySelector('#dk-bp-list')
        if (bpList) bpList.querySelectorAll('[data-bpidx]').forEach(function (it) {
          it.onclick = function () {
            var idx = Number(it.getAttribute('data-bpidx'))
            state.bpSel = idx
            state.bpDraft = JSON.parse(JSON.stringify(state.bpEvents[idx] || {}))
            paintBody()
          }
        })
        bpList && bpList.querySelectorAll('[data-bpdel]').forEach(function (b) {
          b.onclick = function (e) {
            e.stopPropagation()
            var idx = Number(b.getAttribute('data-bpdel'))
            state.bpEvents.splice(idx, 1)
            if (state.bpSel === idx) { state.bpSel = null; state.bpDraft = null }
            else if (state.bpSel !== null && state.bpSel > idx) state.bpSel -= 1
            paintBody()
          }
        })
        // 📋 事件 → 卡片编辑器(2026-09-10 主人要求): 把事件的正文预设+按钮复制进「📝 卡片」, 便于改完再发
        bpList && bpList.querySelectorAll('[data-bp2card]').forEach(function (b) {
          b.onclick = function (e) {
            e.stopPropagation()
            var idx = Number(b.getAttribute('data-bp2card'))
            var ev = state.bpEvents[idx]
            if (!ev) return
            // 正文: 事件自定义 contentText; 空则用事件默认模板
            state.cardMd = (ev.contentText && String(ev.contentText).trim())
              ? String(ev.contentText)
              : ('## 🎮 ' + (ev.name || '互动事件') + '\n\n点下方按钮完成互动 👇')
            // 按钮 → 卡片编辑器的文本格式(**显式带类型后缀**, 三种动作都能无损搬过来):
            //   jump_url → 文字|网址|url　command → 文字|指令|cmd　reply_text → 文字|文本|text
            state.cardBtns = (ev.buttons || []).map(function (bb) {
              var act = (bb && bb.botAction) || {}
              var label = (bb && bb.label) || '按钮'
              if (act.type === 'jump_url') return label + '|' + String(act.url || '') + '|url'
              if (act.type === 'command') return label + '|' + String(act.text || '').replace(/^\//, '') + '|cmd'
              return label + '|' + String(act.text || '') + '|text'
            }).join('\n')
            state.tab = 'card'
            paintBody()
            setTimeout(function () {
              var h = panel.querySelector('#dk-card-hint')
              if (h) h.textContent = '📋 已从事件「' + (ev.name || '') + '」载入预设(正文 ' + state.cardMd.length + ' 字 / 按钮 ' + (ev.buttons || []).length + ' 个) — 可直接发送, 也可改完再发'
            }, 0)
          }
        })
        var bpNew = panel.querySelector('#dk-bp-new')
        if (bpNew) bpNew.onclick = function () {
          state.bpSel = null
          state.bpDraft = { id: '', name: '', contentText: '', maxClicks: 0, expireSec: 600, buttonsPerRow: 1, perm: { type: 'all', userIds: [] }, buttons: [{ id: 'b1', label: '按钮', botAction: { type: 'reply_text', text: '' }, llmEffect: { mode: 'no_append', contextText: '' } }] }
          paintBody()
        }
        // 编辑器字段(名称/id/有效期/总次数/权限)
        var bpName = panel.querySelector('#dk-bp-name')
        if (bpName) bpName.oninput = function (e) { state.bpDraft.name = e.target.value }
        var bpId = panel.querySelector('#dk-bp-id')
        if (bpId) bpId.oninput = function (e) { state.bpDraft.id = e.target.value.trim() }
        var bpContent = panel.querySelector('#dk-bp-content')
        if (bpContent) bpContent.oninput = function (e) { state.bpDraft.contentText = e.target.value }
        var bpPerm = panel.querySelector('#dk-bp-perm')
        if (bpPerm) bpPerm.onchange = function (e) {
          state.bpDraft.perm = state.bpDraft.perm || {}
          state.bpDraft.perm.type = e.target.value
          paintBody() // users 档要显示 openid 输入框
        }
        var bpUsers = panel.querySelector('#dk-bp-users')
        if (bpUsers) bpUsers.oninput = function (e) {
          state.bpDraft.perm = state.bpDraft.perm || {}
          state.bpDraft.perm.userIds = String(e.target.value || '').split(/[,，\s]+/).map(function (s) { return s.trim() }).filter(Boolean)
        }
        var bpExpire = panel.querySelector('#dk-bp-expire')
        if (bpExpire) bpExpire.oninput = function (e) { state.bpDraft.expireSec = Math.max(30, Number(e.target.value) || 600) }
        var bpMax = panel.querySelector('#dk-bp-max')
        if (bpMax) bpMax.oninput = function (e) { state.bpDraft.maxClicks = Math.max(0, Number(e.target.value) || 0) }
        var bpPerRow = panel.querySelector('#dk-bp-perrow')
        if (bpPerRow) bpPerRow.oninput = function (e) { state.bpDraft.buttonsPerRow = Math.max(1, Math.min(5, Math.round(Number(e.target.value)) || 1)); bpLayoutHint() }
        // 按钮行编辑(label/botAction.type/llmEffect.mode/删除/回复文本/对AI说的话)
        var bpBtns = panel.querySelectorAll('[data-bplabel]')
        bpBtns.forEach(function (inp) {
          var bi = Number(inp.getAttribute('data-bplabel'))
          inp.oninput = function (e) {
            state.bpDraft.buttons[bi].label = e.target.value
            if (!state.bpDraft.buttons[bi].id) state.bpDraft.buttons[bi].id = 'b' + (bi + 1)
          }
        })
        var bpActs = panel.querySelectorAll('[data-bpact]')
        bpActs.forEach(function (sel) {
          var bi = Number(sel.getAttribute('data-bpact'))
          sel.onchange = function (e) {
            state.bpDraft.buttons[bi].botAction = state.bpDraft.buttons[bi].botAction || {}
            state.bpDraft.buttons[bi].botAction.type = e.target.value
          }
        })
        var bpModes = panel.querySelectorAll('[data-bpmode]')
        bpModes.forEach(function (sel) {
          var bi = Number(sel.getAttribute('data-bpmode'))
          sel.onchange = function (e) {
            state.bpDraft.buttons[bi].llmEffect = state.bpDraft.buttons[bi].llmEffect || {}
            state.bpDraft.buttons[bi].llmEffect.mode = e.target.value
          }
        })
        var bpTexts = panel.querySelectorAll('[data-bpacttext]')
        bpTexts.forEach(function (inp) {
          var bi = Number(inp.getAttribute('data-bpacttext'))
          inp.oninput = function (e) {
            state.bpDraft.buttons[bi].botAction = state.bpDraft.buttons[bi].botAction || {}
            state.bpDraft.buttons[bi].botAction.text = e.target.value
          }
        })
        // 跳链接按钮的 URL 输入
        var bpUrls = panel.querySelectorAll('[data-bpurl]')
        bpUrls.forEach(function (inp) {
          var bi = Number(inp.getAttribute('data-bpurl'))
          inp.oninput = function (e) {
            state.bpDraft.buttons[bi].botAction = state.bpDraft.buttons[bi].botAction || {}
            state.bpDraft.buttons[bi].botAction.url = e.target.value
          }
        })
        var bpCtxs = panel.querySelectorAll('[data-bpctx]')
        bpCtxs.forEach(function (inp) {
          var bi = Number(inp.getAttribute('data-bpctx'))
          inp.oninput = function (e) {
            state.bpDraft.buttons[bi].llmEffect = state.bpDraft.buttons[bi].llmEffect || {}
            state.bpDraft.buttons[bi].llmEffect.contextText = e.target.value
          }
        })
        var bpDelBtn = panel.querySelectorAll('[data-bpdelbtn]')
        bpDelBtn.forEach(function (b) {
          b.onclick = function () {
            state.bpDraft.buttons.splice(Number(b.getAttribute('data-bpdelbtn')), 1)
            paintBody()
          }
        })
        var bpAddBtn = panel.querySelector('#dk-bp-addbtn')
        if (bpAddBtn) bpAddBtn.onclick = function () {
          var cap = Math.max(1, Math.min(5, Math.round(Number(state.bpDraft.buttonsPerRow)) || 1)) * 5
          if (state.bpDraft.buttons.length >= cap) return
          state.bpDraft.buttons.push({ id: 'b' + (state.bpDraft.buttons.length + 1), label: '按钮', botAction: { type: 'reply_text', text: '' }, llmEffect: { mode: 'no_append', contextText: '' } })
          paintBody()
        }
        var bpSave = panel.querySelector('#dk-bp-save')
        if (bpSave) bpSave.onclick = saveBotplay

        // ── 🤖 让 AI 写(2026-10-05): 需求文本域 + 按钮 ──
        var bpReq = panel.querySelector('#dk-bp-req')
        if (bpReq) bpReq.oninput = function (e) { state.bpReq = e.target.value }
        var bpAi = panel.querySelector('#dk-bp-aiwrite')
        if (bpAi) bpAi.onclick = letAiWriteBotplay
        // ── 🤖 自定义事件: 重载模块 / 看源码 / 复制路径 ──
        var bpReload = panel.querySelector('#dk-bp-extreload')
        if (bpReload) bpReload.onclick = function () {
          var f = state.bpDraft && state.bpDraft.file ? String(state.bpDraft.file) : ''
          var eh = panel.querySelector('#dk-bp-exthint')
          state.bpExtBusy = '重载中…'
          if (eh) eh.textContent = '重载中…'
          apiPost('group/botplay-ext/reload', { ns: state.ns || 'im-qqbot', file: f }).then(function (d) {
            state.bpExtBusy = ''
            if (eh) eh.textContent = (d && d.ok) ? ('✓ ' + (d.msg || '已重载')) : ('✗ ' + ((d && (d.error || d.msg)) || '重载失败'))
            try { loadVersion() } catch (eV1) {}
            loadBotplayExt(true)
          }).catch(function (e) {
            state.bpExtBusy = ''
            if (eh) eh.textContent = '重载异常: ' + e.message
          })
        }
        var bpSrc = panel.querySelector('#dk-bp-extsrc')
        if (bpSrc) bpSrc.onclick = function () {
          var f = state.bpDraft && state.bpDraft.file ? String(state.bpDraft.file) : ''
          var eh = panel.querySelector('#dk-bp-exthint')
          if (!f) return
          if (eh) eh.textContent = '读取源码中…'
          api('group/botplay-ext/source', 'ns=' + encodeURIComponent(state.ns || 'im-qqbot') + '&file=' + encodeURIComponent(f)).then(function (d) {
            if (d && d.ok) { state.bpSrcText = d.text; state.bpSrcPath = d.path; paintBody() }
            else if (eh) eh.textContent = '✗ ' + ((d && (d.error || d.msg)) || '读取失败')
          }).catch(function (e) { if (eh) eh.textContent = '异常: ' + e.message })
        }
        var bpSrcClose = panel.querySelector('#dk-bp-srcclose')
        if (bpSrcClose) bpSrcClose.onclick = function () { state.bpSrcText = null; state.bpSrcPath = ''; paintBody() }
        var bpExtDir = panel.querySelector('#dk-bp-extdir')
        if (bpExtDir) bpExtDir.onclick = function () {
          var p = (state.bpExt && state.bpExt.dir) || ''
          if (!p) return
          copyText(p, '#dk-bp-exthint', '✓ 已复制扩展目录: ')
        }
        var bpExtEvents = panel.querySelector('#dk-bp-extevents')
        if (bpExtEvents) bpExtEvents.onclick = function () {
          var dr = (state.bpExt && state.bpExt.dataRoot) || ''
          if (!dr) return
          copyText(dr + '\\botplay-events.json', '#dk-bp-exthint', '✓ 已复制事件文件路径: ')
        }
      }
      // 复制文本到剪贴板(带老浏览器回落); hintSel 指定的元素里回显提示
      function copyText(text, hintSel, okPrefix) {
        var h = hintSel ? panel.querySelector(hintSel) : null
        var done = function () { if (h) h.textContent = (okPrefix || '已复制: ') + text }
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done, function () { done() })
            return
          }
        } catch (e) { /* 回落 */ }
        done()
      }
      // 在 state.bpExt.mods 里按文件名找模块状态(插件未就绪时 bpExt 可能是 null)
      function bpExtOf(file) {
        if (!state.bpExt || !Array.isArray(state.bpExt.mods)) return null
        var f = String(file || '')
        for (var i = 0; i < state.bpExt.mods.length; i++) { if (state.bpExt.mods[i] && state.bpExt.mods[i].file === f) return state.bpExt.mods[i] }
        return null
      }
      // 路径优先用 host 报的绝对路径; host 没给就按数据根拼一个(至少让主人知道该去哪儿找)
      function pickPath(p, st) {
        if (p) return p
        var dr = (st && st.dataRoot) || (state.bpExt && state.bpExt.dataRoot) || ''
        return dr ? (dr + '\\.qqbot-extensions\\botplay\\' + String((state.bpDraft && state.bpDraft.file) || '')) : ''
      }
      // 🤖 让 AI 写自定义事件: 把需求文本域的内容交给 host 现拼提示词(附接口文档+契约), 再由它唤醒当前会话 AI
      function letAiWriteBotplay() {
        var h = panel.querySelector('#dk-bp-aihint')
        var reqEl = panel.querySelector('#dk-bp-req')
        var req = String((reqEl ? reqEl.value : state.bpReq) || '').trim()
        state.bpReq = req
        if (!req) { if (h) h.textContent = '✗ 先在输入框里写你要的事件需求(大白话就行)'; return }
        var hit = state.detectedHit
        if (!hit || !hit.peerId) { if (h) h.textContent = '✗ 顶栏「当前会话」不是 QQ 群/私聊 —— 先切到与 bot 的群或私聊会话, 才知道把需求发给谁'; return }
        var ns = hit.ns || state.ns
        // 顺手把"已占用的 id/文件名"一起带过去, 免得 AI 撞号(它自己也能读文件, 但这句更省事)
        var ids = (state.bpEvents || []).map(function (e) { return e.id }).filter(Boolean).join(', ')
        var files = (state.bpEvents || []).map(function (e) { return e.file }).filter(Boolean).join(', ')
        if (ids || files) req += '\n\n(小提示: 已经占用的事件 id: ' + (ids || '无') + '；已用模块文件: ' + (files || '无') + ' —— 请避开重名)'
        if (h) h.textContent = '发给 AI 中…(' + (hit.scope === 'group' ? '群' : '私聊') + '「' + (hit.name || '') + '」)'
        apiPost('group/botplay-ext/let-ai-write', { ns: ns || 'im-qqbot', scope: hit.scope, peerId: hit.peerId, requirement: req })
          .then(function (d) {
            if (h) h.textContent = (d && d.ok) ? ('✓ ' + d.msg + ' 写完记得点事件的「🔄 重载模块」') : ('✗ ' + ((d && (d.error || d.msg)) || '失败'))
          })
          .catch(function (e) { if (h) h.textContent = '异常: ' + e.message })
      }
      // QQ 键盘布局限制(官方 API): 键盘最多 5 行 × 每行最多 5 个按钮 → 行数=ceil(按钮数/每行数)≤5 才合法
      function bpRowCount(ev) {
        var per = Math.max(1, Math.min(5, Math.round(Number(ev.buttonsPerRow)) || 1))
        var n = (ev.buttons || []).length
        return { n: n, per: per, rows: Math.ceil(n / per) }
      }
      // 编辑器内实时刷新布局提示(改「每行按钮」时调用, 不重建 DOM 保输入焦点)
      function bpLayoutHint() {
        if (!state.bpDraft || !panel) return
        var el = panel.querySelector('#dk-bp-layout')
        if (!el) return
        var c = bpRowCount(state.bpDraft)
        var over = c.rows > 5
        el.textContent = '共 ' + c.n + ' 个 · 每行 ' + c.per + ' 个 → ' + c.rows + ' 行' + (over ? '(超 QQ 上限 5 行, 发卡会报错!)' : '(≤5 行 ✅)')
        el.style.color = over ? '#e03131' : '#2f9e44'
      }
      // 🎮 互动事件装配器: 读/存走独立文件路由(2026-09-10 M4.3: {dataRoot}/.qqbot/botplay-events.json)
      function loadBotplay() {
        if (state.tab !== 'bp') return
        api('group/botplay-events', state.ns ? 'ns=' + encodeURIComponent(state.ns) : '')
          .then(function (d) {
            if (d && d.ok && Array.isArray(d.events)) {
              state.bpEvents = JSON.parse(JSON.stringify(d.events))
              if (!state.bpDraft && state.bpEvents.length) { state.bpSel = 0; state.bpDraft = JSON.parse(JSON.stringify(state.bpEvents[0])) }
              else if (!state.bpEvents.length) { state.bpSel = null; state.bpDraft = null }
              paintBody()
            }
          }).catch(function () {})
        // 🤖 自定义事件模块状态(路径/是否存在/mtime/加载错误) —— 与事件列表并行拉, 不阻塞编辑器渲染
        loadBotplayExt(false)
      }
      // 🤖 自定义事件: 拉模块状态(有自定义事件才拉, 省一次请求)
      // repaint=true 时重绘(重载后要刷新"已加载/已改动"标记); 否则只更新 state, 不打断正在打字的主人
      function loadBotplayExt(repaint) {
        if (state.tab !== 'bp') return
        var hasExt = (state.bpEvents || []).some(function (e) { return !!(e && e.file && String(e.file).trim()) })
        if (!hasExt && !repaint) return
        api('group/botplay-ext/status', state.ns ? 'ns=' + encodeURIComponent(state.ns) : '')
          .then(function (d) {
            if (d && d.ok) { state.bpExt = d; if (repaint) paintBody() }
          }).catch(function () { /* 拉不到就按"未就绪"显示路径 */ })
      }
      function saveBotplay() {
        var hint = panel.querySelector('#dk-bp-hint')
        var ok = function (v) { if (hint) hint.textContent = v }
        // 草稿回写进列表(存在编辑中草稿时)
        if (state.bpDraft) {
          var draft = state.bpDraft
          if (!draft.id || !/^[A-Za-z0-9_-]+$/.test(draft.id)) { ok('⚠️ id 必填且只能 字母/数字/_/-'); return }
          if (!draft.name || !draft.name.trim()) { ok('⚠️ 事件名必填'); return }
          if (!Array.isArray(draft.buttons) || !draft.buttons.length) { ok('⚠️ 至少 1 个按钮'); return }
          var dupId = false
          state.bpEvents.forEach(function (ev, i) { if (ev.id === draft.id && i !== state.bpSel) dupId = true })
          if (dupId) { ok('⚠️ 事件 id 重复: ' + draft.id); return }
          var draftRow = bpRowCount(draft)
          if (draftRow.rows > 5) { ok('⚠️ 「' + draft.name + '」按钮布局超限: ' + draftRow.n + ' 个按钮 × 每行 ' + draftRow.per + ' 个 = ' + draftRow.rows + ' 行(QQ 键盘最多 5 行)'); return }
          if (state.bpSel !== null && state.bpEvents[state.bpSel]) state.bpEvents[state.bpSel] = JSON.parse(JSON.stringify(draft))
          else { state.bpEvents.push(JSON.parse(JSON.stringify(draft))); state.bpSel = state.bpEvents.length - 1 }
        }
        var badEv = null
        state.bpEvents.forEach(function (ev) { var c = bpRowCount(ev); if (c.rows > 5 && !badEv) badEv = { name: ev.name, per: c.per, rows: c.rows } })
        if (badEv) { ok('⚠️ 事件「' + badEv.name + '」每行 ' + badEv.per + ' 个 → ' + badEv.rows + ' 行, 超 QQ 5 行上限, 未保存'); return }
        if (hint) hint.textContent = '保存中…'
        apiPost('group/botplay-events', { ns: state.ns || 'im-qqbot', events: state.bpEvents }).then(function (d) {
          if (d && d.ok) { if (hint) hint.textContent = '✅ 已保存(共 ' + state.bpEvents.length + ' 个事件, live 热更已生效)' }
          else { if (hint) hint.textContent = '保存失败: ' + ((d && (d.error || d.msg)) || '未知错误') }
        }).catch(function () { if (hint) hint.textContent = '保存异常' })
      }
      // ── 💬 聊天视图: 数据拉取 / QQ 风格气泡渲染 / 顶部滚动分页 ──
      function chatPeerReady() {
        return state.sendScope === 'c2c' ? !!state.sendTo : !!state.gid
      }
      function chatPeerName() {
        return state.sendScope === 'c2c'
          ? ('私聊「' + (c2cSelName()) + '」')
          : ('群「' + (groupSelName()) + '」')
      }
      // 剥 Markdown 语法(移植自 gal-view transcript.mjs, 保留正文)让气泡像 QQ 纯文本
      function mdPlain(t) {
        if (typeof t !== 'string') return ''
        return t
          .replace(/^```[^\n]*$/gm, '')
          .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, '')
          .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1')
          .replace(/\*\*([^*\n]+)\*\*/g, '$1')
          .replace(/~~([^~\n]+)~~/g, '$1')
          .replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\*)(?![*\w])/g, '$1$2')
          .replace(/`([^`\n]+)`/g, '$1')
          .replace(/^#{1,6}[ \t]+/gm, '')
          .replace(/^>[ \t]?/gm, '')
          .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '')
          .replace(/^[-*+][ \t]+/gm, '')
          .replace(/^\d+\.[ \t]+/gm, '')
          .replace(/\r\n?/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
      }
      function chatTime(ts) {
        if (!ts) return ''
        var d = new Date(ts)
        if (isNaN(d.getTime())) return ''
        var p2 = function (n) { return String(n).padStart(2, '0') }
        var hm = p2(d.getHours()) + ':' + p2(d.getMinutes())
        var now = new Date()
        if (d.toDateString() === now.toDateString()) return hm
        return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm
      }
      // reset=true 拉最新一页(清空重载); reset=false 用 chatOldest 加载更早并保持视口
      function loadChat(reset) {
        if (!state.ns) { renderChatList(); return }
        if (!chatPeerReady()) { state.chatItems = []; state.chatMore = false; state.chatErr = '先选一个群/私聊目标'; renderChatList(); return }
        if (state.chatBusy) return
        var req = (state._chatReq || 0) + 1
        state._chatReq = req
        var mode = reset ? 'chat' : 'more'
        state.chatBusy = mode
        if (reset) { state.chatItems = []; state.chatOldest = 0; state.chatNewest = 0 }
        var box = document.getElementById('dk-chat-box')
        var keep = 0
        if (box && mode === 'more') keep = box.scrollHeight - box.scrollTop
        renderChatList(mode === 'more' ? keep : null) // 加载更早时别把视口拉回底部
        var peerId = state.sendScope === 'c2c' ? state.sendTo : state.gid
        var q = 'ns=' + encodeURIComponent(state.ns) + '&scope=' + state.sendScope + '&peerId=' + encodeURIComponent(peerId) + '&limit=80'
        if (mode === 'more' && state.chatOldest > 0) q += '&beforeSeq=' + state.chatOldest
        api('chat/history', q).then(function (d) {
          if (req !== state._chatReq) return // 切了目标/又刷新了 → 旧响应丢弃
          state.chatBusy = ''
          try { state.chatDebug = (d && d.debug) || null } catch (e) { /* ignore */ }
          if (!d || !d.ok) { state.chatErr = (d && (d.error || d.msg)) || '加载失败'; renderChatList(); return }
          var list = (Array.isArray(d.items) ? d.items : []).filter(function (it) {
            return it && ((typeof it.text === 'string' && it.text) || (Array.isArray(it.images) && it.images.length))
          })
          var _beforeCount = state.chatItems.length
          if (mode === 'more') {
            var have = {}
            state.chatItems.forEach(function (x) { have[x.seq] = 1 })
            state.chatItems = list.filter(function (x) { return !have[x.seq] }).concat(state.chatItems)
          } else {
            state.chatItems = list
          }
          state.chatMore = d.hasMore === true
          if (mode === 'more' && state.chatItems.length === _beforeCount) state.chatMore = false
          state.chatErr = ''
          // 台账/记忆库补进来的旧消息 seq=0，不能拿它当分页游标（否则 beforeSeq 被省略、一直重拉最新页）
          var _firstSeq = 0
          for (var _ci = 0; _ci < state.chatItems.length; _ci++) {
            var _sq = Number(state.chatItems[_ci].seq)
            if (_sq > 0) { _firstSeq = _sq; break }
          }
          state.chatOldest = _firstSeq
          if (mode === 'more' && !_firstSeq) state.chatMore = false
          // 2026-10-01: 记住"已加载到的**最新事件 seq**" —— 滚轮增量刷新(loadChatNewer)的起点。
          //   ⚠️ 不能拿 d.tailSeq(= sess.seq = 下一个可用 seq): 正扫是 afterSeq+1 起, 记大会**漏一条/取不到**。
          var _maxSeq = 0
          state.chatItems.forEach(function (x) { var n = Number(x.seq); if (n > _maxSeq) _maxSeq = n })
          state.chatNewest = _maxSeq
          renderChatList(mode === 'more' ? keep : null)
        }).catch(function () {
          if (req !== state._chatReq) return
          state.chatBusy = ''
          state.chatErr = '网络错误'
          renderChatList()
        })
      }
      // 文本里的 URL → 可点链接(2026-09-10 主人实测: "这个 jump_url 进不了 dock 聊天界面" ——
      // 卡片分享/ARK 里的 jump_url 在气泡里是纯文本, 点不动)。
      // ⚠️ 必须在 esc() 之后调用: 只对**已转义**的纯文本做替换, 拼进 href 的也是转义后的串 → 不开新的 XSS 面。
      function linkifyText(escaped) {
        return String(escaped || '').replace(/https?:\/\/[^\s<>"']+/g, function (u) {
          // 尾随标点不入链接(中文标点也剥), 避免把「。」「）」吃进 URL
          var trail = ''
          var m = u.match(/[.,;:!?，。；：！？、）)】」』"']+$/)
          if (m) { trail = m[0]; u = u.slice(0, u.length - trail.length) }
          if (!u) return trail
          return '<a class="dk-link" href="' + u + '" target="_blank" rel="noopener noreferrer" title="' + u + '">' + u + '</a>' + trail
        })
      }
      // ── 媒体地址归一(2026-09-13 主人要求: dock 聊天界面图片要**同时兼容 url 与本地路径/图库链接**) ──
      //   入站消息的图片已改为给**本地路径**(省 token、看图不用再下载), 浏览器直接拿 D:\… 当然加载不出来,
      //   于是统一转成同源直出 URL: /api/qqbot-settings/chat/raw-media?p=<本机路径>。
      //   http(s) / 已是 /api/... 的(含 sticker-img?id=xxx 图库链接) 一律原样。
      function chatMediaURL(u) {
        var s = String(u || '').trim()
        if (!s) return s
        if (/^(https?:|\/\/|\/api\/|data:|blob:)/i.test(s)) return s
        if (/^[A-Za-z]:[\\/]/.test(s) || /^\\\\/.test(s) || s.charAt(0) === '/') {
          return '/api/qqbot-settings/chat/raw-media?p=' + encodeURIComponent(s)
        }
        return s
      }
      // 图库兜底: 消息里记的本地路径是"当时"的(candidate→library 搬层后就失效),
      //   但文件名正是图库 id(12 位 sha1) → 加载失败时再用 sticker-img?id= 试一次(按 id 解析, 与层无关)
      function chatStickerFallback(src) {
        var s = String(src || '')
        if (s.indexOf('/chat/raw-media?p=') >= 0) {
          try { s = decodeURIComponent(s.split('p=')[1] || '') } catch (e) { /* 保持原样 */ }
        }
        var base = s.replace(/[?#].*$/, '').split(/[\\/]/).pop() || ''
        var idm = base.match(/^([0-9a-f]{12})\.([a-z0-9]{2,5})$/i)
        if (!idm) return ''
        var dd = ''
        try { dd = curDataDir() || '' } catch (e) { dd = '' }
        return '/api/qqbot-settings/sticker-img?id=' + encodeURIComponent(idm[1]) + (dd ? '&dataDir=' + encodeURIComponent(dd) : '')
      }
      // 2026-10-01: 状态行单独成函数 —— 增量追加新消息后只更新这行, 不重绘整个列表
      function updateChatStatus() {
        var st = document.getElementById('dk-chat-status')
        if (!st) return
        if (state.chatBusy === 'send') st.textContent = '发送中…'
        else if (chatFlash) st.textContent = chatFlash
        else if (state.chatBusy === 'new') st.textContent = '检查新消息…'
        else if (state.chatBusy) st.textContent = state.chatBusy === 'chat' ? '加载中…' : '加载更早…'
        else if (state.chatErr) st.textContent = state.chatErr
        else if (!state.chatItems.length) st.textContent = '暂无记录 —— 机器人和该目标聊过后会显示在这里'
        else st.textContent = '共 ' + state.chatItems.length + ' 条 · ' + chatPeerName() + (state.chatMore ? ' · 上滑加载更早' : ' · 已到最早')
          + (state.chatDebug ? ' ｜🔍 ' + state.chatDebug.seq + '/' + state.chatDebug.eventsLen + '/' + state.chatDebug.got : '')
        // 🔍 临时诊断（2026-10-04，定位"只显示最旧"用）：鼠标悬停看完整信息
        try { if (state.chatDebug) st.title = JSON.stringify(state.chatDebug) } catch (e) { /* ignore */ }
      }
      // 2026-10-01: 单条气泡 HTML 抽成函数 —— renderChatList 与"增量追加"共用同一套渲染
      function careStarHtml(id,label) {
        var ready = state.careNs === state.ns && state.careTiers && !state.careRequest
        var on = ready && state.careTiers.priorityPeople.indexOf(String(id)) >= 0
        return '<button type="button" style="background:none;border:none;padding:2px 5px" class="dk-star' + (on?' on':'') + '" data-chat-star="' + esc(String(id)) + '" data-kind="person" data-name="' + esc(label) + '" data-on="' + (ready?(on?'1':'0'):'?') + '" ' + (ready?'aria-pressed="'+!!on+'"':'disabled') + ' title="手动特别关心 · 涉及私聊准入和记忆">' + (ready?(on?'★':'☆'):'…') + '</button>'
      }
      // END careStarHtml
      function requestCare(change) {
        if (!state.ns || state.careRequest) return
        var ns=state.ns, token=state.careRequest={}
        state.careError=''
        syncCare()
        var task=change ? apiPost('care-list',change) : api('care-list','ns='+encodeURIComponent(ns))
        task.then(function(d){
          if (state.careRequest!==token || state.ns!==ns) return
          state.careRequest=null
          state.careNs=ns
          state.careAt=Date.now()
          state.careData=d && d.ok && d.ns===ns && d.tiers && d.revision ? d : null
          state.careTiers=state.careData && d.tiers
          if (!state.careData) state.careError=(d && d.error)||'权限状态未知，请刷新或重启宿主'
          else if (change) state.memPanel=null
          syncCare()
        })
      }
      function syncCare() {
        if (!panel) return
        var btn=panel.querySelector('#dk-chat-grouptier'), box=panel.querySelector('#dk-care-info')
        if (!btn || !box) return
        var group=state.sendScope!=='c2c', id=String((group?state.gid:state.sendTo)||'')
        var d=state.careNs===state.ns && !state.careRequest && state.careData
        var on=d && d.tiers[group?'priority':'priorityPeople'].indexOf(id)>=0
        btn.disabled=!id || !d
        btn.setAttribute('data-kind',group?'group':'person')
        btn.setAttribute('data-care-id',id)
        btn.setAttribute('data-name',group?((state.groups.find(function(g){return g.gid===id})||{}).name||''):(state.sendName||''))
        btn.textContent=!d?(state.careError?'权限未知':'读取权限…'):(on?'★ 已特别关心':'☆ 特别关心')+(group?' · 群':' · 人')
        btn.style.color=on?'#e8590c':''
        Array.prototype.forEach.call(panel.querySelectorAll('[data-chat-star]'),function(el){
          el.outerHTML=careStarHtml(el.getAttribute('data-chat-star'),el.getAttribute('data-name')||'')
        })
        panel.querySelector('#dk-care-list').textContent=d?'⭐ 群 '+d.tiers.priority.length+' / 人 '+d.tiers.priorityPeople.length:'⭐ 群 / 人'
        var html=esc(state.careError||'')
        if (d && state.careOpen) {
          html='手动名单 · 群聊 '+esc(d.groupMode)+' / 私聊 '+esc(d.personMode)+' · care 模式影响准入，其他白名单与委托独立生效。'+(d.shared?'多机器人共享名单。':'')
          ;['group','person'].forEach(function(k){
            var ids=d.tiers[k==='group'?'priority':'priorityPeople']
            html+='<div>'+(k==='group'?'群聊':'个人')+' · '+(ids.length?ids.map(function(x){
              return '<button class="dk-tier-chip" data-kind="'+k+'" data-care-remove="'+esc(x)+'">'+esc(d.names[k][x]||'匿名')+' ×</button>'
            }).join(''):'暂无')+'</div>'
          })
        }
        box.innerHTML=html?html+' <button class="dk-btn" id="dk-care-refresh">刷新名单</button>':''
      }
      function chatRowHTML(it) {
        {
          var isOut = it.dir === 'out'
          var rawWho = String(it.sender || '')
          // 私聊台账（msg-history/db）里对方昵称常被写成 openid 或占位词「群友」，
          // 直接显示会变成「群友」或 32 位 id；私聊里统一回落到当前选中的对端名。
          var who = isOut
            ? '我'
            : (state.sendScope === 'c2c'
              ? ((!rawWho || rawWho === '群友' || rawWho === '对方' || /^[0-9A-Fa-f]{32}$/.test(rawWho)) ? c2cSelName() : rawWho)
              : (rawWho || '群友'))
          var ava = isOut ? '🐳' : chatAvaOf(who)
          var meta = '<span>' + esc(who) + '</span>'
            // [qqbot-mod] tier-v2：这条是谁说的 → 一键加/取消「特别关心」
            + (!isOut && it.sid ? careStarHtml(it.sid,who) : '')
            + (it.tag ? '<span class="dk-ctag">' + esc(it.tag) + '</span>' : '')
            + (function () {
                // qqbot-mod chat-badge：标出这句话是谁说的（本地小模型 / 死梗直答 / 跳过不花 token）
                var _b = String(it.by || '')
                if (!_b) return ''
                var _t = _b === 'local' ? '⚡本地模型' : (_b === 'gag' ? '🎯死梗直答' : (_b === 'skip' ? '⏭跳过' : (it.model ? '⚡' + String(it.model) : '🤖')))
                var _c = _b === 'local' ? '#2f9e44' : (_b === 'gag' ? '#f08c00' : '#868e96')
                var _ms = Number(it.ms) > 0 ? ' · ' + Math.round(Number(it.ms)) + 'ms' : ''
                return '<span style="color:' + _c + ';font-weight:600">' + esc(_t + _ms) + '</span>'
              })()
            + '<span>' + esc(chatTime(it.time)) + '</span>'
          var imgs = (Array.isArray(it.images) ? it.images : []).map(function (m) {
            var u = typeof m === 'string' ? m : (m && m.url)
            var k = typeof m === 'string' ? 'image' : ((m && m.kind) || 'image')
            if (!u) return ''
            u = chatMediaURL(u) // 本机路径 → 同源直出 URL(兼容 url / 本地路径 / 图库链接)
            if (k === 'file') return '<a class="dk-file" href="' + esc(u) + '" target="_blank" rel="noopener" title="' + esc(u) + '">📎 ' + esc((m && m.name) || '文件') + '</a>'
            if (k === 'voice') return '<audio class="dk-audio" controls preload="metadata" src="' + esc(u) + '"></audio>'
            if (k === 'video') return '<video class="dk-video" controls preload="metadata" src="' + esc(u) + '"></video>'
            // 兜底链(按序试): ① 后端给的 QQ 链接(台账兜底, 本地文件被清了也能显示)
            //                      ② 图库 id 链接 sticker-img?id=(路径搬层后的旧路径救不回时用)
            var fbs = []
            if (m && m.fb && String(m.fb) !== String(u)) fbs.push(String(m.fb))
            var sf = chatStickerFallback(u)
            if (sf && sf !== u && fbs.indexOf(sf) < 0) fbs.push(sf)
            return '<img class="dk-img" loading="lazy" data-lb="' + esc(u) + '"' + (fbs.length ? ' data-fb="' + esc(JSON.stringify(fbs)) + '"' : '') + ' src="' + esc(u) + '" referrerpolicy="no-referrer" alt="[图片]">'
          }).join('')
          var txt = it.text ? chatRenderText(it.text) : ''
          return '<div class="dk-crow ' + (isOut ? 'out' : 'in') + '">'
            + '<div class="dk-ava">' + ava + '</div>'
            + '<div class="dk-cmain">'
            + '<div class="dk-cmeta">' + meta + '</div>'
            + '<div class="dk-cbubble">' + imgs + txt + '</div>'
            + '</div>'
            + '</div>'
        }
      }
      // 2026-10-01: 图片交互绑定抽成函数(增量追加的新节点也要绑; 属性赋值 → 幂等)
      function bindChatImgs(root) {
        if (!root) return
        // 图片: 单击/右键 → 灯箱放大(右键不再弹浏览器菜单, 避免误触发 onerror 变加载失败)
        root.querySelectorAll('img.dk-img').forEach(function (img) {
          var lbOf = function () { return img.getAttribute('data-lb') || img.src }
          img.onclick = function (e) { e.preventDefault(); e.stopPropagation(); openLightbox(lbOf()) }
          img.oncontextmenu = function (e) { e.preventDefault(); e.stopPropagation(); openLightbox(lbOf()) }
          // 加载失败 → 按兜底链依次重试(QQ 链接 → 图库 id 链接) ② 全都失败才灰字提示
          img.onerror = function () {
            var list = []
            try { list = JSON.parse(img.getAttribute('data-fb') || '[]') || [] } catch (e) { list = [] }
            var i = Number(img.getAttribute('data-fbi') || '0')
            if (Array.isArray(list) && i < list.length) {
              img.setAttribute('data-fbi', String(i + 1))
              img.setAttribute('data-lb', String(list[i]))
              img.src = String(list[i])
              return
            }
            img.outerHTML = '<span style="color:#888">[图加载失败]</span>'
          }
        })
      }
      function renderChatList(keepScrollOffset) {
        var box = document.getElementById('dk-chat-box')
        if (!box) return
        updateChatStatus()
        if (!state.chatItems.length) {
          var emptyTxt = state.chatErr || (!chatPeerReady() ? '先选一个群/私聊目标' : '还没有聊天记录(该目标暂无活跃会话)')
          box.innerHTML = '<div class="dk-empty" style="padding:26px 0">' + esc(emptyTxt) + '</div>'
          return
        }
        var html = ''
        if (state.chatMore) html += '<div class="dk-chat-top">↑ 上滑加载更早消息</div>'
        html += state.chatItems.map(chatRowHTML).join('')
        html += '<div class="dk-chat-bottom">—— 会话尾部 · ' + esc(chatPeerName()) + ' ——</div>'
        box.innerHTML = html
        bindChatImgs(box)
        // 滚动: 刷新/切目标 → 滚到底; 上滚加载更早 → 保持视口
        if (keepScrollOffset == null) {
          // 同一个 box 会被反复重绘：先清掉上一次挂的 scroll 监听与 rAF 补贴，避免越积越多
          try { if (box._qqsChatScrollCleanup) box._qqsChatScrollCleanup() } catch (e) { /* ignore */ }
          // 2026-10-01 主人实测「打开 dock 显示的不是最新消息」：
          //   气泡里的图是 loading="lazy"，刚渲染时高度还没撑开 → 首次贴底其实只贴到"半截"，
          //   等图加载完内容变高，视口就停在中间了。
          // 2026-10-04 二次修复（主人又实测到：57 条带图的会话，打开后停在**最旧**那条）：
          //   原来的"定时补贴 4 次（最多 1.2 秒）"在图片加载慢时窗口早关了 ⇒ 之后图片撑开就再没人管。
          //   改**事件驱动**：① 未加载完的 img 在 load/error 后贴底；
          //                ② ResizeObserver 盯内容高度，一变高就贴底（覆盖懒加载/字体/视频等一切撑高）。
          //
          // 2026-10-04 三次修复（主人定位：**"自从记录滚动位置后，打开就不再默认最新了"**）：
          //   上一版用 wheel / touchstart / keydown 当"用户在滚"的判据 —— 太容易误触发
          //   （触控板轻点、焦点在面板里按键，甚至 image 的可聚焦元素都算），
          //   一旦被 cancel，`box.innerHTML = html` 后的新容器 scrollTop 就停在 0 = **最旧那条** ✗
          //   现在只看**真实滚动方向**：scrollTop 变小 = 用户主动往上翻 ⇒ 才停手。
          //   其他一律继续贴底，等于恢复"打开/刷新默认停在最新"的老行为。
          var lastTop = box.scrollTop
          var userScrolledUp = false
          var scrollDead = false
          var onScroll = function () {
            var t = box.scrollTop
            if (t < lastTop - 6) userScrolledUp = true   // 往上翻 → 停手，别跟他抢
            else if (t + 6 >= box.scrollHeight - box.clientHeight) userScrolledUp = false  // 又回到底部 → 恢复跟随
            lastTop = t
          }
          box._qqsChatScrollCleanup = function () { scrollDead = true; try { box.removeEventListener('scroll', onScroll) } catch (e) { /* ignore */ } }
          try {
            box.addEventListener('scroll', onScroll, { passive: true })
          } catch (e) { /* 老浏览器忽略 */ }
          var stickBottom = function () { if (!scrollDead && !userScrolledUp) box.scrollTop = box.scrollHeight }
          box.scrollTop = box.scrollHeight
          // ① 图片加载完成 → 贴底
          try {
            var imgs = box.querySelectorAll('img')
            for (var ii = 0; ii < imgs.length; ii++) {
              if (imgs[ii].complete) continue
              imgs[ii].addEventListener('load', stickBottom, { once: true })
              imgs[ii].addEventListener('error', stickBottom, { once: true })
            }
          } catch (e) { /* ignore */ }
          // ② 内容高度变化 → 贴底
          // 2026-10-04 四次修复（主人实测"刷新后打开 dock 还是停在 9/21 最旧处"）：
          //   上一版用 ResizeObserver 观测 `box`（#dk-chat-box）—— **错的**：
          //   box 的高度是 CSS 写死的（height:min(36vh,300px)），图片撑高的是**内容**不是**容器**，
          //   所以回调**永远不会触发**，一旦 1.2s 的定时补贴过去就再没人贴底 ✗
          //   现在改为 **rAF 轮询 box.scrollHeight**（内容高度的直接度量）：
          //   只要它在变（图片/字体/视频陆续撑开），就一直贴底；5 秒后自动停。
          //   期间用户若真的往上翻（userScrolledUp）立刻停手。
          try {
            (function () {
              var t0 = Date.now()
              var lastH = box.scrollHeight
              var tick = function () {
                if (scrollDead || userScrolledUp) return
                var h = box.scrollHeight
                if (h !== lastH) {
                  lastH = h
                  box.scrollTop = box.scrollHeight
                }
                if (Date.now() - t0 < 5000) requestAnimationFrame(tick)
              }
              requestAnimationFrame(tick)
            })()
          } catch (e) { /* 没有 rAF 的环境忽略（下面还有定时补贴兜底） */ }
          // ③ 保底定时补贴（覆盖没有 rAF 的环境）
          setTimeout(stickBottom, 80)
          setTimeout(stickBottom, 240)
          setTimeout(stickBottom, 600)
          setTimeout(stickBottom, 1200)
          setTimeout(stickBottom, 2500)
        }
        else box.scrollTop = box.scrollHeight - keepScrollOffset
        // 「↓ 最新」按钮：渲染即贴底 ⇒ 默认收起；并按输入框实际高度重新定位
        //   （全屏 / 小屏 / textarea 变高时都不会压住输入区）
        try {
          var jbR = document.getElementById('dk-jump-latest')
          if (jbR) {
            jbR.classList.remove('on')
            var comp = document.querySelector('#qqs-dock-panel .dk-composer')
            jbR.style.bottom = (((comp && comp.offsetHeight) ? comp.offsetHeight : 66) + 10) + 'px'
          }
        } catch (e) { /* ignore */ }
      }
      // 2026-10-01 主人要求：滚轮向下 → **增量**追加新消息
      //   · 只 append 新气泡（不 box.innerHTML 重绘 → **不闪**）
      //   · **不动 scrollTop**（不跳位置；想看最新的自己继续滑）
      function appendChatRows(list) {
        var box = document.getElementById('dk-chat-box')
        if (!box || !Array.isArray(list) || !list.length) return
        var html = list.map(chatRowHTML).join('')
        var tail = box.querySelector('.dk-chat-bottom')
        if (tail) tail.insertAdjacentHTML('beforebegin', html)
        else box.insertAdjacentHTML('beforeend', html)
        bindChatImgs(box)
        // 追加内容**不会触发 scroll 事件** ⇒ 主动同步一次「↓ 最新」按钮的显隐
        //   （不含图片：图撑开导致的高度变化由上面 renderChatList 的 ResizeObserver 管）
        try { state._syncJumpLatest && state._syncJumpLatest(box) } catch (e) { /* ignore */ }
      }
      // 滚轮触发的"取更新的消息"：afterSeq = 当前已加载的最新位置
      function loadChatNewer() {
        if (!state.ns || !chatPeerReady() || state.chatBusy) return
        var req = (state._chatReq || 0) + 1
        state._chatReq = req
        var after = Number(state.chatNewest || 0)
        if (!(after > 0)) { loadChat(true); return }   // 还没加载过 → 走整页首屏
        state.chatBusy = 'new'
        updateChatStatus()
        var peerId = state.sendScope === 'c2c' ? state.sendTo : state.gid
        var q = 'ns=' + encodeURIComponent(state.ns) + '&scope=' + state.sendScope
          + '&peerId=' + encodeURIComponent(peerId) + '&afterSeq=' + after + '&limit=100'
        api('chat/history', q).then(function (d) {
          if (req !== state._chatReq) return
          state.chatBusy = ''
          if (!d || !d.ok) { updateChatStatus(); return }
          var list = (Array.isArray(d.items) ? d.items : []).filter(function (it) {
            return it && ((typeof it.text === 'string' && it.text) || (Array.isArray(it.images) && it.images.length))
          })
          // 去重键含 seq+方向+正文前缀 —— 群历史打包块里多条共用同一 seq, 只按 seq 去重会误删
          var keyOf = function (x) { return String(x.seq) + '|' + String(x.dir) + '|' + String(x.text || '').slice(0, 24) }
          var have = {}
          state.chatItems.forEach(function (x) { have[keyOf(x)] = 1 })
          // ⚠️ 2026-10-01 主人实测「向下滚后最新消息后面冒出历史消息」：
          //   群打包块([历史]…[/历史])会被拆成多条挂在**同一个新 seq** 上, 内容却是**更早**的消息;
          //   不过滤就会被当新事件整块接到列表尾部。只收"时间不早于列表尾部那条"的条目。
          var _tailT = state.chatItems.length ? (Number(state.chatItems[state.chatItems.length - 1].time) || 0) : 0
          var fresh = list.filter(function (x) {
            return !have[keyOf(x)] && (Number(x.time) || 0) >= _tailT
          })
          if (fresh.length) {
            state.chatItems = state.chatItems.concat(fresh)
            appendChatRows(fresh)          // ★ 增量追加: 不重绘、不闪、不跳位置
          }
          // 已加载位置 = 列表里最大的事件 seq（同 ①：不能用 tailSeq）
          state.chatItems.forEach(function (x) { var n = Number(x.seq); if (n > state.chatNewest) state.chatNewest = n })
          updateChatStatus()
        }).catch(function () { if (req !== state._chatReq) return; state.chatBusy = ''; updateChatStatus() })
      }
      // 聊天文本渲染(2026-09-13 引用消息功能): 把引用块渲染成"引用样式"气泡(左边框+灰底), 其余正文照常。
      //   2026-09-15 标记改短([引]…[/引][当前]) —— **新旧都认**, 否则老会话里的英文标记会显示成裸文本。
      function chatRenderText(t) {
        var src = String(t || '')
          .replace(/\[(?:当前|Current message)\]\s*/gi, '')
          // 2026-10-01: 历史块标记(新旧)一律剥掉 —— 后端已把历史段拆成独立气泡, 这里兜底老会话/异常残留
          .replace(/\[(?:\/?历史|\/?(?:Chat history begins|Chat history ends))\]/gi, '')
          // 后端把引用块折叠成 `[引用]` → 渲染成灰色提示文字, 别显示成裸方括号(也不该被当发送者)
          .replace(/\[引用\]/g, '↩ 引用上文')
          // 媒体标记残留兜底(后端已抽成缩略图/播放器): **只显文件名, 不把本机绝对路径暴露在气泡里**
          .replace(/\[(图片|附件|文件|语音|视频|音频|Image|Video|Voice|File|Attachment):\s*([^\]]*)\]/gi, function (all, tag, inner) {
            var s = String(inner || '').trim()
            if (!s) return ''
            var tg = String(tag).toLowerCase()
            var icon = (tg === '图片' || tg === 'image') ? '🖼'
              : (tg === '视频' || tg === 'video') ? '🎬'
                : (tg === '语音' || tg === '音频' || tg === 'voice') ? '🎵' : '📎'
            if (/^https?:/i.test(s)) return icon + ' 媒体'
            var nm = s.replace(/[?#].*$/, '').split(/[\\/]/).pop() || s
            return icon + ' ' + nm
          })
        var re = /\[(?:引|Quoted message begins)\]([\s\S]*?)\[\/(?:引|Quoted message ends)\]/g
        var parts = []
        var m, last = 0
        while ((m = re.exec(src)) !== null) {
          if (m.index > last) parts.push('<div>' + linkifyText(esc(mdPlain(src.slice(last, m.index)))) + '</div>')
          var q = (m[1] || '').replace(/^\s*\n/, '').replace(/\n\s*$/, '')
          parts.push('<div style="border-left:3px solid #5b7cfa;background:rgba(91,124,250,.10);padding:5px 9px;margin:2px 0 7px;border-radius:6px;color:#9fb0ff;font-size:12px;white-space:pre-wrap">↩ ' + linkifyText(esc(mdPlain(q))) + '</div>')
          last = m.index + m[0].length
        }
        if (last < src.length) parts.push('<div>' + linkifyText(esc(mdPlain(src.slice(last)))) + '</div>')
        if (!parts.length) parts.push('<div>' + linkifyText(esc(mdPlain(src))) + '</div>')
        return parts.join('')
      }
      // 头像字符: 群友取昵称首字; 私聊/无名兜底
      function chatAvaOf(who) {
        var s = String(who || '').trim()
        if (!s) return '?'
        // 脏数据兜底(2026-10-01): 万一 sender 还是块标记/方括号壳, 别把 "[" 当头像字
        s = s.replace(/^[\[［(（【]+|[\]］)）】]+$/g, '').trim()
        if (!s || /^(?:历|历史|当前|引|引用|(?:Chat history|Quoted message|Current message)(?:\s+begins|\s+ends)?)$/i.test(s)) return '❔'
        try { return Array.from(s)[0] } catch (e) { return s[0] || '?' }
      }
      function setChatStatus(msg) {
        var st = document.getElementById('dk-chat-status')
        if (st) st.textContent = msg
      }
      // 结果提示: 短暂保留(列表刷新/计数不覆盖), 到期自动还原
      function flashStatus(msg, ms) {
        chatFlash = msg
        setChatStatus(msg)
        var hold = ms || 3500
        setTimeout(function () {
          if (chatFlash === msg) {
            chatFlash = ''
            updateChatStatus()
          }
        }, hold)
      }
      function closeLightbox() {
        var ov = document.getElementById('qqs-lightbox')
        if (ov) {
          try { if (ov._qqsKey) window.removeEventListener('keydown', ov._qqsKey) } catch (e) { /* ignore */ }
          ov.remove()
        }
      }
      function openLightbox(url) {
        closeLightbox()
        var ov = document.createElement('div')
        ov.id = 'qqs-lightbox'
        ov.innerHTML = '<span class="lb-x">✕</span><img src="' + esc(url) + '" referrerpolicy="no-referrer" alt="图片">'
        document.body.appendChild(ov)
        ov.onclick = closeLightbox
        var x = ov.querySelector('.lb-x')
        if (x) x.onclick = function (e) { e.stopPropagation(); closeLightbox() }
        var onKey = function (e) { if (e.key === 'Escape') closeLightbox() }
        ov._qqsKey = onKey
        window.addEventListener('keydown', onKey)
      }
      function chatUrls(text) {
        var out = []
        var re = /https?:\/\/[^\s]+/g
        var m
        while ((m = re.exec(String(text || ''))) !== null) {
          var u = m[0].replace(/[，。、；：,.;:!！?？)\]】》>」』]+$/, '')
          if (u) out.push(u)
        }
        return out
      }
      function chatKindOfMedia(fullText) {
        if (/\.(jpe?g|png|gif|webp|bmp)(\?|$)/i.test(fullText) || /\[(图片|img):/i.test(fullText)) return 'image'
        if (/\.(mp4|webm|mov|avi)(\?|$)/i.test(fullText) || /\[(视频|video):/i.test(fullText)) return 'video'
        if (/\.(mp3|wav|amr|silk|m4a|ogg)(\?|$)/i.test(fullText) || /\[(语音|voice|音频):/i.test(fullText)) return 'voice'
        return 'file'
      }
      function chatKindLbl(kind) {
        return kind === 'image' ? '图片' : kind === 'video' ? '视频' : kind === 'voice' ? '语音' : '文件'
      }
      // 把文本框里的 [MEDIA:kind|src] 拆出来(src 可为 http 链接或本机路径), 其余为纯文本段
      function chatSplitBbcode(t) {
        var medias = []
        var texts = []
        var re = /\[MEDIA:([^\]|]+)\|([^\]]+)\]/gi
        var m
        var last = 0
        while ((m = re.exec(String(t || ''))) !== null) {
          var pre = t.slice(last, m.index).trim()
          if (pre) texts.push(pre)
          medias.push({ kind: String(m[1]).toLowerCase(), src: String(m[2]).trim() })
          last = m.index + m[0].length
        }
        var tail = t.slice(last).trim()
        if (tail) texts.push(tail)
        // kind 中文兼容: [MEDIA:图片|…]
        medias.forEach(function (x) {
          if (x.kind === '图片' || x.kind === 'img') x.kind = 'image'
          else if (x.kind === '视频' || x.kind === 'video') x.kind = 'video'
          else if (x.kind === '语音' || x.kind === 'voice' || x.kind === '音频') x.kind = 'voice'
          else if (x.kind === '文件' || x.kind === 'file') x.kind = 'file'
          if (x.kind !== 'image' && x.kind !== 'video' && x.kind !== 'voice' && x.kind !== 'file') x.kind = 'file'
        })
        return { medias: medias, texts: texts }
      }
      // 发送单条媒体: src 支持 http(s) 或本机绝对路径; 勾了🧠记入上下文时 host 写「用户代发」模拟消息
      function chatSendMediaOne(kind, src) {
        var body = { ns: state.ns || undefined, scope: state.sendScope, kind: kind }
        var peerId = state.sendScope === 'c2c' ? state.sendTo : state.gid
        if (!peerId) return Promise.resolve({ ok: false, msg: '未选目标' })
        body.peerId = peerId
        if (/^https?:\/\//i.test(src)) body.url = src
        else body.localPath = src
        body.insertContext = state.chatIns === true
        body.relayText = src // 完整来源(路径/URL)进「用户代发」上下文, dock 可渲染/可读
        return apiPost('chat/media', body)
      }
      // 媒体来源的短描述(记入上下文用): 取文件名/链接尾
      function chatMediaDesc(src) {
        var s = String(src || '')
        var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
        var base = i >= 0 ? s.slice(i + 1) : s
        base = base.replace(/[?&#].*$/, '')
        return base || '媒体'
      }

      // 发送中 UI: 禁用发送按钮/输入框(防连点重复发送), 按钮显示进度
      function setSending(on, label) {
        var btn = document.getElementById('dk-chat-send')
        if (btn) { btn.disabled = !!on; btn.textContent = on ? (label || '发送中…') : '发送' }
        var ta = document.getElementById('dk-chat-input')
        if (ta) ta.disabled = !!on
      }

      // ══ 发送批次（U2-UI 核心修复）══════════════════════════════════════════
      // 旧版病灶: chatSendMediaSeq / chatSendMediaOne / chatSendText 每一步都**重新读
      // state.ns / state.sendScope / state.sendTo / state.gid / state.chatIns**。
      // 点发送之后这些回调是异步的，用户只要在这期间切了账号或目标（切到 B 账号、
      // 从私聊改成群聊），后面的媒体和文字就用**新目标**发出去 ——
      // 本该发给 A/alpha 的话发进了 B/beta，而且是用户没打算发的那句话。
      // 修法: 点发送的那一刻把账号/目标/上下文选项/文本/附件顺序/草稿版本**冻结**成
      // 一个批次对象，之后每一步只认批次里的值，绝不再读 state。
      var chatBatchRev = 0
      // 批次里要存一个人能看懂的名字（提示语里显示"发给谁"），存下来就不随界面变了
      function chatTargetNameOf(scope, peerId) {
        if (scope === 'c2c') {
          if (state.sendName && String(state.sendTo || '') === String(peerId || '')) return String(state.sendName)
          var c = null
          ;(state.c2cs || []).forEach(function (x) { if (x && x.id === peerId) c = x })
          return c && c.name ? String(c.name) : String(peerId || '')
        }
        var g = null
        ;(state.groups || []).forEach(function (x) { if (x && x.gid === peerId) g = x })
        if (g && g.name) return String(g.name)
        return String(peerId || '')
      }
      function makeChatBatch(parts) {
        var scope = state.sendScope === 'c2c' ? 'c2c' : 'group'
        var peerId = scope === 'c2c' ? state.sendTo : state.gid
        return {
          rev: ++chatBatchRev,
          ns: String(state.ns || ''),
          scope: scope,
          peerId: String(peerId || ''),
          sendName: chatTargetNameOf(scope, peerId),
          insertContext: state.chatIns === true,
          medias: (parts.medias || []).map(function (x) { return { kind: x.kind, src: x.src } }),
          texts: (parts.texts || []).slice(),
          draft: String(state.chatText || ''),   // 提交时的草稿原文, 用来判断"用户改过没有"
        }
      }
      // 批次还属于当前界面吗？用于最后刷新/清空兜底（不影响往哪发）
      function chatBatchStillShown(b) {
        return state.ns === b.ns && state.sendScope === b.scope &&
          (b.scope === 'c2c' ? state.sendTo : state.gid) === b.peerId
      }
      // 只有"草稿还是提交时那份"才允许清空；用户已经改了就不许动他的字。
      function chatClearDraftIfUnchanged(b) {
        if (String(state.chatText || '') !== b.draft) return false
        state.chatText = ''
        renderChatInput()
        return true
      }
      var CHAT_SEND_TIMEOUT_MS = 45000
      // 发一步。所有参数来自批次，**不读 state**。
      // 返回 { ok, unknown, msg }：ok=宿主明确说成功；unknown=没有明确结论（超时/网络断）。
      function chatPostStep(b, url, body) {
        var finalized = false
        return new Promise(function (resolve) {
          var timer = setTimeout(function () {
            if (finalized) return
            finalized = true
            resolve({ ok: false, unknown: true, msg: '结果未知：超过 ' + Math.round(CHAT_SEND_TIMEOUT_MS / 1000) + ' 秒没有回应' })
          }, CHAT_SEND_TIMEOUT_MS)
          var fin = function (r) {
            if (finalized) return
            finalized = true
            clearTimeout(timer)
            resolve(r)
          }
          var p
          try { p = apiPost(url, body) } catch (e) { fin({ ok: false, msg: '请求没能发出: ' + (e && e.message || e) }); return }
          Promise.resolve(p).then(function (d) {
            if (d && d.ok) { fin({ ok: true, msg: d.msg || '' }); return }
            fin({
              ok: false,
              // 没有回包、或宿主明确说"超时/受理中" → 状态未知；别让用户以为没发出去又重发一遍
              unknown: !d || d.timeout === true || d.accepted === true || d.pending === true,
              msg: (d && (d.msg || (d.err && d.err.human) || d.error)) || '没有回包',
            })
          }, function (e) {
            fin({ ok: false, unknown: true, msg: '网络异常: ' + (e && e.message || e) })
          })
        })
      }
      function chatMediaBody(b, kind, src) {
        var body = { ns: b.ns || undefined, scope: b.scope, kind: kind, peerId: b.peerId }
        if (/^https?:\/\//i.test(src)) body.url = src
        else body.localPath = src
        body.insertContext = b.insertContext
        body.relayText = src
        return body
      }
      function chatTextBody(b, t) {
        var text = String(t || '')
        if (b.scope === 'group') {
          text = text.replace(/<@([A-Za-z0-9]{32})>/g, '\u0001AT$1\u0001')
            .replace(/@([A-Za-z0-9]{32})(?![A-Za-z0-9])/g, '<@$1>')
            .replace(/\u0001AT([A-Za-z0-9]{32})\u0001/g, '<@$1>')
        }
        var body = { text: text, ns: b.ns || undefined, insertContext: b.insertContext }
        if (b.scope === 'c2c') body.openid = b.peerId
        else body.gid = b.peerId
        return body
      }
      // 按批次顺序发：媒体逐条 → 剩余文字。任一步失败就**停在原地**，
      // 不再把剩下的丢给"当前界面"的目标；已发出去的部分如实汇报。
      function chatRunBatch(b) {
        if (state.chatBusy) return
        state.chatBusy = 'send'
        var total = b.medias.length + (b.texts.filter(function (x) { return String(x || '').trim() }).length ? 1 : 0)
        var doneCount = 0
        var untouched = true   // 还没有任何一条成功发出去
        var finish = function (res) {
          state.chatBusy = ''
          setSending(false)
          if (res.ok) {
            if (chatBatchStillShown(b)) {
              if (chatClearDraftIfUnchanged(b)) { /* 草稿已清 */ }
              loadChat(true)
            } else {
              // 用户已经切走了：不动他新页面的草稿，只轻提示
              flashStatus('已发到 ' + (b.sendName || b.peerId) + ' ✓')
            }
            return
          }
          var where = b.sendName || b.peerId
          if (res.unknown) {
            // ★ 状态未知：**绝不能**把输入清掉，否则用户无从核对；也绝不自动重发
            flashStatus('发给 ' + where + ' 的结果未知（' + res.msg + '）——已保留输入，请到会话里核对后再决定是否重发', 9000)
            return
          }
          var head = doneCount > 0 ? '已发出 ' + doneCount + '/' + total + ' 条，' : ''
          flashStatus('发给 ' + where + ' 失败：' + head + res.msg + '（输入已保留，可改后重发）', 9000)
        }
        var stepMedia = function (i) {
          if (i >= b.medias.length) { stepText(); return }
          var m = b.medias[i]
          setSending(true, '发送中 ' + (i + 1) + '/' + total)
          setChatStatus('正在发' + chatKindLbl(m.kind) + ' ' + (i + 1) + '/' + total + ' → ' + (b.sendName || b.peerId) + '…')
          chatPostStep(b, 'chat/media', chatMediaBody(b, m.kind, m.src)).then(function (r) {
            if (!r.ok) { finish(r); return }
            doneCount++
            untouched = false
            stepMedia(i + 1)
          })
        }
        var stepText = function () {
          var txt = b.texts.filter(function (x) { return String(x || '').trim() }).join('\n')
          if (!txt) { finish({ ok: true }); return }
          setSending(true, '发送中…')
          setChatStatus('正在发文字 → ' + (b.sendName || b.peerId) + '…')
          chatPostStep(b, b.scope === 'c2c' ? 'chat/send' : 'group/send', chatTextBody(b, txt)).then(function (r) {
            if (!r.ok) { finish(r); return }
            doneCount++
            finish({ ok: true })
          })
        }
        void untouched
        stepMedia(0)
      }
      // 发送入口(kindArg 保留兼容): 有 [MEDIA:…] → 逐条发媒体 + 剩余文字; 否则 纯链接自动判 / 纯文本
      function chatSend(kindArg) {
        if (state.chatBusy) { setChatStatus('正在发送中, 请稍候…'); return }
        if (!state.ns) { setChatStatus('先选账号实例(头部下拉)'); return }
        if (!chatPeerReady()) { setChatStatus('先选一个群/私聊目标'); return }
        var t = (state.chatText || '').trim()
        if (!t) { setChatStatus('先输入内容, 或用 📷插图/📎文件 加入媒体'); return }
        var blk = chatSplitBbcode(t)
        if (blk.medias.length) {
          chatRunBatch(makeChatBatch({ medias: blk.medias, texts: blk.texts }))
          return
        }
        var urls = chatUrls(t)
        if (!urls.length) {
          chatRunBatch(makeChatBatch({ medias: [], texts: [t] }))
          return
        }
        var kind = chatKindOfMedia(t)
        // 纯链接: 自动当媒体发; 若有残留描述文字(去掉链接后), 媒体成功后补发
        var clean = t.replace(/https?:\/\/[^\s]+/g, '').replace(/\[(图片|附件|文件|语音|视频|音频):\s*\]/g, '').replace(/\[Attachment:[^\]]*\]/g, '').trim()
        chatRunBatch(makeChatBatch({ medias: [{ kind: kind, src: urls[0] }], texts: clean ? [clean] : [] }))
      }
      // 兼容旧调用点（媒体后补发文本）：现在也走批次，但必须由调用方给批次
      function chatSendText(t, batch) {
        if (batch) return chatRunBatch(batch)
        if (state.chatBusy) return
        chatRunBatch(makeChatBatch({ medias: [], texts: [t] }))
      }

      // ── @ mention: 输入框敲 @ 自动弹成员候选, 支持继续输入过滤(昵称/ID) ──
      function chatAtKey() { return (state.ns || '') + ':' + (state.gid || '') }
      function chatLoadAtMembers() {
        if (state.sendScope === 'c2c' || !state.gid) { atM.members = []; chatAtClose(); return }
        var k = chatAtKey()
        if (atM.key === k && atM.members.length) return
        atM.key = k
        var q = 'gid=' + encodeURIComponent(state.gid) + (state.ns ? '&ns=' + encodeURIComponent(state.ns) : '')
        api('group/members_local', q).then(function (d) {
          if (atM.key !== chatAtKey()) return
          atM.members = (d && d.ok && Array.isArray(d.members) ? d.members : []).map(function (m) { return { mid: m.mid, name: m.name || '' } })
          if (atM.open) chatAtRender()
        })
      }
      // 光标前最近一个 @(到光标为止无空格/换行/@): 返回 {start, kw}
      function chatAtCtx(text, caret) {
        var head = String(text || '').slice(0, caret)
        var m = /@([^\s@]*)$/.exec(head)
        if (!m) return null
        return { start: caret - m[0].length, kw: m[1] }
      }
      function chatAtScan() {
        var ta = document.getElementById('dk-chat-input')
        if (!ta) return
        var v = ta.value || ''
        var c = ta.selectionStart == null ? v.length : ta.selectionStart
        var ctx = chatAtCtx(v, c)
        if (!ctx) { chatAtClose(); return }
        if (!atM.members.length) chatLoadAtMembers()
        atM.open = true
        atM.kw = String(ctx.kw).toLowerCase()
        atM.idx = 0
        atM.range = ctx
        chatAtRender()
      }
      function chatAtList() {
        if (!atM.open) return []
        var kw = atM.kw
        if (!kw) return atM.members
        return atM.members.filter(function (m) {
          return (m.name || '').toLowerCase().indexOf(kw) >= 0 || String(m.mid || '').indexOf(kw) >= 0
        })
      }
      function chatAtRender() {
        var pop = document.getElementById('dk-at-pop')
        if (!pop) return
        if (!atM.open) { pop.style.display = 'none'; return }
        var list = chatAtList()
        if (!list.length) { pop.style.display = 'block'; pop.innerHTML = '<div class="dk-at-empty">没有匹配的群成员(成员需先发过言)</div>'; return }
        pop.style.display = 'block'
        pop.innerHTML = list.map(function (m, i) {
          return '<div class="dk-at-item' + (i === atM.idx ? ' on' : '') + '" data-mid="' + esc(m.mid) + '">'
            + '<span>@' + esc(m.name || '(未知名)') + '</span>'
            + '<span style="color:#99a">' + esc(String(m.mid).slice(0, 6)) + '…</span></div>'
        }).join('')
        Array.prototype.forEach.call(pop.querySelectorAll('.dk-at-item'), function (el) {
          el.onmousedown = function (ev) { ev.preventDefault(); chatAtPick(el.getAttribute('data-mid')) }
        })
      }
      function chatAtPick(mid) {
        if (mid == null || !atM.range) return
        var ta = document.getElementById('dk-chat-input')
        if (!ta) return
        var v = state.chatText || ''
        var caret = ta.selectionStart == null ? v.length : ta.selectionStart
        if (caret < atM.range.start) caret = v.length
        state.chatText = v.slice(0, atM.range.start) + '@' + mid + ' ' + v.slice(caret)
        chatAtClose()
        renderChatInput()
        ta.focus()
        var pos = atM.range.start + 1 + String(mid).length + 1
        try { ta.setSelectionRange(pos, pos) } catch (e) { /* 忽略 */ }
      }
      function chatAtClose() {
        atM.open = false
        var pop = document.getElementById('dk-at-pop')
        if (pop) pop.style.display = 'none'
      }
      function chatKindOfFile(f) {
        var t = String((f && f.type) || '').toLowerCase()
        var n = String((f && f.name) || '').toLowerCase()
        if (t.indexOf('image/') === 0 || /\.(jpe?g|png|gif|webp|bmp)$/.test(n)) return 'image'
        if (t.indexOf('video/') === 0 || /\.(mp4|webm|mov|avi)$/.test(n)) return 'video'
        if (t.indexOf('audio/') === 0 || /\.(mp3|wav|amr|silk|m4a|ogg)$/.test(n)) return 'voice'
        return 'file'
      }
      function chatFileExt(f) {
        var n = String((f && f.name) || '')
        var i = n.lastIndexOf('.')
        var e = i >= 0 ? n.slice(i + 1).toLowerCase() : ''
        if (/^[a-z0-9]{1,6}$/.test(e)) return e
        return 'bin'
      }
      // 把 [MEDIA:kind|src] 追加进文本框(不清空已有内容)
      function chatInsertMedia(kind, src) {
        var cur = state.chatText || ''
        if (cur && !/\n$/.test(cur)) cur += '\n'
        state.chatText = cur + '[MEDIA:' + chatKindLbl(kind) + '|' + src + ']'
        renderChatInput()
        var ta = document.getElementById('dk-chat-input')
        if (ta) { ta.focus(); ta.scrollTop = ta.scrollHeight }
        setChatStatus('已插入 ' + chatKindLbl(kind) + ', 点发送即可发出')
      }
      // 处理选中的文件: 有本机路径(Electron 场景)直接用; 否则 base64 上传到 bot 临时目录拿路径
      function chatIngestFiles(files, fromPicker) {
        var list = Array.isArray(files) ? files : []
        if (!list.length) return
        var total = list.length
        var done = 0
        var finish = function () { done++; if (fromPicker && done >= total) { var fp = document.getElementById('dk-chat-file'); if (fp) fp.value = '' } }
        list.forEach(function (f) {
          var kind = chatKindOfFile(f)
          var directPath = ''
          try { if (f.path && /^[a-zA-Z]:[\\/]/.test(String(f.path))) directPath = String(f.path) } catch (e) { directPath = '' }
          if (directPath) { chatInsertMedia(kind, directPath); finish(); return }
          if (f.size > 300 * 1024 * 1024) { setChatStatus('「' + (f.name || '文件') + '」超过 300MB 上限, 请手动输入本机路径'); finish(); return }
          // 一律走流式上传(不限 ~5MB): 浏览器把 File 直接当 body 传, host 写盘后返回本机路径
          var ext = chatFileExt(f)
          setChatStatus('正在上传 ' + (f.name || '文件') + '…')
          var q = 'ns=' + encodeURIComponent(state.ns || '') + '&ext=' + encodeURIComponent(ext)
          fetch('/api/qqbot-settings/chat/upload-raw?' + q, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: f,
          }).then(function (r) { return r.json().catch(function () { return null }) }).then(function (d) {
            if (d && d.ok && d.path) { chatInsertMedia(kind, d.path); setChatStatus('已上传 ' + (f.name || '文件') + ', 点发送即可发出') }
            else setChatStatus('上传失败: ' + ((d && (d.error || d.msg)) || '未知'))
            finish()
          }).catch(function () { setChatStatus('上传失败(网络错误)'); finish() })
        })
      }
      function renderChatInput() {
        var ta = document.getElementById('dk-chat-input')
        if (ta) ta.value = state.chatText || ''
        var n = document.getElementById('dk-chat-cnt')
        if (n) n.textContent = (state.chatText || '').length + '/2000'
      }
      function renderJoinList() {
        var box = panel.querySelector('#dk-join-list')
        if (!box) return
        var badgeEl = panel.querySelector('.dk-join-badge')
        if (state.joins === null) { box.innerHTML = '<div class="dk-empty">加载中…</div>'; return }
        if (state.joins.length === 0) { box.innerHTML = '<div class="dk-empty">当前没有待审批的入群申请 ✓</div>'; return }
        box.innerHTML = state.joins.map(function (j) {
          var busying = state.busy === 'ap-' + j.member_openid
          return '<div class="dk-item">'
            + '<span style="font-weight:600">' + esc(j.username) + '</span>'
            + '<span style="color:#999;font-size:12px">' + esc(j.source) + '</span>'
            + (j.verify ? '<span style="color:#666;font-size:12px">验证: ' + esc(j.verify) + '</span>' : '')
            + (j.risk ? '<span style="color:#c23131;font-size:12px">⚠ ' + esc(j.risk) + '</span>' : '')
            + '<span style="flex:1"></span>'
            + '<button class="dk-btn ok" data-ap="approve" data-mid="' + esc(j.member_openid) + '"' + (busying ? ' disabled' : '') + '>' + (busying ? '处理中…' : '通过') + '</button>'
            + '<button class="dk-btn no" data-ap="decline" data-mid="' + esc(j.member_openid) + '"' + (busying ? ' disabled' : '') + '>拒绝</button>'
            + '</div>'
        }).join('')
        box.querySelectorAll('button[data-ap]').forEach(function (btn) {
          btn.onclick = function () { doApprove(btn.getAttribute('data-mid'), btn.getAttribute('data-ap')) }
        })
        if (badgeEl) { badgeEl.style.display = 'inline-block'; badgeEl.textContent = state.joins.length }
      }
      function renderMemberList() {
        var box = panel.querySelector('#dk-member-list')
        if (!box) return
        if (state.members === null) { box.innerHTML = '<div class="dk-empty">加载中…</div>'; return }
        if (state.members.length === 0) { box.innerHTML = '<div class="dk-empty">暂无成员记录 —— 群友发言后自动出现(官方成员列表未开放)</div>'; return }
        box.innerHTML = state.members.map(function (m) {
          var busying = state.busy === 'm-' + m.mid
          return '<div class="dk-item">'
            + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.name || '(未知名)') + ' · ' + esc(String(m.mid).slice(0, 10)) + '…</span>'
            + '<input class="qqs-txt" data-min="' + esc(m.mid) + '" type="number" min="1" value="' + esc(state.muteSecs) + '" style="width:64px">'
            + '<span style="color:#999;font-size:12px">分钟</span>'
            + '<button class="dk-btn no" data-mute="' + esc(m.mid) + '"' + (busying ? ' disabled' : '') + '>' + (busying ? '处理中…' : '禁言') + '</button>'
            + '</div>'
        }).join('')
        box.querySelectorAll('input[data-min]').forEach(function (inp) {
          inp.oninput = function () { state.muteSecs = inp.value }
        })
        box.querySelectorAll('button[data-mute]').forEach(function (btn) {
          btn.onclick = function () { doMute(btn.getAttribute('data-mute'), 'mute', Number(state.muteSecs || 60) * 60) }
        })
      }
      function renderMuteList() {
        var box = panel.querySelector('#dk-mute-list')
        if (!box) return
        if (state.mutes === null) { box.innerHTML = '<div class="dk-empty">加载中…</div>'; return }
        if (state.mutes.length === 0) { box.innerHTML = '<div class="dk-empty">没有正在禁言的成员</div>'; return }
        box.innerHTML = state.mutes.map(function (m) {
          var busying = state.busy === 'm-' + m.member_openid
          return '<div class="dk-item">'
            + '<span style="flex:1">' + esc(m.username || String(m.member_openid).slice(0, 12)) + '</span>'
            + '<span style="color:#999;font-size:12px">至 ' + esc(String(m.expire || '').replace('T', ' ').slice(0, 16)) + '</span>'
            + '<button class="dk-btn" data-um="' + esc(m.member_openid) + '"' + (busying ? ' disabled' : '') + '>' + (busying ? '处理中…' : '解除') + '</button>'
            + '</div>'
        }).join('')
        box.querySelectorAll('button[data-um]').forEach(function (btn) {
          btn.onclick = function () { doMute(btn.getAttribute('data-um'), 'unmute') }
        })
      }
      function renderPanel() {
        panel.innerHTML = '<div class="dk-h"></div><div class="dk-detect"></div><div class="dk-b"></div>'
        try { ensureDockGrip() } catch (eG) {}
        try { layoutPanel() } catch (eL) {}
        loadVersion()
        paintHead(); paintDetect(); paintBody()
        if (state.tab === 'join') loadJoins()
        // 每次展开都重查当前 web 会话(跟随主人切换会话; 不打断已有手动选择)
        if (sessionsSvc || true) { reDetectAndSelect() }
      }
      // 检测状态条: 显示 web 当前会话的 sessionId 与反查结果(悬浮球调试/自动选中依据)
      function paintDetect() {
        if (!panel || !open) return
        var d = panel.querySelector('.dk-detect')
        if (!d) return
        // 2026-08 主人: 「当前会话 → 未命中 QQ 会话」这块判定没用, 整条去掉(含下面的小字)
        d.style.display = 'none'
        if (d) return
        var det = state.detected
        var sids = (det && det.sid) || ''
        var srcLbl = det ? (det.src === 'sessions.list' ? 'sessions.list' : det.src === 'localStorage' ? 'localStorage' : '未检测到') : '检测中…'
        var hit = state.detectedHit
        var hitTxt = '未命中 QQ 会话'
        if (hit) {
          hitTxt = (hit.scope === 'group' ? '群「' : '私聊「') + esc((hit.name || '') + '」' + (hit.ns ? ' [' + hit.ns + ']' : '')) + (hit.peerId ? ' · ' + hit.peerId.slice(0, 10) + '…' : '')
        }
        d.innerHTML = '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 14px;background:#f4f0ff;border-bottom:1px solid #efe8ff;font-size:12px;color:#4a3a9f">'
          + '<span style="font-weight:700">📡 当前会话</span>'
          + '<span style="color:#666">来源:' + esc(srcLbl) + '</span>'
          + (sids ? '<code style="font-size:11px;background:#fff;border:1px solid #e3d9ff;border-radius:5px;padding:1px 6px">' + esc(sids.slice(0, 36)) + (sids.length > 36 ? '…' : '') + '</code>' : '<span style="color:#999">(无)</span>')
          + '<span style="color:#2f9e44">→ ' + hitTxt + '</span>'
          + '<button class="dk-btn" id="dk-redetect" style="padding:1px 8px;font-size:11px;margin-left:auto">🔄 重查</button>'
          + '</div>'
        var btn = d.querySelector('#dk-redetect')
        if (btn) btn.onclick = function () { reDetectAndSelect() }
      }
      // 重新检测当前 web 会话并自动选中对应 QQ 目标
      function reDetectAndSelect() {
        state.detected = null; state.detectedHit = null
        state.wantPeer = null
        paintDetect()
        lookupCurrentSession(function (hit) {
          // ⚠️ 2026-09-28 修：只滤 disabled 不够 —— 插件 bundle 自动注入的「幽灵实例」
          //   (id: im-qqbot，凭据是占位符 __FROM_ENV__) 的 disabled 是 false，
          //   它只是【没有 appId】。它一旦被当成"当前账号"，面板就会读它的空配置，
          //   于是评分模式等全部回落成 schema 默认值（看着像"设置全被重置"）。
          function realOnly(list) {
            return (Array.isArray(list) ? list : []).filter(function (a) {
              return a && !a.disabled && a.appId
            })
          }
          if (!state.accts.length) { api('accounts').then(function (dd) { var list = realOnly(dd && dd.instances); state.accts = list; applyHit(hit, list) }) }
          else applyHit(hit, realOnly(state.accts))
        })
      }
      function applyHit(hit, list) {
        if (hit && list.length) {
          state.ns = hit.ns || list[0].ns || ''
          state.wantPeer = { scope: hit.scope, peerId: hit.peerId }
          if (hit.scope === 'c2c') { state.sendScope = 'c2c'; state.sendTo = hit.peerId; state.sendName = hit.name || '' }
          else { state.sendScope = 'group'; state.gid = hit.peerId }
        } else if (list.length && !state.ns) {
          // 反查不到（例如切到了非 QQ 会话）→ 回落到第一个【真实例】，
          // ⚠️ 绝不能落到幽灵实例，否则整个面板会显示成默认值。
          state.ns = list[0].ns || ''
        }
        refreshAll(); paintHead(); paintDetect()
      }
      loadAccts()
      // 首次自动展开?不——保持球形态(审批/提问仍走打断弹出)。主人点开才展开。
      closePanel()
    }


    // ═════════════════════════════════════════════════════════════════════════
    // 「QQ机器人扩展」会话页签（2026-10-24）
    //
    // 会话页顶部与「对话 / 轨迹 / 记忆 / 白板看板」并列，进会话就能看到当前工作区
    // 装了哪些扩展，不用切到设置页。数据来源 GET /api/qqbot-settings/extensions。
    //
    // 两块来源：
    //   · 内置扩展   {dataRoot}/.qqbot-extensions/{tools,commands,...}/
    //   · 扩展包     {dataRoot}/extension-packs/{包名}/{同样的子目录}/
    //     包目录里放 qqbot-pack.json 可声明 name/author/desc/version
    // ═════════════════════════════════════════════════════════════════════════
    var _lastCwd = ''
    var _lastSid = ''
    var _extSessionsSvc = null
    // 当前会话工作区（跟随 GUI 切换工作区）：与 dsh-auto-memory 的 currentWs() 同一套取法
    // sessions.list.getSnapshot().byId[current].cwd 是官方 buildListSnapshot 投影出来的权威字段
    /** 取当前会话 id（cwd 拿不到时后端靠它反查工作区） */
    function curSessionId() {
      try {
        var svc = _extSessionsSvc
        if (svc && svc.list && typeof svc.list.getSnapshot === 'function') {
          var snap = svc.list.getSnapshot()
          if (snap && snap.current) return String(snap.current)
        }
      } catch (e) {}
      try {
        var raw = localStorage.getItem('dsh.sessions.current')
        if (raw) { var o = JSON.parse(raw); if (o && o.sessionId) return String(o.sessionId) }
      } catch (e) {}
      return ''
    }

    function curWorkspaceCwd() {
      try {
        var svc = _extSessionsSvc
        if (svc && svc.list && typeof svc.list.getSnapshot === 'function') {
          var snap = svc.list.getSnapshot()
          if (!snap) return ''
          var id = snap.current
          if (id === undefined || id === null) return ''
          var row = snap.byId && snap.byId[id]
          if (row && typeof row.cwd === 'string') return row.cwd
        }
      } catch (e) {}
      // 兜底：宿主持久化镜像（dock 球也在用这个键）
      try {
        var raw = localStorage.getItem('dsh.sessions.current')
        if (raw) { var o = JSON.parse(raw); if (o && o.cwd) return String(o.cwd) }
      } catch (e) {}
      return ''
    }

    var EXT_KIND_META = [
      { key: 'tools',     label: '扩展工具', icon: '🔧', hint: '模型可调用的工具' },
      { key: 'commands',  label: '斜杠命令', icon: '⌘',  hint: '/ 开头的命令' },
      { key: 'botplay',   label: '游戏裁判', icon: '🎲', hint: '群内小游戏' },
      { key: 'hooks',     label: '事件钩子', icon: '🪝', hint: '生命周期回调' },
      { key: 'inbound',   label: '入站处理', icon: '📥', hint: '消息进模型前' },
      { key: 'outbound',  label: '出站处理', icon: '📤', hint: '模型输出后' },
    ]

    function ExtPanel() {
      var _a = useState(null), data = _a[0], setData = _a[1]
      var _b = useState(true), loading = _b[0], setLoading = _b[1]
      var _c = useState(''), err = _c[0], setErr = _c[1]
      var _d = useState('builtin'), tab = _d[0], setTab = _d[1]
      var _e = useState(0), tick = _e[0], setTick = _e[1]
      var _sel = useState(null), sel = _sel[0], setSel = _sel[1]   // 正在编辑哪个扩展的设置
      function openSettings(info) { setSel(info) }
      // 首次进市场页签 -> 拉一次索引
      useEffect(function () { if (tab === 'market' && !market && !loadingMarket) loadMarket() }, [tab])
      var _filter = useState(''), filter = _filter[0], setFilter = _filter[1]
      var _tog = useState(false), toggling = _tog[0], setToggling = _tog[1]
      // ── QQ bot 在线状态胶囊（2026-10-31 主人要求：浮窗对应窗口里直接看 QQ 在没在线）──
      // 数据源 /pet-status：gateway bootstrap 事件驱动落盘的 bot-status.json（准确，非猜日志）
      var _on = useState(null), botOnline = _on[0], setBotOnline = _on[1]
      useEffect(function () {
        var dead = false
        function poll() {
          fetch('/api/qqbot-settings/pet-status', { credentials: 'same-origin' })
            .then(function (r) { return r.json() })
            .then(function (j) { if (!dead) setBotOnline(j && j.ok ? !!j.online : null) })
            .catch(function () { if (!dead) setBotOnline(null) })
        }
        poll()
        var t = setInterval(poll, 10000)
        return function () { dead = true; clearInterval(t) }
      }, [])
      function toggleExt(info) {
        setToggling(true)
        var body = { kind: info.kind, file: info.file, enabled: info.enabled }
        var cw = curWorkspaceCwd()
        if (cw) body.cwd = cw
        fetch('/api/qqbot-settings/ext-toggle', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (!d || d.ok === false) { console.warn('[ext-toggle] 失败', d); }
            else if (d.reloaded) {
              var r = d.reloaded
              var bits = []
              if (r.commands) bits.push('命令 ' + r.commands)
              if (r.inbound) bits.push('入站 ' + r.inbound)
              if (r.outbound) bits.push('出站 ' + r.outbound)
              var tail = r.tools ? '；工具' + r.tools : ''
              console.log('[ext-toggle] 热重载:', bits.join(' / ') + tail)
              if (typeof window !== 'undefined' && window.__qqsExtToast) window.__qqsExtToast(bits.join(' / ') + tail)
            }
            try { loadVersion() } catch (eV2) {}
            setTick(function (n) { return n + 1 })
          })
          .catch(function (e) { console.warn('[ext-toggle] 异常', e) })
          .then(function () { setToggling(false) })
      }
      // ── 插件市场（2026-10-24）──
      var _market = useState(null), market = _market[0], setMarket = _market[1]
      var _loadingMarket = useState(false), loadingMarket = _loadingMarket[0], setLoadingMarket = _loadingMarket[1]
      var _searchMarket = useState(''), searchMarket = _searchMarket[0], setSearchMarket = _searchMarket[1]
      var _busyId = useState(''), busyId = _busyId[0], setBusyId = _busyId[1]
      var marketCount = (market && market.index && market.index.plugins) ? market.index.plugins.length : 0

      function loadMarket() {
        setLoadingMarket(true)
        var cw = curWorkspaceCwd()
        var qs = cw ? ('?cwd=' + encodeURIComponent(cw)) : ''
        fetch('/api/qqbot-settings/market' + qs, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) { if (d && d.ok) setMarket(d); else console.warn('[market] 读取失败', d) })
          .catch(function (e) { console.warn('[market] 异常', e) })
          .then(function () { setLoadingMarket(false) })
      }
      function marketPost(path, body) {
        var cw = curWorkspaceCwd()
        if (cw) body.cwd = cw
        return fetch(path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })   // 返回原始 Response：调用方要看 r.ok 判断 HTTP 状态，并自己 r.text()
      }
      function onInstall(info) {
        setBusyId(info.id)
        marketPost('/api/qqbot-settings/market/install', { id: info.id })
          .then(function (r) {
            return r.text().then(function (txt) {
              var d = null
              try { d = JSON.parse(txt) } catch (e) { d = { error: String(txt).slice(0, 200) } }
              if (!r.ok || !d || d.ok === false) {
                console.warn('[market] 安装失败 HTTP', r.status, d)
                var why = (d && (d.error || '')) || ('HTTP ' + r.status)
                var tag = (d && d.stage) ? ('［' + d.stage + '］') : ''
                if (window.__qqsExtToast) window.__qqsExtToast('安装失败' + tag + '：' + why)
                return
              }
              if (window.__qqsExtToast) window.__qqsExtToast('已安装 ' + info.id + '（' + d.written + '/' + d.total + ' 个文件）')
              try { loadVersion() } catch (eV3) {}
            })
          })
          .catch(function (e) { console.warn('[market] 安装异常', e); if (window.__qqsExtToast) window.__qqsExtToast('安装异常：' + e) })
          .then(function () { setBusyId(''); loadMarket(); setTick(function (n) { return n + 1 }) })
      }
      // ── 市场代理配置（2026-10-24 主人要求：墙内要能填代理）──
      var _proxyInput = useState(''), proxyInput = _proxyInput[0], setProxyInput = _proxyInput[1]
      var _savingProxy = useState(false), savingProxy = _savingProxy[0], setSavingProxy = _savingProxy[1]
      var _proxyInited = useState(false), proxyInited = _proxyInited[0], setProxyInited = _proxyInited[1]
      useEffect(function () {
        if (market && !proxyInited) { setProxyInput(market.proxy || ''); setProxyInited(true) }
      }, [market])
      function onSaveProxy() {
        setSavingProxy(true)
        var cw = curWorkspaceCwd()
        var body = { proxy: String(proxyInput || '').trim() }
        if (cw) body.cwd = cw
        fetch('/api/qqbot-settings/market/config', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (!d || d.ok === false) {
              if (window.__qqsExtToast) window.__qqsExtToast('代理保存失败：' + ((d && d.error) || '未知'))
            } else {
              if (window.__qqsExtToast) window.__qqsExtToast(body.proxy ? ('代理已设为 ' + body.proxy + '，重新拉索引…') : '已切回直连，重新拉索引…')
              setProxyInited(false)
              setMarket(null)
              loadMarket()
            }
          })
          .catch(function (e) { if (window.__qqsExtToast) window.__qqsExtToast('保存异常：' + e) })
          .then(function () { setSavingProxy(false) })
      }

      function onRemove(info) {
        setBusyId(info.id)
        marketPost('/api/qqbot-settings/market/remove', { id: info.id })
          .then(function (r) {
            return r.text().then(function (txt) {
              var d = null
              try { d = JSON.parse(txt) } catch (e) { d = { error: String(txt).slice(0, 200) } }
              if (!r.ok || !d || d.ok === false) {
                var why = (d && (d.error || '')) || ('HTTP ' + r.status)
                if (window.__qqsExtToast) window.__qqsExtToast('卸载失败：' + why)
                return
              }
              if (window.__qqsExtToast) window.__qqsExtToast('已卸载 ' + info.id)
              try { loadVersion() } catch (eV4) {}
            })
          })
          .catch(function (e) { console.warn('[market] 卸载异常', e) })
          .then(function () { setBusyId(''); loadMarket(); setTick(function (n) { return n + 1 }) })
      }

      // 工作区切换后自动重载：cwd 一变就刷新
      useEffect(function () {
        var nowCwd = curWorkspaceCwd()
        var nowSid = curSessionId()
        if ((nowCwd && nowCwd !== _lastCwd) || (nowSid && nowSid !== _lastSid)) {
          _lastCwd = nowCwd; _lastSid = nowSid
          setTick(function (n) { return n + 1 })
        }
      })

      useEffect(function () {
        var dead = false
        setLoading(true)
        var _cwd = curWorkspaceCwd()
        var _sid = curSessionId()
        var _qs = []
        if (_cwd) _qs.push('cwd=' + encodeURIComponent(_cwd))
        if (_sid) _qs.push('sid=' + encodeURIComponent(_sid))
        var _url = '/api/qqbot-settings/extensions' + (_qs.length ? ('?' + _qs.join('&')) : '')
        fetch(_url, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) { if (!dead) { setData(d); setErr(d && d.ok === false ? (d.error || '未知错误') : ''); } })
          .catch(function (e) { if (!dead) setErr(String((e && e.message) || e)) })
          .then(function () { if (!dead) setLoading(false) })
        return function () { dead = true }
      }, [tick])

      var S = extStyles()

      if (loading && !data) return h('div', { style: S.wrap }, h('div', { style: S.hint }, '正在读取扩展…'))
      if (err) return h('div', { style: S.wrap },
        h('div', { style: S.errBox }, '读取失败：' + err),
        h('button', { style: S.btn, onClick: function () { setTick(tick + 1) } }, '重试'))
      if (!data) return h('div', { style: S.wrap }, h('div', { style: S.hint }, '暂无数据'))

      // 汇总计数
      var builtinTotal = data.builtin ? data.builtin.total : 0
      var packList = data.packs || []
      var packTotal = packList.reduce(function (n, p) { return n + (p.total || 0) }, 0)
      var settingsCount = (data.settingsPages || []).length

      // 当前 tab 的内容块列表
      var groups = []
      if (tab === 'builtin') {
        groups = [{ title: '内置扩展', subtitle: data.builtinRoot || '', kinds: (data.builtin || {}).kinds || {}, isPack: false }]
      } else if (tab === 'packs') {
        groups = packList.map(function (p) {
          var meta = p.meta || {}
          return {
            title: meta.name || p.dirName,
            subtitle: [meta.author ? ('作者 ' + meta.author) : '', meta.version ? ('v' + meta.version) : '', meta.desc || ''].filter(Boolean).join(' · ') || p.dir,
            kinds: p.kinds || {},
            isPack: true,
            raw: p,
          }
        })
      } else {
        // 设置页 tab
        groups = []
      }

      function kindRows(kinds, kindMeta, onOpen) {
        var list = (kinds && kinds[kindMeta.key]) || []
        if (!list.length) return null
        return h('div', { key: kindMeta.key, style: S.kindBlock },
          h('div', { style: S.kindHead },
            h('span', { style: S.kindIcon }, kindMeta.icon),
            h('span', { style: S.kindLabel }, kindMeta.label),
            h('span', { style: S.kindCount }, String(list.length)),
            h('span', { style: S.kindHint }, kindMeta.hint)),
          h('div', { style: S.chipWrap },
            list.map(function (it) {
              return h('span', {
                key: it.id,
                style: it.hasSettings ? S.chipClickable : S.chip,
                title: it.name + '  ·  ' + Math.round(it.size / 102.4) / 10 + ' KB' + (it.hasSettings ? '（点击打开设置）' : ''),
                onClick: it.hasSettings ? function () { onOpen({ kind: kindMeta.key, file: it.name }) } : undefined,
              }, it.id, it.hasSettings ? h('span', { style: S.gear }, ' ⚙') : null)
            })))
      }

      return h('div', { style: S.wrap },
        // 头部
        h('div', { style: S.head },
          h('div', null,
            h('div', { style: S.title }, 'QQ 机器人扩展',
              h('span', { title: 'QQ 机器人 websocket 在线状态（10 秒自动刷新）', style: { fontSize: 12, fontWeight: 600, marginLeft: 10, padding: '2px 10px', borderRadius: 99, verticalAlign: '2px', whiteSpace: 'nowrap', color: botOnline === null ? '#889' : (botOnline ? '#2b8a3e' : '#c92a2a'), background: botOnline === null ? '#f1f3f5' : (botOnline ? '#ebfbee' : '#fff5f5'), border: '1px solid ' + (botOnline === null ? '#dee2e6' : (botOnline ? '#b2f2bb' : '#ffc9c9')) } }, botOnline === null ? '⚪ QQ 未知' : (botOnline ? '🟢 QQ 在线' : '🔴 QQ 离线'))),
            h('div', { style: S.sub }, '当前工作区已装的扩展；放独立目录的扩展包也能在这里看到')),
          h('button', { style: S.btn, onClick: function () { setTick(tick + 1) } }, loading ? '刷新中…' : '刷新')),

        // 统计卡
        h('div', { style: S.stats },
          statCard(S, '内置扩展', builtinTotal, '个文件'),
          statCard(S, '扩展包', packList.length, '个包 · 共 ' + packTotal + ' 个扩展'),
          statCard(S, '带设置页', settingsCount, '个扩展可配置')),

        // 路径提示
        h('div', { style: S.pathBox },
          h('div', { style: S.pathRow }, h('span', { style: S.pathKey }, '当前工作区'), h('code', { style: S.code }, (data.workspaceCwd || curWorkspaceCwd() || '（未识别，回退到默认数据根）'),
            data.workspaceFrom && data.workspaceFrom !== 'default'
              ? h('span', { style: { fontSize: 10.5, opacity: .6, marginLeft: 6 } }, 'via ' + data.workspaceFrom)
              : null)),
          h('div', { style: S.pathRow }, h('span', { style: S.pathKey }, '内置目录'), h('code', { style: S.code }, data.builtinRoot || '—')),
          h('div', { style: S.pathRow }, h('span', { style: S.pathKey }, '扩展包目录'), h('code', { style: S.code }, data.packsRoot || '—'))),

        // 页签
        h('div', { style: S.tabs },
          tabBtn(S, '内置扩展', 'builtin', tab, setTab, builtinTotal),
          tabBtn(S, '扩展包', 'packs', tab, setTab, packList.length),
          tabBtn(S, '设置中心', 'settings', tab, setTab, settingsCount),
          tabBtn(S, '市场', 'market', tab, setTab, marketCount)),

        // 内容
        tab === 'market'
          ? renderMarket(S, market, loadingMarket, searchMarket, setSearchMarket, onInstall, onRemove, busyId, proxyInput, setProxyInput, onSaveProxy, savingProxy)
          : tab === 'settings'
          ? renderSettingsCenter(S, data, filter, setFilter, openSettings, toggleExt, toggling)
          : (groups.length
            ? groups.map(function (g, gi) {
                var hasAny = EXT_KIND_META.some(function (k) { return ((g.kinds || {})[k.key] || []).length > 0 })
                return h('div', { key: gi, style: S.group },
                  h('div', { style: S.groupHead },
                    h('span', { style: S.groupTitle }, g.title),
                    h('span', { style: S.groupSub }, g.subtitle)),
                  hasAny
                    ? EXT_KIND_META.map(function (k) { return kindRows(g.kinds, k, openSettings) })
                    : h('div', { style: S.empty }, '这个' + (g.isPack ? '包' : '目录') + '里还没放扩展'))
              })
            : h('div', { style: S.empty }, tab === 'packs' ? '还没有扩展包。在 ' + (data.packsRoot || '') + ' 下建一个子文件夹，里面按 tools/commands/… 放扩展即可。' : '没有扩展'))
        ,
        sel ? h(ExtSettings, { kind: sel.kind, file: sel.file, cwd: (data && data.workspaceCwd) || '', onClose: function () { setSel(null) } }) : null
      )
    }

    /**
     * 扩展自定义设置面板（2026-10-24）
     *
     * 扩展在文件里声明：
     *   export const qqbotSettingsPage = {
     *     title: '我的设置',
     *     schema: [
     *       { key:'enabled', type:'bool',   label:'启用' },
     *       { key:'dirs',    type:'list',   label:'目录列表' },
     *       { key:'apiKey',  type:'string', label:'API Key', secret:true },
     *       { key:'mode',    type:'select', label:'模式', options:['a','b'] },
     *     ],
     *   }
     * 面板自动渲染表单，值存 {dataRoot}/.qqbot-extensions/.state/ext-config/{扩展id}.json
     */
    function ExtSettings(props) {
      var kind = props.kind, file = props.file, cwd = props.cwd, onClose = props.onClose
      var _a = useState(null), data = _a[0], setData = _a[1]
      var _b = useState({}), vals = _b[0], setVals = _b[1]
      var _c = useState(true), loading = _c[0], setLoading = _c[1]
      var _d = useState(''), msg = _d[0], setMsg = _d[1]
      var _e = useState(''), err = _e[0], setErr = _e[1]

      useEffect(function () {
        var dead = false
        setLoading(true); setErr('')
        var qs = '?kind=' + encodeURIComponent(kind) + '&file=' + encodeURIComponent(file)
        if (cwd) qs += '&cwd=' + encodeURIComponent(cwd)
        fetch('/api/qqbot-settings/ext-panel' + qs, { credentials: 'same-origin' })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (dead) return
            if (!d || d.ok === false) { setErr((d && d.error) || '读取失败'); return }
            setData(d)
            setVals(d.values && typeof d.values === 'object' ? d.values : {})
          })
          .catch(function (e) { if (!dead) setErr(String((e && e.message) || e)) })
          .then(function () { if (!dead) setLoading(false) })
        return function () { dead = true }
      }, [kind, file, cwd])

      function save() {
        setMsg(''); setErr('')
        fetch('/api/qqbot-settings/ext-panel', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: kind, file: file, cwd: cwd, values: vals }),
        })
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (d && d.ok) setMsg('已保存 → ' + (d.configPath || ''))
            else setErr((d && d.error) || '保存失败')
          })
          .catch(function (e) { setErr(String((e && e.message) || e)) })
      }

      var S = extStyles()
      var page = (data && data.page) || {}
      var schema = page.schema || []
      var title = page.title || (data && data.extId) || file

      return h('div', { style: S.modalMask, onClick: onClose },
        h('div', { style: S.modalBox, onClick: function (e) { e.stopPropagation() } },
          h('div', { style: S.modalHead },
            h('div', null,
              h('div', { style: S.modalTitle }, title + ' · 设置'),
              h('div', { style: S.modalSub }, kind + '/' + file)),
            h('button', { style: S.btn, onClick: onClose }, '关闭')),

          loading ? h('div', { style: S.hint }, '读取中…') :
          err ? h('div', { style: S.errBox }, err) :
          (schema.length === 0
            ? h('div', null,
                h('div', { style: S.empty },
                  page._err ? ('读取失败：' + page._err)
                  : page._miss ? ('文件里没有 qqbotSettingsPage。实际导出：' + (page._keys || []).join(', '))
                  : '这个扩展没有声明配置项。'),
                h('div', { style: S.emptyHint },
                  page._err || page._miss
                    ? '检查扩展文件里的 export const qqbotSettingsPage = { title, schema: [...] } 写法。'
                    : '在它的文件里 export const qqbotSettingsPage = { title, schema: [...] } 即可在这里出现表单。'))
            : h('div', null,
                schema.map(function (f, i) { return renderExtField(S, f, i, vals, setVals) }),
                h('div', { style: S.modalFoot },
                  h('button', { style: S.btnPrimary, onClick: save }, '保存'),
                  msg ? h('span', { style: S.savedMsg }, msg) : null,
                  err ? h('span', { style: S.errMsg }, err) : null))),

          data && data.configPath
            ? h('div', { style: S.cfgPath }, '配置文件：', h('code', { style: S.code }, data.configPath))
            : null))
    }

    /** 按 schema 渲染一个字段 */
    function renderExtField(S, f, i, vals, setVals) {
      var key = f.key || ('f' + i)
      var val = vals[key]
      if (val === undefined && f.default !== undefined) val = f.default
      function upd(v) { var o = Object.assign({}, vals); o[key] = v; setVals(o) }
      var label = f.label || key
      var hint = f.hint || f.description || ''

      var control
      if (f.type === 'bool') {
        control = h('input', { type: 'checkbox', checked: !!val, onChange: function (e) { upd(e.target.checked) } })
      } else if (f.type === 'number') {
        control = h('input', { type: 'number', style: S.fieldInput, value: val === undefined ? '' : val,
          onChange: function (e) { var v = e.target.value; upd(v === '' ? undefined : Number(v)) } })
      } else if (f.type === 'select') {
        var opts = Array.isArray(f.options) ? f.options : []
        control = h('select', { style: S.fieldInput, value: val === undefined ? '' : val,
          onChange: function (e) { upd(e.target.value) } },
          opts.map(function (o) {
            var v = (o && typeof o === 'object') ? (o.value !== undefined ? o.value : o.label) : o
            var t = (o && typeof o === 'object') ? (o.label || o.value) : o
            return h('option', { key: String(v), value: String(v), style: { background: '#2a2a2e', color: '#e8e8ea' } }, String(t))
          }))
      } else if (f.type === 'list') {
        var arr = Array.isArray(val) ? val : []
        control = h('div', null,
          h('textarea', { style: Object.assign({}, S.fieldInput, { minHeight: 62, resize: 'vertical' }),
            value: arr.join('\n'),
            placeholder: '一行一项',
            onChange: function (e) { upd(e.target.value.split('\n').map(function (x) { return x.trim() }).filter(Boolean)) } }))
      } else {
        control = h('input', {
          type: f.secret ? 'password' : 'text',
          style: S.fieldInput,
          value: val === undefined ? '' : String(val),
          placeholder: f.placeholder || '',
          onChange: function (e) { upd(e.target.value) },
        })
      }

      return h('div', { key: key, style: S.field },
        h('div', { style: S.fieldLabel }, label, f.secret ? h('span', { style: S.secretTag }, ' 密钥') : null),
        control,
        hint ? h('div', { style: S.fieldHint }, hint) : null)
    }

    /**
     * 「设置中心」（2026-10-24 主人要求）
     *
     * 原「设置页」tab 只是把带 ⚙ 的扩展又列一遍、还点不动 —— 没有存在价值。
     * 改成：列出**全部扩展**（内置 + 各扩展包），每行能
     *   · 点「设置」打开它的设置弹层（有声明才可点）
     *   · 开关启停（启停状态存 .state/ext-disabled.json，扫描器会跳过停用的）
     * 顶部带搜索框。
     */
    function renderSettingsCenter(S, data, filter, setFilter, onOpen, onToggle, toggling) {
      // 汇总所有扩展
      var rows = []
      var push = function (list, from, isPack) {
        for (var i = 0; i < list.length; i++) {
          var it = list[i]
          rows.push({
            key: from + '/' + it.name,
            id: it.id,
            name: it.name,
            kind: '',
            from: from,
            isPack: isPack,
            hasSettings: !!it.hasSettings,
            settingsTitle: it.settingsTitle || '',
            disabled: !!it.disabled,
            size: it.size || 0,
          })
        }
      }
      var groupsForList = []
      // 内置（按六类）
      var bk = (data.builtin && data.builtin.kinds) ? data.builtin.kinds : {}
      for (var ki = 0; ki < EXT_KIND_META.length; ki++) {
        var km = EXT_KIND_META[ki]
        var list = bk[km.key] || []
        for (var j = 0; j < list.length; j++) {
          var it = list[j]
          rows.push({ key: 'builtin/' + km.key + '/' + it.name, id: it.id, name: it.name, kind: km.key, kindLabel: km.label,
            from: '内置', isPack: false, hasSettings: !!it.hasSettings, settingsTitle: it.settingsTitle || '',
            disabled: !!it.disabled, size: it.size || 0 })
        }
      }
      // 扩展包
      var packs = data.packs || []
      for (var pi = 0; pi < packs.length; pi++) {
        var p = packs[pi]
        var pn = (p.meta && p.meta.name) || p.dirName
        for (var k2 = 0; k2 < EXT_KIND_META.length; k2++) {
          var km2 = EXT_KIND_META[k2]
          var l2 = (p.kinds && p.kinds[km2.key]) || []
          for (var m = 0; m < l2.length; m++) {
            var it2 = l2[m]
            rows.push({ key: 'pack/' + p.dirName + '/' + km2.key + '/' + it2.name, id: it2.id, name: it2.name,
              kind: km2.key, kindLabel: km2.label, from: pn, isPack: true,
              hasSettings: !!it2.hasSettings, settingsTitle: it2.settingsTitle || '',
              disabled: !!it2.disabled, size: it2.size || 0 })
          }
        }
      }

      var q = String(filter || '').trim().toLowerCase()
      var shown = q ? rows.filter(function (r) { return (r.name + ' ' + r.from + ' ' + r.kindLabel).toLowerCase().indexOf(q) >= 0 }) : rows

      return h('div', null,
        // 搜索框
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 } },
          h('input', {
            style: Object.assign({}, S.fieldInput, { maxWidth: 280, marginBottom: 0 }),
            placeholder: '搜索扩展名 / 来源 / 类型…',
            value: filter,
            onChange: function (e) { setFilter(e.target.value) },
          }),
          h('span', { style: { fontSize: 11.5, color: 'var(--dsw-alias-text-secondary, #9a9aa0)' } },
            shown.length + ' / ' + rows.length + ' 个扩展')),

        shown.length === 0
          ? h('div', { style: S.empty }, q ? ('没有匹配「' + filter + '」的扩展') : '没有扩展')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              shown.map(function (r) {
                return h('div', { key: r.key, style: S.settingRow },
                  // 名字
                  h('span', { style: { fontWeight: 500, minWidth: 150, opacity: r.disabled ? 0.5 : 1 } }, r.id),
                  // 类型
                  h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-text-secondary, #9a9aa0)', minWidth: 68 } }, r.kindLabel || ''),
                  // 来源
                  h('span', { style: Object.assign({}, S.settingFrom, r.isPack ? { border: '1px solid ' + 'var(--dsw-alias-accent, #5b8def)' } : {}) }, r.from),
                  // 已配置标记
                  r.hasSettings ? h('span', { style: { fontSize: 10.5, color: 'var(--dsw-alias-accent, #5b8def)' } }, '⚙ ' + (r.settingsTitle || '可配置')) : null,
                  // 右侧操作
                  h('span', { style: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 } },
                    r.hasSettings
                      ? h('button', {
                          style: { padding: '3px 12px', fontSize: 12, borderRadius: 5, border: '1px solid var(--dsw-alias-accent, #5b8def)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
                          onClick: function () { onOpen({ kind: r.kind, file: r.name }) },
                        }, '设置')
                      : h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-text-secondary, #9a9aa0)' } }, '—'),
                    // 启停开关
                    h('label', { style: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, cursor: toggling ? 'wait' : 'pointer', opacity: toggling ? 0.6 : 1 } },
                      h('input', {
                        type: 'checkbox',
                        checked: !r.disabled,
                        disabled: !!toggling,
                        onChange: function (e) { onToggle({ kind: r.kind, file: r.name, enabled: e.target.checked }) },
                      }),
                      r.disabled ? h('span', { style: { color: 'var(--dsw-alias-text-secondary, #9a9aa0)' } }, '已停用') : h('span', null, '启用'))))
              })))
    }

    /**
     * 插件市场（2026-10-24）
     * 索引来自 GitHub 仓库 zaofan-make/dsh-qqbot-plugins 的 index.json
     */
    /** 市场专用样式（2026-10-24）：内联 style 管不了 ::placeholder 和主题变量，只能插 CSS */
    /**
     * 判断当前是深色还是浅色主题。
     *
     * 为什么不用 CSS 变量：DSH 的 --dsw-alias-* 变量名没法确认，
     * 猜错时 fallback 会在深色模式下变成黑字（2026-10-24 主人实测踩到）。
     * 直接量一下背景亮度最可靠。
     */
    function qqsIsDarkTheme() {
      try {
        var el = document.body || document.documentElement
        var bg = ''
        // 往上找一个有不透明背景的祖先，body 有时是透明的
        var node = el
        for (var i = 0; i < 6 && node; i++) {
          var cs = window.getComputedStyle(node)
          var c2 = cs.backgroundColor || ''
          var m0 = c2.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/)
          if (m0 && (m0[4] === undefined || parseFloat(m0[4]) > 0.5)) { bg = c2; break }
          node = node.parentElement
        }
        var m = String(bg).match(/(\d+)[,\s]+(\d+)[,\s]+(\d+)/)
        if (m) {
          var r = +m[1], g = +m[2], b = +m[3]
          // 相对亮度（sRGB 近似）
          var lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
          if (r + g + b > 24) return lum < 0.5
        }
      } catch (e) {}
      try {
        return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
      } catch (e) {}
      return false
    }

    /**
     * 市场样式（2026-10-24 整体重写，不再叠补丁）
     *
     * 配色原则：
     *   · 全部走面板自己的主题变量 —— 面板在 body{} 里定义了亮色 token，
     *     在 body[data-ds-dark-theme]{} 里定义了暗色 token（宿主 ThemePresenter 切类）。
     *     所以用 var(--qqs-text) / var(--qqs-border) / var(--qqs-input) 就自动跟随主题，
     *     不需要自己判断深浅（之前猜 --dsw-alias-* 变量名，猜错导致深色下黑字）。
     *   · 主人要求：**除标题外的字也不要灰色**，所以描述/版本/标签全都用主文字色 var(--qqs-text)。
     *   · 卡片不填色块，只有一圈边框；图片框 4:3 固定，图片 contain 完整显示、四周留白。
     */
    /**
     * 市场配色：直接量页面真实颜色，把 rgb 写死进样式。
     *
     * 为什么不再用 CSS 变量：
     *   ① 猜 --dsw-alias-text-primary → 不存在，深色下 fallback 变黑字；
     *   ② 用面板的 --qqs-text → 实测取到的值和当前主题不符（浅色下拿到浅灰）。
     * 量出来的值一定对，代价是切主题后要刷新一次。
     */
    /**
     * 市场样式（2026-10-24 第四次，最终版）
     *
     * 三次失败的教训：
     *   ① 猜 --dsw-alias-text-primary → 变量不存在，深色下 fallback 黑字；
     *   ② 用 --qqs-text → 拿到的值和自己预期的主题不符；
     *   ③ 量背景亮度写死 rgb → 又引入额外不确定性。
     *
     * 根本问题其实一直是**我自己写的硬编码颜色**（inline style 的 color + CSS 里的 !important 色值），
     * 面板本身（ensureCss 注入的 qqs-css）是靠继承 DSH 主题的。
     * 所以这一版：**一个颜色都不写**，全部 inherit，让文字跟着面板走。
     * 只有边框给个中性灰（深浅主题下都看得见）。
     */
    /**
     * 市场样式（2026-10-24 定稿）
     *
     * 主人拍板：**不再跟随主题，统一白底黑字**。
     * 之前跟着主题走折腾了 5 版（猜变量 / 量亮度 / 继承 / token），
     * 每次都在「浅色下深底、深色下黑字」之间反复，索性写死最稳。
     *
     * 配色（全部硬编码）：
     *   卡片底 #fff / 文字 #1f2329 / 边框 #e2e5ea
     *   次要文字 #5a6270 / 弱化 #8a919c
     *   主色按钮 #7c6cf0
     */
    function ensureMarketCss() {
      if (typeof document === 'undefined') return
      if (document.getElementById('__qqsMarketCss')) return
      var st = document.createElement('style')
      st.id = '__qqsMarketCss'
      st.textContent = [
        /* ── 网格：两列等宽铺满 ── */
        '.qqs-mk-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;align-items:stretch;width:100%;}',
        '@media (max-width:760px){.qqs-mk-grid{grid-template-columns:1fr;}}',

        /* ── 卡片：白底黑字 + 浅灰边框 ── */
        '.qqs-mk-card{background:#ffffff!important;color:#1f2329!important;'
          + 'border:1px solid #e2e5ea!important;border-radius:10px!important;'
          + 'height:100%;display:flex;flex-direction:column;box-sizing:border-box;'
          + 'padding:0 14px 14px 14px;overflow:hidden;}',
        '.qqs-mk-card:hover{border-color:#7c6cf0!important;}',
        '.qqs-mk-card *{color:inherit;}',

        /* ── 封面：4:3 固定框，contain 完整显示，四周留白 ── */
        '.qqs-mk-cover{width:100%;aspect-ratio:4/3;object-fit:contain;display:block;'
          + 'box-sizing:border-box;padding:10px;background:#f4f5f8;border-radius:6px;}',
        '.qqs-mk-cover-ph{width:100%;aspect-ratio:4/3;display:flex;align-items:center;justify-content:center;'
          + 'box-sizing:border-box;padding:10px;font-size:12px;color:#8a919c;background:#f4f5f8;border-radius:6px;}',

        /* ── 标题行 ── */
        '.qqs-mk-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:10px 0 8px;}',
        '.qqs-mk-name{font-size:14.5px;font-weight:600;color:#1f2329;}',
        '.qqs-mk-meta{font-size:11.5px;color:#8a919c;}',

        /* ── 描述 ── */
        '.qqs-mk-desc{font-size:12.5px;line-height:1.65;color:#5a6270;flex:1 1 auto;'
          + 'display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin:0 0 8px 0;}',

        /* ── 标签 ── */
        '.qqs-mk-tag{font-size:10.5px;padding:1px 7px;border-radius:4px;border:1px solid #e2e5ea;color:#5a6270;}',

        /* ── 按钮 ── */
        '.qqs-mk-btn{padding:4px 14px;font-size:12px;border-radius:5px;border:1px solid #7c6cf0;'
          + 'background:#7c6cf0;color:#fff!important;cursor:pointer;flex:0 0 auto;}',
        '.qqs-mk-btn:hover{background:#6b5ae6;}',
        '.qqs-mk-btn:disabled{opacity:.55;cursor:default;}',

        /* ── 卡片底部「作者说明」链接（2026-10-25）──
           一键跳到 GitHub 上这个包的目录，看作者自己写的 README。
           用 <a target=_blank>，DSH 的 Electron 壳会交给系统浏览器打开。 */
        '.qqs-mk-link{display:inline-block;margin-top:10px;font-size:11.5px;line-height:1.4;'
          + 'color:#7c6cf0!important;text-decoration:none;border-bottom:1px dashed rgba(124,108,240,.4);'
          + 'padding-bottom:1px;width:fit-content;cursor:pointer;}',
        '.qqs-mk-link:hover{color:#5b4fd6!important;border-bottom-color:#5b4fd6;border-bottom-style:solid;}',
        '.qqs-mk-ghost{padding:4px 14px;font-size:12px;border-radius:5px;border:1px solid #d0d5dd;'
          + 'background:#ffffff;color:#1f2329!important;cursor:pointer;flex:0 0 auto;}',
        '.qqs-mk-ghost:hover{border-color:#7c6cf0;color:#6b5ae6!important;}',

        /* ── 搜索框 / 代理框：白底黑字，看得见也能输入 ── */
        '.qqs-mk-search{background:#ffffff!important;color:#1f2329!important;'
          + 'border:1px solid #d0d5dd!important;box-sizing:border-box;}',
        '.qqs-mk-search::placeholder{color:#8a919c!important;opacity:1;}',
        '.qqs-mk-search:focus{outline:none!important;border-color:#7c6cf0!important;box-shadow:0 0 0 2px #7c6cf033!important;}',
      ].join('\n')
      document.head.appendChild(st)
    }

    function renderMarket(S, market, loading, search, setSearch, onInstall, onRemove, busyId, proxyInput, setProxyInput, onSaveProxy, savingProxy) {
      ensureMarketCss()
      var S2 = {
        card: { border: '1px solid var(--dsw-alias-border, #3a3a40)', borderRadius: 10, overflow: 'hidden', padding: '0 0 14px 0', display: 'flex', flexDirection: 'column', gap: 8, height: '100%', boxSizing: 'border-box', background: 'var(--dsw-alias-bg-primary, #252528)' },
        cardHead: { display: 'flex', alignItems: 'baseline', gap: 9, flexWrap: 'wrap', padding: '12px 16px 8px', borderBottom: '1px solid var(--dsw-alias-border, #3a3a40)' },
        cardName: { fontSize: 13.5, fontWeight: 600 },
        cardVer: { fontSize: 11 },
        cardDesc: { fontSize: 12, lineHeight: 1.6, margin: '0 16px', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
        tag: { fontSize: 10.5, padding: '1px 7px', borderRadius: 4, border: '1px solid var(--dsw-alias-border, #3a3a40)', color: 'var(--dsw-alias-text-secondary, #9a9aa0)' },
        btnInstall: { padding: '4px 14px', fontSize: 12, borderRadius: 5, border: '1px solid var(--dsw-alias-accent, #5b8def)', background: 'var(--dsw-alias-accent, #5b8def)', color: '#fff', cursor: 'pointer' },
        btnGhost: { padding: '4px 14px', fontSize: 12, borderRadius: 5, border: '1px solid var(--dsw-alias-border, #3a3a40)', background: 'transparent', color: 'inherit', cursor: 'pointer' },
      }
      if (loading) return h('div', { style: S.hint }, '正在读取市场索引…')
      var err = market && market.indexErr
      var list = (market && market.index && market.index.plugins) || []
      var installed = (market && market.installed) || []
      // 兼容旧格式（字符串数组）和新格式（{id,version}）
      var installedIds = installed.map(function (x) { return typeof x === 'string' ? x : (x && x.id) })
      var installedVer = {}
      installed.forEach(function (x) { if (x && typeof x === 'object' && x.id) installedVer[x.id] = String(x.version || '') })
      /** 版本比较：a 比 b 新返回 1，相同 0，旧 -1。非语义版本按字符串比 */
      function cmpVer(a, b) {
        var pa = String(a || '').split(/[.\-+]/).map(function (s) { return parseInt(s, 10) || 0 })
        var pb = String(b || '').split(/[.\-+]/).map(function (s) { return parseInt(s, 10) || 0 })
        var n = Math.max(pa.length, pb.length)
        for (var i = 0; i < n; i++) {
          var x = pa[i] || 0, y = pb[i] || 0
          if (x > y) return 1
          if (x < y) return -1
        }
        return 0
      }
      var q = String(search || '').trim().toLowerCase()
      var shown = q ? list.filter(function (p) {
        return ((p.name || '') + ' ' + (p.id || '') + ' ' + (p.author || '') + ' ' + (p.description || '') + ' ' + ((p.tags || []).join(' '))).toLowerCase().indexOf(q) >= 0
      }) : list

      return h('div', null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 } },
          h('input', {
            style: {
              width: 320, maxWidth: '50%', boxSizing: 'border-box',
              padding: '7px 12px', fontSize: 12.5, borderRadius: 16,
              border: '1px solid var(--dsw-alias-border, #45454c)',
              background: 'var(--dsw-alias-bg-primary, #252528)',
              color: 'var(--dsw-alias-text-primary, #e8e8ea)',
              colorScheme: 'dark', outline: 'none',
            },
            className: 'qqs-mk-search',
            placeholder: '搜索插件名 / 作者 / 标签…',
            value: search,
            onChange: function (e) { setSearch(e.target.value) },
          }),
          h('span', { style: { fontSize: 11.5, color: '#a8a8b2' } },
            shown.length + ' / ' + list.length + ' 个插件'),
          h('span', { style: { marginLeft: 'auto', fontSize: 11, color: '#a8a8b2' } },
            '已知 ' + installed.length + ' 个已安装')),

        // 代理配置（墙内访问 GitHub 需要）
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 11.5, color: '#a8a8b2' } }, '代理'),
          h('input', {
            className: 'qqs-mk-search qqs-mk-proxy',
            style: { width: 280, maxWidth: '50%', padding: '6px 11px', fontSize: 12, borderRadius: 14 },
            placeholder: 'http://127.0.0.1:29290（留空=直连）',
            value: proxyInput,
            onChange: function (e) { setProxyInput(e.target.value) },
            onKeyDown: function (e) { if (e.key === 'Enter') onSaveProxy() },
          }),
          h('button', {
            className: 'qqs-mk-ghost',
            disabled: savingProxy,
            onClick: onSaveProxy,
          }, savingProxy ? '保存中…' : '保存并重试'),
          market && market.proxy
            ? h('span', { style: { fontSize: 11, color: '#7ec87e' } }, '当前：' + market.proxy)
            : h('span', { style: { fontSize: 11, color: '#a8a8b2' } }, '当前：直连'),
          err ? h('span', { style: { fontSize: 11, color: '#e07a7a', marginLeft: 'auto' } }, '索引读取失败') : null),

        err ? h('div', { style: S.errBox }, '索引读取失败：' + err) : null,

        shown.length === 0
          ? h('div', { style: S.empty }, err ? '索引不可用' : (q ? ('没有匹配「' + search + '」的插件') : '市场里还没有插件'))
          : h('div', { className: 'qqs-mk-grid' },
              shown.map(function (p) {
                var id = String(p.id || '')
                var isIn = installedIds.indexOf(id) >= 0
                var localVer = installedVer[id] || ''
                var remoteVer = String(p.version || '')
                var canUpdate = isIn && localVer && remoteVer && cmpVer(remoteVer, localVer) > 0
                var busy = busyId === id
                return h('div', { key: id, className: 'qqs-mk-card', style: S2.card },
                  // 封面（可选）
                  p.cover ? h('img', {
                    src: String(p.cover).replace(
                      /^https?:\/\/raw\.githubusercontent\.com\//,
                      'https://cdn.jsdelivr.net/gh/'
                    ),
                    alt: String(p.coverAlt || p.name || id),
                    loading: 'lazy',
                    className: 'qqs-mk-cover',
                    onError: function (e) {
                      try {
                        var el = e.target;
                        var cur = String(el.src || '');
                        if (cur.indexOf('cdn.jsdelivr.net') >= 0) {
                          // 换 gh-proxy 再试一次
                          el.src = cur.replace('https://cdn.jsdelivr.net/gh/', 'https://gh-proxy.com/https://raw.githubusercontent.com/');
                        } else {
                          el.style.display = 'none';   // 都失败就藏掉，别破版
                        }
                      } catch (x) {}
                    },
                  }) : h('div', { className: 'qqs-mk-cover-ph' }, '暂无封面'),
                  h('div', { className: 'qqs-mk-head', style: S2.cardHead },
                    h('span', { className: 'qqs-mk-name', style: S2.cardName }, String(p.name || id)),
                    p.version ? h('span', { className: 'qqs-mk-meta', style: S2.cardVer }, 'v' + p.version) : null,
                    p.author ? h('span', { className: 'qqs-mk-meta', style: S2.cardVer }, 'by ' + p.author) : null,
                    h('span', { style: { marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' } },
                      isIn
                        ? h('span', { className: 'qqs-mk-tag' }, canUpdate ? ('已装 v' + localVer) : '已安装')
                        : null,
                      canUpdate
                        ? h('button', { className: 'qqs-mk-btn', disabled: busy, onClick: function () { onInstall({ id: id }) } },
                            busy ? '更新中…' : ('更新到 v' + remoteVer))
                        : null,
                      isIn
                        ? h('button', { className: 'qqs-mk-ghost', disabled: busy, onClick: function () { onRemove({ id: id }) } }, busy ? '处理中…' : '卸载')
                        : (canUpdate ? null : h('button', { className: 'qqs-mk-btn', disabled: busy, onClick: function () { onInstall({ id: id }) } }, busy ? '安装中…' : '安装')))),
                  p.description ? h('div', { className: 'qqs-mk-desc', style: S2.cardDesc }, String(p.description)) : null,
                  (p.tags && p.tags.length)
                    ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                        p.tags.map(function (t, i) { return h('span', { key: i, className: 'qqs-mk-tag' }, String(t)) }))
                    : null,
                  // 2026-10-25：卡片底部加「作者说明 · README ↗」
                  //   点开直接到 GitHub 上这个包的目录，能看到作者自己写的 README（安装说明/配置项/截图）。
                  //   优先用 manifest 里的 homepage；没填或指向市场仓库自己 → 就用 packs/<id>/ 的固定地址。
                  h('a', {
                    className: 'qqs-mk-link',
                    href: (function () {
                      var home = String(p.homepage || p.repo || '');
                      if (home && home.indexOf('dsh-qqbot-plugins') < 0) return home;
                      return 'https://github.com/zaofan-make/dsh-qqbot-plugins/tree/main/packs/' + encodeURIComponent(String(id));
                    })(),
                    target: '_blank',
                    rel: 'noreferrer noopener',
                    title: '在 GitHub 上打开这个包的目录（含作者 README）',
                    onClick: function (e) {
                      // DSH 的 Electron 壳里 target=_blank 有时被拦，兜底手动开新窗口
                      try {
                        if (e && e.preventDefault) {
                          e.preventDefault();
                          window.open(e.currentTarget.href, '_blank', 'noopener');
                        }
                      } catch (x) { /* 让它走默认行为 */ }
                    },
                  }, '作者说明 · README ↗'))
              })))
    }

    function statCard(S, label, num, hint) {
      return h('div', { style: S.statCard },
        h('div', { style: S.statNum }, String(num)),
        h('div', { style: S.statLabel }, label),
        h('div', { style: S.statHint }, hint))
    }

    function tabBtn(S, label, key, cur, setTab, count) {
      var on = cur === key
      return h('button', {
        key: key,
        style: on ? S.tabOn : S.tabOff,
        onClick: function () { setTab(key) },
      }, label, count !== undefined ? h('span', { style: S.tabCount }, ' ' + count) : null)
    }

    function extStyles() {
      var C = {
        border: 'var(--dsw-alias-border, #8884)',
        sub: 'var(--dsw-alias-text-secondary, #888)',
        bg2: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,.06))',
        accent: 'var(--dsw-alias-accent, #5b8def)',
        text: 'inherit',
      }
      return {
        wrap: { padding: '18px 22px', height: '100%', overflow: 'auto', boxSizing: 'border-box', color: C.text },
        head: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 16 },
        title: { fontSize: 19, fontWeight: 600, marginBottom: 4 },
        sub: { fontSize: 12.5, color: C.sub },
        btn: { padding: '4px 12px', fontSize: 12.5, borderRadius: 6, border: '1px solid ' + C.border, background: 'transparent', color: 'inherit', cursor: 'pointer' },
        stats: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 12, marginBottom: 14 },
        statCard: { border: '1px solid ' + C.border, borderRadius: 10, padding: '12px 14px', background: C.bg2 },
        statNum: { fontSize: 24, fontWeight: 600, lineHeight: 1.2 },
        statLabel: { fontSize: 12.5, marginTop: 2 },
        statHint: { fontSize: 11.5, color: C.sub, marginTop: 2 },
        pathBox: { border: '1px solid ' + C.border, borderRadius: 10, padding: '10px 14px', marginBottom: 14, fontSize: 12 },
        pathRow: { display: 'flex', gap: 10, alignItems: 'baseline', padding: '3px 0' },
        pathKey: { color: C.sub, minWidth: 68, fontSize: 12 },
        code: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11.5, wordBreak: 'break-all', opacity: .85 },
        tabs: { display: 'flex', gap: 6, marginBottom: 14, borderBottom: '1px solid ' + C.border, paddingBottom: 8 },
        tabOn: { padding: '5px 14px', fontSize: 13, borderRadius: 6, border: '1px solid ' + C.accent, background: C.accent, color: '#fff', cursor: 'pointer' },
        tabOff: { padding: '5px 14px', fontSize: 13, borderRadius: 6, border: '1px solid ' + C.border, background: 'transparent', color: 'inherit', cursor: 'pointer' },
        tabCount: { opacity: .75, fontSize: 11.5 },
        group: { border: '1px solid ' + C.border, borderRadius: 10, padding: '14px 16px', marginBottom: 12 },
        groupHead: { marginBottom: 10, display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' },
        groupTitle: { fontSize: 14.5, fontWeight: 600 },
        groupSub: { fontSize: 11.5, color: C.sub, wordBreak: 'break-all' },
        kindBlock: { marginBottom: 10 },
        kindHead: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 5 },
        kindIcon: { fontSize: 12.5 },
        kindLabel: { fontSize: 12.5, fontWeight: 500 },
        kindCount: { fontSize: 11, color: C.sub, background: C.bg2, borderRadius: 9, padding: '0 6px' },
        kindHint: { fontSize: 11, color: C.sub, marginLeft: 2 },
        chipWrap: { display: 'flex', flexWrap: 'wrap', gap: 5 },
        chip: { fontSize: 11.5, padding: '2px 8px', borderRadius: 5, border: '1px solid ' + C.border, background: C.bg2 },
        chipWithGear: { fontSize: 11.5, padding: '2px 8px', borderRadius: 5, border: '1px solid ' + C.accent, background: 'transparent' },
        gear: { opacity: .8, fontSize: 10.5 },
        settingsList: { display: 'flex', flexDirection: 'column', gap: 6 },
        settingRow: { display: 'flex', alignItems: 'baseline', gap: 10, border: '1px solid ' + C.border, borderRadius: 8, padding: '8px 12px', fontSize: 12.5 },
        settingTitle: { fontWeight: 500 },
        settingFrom: { fontSize: 11, color: C.sub, background: C.bg2, borderRadius: 4, padding: '1px 6px' },
        settingId: { fontSize: 11, color: C.sub, fontFamily: 'ui-monospace, Consolas, monospace', marginLeft: 'auto' },
        empty: { fontSize: 12.5, color: 'var(--dsw-alias-text-secondary, #9a9aa0)', padding: '18px 4px', lineHeight: 1.7 },
        emptyHint: { fontSize: 11.5, opacity: .8, marginTop: 4 },
        hint: { fontSize: 12.5, color: C.sub, padding: 20 },
        errBox: { fontSize: 12.5, color: '#c33', padding: '10px 12px', border: '1px solid #c335', borderRadius: 8, marginBottom: 10 },
        // ── 扩展设置弹层（2026-10-24）──
        chipClickable: { fontSize: 11.5, padding: '2px 8px', borderRadius: 5, border: '1px solid ' + C.accent, background: 'transparent', cursor: 'pointer' },
        // 2026-10-24 修「安卓上扩展自定义设置界面被截断、填不了」：
        //   原来是 minWidth:460 —— 手机视口只有 360~400px，盒子硬撑到 460 就横向溢出，
        //   右半边（输入框 / 保存按钮）直接被切掉。
        //   改成 minWidth:0 + width:100%（由 maxWidth 兜桌面宽度）+ 遮罩加 padding，
        //   maxHeight 用 calc(100vh - 24px) 对齐 padding，上下也不再各切一截。
        modalMask: { position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, width: '100vw', height: '100vh', background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12, boxSizing: 'border-box', zIndex: 2147483000 },
        modalBox: { background: 'var(--dsw-alias-bg-primary, #252528)', color: 'var(--dsw-alias-text-primary, #e8e8ea)', colorScheme: 'dark', borderRadius: 12, padding: '18px 20px', minWidth: 0, width: '100%', maxWidth: 640, maxHeight: 'calc(100vh - 24px)', overflow: 'auto', boxSizing: 'border-box', boxShadow: '0 16px 56px rgba(0,0,0,.5)', border: '1px solid ' + C.border },
        modalHead: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 14, gap: 12 },
        modalTitle: { fontSize: 15.5, fontWeight: 600, color: 'var(--dsw-alias-text-primary, #e8e8ea)' },
        modalSub: { fontSize: 11.5, color: C.sub, marginTop: 3, fontFamily: 'ui-monospace, Consolas, monospace', wordBreak: 'break-all' },
        modalFoot: { display: 'flex', alignItems: 'center', gap: 12, marginTop: 18, paddingTop: 14, borderTop: '1px solid ' + C.border },
        field: { marginBottom: 14 },
        fieldLabel: { fontSize: 12.5, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 },
        fieldHint: { fontSize: 11, color: C.sub, marginTop: 4 },
        fieldInput: { width: '100%', boxSizing: 'border-box', padding: '7px 10px', fontSize: 12.5, borderRadius: 6, border: '1px solid ' + C.border, background: 'var(--dsw-alias-bg-primary, #252528)', color: 'var(--dsw-alias-text-primary, #e8e8ea)', fontFamily: 'inherit', colorScheme: 'dark' },
        secretTag: { fontSize: 10, color: C.sub, background: C.bg2, borderRadius: 4, padding: '1px 5px', fontWeight: 400 },
        btnPrimary: { padding: '7px 18px', fontSize: 13, borderRadius: 6, border: '1px solid ' + C.accent, background: C.accent, color: '#fff', cursor: 'pointer' },
        savedMsg: { fontSize: 12, color: '#4a4' },
        errMsg: { fontSize: 12, color: '#e55' },
        cfgPath: { fontSize: 11, color: C.sub, marginTop: 16, paddingTop: 12, borderTop: '1px solid ' + C.border, wordBreak: 'break-all' },
      }
    }

    function apply(ctx) {
      // 防御(与 dsh-undo-savepoint 的 safe() 同款): client 半边任一环节抛异常, 这条 entry 就会
      // 被判 FAILED, 而 dsh 0.1.7 的客户端启动审计是**致命**的 —— 整个 Web UI 只剩余下
      // "Failed to load plugins"。故这里逐段降级(打 warn 便于定位), 不连坐整页。
      var safe = function (label, fn) {
        try { return fn() } catch (e) {
          try { console.warn('[qqbot-settings] ' + label + ' degraded: ' + String((e && e.message) || e)) } catch (x) {}
        }
      }
      ensureCss()
      var slots = ctx.slots
      if (!slots) { console.warn('[qqbot-settings] slots unavailable'); return }
      safe('settings section', function () {
        slots.inject('settings.section', function () {
          return slots.register(
            { name: 'settings.section', id: 'qqbot', order: 32, label: 'QQ 机器人' },
            function (props) { return h(QqbotHome, { close: props && props.close }) })
        })
      })
      // 「QQ机器人扩展」会话页签（2026-10-24）：与「对话/轨迹/记忆/白板看板」并列
      safe('conversation view', function () {
        slots.inject('conversation.view', function () {
          return slots.register(
            { name: 'conversation.view', id: 'qqbot-ext', order: 81, label: 'QQ' },
            ExtPanel)
        })
      })
      safe('approval float', startApprovalFloat)
      // sessions 服务(宿主根服务): 权威读 web 当前会话(current)与 cwd(agent id === session id)
      var sessionsSvc = null
      try { sessionsSvc = (ctx && (ctx.sessions || (ctx.get && ctx.get('sessions')))) || null } catch (e) { sessionsSvc = null }
      if (!sessionsSvc) { try { sessionsSvc = ctx.get && ctx.get('sessions') } catch (e) {} }
      _extSessionsSvc = sessionsSvc   // 供 ExtPanel 读当前工作区 cwd
      safe('dock', function () { startQqDock(sessionsSvc) })
    }

    exports.inject = ['slots', 'sessions']
    exports.apply = apply
    return module.exports
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// web 会话列表自动重排（WEB_SESSION_REORDER，2026-10-05 主人定）
//
//   规则：QQ 消息入站 + AI 真的产出了
//         ⇒ 从列表头往下数 n 个仍"热的"（对话间隔 < 10min）会话，
//           把目标会话插到第 n+1 位；若第 1 个就冷掉（n=0）⇒ 直接插第 1 位。
//         · 置顶（📌「已置顶」）一律算"热"，位置也不动。
//
//   ★ 事件驱动，无轮询：服务端订阅宿主 session/event，命中 assistant/message
//      就推一条 SSE；这里用 EventSource 收，收到才干活。没开页面 ⇒ 服务端零开销。
//
//   ★ 两个数据源，各管一摊（2026-10-05 实测后定）：
//     · DOM   → 只用来读【谁是置顶的】
//         <div role="treeitem" data-row-key="session:<sid>"> …
//         <span aria-label="已置顶" title="已置顶">📌</span>
//     · localStorage["dsh.workspace.view.v5"].sessionOrderByAccount[accountKey]
//         → 完整的顺序数组（★ 不能只靠 DOM：侧边栏是分组+折叠的，
//           不在当前展开组里的会话 DOM 里根本没有 ⇒ 之前那版因此漏判、什么都没做）
//     · /workspace/sessions 端点 → 各会话最后活动时间（算"热不热"）
//
//   安全：宿主没起来 ⇒ SSE 连不上 ⇒ 天然不排序；读不到 DOM ⇒ 置顶当空集（仍能排）；
//         读不到 localStorage/结构异常 ⇒ 不改；写回前留备份 + readback 校验 + 失败回滚。
// ═══════════════════════════════════════════════════════════════════════════
(function () {
  // ★ 加载即打印：F12 里若看不到这行 ⇒ 浏览器拿到的还是旧版 client.js（缓存/未重启）
  try { console.log("[qqbot] 会话重排模块已加载 build=2026-10-05c"); } catch (e) {}
  var LS_KEY = "dsh.workspace.view.v5";
  var FLAT_KEY = "__flat_session_order__";
  var HOT_MS = 10 * 60 * 1000;
  var lastSid = "";
  var lastAt = 0;

  /** 只读【置顶集合】：DOM 里带 aria-label="已置顶" 的行的 sessionId（读不到返回空对象） */
  function readPinnedFromDom() {
    var pinned = {};
    try {
      var rows = document.querySelectorAll('[role="treeitem"][data-row-key]');
      for (var i = 0; i < rows.length; i++) {
        var key = rows[i].getAttribute("data-row-key") || "";
        var m = /^session:(.+)$/.exec(key);
        if (!m) continue;
        if (rows[i].querySelector('[aria-label="已置顶"], .YDXeBa_pinIndicator')) pinned[m[1]] = true;
      }
    } catch (e) { /* 读不到就当没有置顶 */ }
    return pinned;
  }

  /** ★ 组内"热"判定：置顶一律算热；其余要求 10 分钟内有活动 */
  function isHot(s, at, pinned) {
    if (pinned[s]) return true;
    var t = at[s];
    return typeof t === "number" && Date.now() - t < HOT_MS;
  }

  /** 按【显示顺序】收集可见会话行（treeitem 是平铺的：workspace 行 + 其下会话行）。
   *  只有真渲染出来的行才有 DOM ⇒ 折叠的分组这里看不到，天然不参与。 */
  function collectRows() {
    var out = [];
    var cur = "";
    try {
      var items = document.querySelectorAll('[role="treeitem"][data-row-key]');
      for (var i = 0; i < items.length; i++) {
        var k = items[i].getAttribute("data-row-key") || "";
        var mw = /^workspace:(.*)$/.exec(k);
        if (mw) { cur = mw[1]; continue; }
        var ms = /^session:(.*)$/.exec(k);
        if (ms) out.push({ ws: cur, sid: ms[1], el: items[i] });
      }
    } catch (e) { /* ignore */ }
    return out;
  }

  /** 造一个原生拖拽事件。宿主侧【只认原生 HTML5 拖拽】：
   *  dragstart(dataTransfer text/plain = sessionId) → dragover(上半="before") → drop → dragend */
  function fireDrag(type, el, y, sid) {
    if (!el) return;
    var dt = null;
    try { dt = new DataTransfer(); } catch (e) { dt = null; }
    var ev = null;
    try {
      ev = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: 0, clientY: y });
    } catch (e) {
      try { ev = document.createEvent("Event"); ev.initEvent(type, true, true); } catch (e2) { return; }
      try { Object.defineProperty(ev, "dataTransfer", { value: dt }); } catch (e2) {}
      try { Object.defineProperty(ev, "clientY", { value: y }); } catch (e2) {}
    }
    if (sid && dt) { try { dt.effectAllowed = "move"; dt.setData("text/plain", sid); } catch (e) {} }
    el.dispatchEvent(ev);
  }

  /** ★★ 真正的重排：驱动侧边栏自己的拖拽，让【内存 store】更新 —— 这才会立刻重渲染 + 自动持久化。
   *  ⚠️ 2026-10-05 关键认知：光写 localStorage 是【绝对没用的】。侧边栏顺序的唯一真源是内存
   *     store（zustand），持久化是单向的（初始化读一次 + store 变化时往下写，没有 storage
   *     事件监听）⇒ 我们 setItem 既不重渲染，又会在下一次任何 store action（折叠分组/换排序
   *     方式/置顶）后被整份覆盖回去。所以必须走用户的真实入口：原生拖拽。
   *  @returns true = 已处理完（动了 / 判定不该动）；false = 本次没法处理（调用方走兜底） */
  function reorderByDom(sid, at) {
    if (typeof document === "undefined") return false;
    var pinned = readPinnedFromDom();
    if (pinned[sid]) { console.log("[qqbot] 目标是置顶会话，位置不动: " + sid); return true; }
    var rows = collectRows();
    if (!rows.length) return false;
    var mine = null;
    for (var i = 0; i < rows.length; i++) if (rows[i].sid === sid) { mine = rows[i]; break; }
    if (!mine) { console.log("[qqbot] 目标不在可见列表里（分组被折叠?），跳过: " + sid); return true; }
    var group = [];
    for (var j = 0; j < rows.length; j++) if (rows[j].ws === mine.ws) group.push(rows[j]);

    // n = 从组头往下数的"热"会话；一碰到目标就停 ⇒ 目标已在热块内，绝不再把它往下挤
    var n = 0, k = 0;
    for (; k < group.length; k++) {
      if (group[k].sid === sid) { return true }
      if (isHot(group[k].sid, at, pinned)) { n++; continue; }
      break;
    }
    if (k >= group.length) { console.log("[qqbot] 组内全是热会话，不动: " + sid); return true; }
    var dest = group[k];
    if (dest.sid === sid) { console.log("[qqbot] 已在正确位置（冷块第一个），不动: " + sid); return true; }
    if (pinned[dest.sid]) { console.log("[qqbot] 落点是置顶会话，宿主不允许互落，不动: " + sid); return true; }

    var before = null;
    try { before = localStorage.getItem(LS_KEY); } catch (e) {}
    var rect = dest.el.getBoundingClientRect();
    var y = Math.round(rect.top + Math.min(4, Math.max(1, rect.height / 4)));   // 上半 ⇒ "before"
    console.log("[qqbot] 重排: " + sid + " → 插到 " + dest.sid + " 之前（n=" + n + "）");
    fireDrag("dragstart", mine.el, 0, sid);
    setTimeout(function () {
      fireDrag("dragover", dest.el, y, null);   // 让宿主登记落点
      setTimeout(function () {
        fireDrag("drop", dest.el, y, null);
        setTimeout(function () { fireDrag("dragend", mine.el, y, null); }, 40);
        setTimeout(function () {
          var after = null;
          try { after = localStorage.getItem(LS_KEY); } catch (e) {}
          console.log(after !== before ? "[qqbot] ✅ store 顺序已更新（持久层已同步）" : "[qqbot] ❌ store 顺序未变（拖拽未被宿主接受）");
        }, 600);
      }, 40);
    }, 80);
    return true;
  }

  /** 读 DOM：sid 所属的 workspace id（treeitem 是平铺的，顺序遍历即可）。
   *  组折叠/未渲染 ⇒ null（此时不初始化该组，退回旧行为，绝不乱猜）。 */
  function workspaceOfSession(sid) {
    try {
      var rows = document.querySelectorAll('[role="treeitem"][data-row-key]');
      var cur = null;
      for (var i = 0; i < rows.length; i++) {
        var k = rows[i].getAttribute("data-row-key") || "";
        var mw = /^workspace:(.+)$/.exec(k);
        if (mw) { cur = mw[1]; continue; }
        var ms = /^session:(.+)$/.exec(k);
        if (ms && ms[1] === sid) return cur;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function applyOrder(sid, at) {
    if (reorderByDom(sid, at)) return;        // ★ 首选：原生拖拽，改内存 store（会立刻重渲染）
    persistOnlyOrder(sid, at);                // 兜底：DOM 不可用时至少写持久层（刷新后才生效）
  }

  /** 兜底实现：只写 localStorage 持久层。⚠️ 不重渲染、且会被下一次 store action 覆盖，
   *  仅在 DOM 拖拽不可用（列表未渲染等）时使用。 */
  function persistOnlyOrder(sid, at) {
    if (typeof localStorage === "undefined") return;
    var pinned = readPinnedFromDom();          // 只有它是 DOM 来的
    var raw = localStorage.getItem(LS_KEY);
    if (!raw) return;
    var j = null;
    try { j = JSON.parse(raw); } catch (e) { return; }
    if (!j || typeof j !== "object" || !j.sessionOrderByAccount || typeof j.sessionOrderByAccount !== "object") return;

    var now = Date.now();
    var changed = false;
    var wsOfSid = workspaceOfSession(sid);
    // 全量按「最后活动时间」降序 —— 这正是 dsh 在 orderBy:"updated" 下的显示顺序，
    // 所以拿它当初始值不会改变任何东西的视觉位置。
    var allIds = Object.keys(at).sort(function (a, b) { return (at[b] || 0) - (at[a] || 0); });

    var acc = j.sessionOrderByAccount;
    // ★ 2026-10-05 修复：目标没出现在任何一组里 ⇒ 用户从没手动拖过排序
    //   （这时 sessionOrderByAccount 甚至可能是 {}，一个键都没有 ⇒ 旧版直接跳过、什么都不做）。
    //   先把「目标所属工作区」和「扁平」两个键立出来（空数组），交给下面的初始化分支。
    var sidInAny = Object.keys(acc).some(function (k) {
      return Array.isArray(acc[k]) && acc[k].indexOf(sid) >= 0;
    });
    if (!sidInAny) {
      if (wsOfSid !== null && !Array.isArray(acc[wsOfSid])) acc[wsOfSid] = [];
      if (!Array.isArray(acc[FLAT_KEY])) acc[FLAT_KEY] = [];
    }

    Object.keys(j.sessionOrderByAccount).forEach(function (key) {
      var order = j.sessionOrderByAccount[key];
      if (!Array.isArray(order)) return;

      if (order.indexOf(sid) < 0) {
        // 目标不在这组里。两种情况：
        //   ① 这组是【空的】且【确实归目标】（扁平键，或 DOM 里目标就在该工作区下）
        //      ⇒ 用户从没手动排过 ⇒ 先按时间降序建起来，再走正常插入
        //   ② 组里已经有别的会话 ⇒ 目标本来就不属于这组 ⇒ 跳过（绝不污染别的组）
        var belongs = (key === FLAT_KEY) || (wsOfSid !== null && key === wsOfSid);
        if (!belongs || order.length > 0 || !allIds.length) return;
        order = allIds.slice();
        j.sessionOrderByAccount[key] = order;
        changed = true;
      }

      // n = 从头数：置顶算热；其余按 10 分钟内活跃算；遇冷即停
      var n = 0;
      for (var i = 0; i < order.length; i++) {
        if (order[i] === sid) continue;
        if (pinned[order[i]]) { n++; continue; }
        var t = at[order[i]];
        if (typeof t === "number" && now - t < HOT_MS) { n++; continue; }
        break;
      }
      var next = order.filter(function (x) { return x !== sid; });
      next.splice(n, 0, sid);
      var same = next.length === order.length;
      if (same) { for (var k = 0; k < next.length; k++) { if (next[k] !== order[k]) { same = false; break; } } }
      if (!same) { j.sessionOrderByAccount[key] = next; changed = true; }
    });

    if (!changed) { return }
    j.orderBy = "manual";
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(j));
      if (!localStorage.getItem(LS_KEY)) throw new Error("readback-empty");
      console.log("[qqbot] web 会话列表已重排: " + sid);
    } catch (e) {
      try { localStorage.setItem(LS_KEY, raw); } catch (e2) { /* 回滚失败则放弃 */ }
      console.warn("[qqbot] 会话重排写盘失败，已回滚:", e && e.message);
    }
  }

  function onActive(sid) {
    var now = Date.now();
    if (sid === lastSid && now - lastAt < 5000) return;
    lastSid = sid; lastAt = now;
    fetch("/api/qqbot-settings/workspace/sessions", { credentials: "same-origin" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || d.ok !== true) { console.warn("[qqbot] /workspace/sessions 不可用:", d && d.error); return; }
        var at = {};
        (d.sessions || []).forEach(function (x) { if (x && x.sessionId) at[x.sessionId] = x.at; });

        applyOrder(sid, at);
      })
      .catch(function (e) { console.warn("[qqbot] 拉时间表失败:", e && e.message); });
  }

  function connect() {
    if (typeof EventSource === "undefined") return;
    var es;
    try { es = new EventSource("/api/qqbot-settings/workspace/watch"); } catch (e) { console.warn("[qqbot] EventSource 构造失败:", e); return; }
    es.onopen = function () { console.log("[qqbot] workspace/watch 已连接（SSE）"); };
    es.onmessage = function (ev) {
      try {
        var d = JSON.parse(ev.data);
        if (d && d.sessionId) onActive(String(d.sessionId));
      } catch (e) { /* 忽略非 JSON 帧 */ }
    };
    es.onerror = function () {
      console.warn("[qqbot] workspace/watch 断开，5 秒后重连");
      try { es.close(); } catch (e) {}
      setTimeout(connect, 5000);
    };
  }
  // ★ 手动测试钩子（F12 里可直接调，不用等 QQ 消息）：
  //     window.__qqbotReorderTest()            → 自己挑一个"最近有活动的非置顶会话"来排
  //     window.__qqbotReorderTest("<sessionId>") → 指定会话
  //     window.__qqbotReorderDebug()            → 看当前读到的顺序/置顶集合/时间表
  try {
    window.__qqbotReorderTest = function (sid) {
      try {
        var target = sid ? String(sid) : "";
        if (!target) {
          var raw = localStorage.getItem(LS_KEY);
          var j = raw ? JSON.parse(raw) : null;
          var acc = j && j.sessionOrderByAccount ? j.sessionOrderByAccount : {};
          var keys = Object.keys(acc);
          var list = keys.length ? acc[keys[0]] : [];
          target = list.length ? String(list[Math.min(2, list.length - 1)]) : "";
        }
        if (!target) return "没有可用的 sessionId";
        console.log("[qqbot] 手动测试 目标=" + target);
        onActive(target);
        return "已触发 " + target + "（看后面的 [qqbot] 日志）";
      } catch (e) { return "异常: " + (e && e.message); }
    };
    window.__qqbotReorderDebug = function () {
      try {
        var pinned = readPinnedFromDom();
        var raw = localStorage.getItem(LS_KEY);
        var j = raw ? JSON.parse(raw) : null;
        var acc = j && j.sessionOrderByAccount ? j.sessionOrderByAccount : {};
        return {
          orderBy: j && j.orderBy,
          accounts: Object.keys(acc),
          firstOrder: (Object.values(acc)[0] || []).slice(0, 10),
          pinned: Object.keys(pinned),
          domRows: document.querySelectorAll('[role="treeitem"][data-row-key]').length,
        };
      } catch (e) { return "异常: " + (e && e.message); }
    };
    console.log("[qqbot] 调试钩子已就绪: __qqbotReorderTest / __qqbotReorderDebug");
  } catch (e) { /* 挂不上就算了 */ }

  connect();
})();
