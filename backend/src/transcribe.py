#!/usr/bin/env python3
import os
import sys
import json

# Never phone home for usage stats; we only need the model files.
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")


def load_model(model_name, models_dir):
    from faster_whisper import WhisperModel

    kwargs = {"device": "cpu", "compute_type": "int8"}
    if models_dir:
        kwargs["download_root"] = models_dir

    # Use the cached copy without touching the network. Without
    # local_files_only, huggingface_hub asks the Hub for the latest revision on
    # every call, so every transcription paid for a network round trip (and
    # failed outright if the Hub was unreachable) even with the model on disk.
    try:
        return WhisperModel(model_name, local_files_only=True, **kwargs), False
    except Exception:
        pass

    # Not cached yet (e.g. a model size the image doesn't ship): download once.
    print(f"[transcribe] model '{model_name}' not cached in {models_dir} - downloading", file=sys.stderr)
    return WhisperModel(model_name, **kwargs), True


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "No video file specified"}))
        sys.exit(1)

    video_file = sys.argv[1]
    model_name = sys.argv[2] if len(sys.argv) > 2 else "tiny"
    models_dir = sys.argv[3] if len(sys.argv) > 3 else None

    try:
        model, downloaded = load_model(model_name, models_dir)
        segments_iter, info = model.transcribe(video_file, beam_size=5)

        result = {"text": "", "segments": [], "language": info.language, "modelDownloaded": downloaded}
        for seg in segments_iter:
            text = seg.text.strip()
            if not text:
                continue
            result["segments"].append({
                "start": round(seg.start, 2),
                "end": round(seg.end, 2),
                "text": text,
            })
            result["text"] += (" " if result["text"] else "") + text

        print(json.dumps(result))
    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
