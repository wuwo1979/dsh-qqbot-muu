"""Read a sequence of narration lines from stdin. Never publish or send messages."""
import json
import sys
from pathlib import Path
import episode2


def narrate(lines, directory):
    if not isinstance(lines, list) or not lines or any(not isinstance(t, str) or not t.strip() for t in lines):
        raise ValueError('每个镜头必须有非空旁白')
    story = dict(voice='zh_female', tts_prompt_text=False,
                 shots=[dict(id=f'{i:02d}', lines=[text]) for i, text in enumerate(lines, 1)])
    return episode2.step_tts(story, str(Path(directory).resolve()))


if __name__ == '__main__':
    narrate(json.load(sys.stdin), sys.argv[1])
