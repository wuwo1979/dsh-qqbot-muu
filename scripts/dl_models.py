"""Download image/video model weights from ModelScope to F: drive.

Usage:  python dl_models.py {video|image|small}
"""
from pathlib import Path
import sys, time
from modelscope import snapshot_download
REPO = Path(__file__).resolve().parent.parent  # 2026-12-19 仓库根从本文件位置推

JOBS = {
    "video": [
        ("Comfy-Org/Wan_2.2_ComfyUI_Repackaged",
         ["split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors",
          "split_files/text_encoders/umt5_xxl_fp16.safetensors"],
         str(REPO / ".models" / "wan22-ti2v-5b")),
    ],
    "image": [
        ("city96/FLUX.1-schnell-gguf",
         ["flux1-schnell-Q6_K.gguf"],
         str(REPO / ".models" / "flux-schnell-gguf")),
        ("city96/t5-v1_1-xxl-encoder-gguf",
         ["t5-v1_1-xxl-encoder-Q5_K_M.gguf"],
         str(REPO / ".models" / "flux-schnell-gguf")),
        ("black-forest-labs/FLUX.1-schnell",
         ["ae.safetensors", "text_encoder/model.safetensors"],
         str(REPO / ".models" / "flux-schnell-gguf")),
    ],
}


def main():
    which = sys.argv[1]
    for model, patterns, local_dir in JOBS[which]:
        t0 = time.time()
        print("[%s] start %s -> %s" % (time.strftime("%H:%M:%S"), model, local_dir), flush=True)
        try:
            p = snapshot_download(model, allow_patterns=patterns, local_dir=local_dir,
                                  max_workers=3)
            print("[%s] done %s in %.0fs -> %s" % (time.strftime("%H:%M:%S"), model, time.time() - t0, p), flush=True)
        except Exception as e:
            print("[%s] FAIL %s: %r" % (time.strftime("%H:%M:%S"), model, e), flush=True)
            raise
    print("ALL DONE", flush=True)


if __name__ == "__main__":
    main()
