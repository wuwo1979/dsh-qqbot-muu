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
