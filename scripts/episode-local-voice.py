"""Generate checked local narration without the HTTP gateway. No posting."""
from pathlib import Path
import argparse, json, sys
import episode2 as ep

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('stories',nargs='+',type=Path)
    args=parser.parse_args()
    sys.path.insert(0,str(Path(ep.ROOT)/'services/localai'))
    import tts_worker as worker
    import torch
    torch.set_num_threads(3)
    original=ep.http_post
    for file in args.stories:
        story=json.loads(file.read_text('utf8'))
        slug=story['slug']
        if not slug or Path(slug).name != slug or slug in ('.','..'):
            raise ValueError('剧本 slug 不合法')
        story['voice_check']=True
        work=Path(ep.ROOT)/'out/episodes'/slug
        ref=Path(ep.ensure_shared_ref(story,str(work),'zh_female')[0]).resolve()
        prepared=worker._prep_reference(str(ref))
        def synth(path,b,**opts):
            if path!='/tts/clone' or Path(b['ref_audio_path']).resolve()!=ref:
                raise ValueError('不支持的请求')
            params={k:b[k] for k in ('cfg_value','timesteps','max_len','retry_badcase','seed','prompt_text') if k in b}
            wav,sr,_=worker._synth(b['text'],None,b['speed'],reference=prepared,**params)
            return worker._encode(wav,sr,'wav')[0]
        try:
            ep.http_post=synth
            ep.step_tts(story,str(work))
            print('OK',slug,flush=True)
        finally:
            ep.http_post=original
            if Path(prepared).resolve()!=ref:
                Path(prepared).unlink(missing_ok=True)

if __name__=='__main__':
    main()
