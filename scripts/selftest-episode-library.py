"""Offline fixtures. No model, browser, network or media processing."""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
from unittest.mock import patch

import episode2 as ep
import episode_library as lib


class LibraryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.work = self.root/'out/episodes/test'
        self.work.mkdir(parents=True)
        self.story = dict(slug='test', title='第一版', shots=[dict(id='01', lines=['第一句'], prompt='test')])
        self.src = self.root/'config/episodes/test.json'
        self.src.parent.mkdir(parents=True)
        self.save(self.src, dict(self.story, title='第二版'))
        self.save(self.work/'story.json', self.story)
        (self.work/'final.mp4').write_bytes(b'old master')
        (self.work/'prompts').mkdir()
        (self.work/'prompts/shot-01.txt').write_text('approved')

    def save(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), 'utf8')

    def run_ep(self, *args):
        with patch.object(ep, 'ROOT', str(self.root)), patch.object(ep, 'load_recipe', return_value={'name':'test','suffix':'ok'}), \
                patch.object(ep, 'load_mix', return_value={}), patch.object(ep, 'run_lint', return_value={'ok':False}), \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            return ep.main(['--story',str(self.src), *args])

    def snapshot(self):
        return {p.relative_to(self.root): p.read_bytes() for p in self.root.rglob('*') if p.is_file()}

    def test_preview_readonly(self):
        before = self.snapshot()
        self.assertEqual(self.run_ep('--dry-run'), 0)
        self.assertEqual(self.snapshot(), before)

    def test_bad_script_keeps_old_pair(self):
        before = self.snapshot()
        self.assertEqual(self.run_ep('--only','lint'), 3)
        self.assertEqual(self.snapshot(), before)

    def receipt(self, platform='bili', **changes):
        h = lib.media.file_hash(self.work/'final.mp4')
        data = dict(masterHash=h.upper(), platform=platform, platformId='BV1234567890',
                    phase='public', publicVerified=True, accountId='DO_NOT_COPY', copy={'title':'片名'})
        data.update(changes)
        self.save(lib.tasks(self.root)/(platform+'.json'), data)
        (self.work/'subs.ass').write_text('Dialogue: 0,1,2,CN,,0,0,0,,第一句','utf8')
        return h

    def test_public_and_reviewing_are_independent(self):
        h = self.receipt()
        self.receipt('douyin', phase='reviewing',platformId='1234567890123456789', publicVerified=False)
        duplicate = self.root/'out/抖音补投素材/a/成片.mp4'
        duplicate.parent.mkdir(parents=True)
        duplicate.write_bytes(b'old master')
        before = self.snapshot()
        self.assertEqual(self.run_ep('--only','final'),3)
        lib.scan(self.root)
        self.assertEqual(before,self.snapshot())
        for _ in range(2):
            rows,w = lib.scan(self.root, True)
            self.assertFalse(w)
            self.assertEqual(len(rows),2)
            row = next(x for x in rows if x['id']==h)
            self.assertEqual(row['group'],lib.PUBLISHED)
            self.assertEqual(len(row['sources']),2)
            self.assertEqual([r['public'] for r in row['receipts']],[True,False])
        archive=Path(row['archive'])
        self.assertEqual(lib.read(archive/'story.json'),self.story)
        self.assertNotIn('DO_NOT_COPY',(archive/'最近台账.json').read_text('utf8'))
        with self.assertRaises(ValueError):
            lib.mark(self.root,rows,h,'reject','保留')
        lib.mark(self.root,rows,h,'edit','重写')
        (self.work/'final.mp4').write_bytes(b'other master')
        rows,w=lib.scan(self.root,True)
        self.assertEqual((archive/'final.mp4').read_bytes(),b'old master')
        self.assertTrue(any(r.get('also')==lib.EDIT for r in rows))
        self.assertTrue(any(r['group']==lib.UNPOSTED and not r['mark'] for r in rows))
        (archive/'story.json').write_text('corrupt')
        self.assertTrue(lib.scan(self.root,True)[1])
        self.assertEqual((archive/'story.json').read_text(),'corrupt')

    def test_no_false_public(self):
        for changes in [dict(publicVerified=False),dict(phase='unknown',submitIntent={'attempt':1}),
                        dict(platformId=''),dict(phase='reviewing'),dict(publicVerified='true')]:
            h=self.receipt(**changes)
            rows,_=lib.scan(self.root,True)
            self.assertEqual(next(r['group'] for r in rows if r['id']==h),lib.CHECK)
            self.assertFalse((lib.shelf(self.root)/lib.PUBLISHED).exists())

    def test_wrong_subtitles_and_binding(self):
        self.receipt()
        (self.work/'subs.ass').write_text('wrong')
        self.assertTrue(lib.scan(self.root,True)[1])
        self.receipt()
        self.save(self.work/'report.json',{'binding':dict(master='old',story='old')})
        self.assertTrue(lib.scan(self.root,True)[1])
        self.assertFalse((lib.shelf(self.root)/lib.PUBLISHED).exists())

    def test_mark_restore_and_escape(self):
        lib.tasks(self.root).mkdir(parents=True)
        rows,_=lib.scan(self.root)
        h=next(r['id'] for r in rows if r['group']==lib.UNPOSTED)
        for tag,expected in [('edit',lib.EDIT),('reject',lib.REJECT),('clear',lib.UNPOSTED)]:
            lib.mark(self.root,rows,h[:12],tag,'<img src=x>')
            rows,_=lib.scan(self.root,True)
            self.assertEqual(next(r['group'] for r in rows if r['id']==h),expected)
            self.assertNotIn('<img src=x>',(lib.shelf(self.root)/'索引.html').read_text('utf8'))
            self.assertEqual((self.work/'final.mp4').read_bytes(),b'old master')

    def test_partial_or_failure_does_not_replace_last_good_report(self):
        report=self.work/'report.json'
        self.save(report,{'ok':True})
        with patch.object(ep,'step_clips',return_value=[]),patch.object(ep,'step_tts',return_value=[]):
            self.assertEqual(self.run_ep('--only','clips'),0)
        with patch.object(ep,'step_tts',side_effect=RuntimeError('fixture')):
            self.assertEqual(self.run_ep('--only','clips'),4)
        self.assertTrue((self.work/'partial-report.json').exists())
        self.assertTrue((self.work/'failed-report.json').exists())
        self.assertEqual(lib.read(report),{'ok':True})
        self.assertEqual(lib.read(self.work/'story.json'),self.story)


if __name__ == '__main__':
    unittest.main()
