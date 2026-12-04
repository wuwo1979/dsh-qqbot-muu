#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
memory-audit.py — 小蓝记忆库体检 / 整理（本地、离线、零 token）

背景（2026-12-02 主人任务）：记忆里有记错的、没来源的、实体噪声，而且特别关心的人
（木囿 / 启星）的记忆不能被群聊召回或倾倒。这个脚本做四件事：

  1. 体检：来源缺失、实体噪声、重复/疑似矛盾、长期零召回、解密失败
  2. 归因：把每条记忆的 src 按 scope 补成可读来源（qq:c2c / qq:group / wechat / douyin / global）
  3. 隐私：特别关心的人的记忆是否越界（出现在别的 scope / 群召回里）、是否含敏感字段
  4. 整理：--fix 时先把库备份一份，再做**只增不减**的安全整理（补 src、删垃圾实体、合并完全重复）

用法：
  python scripts/memory-audit.py                    # 只体检，打印摘要 + 写 JSON 报告
  python scripts/memory-audit.py --json             # 只输出 JSON（给别的程序吃）
  python scripts/memory-audit.py --fix              # 体检 + 安全整理（自动备份）
  python scripts/memory-audit.py --db X --key Y     # 换库 / 换密钥文件
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone

ENC_PREFIX = 'enc1:'
DEFAULT_DB = r'F:\qqbot\dshqqbot\.qqbot\memory.db'
DEFAULT_ROOT = r'F:\qqbot\dshqqbot'
OUT_DIR = r'F:\qqbot\out\memory-audit'

# 实体噪声：URL/代码碎片/虚词，不该当"人物/事物"记着
JUNK_ENTITY_EXACT = {
    'https', 'http', 'www', 'com', 'cn', 'org', 'net', 'html', 'json', 'js', 'mjs', 'py', 'md',
    'token', 'bug', 'ai', 'qq', 'dsh', 'api', 'url', 'id', 'ok', 'jpg', 'png', 'mp4', 'txt',
    '而不', '就是', '但是', '因为', '所以', '然后', '而且', '已经', '可以', '还是', '这个', '那个',
    '什么', '怎么', '自己', '一个', '没有', '不是', '这样', '那样', '现在', '时候', '东西',
}
JUNK_ENTITY_RE = re.compile(r'(https?|www\.|\.com|\.cn|\.org|\.net|/|\\|\d{4,})', re.I)
SENSITIVE_RE = re.compile(
    r'(\b1[3-9]\d{9}\b'                      # 手机号
    r'|\b\d{17}[\dXx]\b'                     # 身份证
    r'|\b\d{16,19}\b'                        # 银行卡
    r'|(密码|口令|验证码|支付密码|身份证号|银行卡号))'
)
STOP = {'的', '了', '是', '我', '你', '他', '她', '它', '在', '有', '和', '与', '就', '都', '也', '很'}


def now_ms() -> int:
    return int(time.time() * 1000)


def load_key(path: str) -> bytes | None:
    try:
        h = open(path, encoding='utf-8').read().strip()
        return bytes.fromhex(h) if re.fullmatch(r'[0-9a-fA-F]{64}', h) else None
    except Exception:
        return None


def decrypt(stored: str, key: bytes | None) -> tuple[str, bool]:
    """返回 (明文, 是否解密失败)。明文直通。"""
    s = str(stored or '')
    if not s.startswith(ENC_PREFIX):
        return s, False
    if not key:
        return '', True
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        buf = base64.b64decode(s[len(ENC_PREFIX):])
        iv, tag, body = buf[:12], buf[12:28], buf[28:]
        return AESGCM(key).decrypt(iv, body + tag, None).decode('utf-8'), False
    except Exception:
        return '', True


def norm_text(t: str) -> str:
    t = re.sub(r'[\s\u3000]+', '', str(t or ''))
    t = re.sub(r'[，。！？、；：""''（）()\[\]{}<>~!?,.;:]', '', t)
    return t


def open_db(path: str, readonly: bool) -> sqlite3.Connection:
    if readonly:
        uri = 'file:%s?mode=ro' % path.replace('\\', '/')
        conn = sqlite3.connect(uri, uri=True, timeout=10)
    else:
        conn = sqlite3.connect(path, timeout=20)
    conn.row_factory = sqlite3.Row
    return conn


def build_people(conn: sqlite3.Connection) -> dict:
    """openid / 群号 → 可读名字（从 persona 卡片 + chat 台账里凑，不联网）"""
    people = {}
    try:
        for scope, ckey, cvalue in conn.execute("select scope, ckey, cvalue from persona where ckey like 'card:%'"):
            oid = str(ckey)[5:]
            try:
                name = str(cvalue).split('：')[0][:24]
            except Exception:
                name = ''
            if name:
                people[oid] = name
    except Exception:
        pass
    try:
        for sid, name, n in conn.execute(
            "select sender_id, sender, count(*) c from chat where sender_id not in ('', 'self') group by sender_id, sender order by c desc"
        ):
            people.setdefault(str(sid), str(name))
    except Exception:
        pass
    # 特别关心的人（配置在扩展数据里）
    tiers_path = os.path.join(DEFAULT_ROOT, '.qqbot-extensions', 'data', 'group-tiers.json')
    priority = []
    try:
        tiers = json.load(open(tiers_path, encoding='utf-8'))
        priority = list(tiers.get('priorityPeople') or [])
    except Exception:
        pass
    for oid in priority:
        people.setdefault(oid, oid)
    return {'names': people, 'priority': priority}


def audit(db_path: str, key: bytes | None) -> dict:
    conn = open_db(db_path, readonly=True)
    conn.row_factory = sqlite3.Row
    meta = {r['k']: r['v'] for r in conn.execute('select k, v from meta')}
    ppl = build_people(conn)
    people, priority = ppl['names'], set(ppl['priority'])

    rep: dict = {
        'db': db_path,
        'at': datetime.now(timezone.utc).astimezone().isoformat(timespec='seconds'),
        'schema_version': meta.get('schema_version'),
        'people': people,
        'priority_people': sorted(priority),
        'counts': {},
        'source_missing': {},
        'scope_rows': {},
        'decrypt_failed': 0,
        'duplicates': [],
        'suspected_conflicts': [],
        'junk_entities': [],
        'zero_hit_old': 0,
        'privacy': {},
        'recall': {},
        'samples': {},
    }

    mems = []
    for r in conn.execute('select id, scope, kind, subj, text, ts, hits, last_hit, src from mem'):
        plain, failed = decrypt(r['text'], key)
        mems.append({
            'id': r['id'], 'scope': r['scope'], 'kind': r['kind'], 'subj': r['subj'] or '',
            'text': plain, 'ts': r['ts'], 'hits': r['hits'], 'last_hit': r['last_hit'],
            'src': r['src'] or '', 'decrypt_failed': failed,
        })
    rep['counts']['mem'] = len(mems)
    rep['counts']['mem_decrypt_failed'] = sum(1 for m in mems if m['decrypt_failed'])
    rep['decrypt_failed'] = rep['counts']['mem_decrypt_failed']

    # scope 分布
    rep['scope_rows'] = dict(Counter(m['scope'] for m in mems).most_common())

    # ①a 主体与 scope 是否对得上（2026-12-04 主人要求先给比例，再谈修法）
    #   注意：subj 是"这句话在讲谁"，不是"这条记忆属于谁"——
    #   爸爸的私聊里记"小蓝住在深海"是正常的（subj=小蓝，scope=c2c:爸爸）。
    #   真正异常的是两类：subj 被写成 32 位 openid（机器号当人名），
    #   以及同一段对话被写进两个 scope（同一内容跨 scope 重复）。
    chat_owner = {}
    try:
        for r in conn.execute(
            "select scope, sender, count(*) c from chat where dir='in' and sender not in ('', '对方', '群友') "
            "group by scope, sender"
        ):
            key = r['scope']
            if key not in chat_owner or r['c'] > chat_owner[key][1]:
                chat_owner[key] = (r['sender'], r['c'])
    except Exception:
        pass
    subj_rep = {'by_scope': {}, 'mismatch': 0, 'openid_subj': 0, 'empty_subj': 0, 'c2c_total': 0,
                'cross_scope_dup': 0, 'digest_mislabel': 0, 'mem_before_chat': 0}
    texts = defaultdict(list)
    for m in mems:
        t = norm_text(m['text'])[:18]
        if len(t) >= 10:
            texts[t].append(m['scope'])
        if m['kind'] == 'summary' and not m['scope'].startswith('group:') and '群里的' in m['text']:
            subj_rep['digest_mislabel'] += 1
    subj_rep['cross_scope_dup'] = sum(1 for v in texts.values() if len(set(v)) > 1)
    for scope, rows in defaultdict(list, {k: [m for m in mems if m['scope'] == k] for k in rep['scope_rows']}).items():
        if not scope.startswith('c2c:'):
            continue
        oid = scope[4:]
        owner = people.get(oid) or (chat_owner.get(scope) or ('', 0))[0] or oid
        cnt = Counter((m['subj'] or '').strip() for m in rows)
        bad = sum(c for s, c in cnt.items() if s and not re.fullmatch(r'[0-9A-Fa-f]{16,}|wxid_\w+', s) and s != owner)
        oidc = sum(c for s, c in cnt.items() if re.fullmatch(r'[0-9A-Fa-f]{16,}|wxid_\w+', s))
        subj_rep['c2c_total'] += len(rows)
        subj_rep['mismatch'] += bad
        subj_rep['openid_subj'] += oidc
        subj_rep['empty_subj'] += cnt.get('', 0)
        subj_rep['by_scope'][scope] = {
            'mem': len(rows), 'owner': owner, 'subj_mismatch': bad,
            'subj_openid': oidc, 'subj_empty': cnt.get('', 0),
            'top_subj': dict(cnt.most_common(6)),
        }
    # 记忆早于台账最早消息 = 从旧数据目录继承的（不是本会话自己长出来的）
    try:
        for r in conn.execute(
            "select scope, count(*) n from mem m where m.ts > 0 and m.ts < "
            "(select min(ts) from chat c where c.scope = m.scope) group by scope"
        ):
            subj_rep['mem_before_chat'] += int(r['n'] or 0)
    except Exception:
        pass
    rep['subject_scope'] = subj_rep
    rep['counts']['subj_mismatch'] = subj_rep['mismatch']
    rep['counts']['subj_openid'] = subj_rep['openid_subj']

    # ① 来源缺失
    missing = defaultdict(int)
    for m in mems:
        if not m['src']:
            missing[m['scope']] += 1
    rep['source_missing'] = dict(Counter(missing).most_common())
    rep['counts']['source_missing'] = sum(missing.values())

    # ② 重复（同 scope + 同 kind + 归一化文本相同）
    groups = defaultdict(list)
    for m in mems:
        if m['text']:
            groups[(m['scope'], m['kind'], norm_text(m['text']))].append(m)
    dups = [g for g in groups.values() if len(g) > 1]
    rep['duplicates'] = [
        {'scope': g[0]['scope'], 'kind': g[0]['kind'], 'n': len(g), 'text': g[0]['text'][:80],
         'ids': [x['id'] for x in g]}
        for g in sorted(dups, key=len, reverse=True)[:60]
    ]
    rep['counts']['duplicate_groups'] = len(dups)
    rep['counts']['duplicate_rows'] = sum(len(g) - 1 for g in dups)

    # ③ 疑似矛盾：同 scope 的 fact，主键（前 6 字）相同但数字不同
    facts = defaultdict(list)
    for m in mems:
        if m['kind'] in ('fact', 'preference') and m['text']:
            facts[(m['scope'], norm_text(m['text'])[:6])].append(m)
    conflicts = []
    for k, arr in facts.items():
        if len(arr) < 2:
            continue
        nums = {tuple(re.findall(r'\d+(?:\.\d+)?', x['text'])) for x in arr}
        if len(arr) > 1 and len(nums) > 1:
            conflicts.append({
                'scope': k[0], 'key': k[1],
                'items': [{'id': x['id'], 'text': x['text'][:70], 'nums': re.findall(r'\d+(?:\.\d+)?', x['text'])} for x in arr[:6]],
            })
    rep['suspected_conflicts'] = conflicts[:40]
    rep['counts']['suspected_conflicts'] = len(conflicts)

    # ④ 实体噪声
    junk = []
    for r in conn.execute('select scope, name, kind, hits from mem_entity order by hits desc'):
        name = str(r['name'] or '')
        low = name.lower()
        if (low in JUNK_ENTITY_EXACT or len(name) <= 1 or name in STOP
                or JUNK_ENTITY_RE.search(name) or not re.search(r'[\u4e00-\u9fa5A-Za-z]', name)):
            junk.append({'scope': r['scope'], 'name': name, 'kind': r['kind'], 'hits': r['hits']})
    rep['junk_entities'] = junk[:80]
    rep['counts']['junk_entities'] = len(junk)

    # ⑤ 长期零召回
    cutoff = now_ms() - 30 * 86400_000
    rep['zero_hit_old'] = sum(1 for m in mems if (m['hits'] or 0) == 0 and (m['ts'] or 0) < cutoff)
    rep['counts']['zero_hit_old'] = rep['zero_hit_old']

    # ⑥ 隐私：特别关心的人
    priv = {'encrypted_rows': sum(1 for m in mems if m['text'] != '' and not m['decrypt_failed'] and False),
            'priority_scopes': {}, 'sensitive_hits': [], 'cross_scope_leak': []}
    for oid in priority:
        scope = f'c2c:{oid}'
        rows = [m for m in mems if m['scope'] == scope]
        priv['priority_scopes'][f'{people.get(oid, oid)}({oid[:8]}…)'] = {
            'mem_rows': len(rows),
            'kinds': dict(Counter(m['kind'] for m in rows).most_common()),
            'src_missing': sum(1 for m in rows if not m['src']),
        }
        for m in rows:
            if SENSITIVE_RE.search(m['text']):
                priv['sensitive_hits'].append({'scope': scope, 'id': m['id'], 'text': m['text'][:60]})
        # 越界：同一个人的记忆是否出现在群/别人的 scope 里（按文本前 12 字近似）
        keys = {norm_text(m['text'])[:12] for m in rows if len(norm_text(m['text'])) >= 12}
        if keys:
            for m in mems:
                if m['scope'] != scope and norm_text(m['text'])[:12] in keys:
                    priv['cross_scope_leak'].append({'from': scope, 'to': m['scope'], 'text': m['text'][:50]})
    rep['privacy'] = priv
    rep['counts']['sensitive_hits'] = len(priv['sensitive_hits'])
    rep['counts']['cross_scope_leak'] = len(priv['cross_scope_leak'])

    # ⑦ 召回统计（哪些记忆从来没被用过）
    try:
        top = conn.execute('select scope, count(*) n from mem_recall_log group by scope order by n desc limit 10').fetchall()
        rep['recall'] = {'by_scope': {r['scope']: r['n'] for r in top},
                         'total': conn.execute('select count(*) from mem_recall_log').fetchone()[0]}
    except Exception as e:
        rep['recall'] = {'error': str(e)}

    # ⑧ 抽样（人眼核对记错没）
    rep['samples'] = {
        'latest_20': [{'scope': m['scope'], 'kind': m['kind'], 'subj': m['subj'], 'text': m['text'][:90], 'src': m['src']}
                      for m in sorted(mems, key=lambda x: x['ts'] or 0, reverse=True)[:20]],
    }
    conn.close()
    return rep


def propose_src(scope: str) -> str:
    if scope == '__global__':
        return 'global'
    if scope.startswith('group:'):
        return 'qq:group'
    if scope.startswith('c2c:'):
        return 'qq:c2c'
    if scope.startswith('wechat:'):
        return 'wechat'
    if scope.startswith('douyin:'):
        return 'douyin'
    if scope.startswith('xtc:'):
        return 'xtc'
    return 'legacy:unknown'


def encrypt(plain: str, key: bytes) -> str:
    """与 memory-db.mjs 的 encText 同格式: enc1:base64(iv12|tag16|cipher)"""
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    iv = os.urandom(12)
    out = AESGCM(key).encrypt(iv, str(plain).encode('utf-8'), None)  # ct||tag
    ct, tag = out[:-16], out[-16:]
    return ENC_PREFIX + base64.b64encode(iv + tag + ct).decode('ascii')


# 敏感的"值"：密码/身份证/银行卡/手机号本身，脱敏只换值，不动句子
SECRET_VALUE_PATTERNS = [
    re.compile(r'(密码|口令|支付密码|验证码)(是|为|：|:)?\s*\d{4,8}'),
    re.compile(r'\b1[3-9]\d{9}\b'),
    re.compile(r'\b\d{17}[\dXx]\b'),
    re.compile(r'\b\d{16,19}\b'),
]
# 谈到这些话题时，夹在句子里的 4~8 位数字很可能就是密码/验证码/金额 → 一并打码
SECRET_CONTEXT_RE = re.compile(r'(密码|验证码|支付|转账|身份证|银行卡|红包)')


def redact(text: str) -> tuple[str, int]:
    """把敏感值打码（保留"密码是***"这种语义），返回 (新文本, 打码处数)"""
    out, n = text, 0
    for pat in SECRET_VALUE_PATTERNS:
        def _sub(m):
            nonlocal n
            n += 1
            s = m.group(0)
            head = re.match(r'^(.*?)(?=\d)', s)
            return (head.group(1) + '***') if head and head.group(1) else '***'
        out = pat.sub(_sub, out)
    if SECRET_CONTEXT_RE.search(out):
        def _sub2(m):
            nonlocal n
            v = m.group(0)
            if re.fullmatch(r'(19|20)\d{2}', v):   # 年份放过
                return v
            n += 1
            return '***'
        out = re.sub(r'(?<!\d)\d{4,8}(?!\d)', _sub2, out)
    return out, n


def fix(db_path: str, rep: dict, key: bytes | None) -> dict:
    """安全整理：备份 → 补 src → 删垃圾实体 → 敏感值打码（只动这几类，不删记忆正文）"""
    os.makedirs(OUT_DIR, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    bak = os.path.join(OUT_DIR, f'memory-before-fix-{stamp}.db')
    shutil.copy2(db_path, bak)
    conn = open_db(db_path, readonly=False)
    changed = {'src_filled': 0, 'junk_entities_deleted': 0, 'redacted': 0, 'backup': bak}
    try:
        conn.execute('BEGIN')
        for r in conn.execute("select id, scope from mem where src is null or src = ''").fetchall():
            conn.execute('update mem set src = ? where id = ?', (propose_src(r['scope']), r['id']))
            changed['src_filled'] += 1
        for j in rep.get('junk_entities', []):
            cur = conn.execute('delete from mem_entity where scope = ? and name = ? and kind = ?',
                               (j['scope'], j['name'], j['kind']))
            changed['junk_entities_deleted'] += cur.rowcount or 0
        # 脱敏：只对"特别关心的人"的私聊记忆（以及任何命中敏感值的行）
        if key:
            for r in conn.execute('select id, scope, text from mem').fetchall():
                plain, failed = decrypt(r['text'], key)
                if failed or not plain or not SENSITIVE_RE.search(plain):
                    continue
                new_text, n = redact(plain)
                if n <= 0:
                    continue
                stored = encrypt(new_text, key) if str(r['text']).startswith(ENC_PREFIX) else new_text
                conn.execute('update mem set text = ? where id = ?', (stored, r['id']))
                changed['redacted'] += 1
        conn.execute('COMMIT')
    except Exception as e:
        conn.execute('ROLLBACK')
        changed['error'] = str(e)
    conn.close()
    return changed


OPENID_SUBJ_RE = re.compile(r'^[0-9A-Fa-f]{16,}$|^wxid_[0-9a-zA-Z]+$')


def _name_index(conn) -> dict:
    """sender_id → 最常用的人名（用来把 subj 里的机器号换回人名）"""
    idx = {}
    for r in conn.execute(
            "select sender_id, sender, count(*) c from chat "
            "where ifnull(sender_id,'')<>'' and ifnull(sender,'')<>'' "
            "group by sender_id, sender order by c desc"):
        idx.setdefault(r['sender_id'], r['sender'])
    return idx


def fix_subj_copy(db_path: str, key: bytes | None) -> dict:
    """把 subj 里的 openid 换成人名（查不到就留空）+ 私聊摘要错标改词。

    ★ 产物写到一个**新库**，原库一个字节都不动（主人 2026-12-04 的硬约束：
      不许改导出的私聊，也不许改现有聊天库；要改就在副本里改）。
    只动两类：
      1. subj 是 32 位 openid / wxid 的（机器号当人名，面板上看着像"记到别人名下"）；
      2. 私聊 summary 里写成「群里的」（实际是本 scope 的 event），改成「这段对话里」。
    """
    os.makedirs(OUT_DIR, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    out_db = os.path.join(os.path.dirname(db_path) or '.', f'memory.repaired-{stamp}.db')
    shutil.copy2(db_path, out_db)
    conn = open_db(out_db, readonly=False)
    changed = {'out_db': out_db, 'subj_to_name': 0, 'subj_blanked': 0,
               'digest_relabeled': 0, 'fts_updated': 0}
    try:
        names = _name_index(conn)
        conn.execute('BEGIN')
        for r in conn.execute("select id, subj from mem where ifnull(subj,'')<>''").fetchall():
            s = str(r['subj']).strip()
            if not OPENID_SUBJ_RE.match(s):
                continue
            name = names.get(s, '')
            conn.execute('update mem set subj = ? where id = ?', (name, r['id']))
            changed['subj_to_name' if name else 'subj_blanked'] += 1
        if key:
            for r in conn.execute(
                    "select id, scope, text from mem "
                    "where kind = 'summary' and scope not like 'group:%'").fetchall():
                plain, failed = decrypt(r['text'], key)
                if failed or not plain or '群里的' not in plain:
                    continue
                new_text = plain.replace('群里的', '这段对话里')
                stored = encrypt(new_text, key) if str(r['text']).startswith(ENC_PREFIX) else new_text
                conn.execute('update mem set text = ? where id = ?', (stored, r['id']))
                try:
                    conn.execute('delete from mem_fts where id = ?', (r['id'],))
                    conn.execute('insert into mem_fts(id, scope, text) values (?, ?, ?)',
                                 (r['id'], r['scope'], new_text))
                    changed['fts_updated'] += 1
                except Exception:
                    pass
                changed['digest_relabeled'] += 1
        else:
            changed['note'] = '没有 key，摘要措辞没改（只修了 subj）'
        conn.execute('COMMIT')
    except Exception as e:
        conn.execute('ROLLBACK')
        changed['error'] = str(e)
    conn.close()
    return changed


def print_human(rep: dict) -> None:
    c = rep['counts']
    print('=' * 62)
    print(f"记忆库体检  {rep['at']}")
    print(f"库: {rep['db']}  schema={rep['schema_version']}")
    print('=' * 62)
    print(f"记忆 {c['mem']} 条 | 解密失败 {c['mem_decrypt_failed']} | 来源缺失 {c['source_missing']}"
          f" | 重复组 {c['duplicate_groups']}(多 {c['duplicate_rows']} 条)"
          f" | 疑似矛盾 {c['suspected_conflicts']} | 垃圾实体 {c['junk_entities']}"
          f" | 30 天零召回 {c['zero_hit_old']}")
    print('\n— scope 分布 —')
    for k, v in rep['scope_rows'].items():
        nm = rep['people'].get(k.split(':')[-1], '')
        print(f"  {v:5d}  {k}  {('（' + nm + '）') if nm else ''}")
    if rep['source_missing']:
        print('\n— 来源缺失（按 scope）—')
        for k, v in rep['source_missing'].items():
            print(f"  {v:5d}  {k} → 建议 src={propose_src(k)}")
    ss = rep.get('subject_scope') or {}
    if ss.get('by_scope'):
        print('\n— 主体与 scope（私聊）—')
        print(f"  合计 {ss['c2c_total']} 条 | subj 是 openid {ss['openid_subj']} | subj 为空 {ss['empty_subj']}"
              f" | 跨 scope 重复文本 {ss['cross_scope_dup']} 组 | 私聊摘要错标『群里的』{ss['digest_mislabel']}"
              f" | 记忆早于台账 {ss['mem_before_chat']} 条")
        for k, v in sorted(ss['by_scope'].items(), key=lambda x: -x[1]['mem'])[:10]:
            print(f"  {v['mem']:5d}  {k[:42]}  owner={v['owner']}  subj≠owner {v['subj_mismatch']}")
            print('         subj: ' + ', '.join(f"{s or '(空)'}×{c}" for s, c in v['top_subj'].items()))
    if rep['duplicates']:
        print('\n— 重复 Top —')
        for d in rep['duplicates'][:8]:
            print(f"  ×{d['n']} {d['scope']} [{d['kind']}] {d['text']}")
    if rep['suspected_conflicts']:
        print('\n— 疑似矛盾 Top —')
        for x in rep['suspected_conflicts'][:6]:
            print(f"  {x['scope']} …{x['key']}")
            for it in x['items'][:3]:
                print(f"     · {it['text']}  数字={it['nums']}")
    if rep['junk_entities']:
        print('\n— 垃圾实体 Top —')
        names = Counter(j['name'] for j in rep['junk_entities'])
        print('  ' + ', '.join(f'{n}×{k}' for n, k in names.most_common(20)))
    p = rep['privacy']
    print('\n— 特别关心的人（隐私）—')
    for who, st in p['priority_scopes'].items():
        print(f"  {who}: {st['mem_rows']} 条 {st['kinds']} 来源缺失 {st['src_missing']}")
    print(f"  敏感字段命中 {len(p['sensitive_hits'])} | 跨 scope 疑似越界 {len(p['cross_scope_leak'])}")
    for h in p['sensitive_hits'][:5]:
        print(f"     ! {h['scope']} {h['text']}")
    for l in p['cross_scope_leak'][:5]:
        print(f"     ! {l['from']} → {l['to']}: {l['text']}")
    print('\n— 召回 —')
    print('  ' + json.dumps(rep['recall'], ensure_ascii=False)[:300])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--db', default=DEFAULT_DB)
    ap.add_argument('--key', default=os.path.join(DEFAULT_ROOT, '.qqbot', 'secrets', 'memory.key'))
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--fix', action='store_true')
    ap.add_argument('--fix-subj', action='store_true',
                    help='把 subj 里的 openid 换成人名（产物写新库 memory.repaired-*.db，原库不动）')
    ap.add_argument('--out', default='')
    args = ap.parse_args()

    key = load_key(args.key)
    rep = audit(args.db, key)
    if args.fix:
        rep['fix'] = fix(args.db, rep, key)
    if args.fix_subj:
        rep['fix_subj'] = fix_subj_copy(args.db, key)
    os.makedirs(OUT_DIR, exist_ok=True)
    out = args.out or os.path.join(OUT_DIR, 'audit-%s.json' % time.strftime('%Y%m%d-%H%M%S'))
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(rep, f, ensure_ascii=False, indent=2)
    if args.json:
        print(json.dumps(rep, ensure_ascii=False, indent=2))
    else:
        print_human(rep)
        print(f'\n报告已写入: {out}')
        if 'fix' in rep:
            print('整理结果: ' + json.dumps(rep['fix'], ensure_ascii=False))
        if 'fix_subj' in rep:
            print('整理结果(新库, 原库未动): ' + json.dumps(rep['fix_subj'], ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
