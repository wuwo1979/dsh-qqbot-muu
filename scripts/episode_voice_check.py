"""Optional offline timbre check for synthetic narration, using the existing IndexTTS assets."""
import os
from pathlib import Path
import sys

class VoiceCheck:
    def __init__(self, root, ref):
        directory = Path(os.environ.get('QQBOT_MODELS_DIR') or Path(root)/'.models')
        code = directory/'index-tts-code'
        weights = directory/'index-tts/hf_cache/campplus_cn_common.bin'
        if not weights.is_file() or not (code/'indextts/s2mel/modules/campplus/DTDNN.py').is_file():
            raise FileNotFoundError('缺少本地 CAMPPlus 权重或 IndexTTS 代码')
        import torch
        import torchaudio
        sys.path.insert(0,str(code))
        try:
            from indextts.s2mel.modules.campplus.DTDNN import CAMPPlus
        finally:
            sys.path.pop(0)
        self.net=CAMPPlus(feat_dim=80,embedding_size=192)
        self.net.load_state_dict(torch.load(weights,map_location='cpu',weights_only=True))
        self.net.eval()
        self.ref=self.features(ref)

    def features(self,path):
        import torch, torchaudio, soundfile
        samples,sr=soundfile.read(path,always_2d=True,dtype='float32')
        if len(samples)<sr*.4:
            raise ValueError('参考音或台词不足 0.4 秒')
        with torch.inference_mode():
            audio=torch.from_numpy(samples.mean(axis=1)).unsqueeze(0)
            if sr!=16000:
                audio=torchaudio.functional.resample(audio,sr,16000)
            feat=torchaudio.compliance.kaldi.fbank(audio,num_mel_bins=80,dither=0,sample_frequency=16000)
            x=self.net((feat-feat.mean(dim=0,keepdim=True)).unsqueeze(0))
            if not torch.isfinite(x).all() or not x.norm().item():
                raise ValueError('配音特征异常')
            return torch.nn.functional.normalize(x,dim=1)

    def score(self,path):
        return round(float((self.ref*self.features(path)).sum()),4)


    def cohesion(self, paths):
        # Leave the current sentence out of its own comparison baseline.
        if len(paths)<3:
            return [None]*len(paths)
        import torch
        batch=torch.cat([self.features(p) for p in paths])
        rest=torch.nn.functional.normalize(batch.sum(dim=0)-batch,dim=1)
        return [round(float(v),4) for v in (batch*rest).sum(dim=1)]
