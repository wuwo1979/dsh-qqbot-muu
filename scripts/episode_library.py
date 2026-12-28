"""Local episode library. No network, publishing, deletion or media rendering."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
from html import escape
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
from urllib.parse import quote

import episode_media as media

ROOT = Path(__file__).resolve().parents[1]
PUBLISHED, CHECK, UNPOSTED, WRITING, SAMPLES, EDIT, REJECT = (
    '已发布', '审核或待核', '本地成片', '待制作', '复核样片', '待修改', '废片留存')
NEW, OLD = '新选题', '旧题改稿'
GROUPS = [PUBLISHED, CHECK, UNPOSTED, NEW, WRITING, OLD, SAMPLES, EDIT, REJECT]
PLATFORMS = {'bili': 'B站', 'douyin': '抖音'}
TAGS = {'edit': EDIT, 'reject': REJECT, 'clear': ''}
HASH = re.compile('[a-f0-9]{64}')


def read(p):
    data = json.loads(p.read_text('utf-8-sig'))
    if not isinstance(data, dict):
        raise ValueError(f'{p.name} 不是对象')
    return data


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2) + '\n'
    if path.is_file() and path.stat().st_size == len(text.encode('utf8')) and path.read_bytes() == text.encode('utf8'):
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp_path = Path(tmp.name)
    try:
        tmp_path.write_bytes(text.encode('utf8'))
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def shelf(root):
    return root/'out/短片库'


def tasks(root):
    center = os.environ.get('QQBOT_PUBLISH_ROOT')
    if center and root.resolve() == ROOT:
        return Path(center).resolve()/'tasks'
    return root/'dshqqbot/data/publish-center/tasks'


def receipts(root):
    """Only read the fields needed for local matching and publication copy."""
    records = defaultdict(list)
    warnings = []
    directory = tasks(root)
    if not directory.is_dir():
        warnings.append('未找到发布中心任务目录。无匹配不代表未投稿。')
    for p in sorted(directory.glob('*.json')):
        try:
            t = read(p)
            h = str(t.get('masterHash', '')).lower()
            platform = t.get('platform')
            if not HASH.fullmatch(h) or platform not in PLATFORMS:
                raise ValueError('任务缺少母版指纹或平台')
            pid = str(t.get('platformId') or '').strip()
            if not re.fullmatch(r'BV[0-9A-Za-z]{10}' if platform == 'bili' else r'[1-9]\d{9,24}', pid):
                pid = ''
            phase = str(t.get('phase', 'unknown'))
            public = bool(pid and phase == 'public' and t.get('publicVerified') is True)
            state = '已公开' if public else {
                'reviewing':'审核中', 'submitted':'已提交', 'rejected':'已驳回',
                'prepared':'草稿', 'uploaded':'已上传', 'authorized':'已授权',
                'awaiting_operator_confirmation':'待确认', 'submitting':'提交待核',
                'failed':'失败待核', 'cancelled':'已取消'
            }.get(phase, '待核对')
            cp = t.get('copy') or {}
            if not isinstance(cp, dict):
                cp = {}
            records[h].append(dict(platform=platform, platformId=pid, state=state, public=public,
                phase=phase, hasIntent=bool(t.get('submitIntent')), legacy=bool(t.get('legacy')),
                updatedAt=t.get('updatedAt'), copy={k:cp.get(k) for k in ('title','desc','tags')}))
        except (ValueError, OSError, TypeError):
            warnings.append(p.name + ' 任务无法核对，请检查台账')
    return records, warnings


def protected(root, master):
    h = media.file_hash(master)
    records, warnings = receipts(root)
    archived = any((shelf(root)/PUBLISHED).glob('*--'+h))
    return h in records or archived or bool(warnings and (tasks(root).exists() or os.environ.get('QQBOT_PUBLISH_ROOT')))


def lines_of(story):
    return [line for shot in story.get('shots', []) for line in
            (shot.get('lines') or [shot.get('line')]) if line]


def paired(folder, digest, story):
    """Never guess the script by title or by an adjacent source config."""
    if not lines_of(story):
        return '缺分镜'
    if (folder/'report.json').is_file():
        binding = read(folder/'report.json').get('binding')
        if binding:
            return '成片与稿件指纹一致' if binding == dict(master=digest, story=media.signature(story)) else '指纹冲突'
    sub = folder/'subs.ass'
    if sub.is_file():
        lines = [line.split(',', 9)[-1] for line in sub.read_text('utf-8-sig').splitlines()
                 if line.startswith('Dialogue:')]
        if lines == lines_of(story):
            return '历史稿与同目录字幕一致'
        return '字幕与稿件不同'
    return '缺少绑定依据'


def freeze(row, library):
    """Only promote a complete verified copy. Never modify a previously frozen master."""
    h, source = row['id'], Path(row['video'])
    name = re.sub(r'[^\w.-]', '_', source.parent.name)[:46]
    dest = library/PUBLISHED/(name+'--'+h)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix='.staging-') as tmp:
        stage = Path(tmp)/'copy'
        stage.mkdir()
        shutil.copyfile(source, stage/'final.mp4')
        if media.file_hash(stage/'final.mp4') != h:
            raise ValueError('拷贝过程中母版发生变化')
        story_path = source.parent/'story.json'
        if story_path.is_file() and row['pair'] in ('成片与稿件指纹一致','历史稿与同目录字幕一致'):
            shutil.copyfile(story_path, stage/'story.json')
            story = read(stage/'story.json')
            if media.signature(story) != row['storyHash'] or paired(source.parent, h, story) != row['pair']:
                raise ValueError('归档时稿件绑定发生变化')
            save(stage/'旁白.txt', '\n\n'.join(''.join(shot.get('lines') or [shot.get('line','')])
                                           for shot in story['shots']))
        for name in ('subs.ass', '文案.md'):
            src = source.parent/name
            if src.is_file():
                shutil.copyfile(src, stage/name)
        if (stage/'story.json').exists() and row['pair'] == '历史稿与同目录字幕一致':
            if paired(stage, h, story) != row['pair']:
                raise ValueError('归档时字幕变更')
        save(stage/'首次公开记录.json', row['receipts'])
        hashes = {p.name:media.file_hash(p) for p in stage.iterdir()}
        save(stage/'归档.json', dict(master=h, title=row['title'], pair=row['pair'], files=hashes,
                               capturedAt=datetime.now().isoformat(timespec='seconds')))
        stage.rename(dest)
    return dest


def scan(root, apply=False):
    library = shelf(root)
    records, warnings = receipts(root)
    items, seen = {}, set()
    # Verify already archived material independently of its production path.
    for dest in sorted((library/PUBLISHED).glob('*--*')):
        h = dest.name.rsplit('--', 1)[-1]
        if not HASH.fullmatch(h):
            continue
        try:
            info = read(dest/'归档.json')
            checks = info['files']
            if (info['master'] != h or checks.get('final.mp4') != h or
                    any(Path(k).name != k or media.file_hash(dest/k) != v for k,v in checks.items())):
                raise ValueError('校验失败')
            items[h] = dict(id=h, title=info['title'], archive=str(dest), pair=info['pair'],
                            video=str(dest/'final.mp4'), sources=[], story=str(dest/'story.json') if (dest/'story.json').is_file() else '')
            if items[h]['story']:
                seen.add(media.signature(read(dest/'story.json')))
        except (ValueError, OSError, KeyError, TypeError, AttributeError):
            warnings.append('归档损坏，保留现场，勿覆盖 '+dest.name)
            items[h] = dict(id=h, title=dest.name, sources=[], damaged=True, pair='归档异常')
    for sub, pattern in [('episodes','*/final.mp4'), ('合成复核','*/final.mp4'),
                         ('抖音补投素材','*/成片.mp4'), ('whale-intro','whale-intro.mp4')]:
        for file in sorted((root/'out'/sub).glob(pattern)):
            folder = file.parent
            try:
                if not file.is_file() or not file.stat().st_size:
                    raise ValueError('母版为空')
                h = media.file_hash(file)
                sp = folder/'story.json'
                story = read(sp) if sp.is_file() else {}
                if h not in items:
                    pair = paired(folder,h,story)
                    if pair in ('指纹冲突','字幕与稿件不同'):
                        warnings.append(folder.name+' '+pair)
                    elif story:
                        seen.add(media.signature(story))
                    items[h] = dict(id=h, title=story.get('title') or folder.name, video=str(file),
                        story=str(sp) if story else '', storyHash=media.signature(story),
                        pair=pair, sample=sub == '合成复核', sources=[])
                items[h]['sources'].append(str(file))
            except (OSError, ValueError, TypeError, AttributeError) as e:
                warnings.append(folder.name+' 读取失败 '+type(e).__name__)
    for h, recs in records.items():
        if h not in items:
            items[h] = dict(id=h, title=recs[0]['copy'].get('title') or h[:12], sources=[], pair='缺母版')
            warnings.append(h[:12]+' 有投稿记录但找不到相同指纹的母版')
    # A different text revision is its own item even when its slug is unchanged.
    scripts = sorted((root/'config/episodes').rglob('*.json'))
    scripts += sorted((root/'out/episodes').glob('*/story.json'))
    scripts += sorted((root/'out/episodes').glob('*/working-story.json'))
    for sp in scripts:
        try:
            story = read(sp)
            sig = media.signature(story)
            if sig in seen or not story.get('shots'):
                continue
            seen.add(sig)
            kind = NEW if sp.parent.name == 'new-stories' else OLD if sp.stem.endswith('-rewrite') else WRITING
            items[sig] = dict(id=sig, title=story.get('title') or sp.stem, story=str(sp),
                              draft=kind, sources=[], pair='文稿')
        except (ValueError, OSError):
            warnings.append(sp.name+' 读取失败')
    marks_path = library/'整理标记.json'
    marks = read(marks_path) if marks_path.exists() else {}
    for h,row in items.items():
        recs = row['receipts'] = records.get(h, [])
        public = any(r['public'] for r in recs)
        group = (PUBLISHED if public else CHECK if recs or row.get('archive') or row.get('damaged')
                 else row['draft'] if row.get('draft') else SAMPLES if row.get('sample') else UNPOSTED)
        if row['pair'] in ('指纹冲突','字幕与稿件不同') or row.get('damaged') or row['pair']=='缺母版':
            group = CHECK
        if public and not row.get('archive') and row['pair'] not in ('成片与稿件指纹一致','历史稿与同目录字幕一致'):
            warnings.append(h[:12]+' 已有公开记录，稿件需人工核对')
        if public and apply and group == PUBLISHED and not row.get('archive'):
            try:
                dest = freeze(row, library)
                row.update(archive=str(dest),video=str(dest/'final.mp4'),
                           story=str(dest/'story.json') if (dest/'story.json').is_file() else '')
            except (OSError,ValueError,KeyError,TypeError) as e:
                warnings.append(h[:12]+' 归档失败 '+type(e).__name__)
                group = CHECK
        if row.get('archive') and apply and recs:
            save(Path(row['archive'])/'最近台账.json', recs)
        mark = marks.get(h, {})
        row.update(group=group, mark=TAGS.get(mark.get('tag'),''), note=mark.get('note',''))
        if row['mark'] and group not in (PUBLISHED, CHECK):
            row['group'] = row['mark']
        if row['mark'] == EDIT and group in (PUBLISHED, CHECK):
            row['also'] = EDIT
    rows = sorted(items.values(),key=lambda r:(GROUPS.index(r['group']),str(r['title']),r['id']))
    if apply:
        save(library/'目录.json',dict(updated=datetime.now().isoformat(timespec='seconds'), rows=rows, warnings=warnings))
        save(library/'索引.html',page(rows, warnings, library))
    return rows, warnings

def page(rows, warnings, library):
    def link(path, label):
        return '<a href="'+quote(os.path.relpath(path, library).replace(os.sep, '/'))+'">'+label+'</a>'
    counts = Counter(r['group'] for r in rows)
    counts.update(r['also'] for r in rows if r.get('also'))
    parts = ['''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>小蓝 · 短片库</title>
<style>
*{box-sizing:border-box}body{margin:32px auto;padding:0 4%;max-width:1260px;background:#f5f7fb;color:#162d46;font:15px/1.6 "Microsoft YaHei",sans-serif}
header{background:#10364d;color:white;border-radius:18px;padding:22px 28px}h1{margin:0;font-size:28px}p{margin:.5em 0}
nav{display:flex;flex-wrap:wrap;gap:8px;margin:18px 0}button,input{border:1px solid #bfd1dd;border-radius:9px;padding:9px 14px;background:white;color:inherit;cursor:pointer}
button.active{background:#126c72;color:white}input{width:100%;cursor:text;font-size:16px}
article{background:white;padding:17px 22px;border-radius:12px;margin:12px 0;border:1px solid #dfe6ee}
small{color:#597187}strong{color:#116867}h3{margin:3px 0}a{display:inline-block;margin-right:16px;color:#075997;text-decoration:underline;text-underline-offset:4px}
aside{color:#913e21}code{font-size:13px}footer{margin:30px 0}
</style><header><h1>小蓝 · 短片库</h1><p>本地快照　'''+datetime.now().strftime('%Y-%m-%d %H:%M')+
        '''　按文件内容去重。至少一个平台有公开证据才归入已发布，其他平台单列。</p></header>
<p>未匹配台账不能证明从未投稿。这里不触发上传。标记和刷新请双击项目根目录的「管理短片.cmd」。</p>''']
    parts += ['<aside>'+escape(w)+'</aside>' for w in warnings]
    parts.append('<nav><button data-group="" class="active">全部 '+str(len(rows))+'</button>')
    for g in GROUPS:
        parts.append(f'<button data-group="{g}">{g} {counts[g]}</button>')
    parts.append('</nav><input id="q" type="search" placeholder="搜索标题、平台状态、修改原因或编号">')
    for i,r in enumerate(rows,1):
        flags = '　'.join(PLATFORMS[x['platform']]+' · '+x['state']+('（历史关联）' if x['legacy'] else '')
                        for x in r['receipts'])
        if not flags:
            flags = '未匹配当前台账' if not r.get('draft') else '独立文稿'
        parts.append(f'<article data-group="{r["group"]}" data-also="{r.get("also","")}"><small>{i:02}　{r["group"]}　<code>{r["id"][:12]}</code></small>')
        parts.append('<h3>'+escape(str(r['title']))+'</h3><strong>'+flags+'</strong>')
        detail = r['pair'] + ('　'+str(len(r['sources']))+' 处同内容素材' if len(r['sources'])>1 else '')
        parts.append('<p><small>'+escape(detail)+'</small></p>')
        if r['mark']:
            parts.append('<aside>'+escape(r['mark']+' · '+r['note'])+'</aside>')
        if r.get('video'):
            parts.append(link(r['video'], '播放成片'))
        if r.get('story'):
            parts.append(link(r['story'], '分镜稿'))
        if r.get('archive'):
            folder = Path(r['archive'])
            for path,label in [('旁白.txt','读旁白'),('最近台账.json','平台文案与状态'),('归档.json','校验清单')]:
                if (folder/path).is_file():
                    parts.append(link(folder/path,label))
        for j,path in enumerate(r['sources'],1):
            if path != r.get('video'):
                parts.append(link(path,'素材 '+str(j)))
        parts.append('</article>')
    parts.append('''<footer>废片只做标记。要再修改已发作品，请另起 slug，勿覆盖母版。</footer>
<script>
const q=document.querySelector('#q'), tabs=document.querySelectorAll('button');
let group='';
function filter(){for(const a of document.querySelectorAll('article'))
a.hidden=!!((group&&a.dataset.group!==group&&a.dataset.also!==group)||!a.textContent.toLowerCase().includes(q.value.trim().toLowerCase()))}
for(const b of tabs)b.onclick=()=>{group=b.dataset.group;for(const c of tabs)c.classList.toggle('active',c===b);filter()};
q.oninput=filter;
</script></html>''')
    return '\n'.join(parts)


def mark(root, rows, prefix, tag, note):
    targets = [r for r in rows if r['id'].startswith(prefix.lower())]
    if len(prefix)<8 or len(targets)!=1:
        raise ValueError('请输入唯一编号，至少 8 位')
    r = targets[0]
    if tag == 'reject' and (r['receipts'] or r.get('archive') or r.get('damaged')):
        raise ValueError('有投稿或归档记录，不能标废片，可标待修改并另开版本')
    p = shelf(root)/'整理标记.json'
    marks = read(p) if p.exists() else {}
    if tag == 'clear':
        marks.pop(r['id'],None)
    else:
        if not note.strip():
            raise ValueError('请写明原因')
        marks[r['id']] = dict(tag=tag, note=note.strip(), time=datetime.now().isoformat(timespec='seconds'))
    save(p, marks)


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--apply',action='store_true',help='保留已公开副本并更新本地索引')
    ap.add_argument('--manage',action='store_true',help='交互整理')
    ap.add_argument('--mark',metavar='ID')
    ap.add_argument('--tag', choices=list(TAGS))
    ap.add_argument('--note', default='')
    args=ap.parse_args()
    if args.mark and not args.tag:
        ap.error('--mark 需要 --tag')
    if args.mark:
        mark(ROOT, scan(ROOT)[0], args.mark,args.tag,args.note)
    while True:
        rows, warnings = scan(ROOT, bool(args.apply or args.mark or args.manage))
        for i,r in enumerate(rows,1):
            print(f"{i:2d} {r['id'][:12]} {r['group']} {r['title']}", r['mark'],r['note'])
        print(' / '.join(f'{g} {sum(g in (x["group"],x.get("also")) for x in rows)}' for g in GROUPS))
        for w in warnings:
            print('注意',w)
        if not args.manage:
            return int(bool(warnings))
        print('索引',shelf(ROOT)/'索引.html')
        number=input('输入序号整理，按回车打开索引并退出，q 退出 > ').strip()
        if not number:
            if os.name=='nt':
                os.startfile(shelf(ROOT)/'索引.html')
            return 0
        if number.lower()=='q':
            return 0
        if not number.isdecimal() or not 1<=int(number)<=len(rows):
            continue
        r=rows[int(number)-1]
        tag={'1':'edit','2':'reject','3':'clear'}.get(input(f"{r['title']}　1 待修改　2 废片留存　3 解除标记　回车取消 > ").strip())
        if tag:
            try:
                mark(ROOT, rows, r['id'], tag, '' if tag=='clear' else input('原因 > '))
            except ValueError as exc:
                print(exc)


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (ValueError,OSError) as exc:
        raise SystemExit(str(exc))
