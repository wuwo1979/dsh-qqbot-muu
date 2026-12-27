"""Make a local narration preview. No model generation, GPU lease, or publishing."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile
import episode2 as ep


def preview(path):
    story = json.loads(path.read_text('utf8'))
    story['voice_check'] = True
    folder = (Path(ep.ROOT)/'out/episodes').resolve()
    work = (folder/story['slug']).resolve()
    if work.parent != folder:
        raise ValueError('剧本 slug 不合法')
    verified, _ = ep.step_tts(story, str(work), audit_only=True)
    inputs, filters, names, scores = [], [], [], []
    for shot in verified:
        for i, line in enumerate(shot['lines']):
            index = len(scores)
            scores.append(line['similarity'])
            gap = 0.7 if i == len(shot['lines'])-1 else 0.25
            inputs.extend(['-i', line['path']])
            name = f'[a{index}]'
            filters.append(f'[{index}:a]aresample=48000,apad=pad_dur={gap}{name}')
            names.append(name)
    filters.append(''.join(names)+f'concat=n={len(names)}:v=0:a=1[voice]')
    with tempfile.TemporaryDirectory(dir=work) as temp:
        out = Path(temp)/'preview.mp3'
        subprocess.run([ep.FFMPEG,'-v','error','-nostdin',*inputs,'-filter_complex',';'.join(filters),
                        '-map','[voice]','-b:a','160k',str(out)],check=True)
        duration = ep.probe_dur(str(out))
        if not duration:
            raise RuntimeError('试听文件无效')
        out.replace(work/'preview.mp3')
    print(story['slug'],len(scores),'lines',round(duration,2),'s, min',min(scores))


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('stories',nargs='+',type=Path)
    args=parser.parse_args()
    for file in args.stories:
        preview(file)
