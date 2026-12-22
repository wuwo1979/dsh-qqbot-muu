"""VoxCPM2 内置音色表（app.py 与 tts_worker.py 共用，不依赖 torch）。"""

from __future__ import annotations

from typing import Any, Dict

DEFAULT_VOICE = "zh_female"

# VoxCPM2 没有固定 speaker id，音色靠「自然语言描述」放在正文最前面：(description)正文
VOICES: Dict[str, Dict[str, Any]] = {
    "zh_female": {
        "label": "中文女声·温柔（默认）",
        "language": "zh",
        "prompt": "(A young woman in her twenties, gentle and sweet voice, standard Mandarin, moderate pace)",
    },
    "zh_female_warm": {
        "label": "中文女声·温暖低柔",
        "language": "zh",
        "prompt": "(A warm, soft-spoken young woman, slightly lower pitch, standard Mandarin, calm pace)",
    },
    "zh_female_lively": {
        "label": "中文女声·活泼",
        "language": "zh",
        "prompt": "(A cheerful young woman, bright and lively voice, standard Mandarin, slightly faster pace)",
    },
    "zh_male": {
        "label": "中文男声·温和",
        "language": "zh",
        "prompt": "(A young man in his late twenties, clear warm voice, standard Mandarin, moderate pace)",
    },
    "zh_child": {
        "label": "中文童声·小女孩",
        "language": "zh",
        "prompt": "(A little girl about six years old, bright and playful voice, standard Mandarin)",
    },
    "en_female": {
        "label": "English female",
        "language": "en",
        "prompt": "(A young woman, clear and friendly voice, American English)",
    },
}


def list_voices() -> Dict[str, Any]:
    return {
        "default": DEFAULT_VOICE,
        "voices": [
            {"id": k, "label": v["label"], "language": v["language"], "prompt": v["prompt"]}
            for k, v in VOICES.items()
        ],
        "note": "voice 也可以直接传一段英文音色描述（会自动加括号），或传 '(' 开头的原始描述。",
    }


def voice_prefix(voice: str | None) -> str:
    """把 voice 参数解析成 VoxCPM2 的音色描述前缀。"""
    if not voice:
        return ""
    key = voice.strip()
    preset = VOICES.get(key)
    if preset:
        return preset["prompt"]
    if key.startswith("("):
        return key
    return f"({key})"
