"""Offline regression tests. No network, GPU or private chat data."""
import sys
from pathlib import Path
import tempfile
import shutil
import unittest
from unittest.mock import patch
import wave
from types import SimpleNamespace

import episode2 as ep
import episode_media as media


def wav(path,seconds=1):
    with wave.open(str(path),'wb') as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(16000)
        f.writeframes(bytes(32000*seconds))


class TestEpisode(unittest.TestCase):
    def test_pinned_reference(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(FileNotFoundError):
                media.narration_ref(d)
            ref=Path(d)/'ref-zh_female.wav'
            wav(ref)
            ref.with_suffix('.wav.sha256').write_text(media.file_hash(ref))
            self.assertEqual(media.narration_ref(d),(str(ref),''))
            ref.write_bytes(ref.read_bytes()+b'X')
            with self.assertRaises(ValueError):
                media.narration_ref(d)

    def test_ass_clock_and_literal_text(self):
        self.assertEqual(ep.ass_time(59.999),'0:01:00.00')
        with tempfile.TemporaryDirectory() as d:
            story=dict(width=1280,height=720,fps=30,shots=[dict(id='a',lines=['第一句','第二句']),dict(id='b',line=r'{\pos(0,0)}不要移动')])
            clips=[dict(id='a',frames=41,dur=1.36,lines=[.42,.45]),dict(id='b',frames=30,dur=1,lines=[.6])]
            path,total=ep.write_ass(story,d,clips)
            text=Path(path).read_text('utf8')
            self.assertIn('Dialogue: 0,0:00:00.00,',text)
            self.assertIn('Dialogue: 0,0:00:00.67,',text)
            self.assertIn('Dialogue: 0,0:00:01.37,',text)
            self.assertNotIn(r'{\pos',text)
            self.assertAlmostEqual(total,71/30,places=5)

    def test_enhance_source_change(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)/'frames'
            root.mkdir()
            src=root/'shot-01.png'
            src.write_bytes(b'A')
            (root/'shot-01.enhanced.png').write_bytes(b'old artwork')
            story={'shots':[{'id':'01'}]}
            def enhance(args,timeout):
                Path(args[args.index('-o')+1]).write_bytes(src.read_bytes())
                return {'json':{'ok':True}}
            with patch.object(ep,'run_json',side_effect=enhance) as run:
                ep.step_enhance(story,d)
                ep.step_enhance(story,d)
                self.assertEqual(run.call_count,1)
                self.assertEqual(next((Path(d)/'previous-frames').glob('*/*.png')).read_bytes(),b'old artwork')
                src.write_bytes(b'B')
                with self.assertRaisesRegex(RuntimeError,'增强图已过期'):
                    ep.step_clips(dict(story,width=320,height=180,fps=30),d)
                ep.step_enhance(story,d)
                self.assertEqual(run.call_count,2)
                self.assertEqual((root/'shot-01.enhanced.png').read_bytes(),b'B')

    def test_image_seed_and_cache(self):
        with tempfile.TemporaryDirectory() as d:
            story=dict(width=320,height=180,shots=[dict(id='a',seed=1),dict(id='b',seed=2)])
            generated=[]
            def gen(args,timeout):
                if '-o' in args:
                    out=Path(args[args.index('-o')+1])
                    generated.append(out.name)
                    out.write_bytes(args[args.index('--seed')+1].encode())
                return {'json':{'ok':True},'seconds':0}
            with patch.object(ep,'run_json',side_effect=gen),patch.object(ep,'build_prompt',return_value='fixture'):
                ep.step_images(story,d,{})
                ep.step_images(story,d,{})
                story['shots'][0]['seed']=3
                ep.step_images(story,d,{})
                self.assertEqual(generated,['shot-a.png','shot-b.png','shot-a.png'])
                self.assertEqual((Path(d)/'frames/shot-a.png').read_bytes(),b'3')

    def test_master_timing_and_failed_replacement(self):
        import cv2
        import numpy as np
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            (root/'frames').mkdir()
            (root/'voices').mkdir()
            story=dict(width=320,height=180,fps=30,bgm_enabled=False,shots=[])
            for name in ['a','b']:
                story['shots'].append(dict(id=name,lines=['一句话']))
                wav(root/f'voices/line-{name}-01.wav')
                cv2.imencode('.png',np.full((180,320,3),80,dtype='uint8'))[1].tofile(root/f'frames/shot-{name}.enhanced.png')
            clips=ep.step_clips(story,d)
            mix=ep.load_mix()
            first=ep.step_final(story,d,clips,mix)
            self.assertEqual(first['frames'],102)
            self.assertLessEqual(first['av_duration_ms'],1000/30)
            self.assertTrue(ep.step_final(story,d,clips,mix)['cached'])
            final=root/'final.mp4'
            old=media.file_hash(final)
            def broken(args,*a,**kw):
                Path(args[-1]).write_bytes(b'incomplete')
                return {'rc':1,'stderr_tail':['injected']}
            with patch.object(ep,'run',side_effect=broken):
                with self.assertRaisesRegex(RuntimeError,'injected'):
                    ep.step_final(story,d,clips,mix,force=True)
            self.assertEqual(media.file_hash(final),old)
            # Exercise the sidechain graph with silence only.
            silent=root/'silent.wav'
            wav(silent)
            mixed=ep.step_final(dict(story,bgm_enabled=True),d,clips,mix,bgm=str(silent))
            self.assertEqual(mixed['frames'],102)
            self.assertIn('asplit=2',' '.join(mixed['call']['argv']))

    def test_motion(self):
        for fps in (24,30,60):
            for mode in ('in','out','left','right'):
                transforms=[media.transform(1280,720,1280,720,mode,i,5*fps,fps) for i in range(5*fps)]
                x=[t[0][2] for t in transforms]
                self.assertGreater(abs(x[-1]-x[0]),10)
                self.assertTrue(all((b-a)*(x[-1]-x[0])>0 for a,b in zip(x,x[1:])))
                self.assertLess(max(abs(a-2*b+c) for a,b,c in zip(x,x[1:],x[2:])),.05)

    def test_voice_changes_and_resume(self):
        with tempfile.TemporaryDirectory() as d:
            ref=Path(d)/'test.wav'
            wav(ref)
            calls=[]
            story={'shots':[{'id':'01','lines':['台词一','台词二']}]}
            def synth(path,body,**kwargs):
                calls.append(body)
                return ref.read_bytes()
            def normalize(args,timeout):
                shutil.copyfile(args[args.index('-i')+1],args[args.index('-o')+1])
                return {'json':{'ok':True}}
            with patch.object(ep,'ensure_shared_ref',return_value=(str(ref),'参考原文')), patch.object(ep,'http_post',synth), patch.object(ep,'run_json',normalize), patch.object(media,'voice_checker',return_value=SimpleNamespace(score=lambda p:.8)):
                ep.step_tts(story,d)
                self.assertEqual(calls[0]['seed'],calls[1]['seed'])
                ep.step_tts(story,d)
                self.assertEqual(len(calls),2)
                story['shots'][0]['lines'][0]='修订稿'
                ep.step_tts(story,d)
                self.assertEqual(len(calls),3)
                ep.step_tts(story,d,audit_only=True)
                old = Path(d)/'voices/line-01-01.wav'
                original = old.read_bytes()
                with patch.object(media,'voice_checker',return_value=SimpleNamespace(score=lambda p:.20)):
                    with self.assertRaises(RuntimeError):
                        ep.step_tts(story,d,audit_only=True)
                    self.assertEqual(len(calls),3)
                    with self.assertRaises(RuntimeError):
                        ep.step_tts(story,d)
                    self.assertEqual(len(calls),7)
                    self.assertEqual(old.read_bytes(),original)
                with self.assertRaises(RuntimeError):
                    ep.step_tts(dict(story,voice_ref_sha256='bad'),d)
                del calls[3:]
                wav(ref,2)
                ep.step_tts(story,d)
                self.assertEqual(len(calls),5)
                self.assertNotEqual(calls[0]['seed'],calls[3]['seed'])
                self.assertEqual(calls[3]['seed'],calls[4]['seed'])
                story['tts_prompt_text']=False
                ep.step_tts(story,d)
                self.assertNotIn('prompt_text',calls[-1])
                self.assertEqual(len(calls),7)

    def test_best_qualified_take(self):
        with tempfile.TemporaryDirectory() as d:
            scores=iter([.56,.62,.59,.22])
            judge=SimpleNamespace(score=lambda p:next(scores))
            post=lambda path,body,**kw:bytes([body['seed']])
            self.assertEqual(media.take_voice(post,{'seed':1},judge,{},d,'A',print),(bytes([2]),.62,2))

    def test_selected_take_is_committed(self):
        with tempfile.TemporaryDirectory() as d:
            ref=Path(d)/'ref.wav'
            wav(ref)
            n=iter([1,2,3,4])
            scores=iter([.56,.63,.57,.42])
            def synth(*a,**kw):
                return ref.read_bytes()+bytes([next(n)])
            def normalize(args,timeout):
                shutil.copyfile(args[args.index('-i')+1],args[args.index('-o')+1])
                return {'json':{'ok':True}}
            judge=SimpleNamespace(score=lambda p:next(scores))
            with patch.object(ep,'ensure_shared_ref',return_value=(str(ref),'')), patch.object(ep,'http_post',synth), patch.object(ep,'run_json',normalize), patch.object(media,'voice_checker',return_value=judge):
                ep.step_tts({'shots':[{'id':'01','lines':['测试录音']}]},d)
            self.assertEqual((Path(d)/'voices/line-01-01.wav').read_bytes()[-1],2)

    def test_bad_take(self):
        with tempfile.TemporaryDirectory() as d:
            scores=iter([.31,.74])
            judge=SimpleNamespace(score=lambda p:next(scores))
            post=lambda path,body,**kw:bytes([body['seed']])
            self.assertEqual(media.take_voice(post,{'seed':1},judge,{},d,'A',print),(bytes([2]),.74,2))
            with self.assertRaises(RuntimeError):
                media.take_voice(post,{'seed':1},SimpleNamespace(score=lambda p:.22),{},d,'B',print)

    def test_rng_isolation(self):
        import torch
        import numpy as np
        sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'services/localai'))
        import tts_worker as worker
        mock=SimpleNamespace(generate=lambda **kw:torch.rand(500).numpy())
        with patch.object(worker,'DEVICE','cpu'),patch.object(worker,'ensure_loaded',return_value=mock):
            state=torch.get_rng_state()
            a=worker._synth('第一句',None,1,seed=12)[0]
            b=worker._synth('第二句',None,1,seed=12)[0]
            self.assertTrue(torch.equal(state,torch.get_rng_state()))
            self.assertTrue(np.array_equal(a,b))
            self.assertFalse(np.array_equal(a,worker._synth('第三句',None,1,seed=13)[0]))


if __name__ == '__main__':
    unittest.main()
