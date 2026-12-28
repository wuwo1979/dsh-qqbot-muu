"""Shared motion renderer and content-addressed episode artifacts."""
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import tempfile
import uuid


def file_hash(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for buf in iter(lambda: f.read(1024 * 1024), b''):
            h.update(buf)
    return h.hexdigest()


def signature(settings, paths=()):
    data = [settings, [file_hash(p) for p in paths]]
    return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def current(path, key):
    try:
        meta = json.loads(Path(str(path)+'.cache.json').read_text('utf8'))
        return meta['key'] == key and meta['sha256'] == file_hash(path)
    except (OSError, ValueError, TypeError, KeyError):
        return False


def remember(path, key, **details):
    p = Path(str(path)+'.cache.json')
    tmp = p.with_suffix('.'+uuid.uuid4().hex+'.tmp')
    tmp.write_text(json.dumps(dict(key=key, sha256=file_hash(path), **details)), 'utf8')
    os.replace(tmp, p)


def voice_settings(story, ref_hash):
    # Same voice across different shots, processes and resumptions.
    return dict(seed=int(story.get('tts_seed', int(ref_hash[:8], 16))) % 2**32,
                cfg_value=float(story.get('tts_cfg', 2.0)),
                timesteps=int(story.get('tts_steps', 10)))


def transform(sw, sh, w, h, motion, i, frames, fps):
    t = i / max(frames-1, 1)
    ease = t*t*(3-2*t)
    depth = min(0.075, 0.014*frames/fps)
    if motion in ('left','right'):
        zoom = 1+depth
        offset = (0.5-ease)*(1 if motion=='left' else -1)*w*depth
    else:
        zoom = 1+depth*({'in':ease, 'out':1-ease}.get(motion, 0))
        offset = 0
    scale = max(w/sw, h/sh)*zoom
    return [[scale, 0, (w-1-scale*(sw-1))/2+offset],
            [0, scale, (h-1-scale*(sh-1))/2]]


def render(ffmpeg, img, dst, motion, frames, w, h, fps):
    """One continuous subpixel transform per frame, no integer YUV crop."""
    import cv2
    import numpy as np
    if not (math.isfinite(fps) and 0 < fps <= 240 and frames > 0 and w%2 == h%2 == 0):
        raise ValueError('无效帧率、时长或画面尺寸')
    src = cv2.imdecode(np.fromfile(img, np.uint8), cv2.IMREAD_COLOR)
    if src is None:
        raise ValueError('镜头图片无法解码')
    sh,sw = src.shape[:2]
    if min(sw/w,sh/h)>1.5:
        k = max(w/sw,h/sh)*1.4
        src = cv2.resize(src,(round(sw*k),round(sh*k)),interpolation=cv2.INTER_AREA)
        sh,sw = src.shape[:2]
    tmp = str(dst)+'.'+uuid.uuid4().hex+'.mp4'
    cmd = [ffmpeg,'-loglevel','error','-f','rawvideo','-pix_fmt','bgr24',
           '-s',f'{w}x{h}','-framerate',str(fps),'-i','pipe:0','-an',
           '-c:v','libx264','-threads','4','-crf','17','-preset','medium','-pix_fmt','yuv420p',tmp]
    try:
        with tempfile.TemporaryFile() as log:
            proc = subprocess.Popen(cmd,stdin=subprocess.PIPE,stderr=log,
                                    creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
            try:
                with proc.stdin:
                    for i in range(frames):
                        M = np.array(transform(sw,sh,w,h,motion,i,frames,fps),np.float64)
                        frame = cv2.warpAffine(src,M,(w,h),flags=cv2.INTER_CUBIC,borderMode=cv2.BORDER_REPLICATE)
                        proc.stdin.write(memoryview(frame).cast('B'))
                if proc.wait(timeout=180):
                    raise BrokenPipeError()
            except BrokenPipeError as exc:
                log.seek(0)
                raise RuntimeError(log.read().decode(errors='replace')[-1200:]) from exc
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
        os.replace(tmp,dst)
    finally:
        Path(tmp).unlink(missing_ok=True)
    return {'rc':0,'renderer':'subpixel-v1','frames':frames,'fps':fps}

def voice_checker(root, story, ref, log):
    mode = story.get('voice_check',True)
    if mode is False:
        return None
    try:
        from episode_voice_check import VoiceCheck
        return VoiceCheck(root,ref)
    except (ImportError, FileNotFoundError) as exc:
        if mode is True:
            raise
        log('音色检查不可用，仅锁定参考音和种子：'+str(exc))
        return None


def voice_policy(story, checked):
    threshold = float(story.get('voice_min_similarity',0.55))
    if not 0 <= threshold <= 1:
        raise ValueError('voice_min_similarity 应在 0 到 1 之间')
    tries = max(1,min(4,int(story.get('voice_attempts',4)))) if checked else 1
    target = float(story.get('voice_target_similarity',max(threshold,0.65)))
    if not threshold <= target <= 1:
        raise ValueError('voice_target_similarity 必须在最低分和 1 之间')
    return threshold, target, tries


def voice_cache_keys(story, reference, body, checked):
    """Old keys lack the selection policy. Strict drafts require complete evidence."""
    policy = voice_policy(story, checked)
    threshold, target, tries = policy
    keys = [signature(['voice-v5-normalized', reference, body, checked, policy])]
    if not story.get('voice_strict_review') and target == max(threshold, 0.65) and tries == (4 if checked else 1):
        minimum = story.get('voice_min_similarity', 0.55)
        keys.append(signature(['voice-v4-normalized', reference, body, checked, minimum]))
        if checked:
            keys.append(signature(['voice-v3', reference, body, True, minimum]))
    return keys


def take_voice(post, body, checker, story, directory, label, log):
    """Select a take before touching a known-good line. Never switch voices on failure."""
    threshold, target, tries = voice_policy(story, bool(checker))
    best = None
    scores = []
    for attempt in range(tries):
        seed = (body['seed'] + attempt) % 2**32
        raw = post('/tts/clone', dict(body,seed=seed),timeout=1800,raw=True)
        if not checker:
            return raw,None,seed
        with tempfile.TemporaryDirectory(dir=directory) as temp:
            candidate = Path(temp)/'take.wav'
            candidate.write_bytes(raw)
            score = checker.score(candidate)
        scores.append(score)
        if score >= target:
            return raw,score,seed
        if score >= threshold and (best is None or score > best[1]):
            best = (raw,score,seed)
        log(f'{label} 音色偏差 {score:.3f}，第 {attempt+1}/{tries} 次未通过')
    if best is not None:
        log(f'{label} 采用合格候选中最高分 {best[1]:.3f}，建议复听')
        return best
    raise RuntimeError(f'{label} 音色检查未通过 {scores}，要求 ≥ {threshold}，保留旧文件；请核对参考音和原文')


def narration_ref(shared):
    # This is a selected recording, not a request to generate another random female voice.
    ref = Path(shared)/'ref-zh_female.wav'
    if not ref.is_file() or ref.stat().st_size < 4096:
        raise FileNotFoundError(f'缺少已确认的视频参考音 {ref}，请从备份恢复，禁止随机换声')
    lock = ref.with_suffix('.wav.sha256')
    if lock.exists() and file_hash(ref).lower() != lock.read_text('utf-8-sig').strip().lower():
        raise ValueError('视频参考音指纹发生变化，停止合成，请核对原始参考音')
    return str(ref), ''


def project_hint(here):
    try:
        marker = Path(here)/'config'/'repo-root.json'
        root = Path(json.loads(marker.read_text('utf-8-sig'))['root'])
        if root.is_absolute() and (root/'package.json').is_file() and (root/'dshqqbot').is_dir():
            return str(root)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None
