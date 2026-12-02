import os
import sys
import math
import struct
import wave
from contextlib import ExitStack
from io import BytesIO
from pathlib import Path

def main() -> None:
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    if sys.argv[1] == "--check-decoder":
        from faster_whisper.audio import decode_audio

        if len(decode_audio(generated_audio(), sampling_rate=16000)) != 16000:
            raise RuntimeError("The local decoder did not return the expected audio samples")
        return
    smoke = sys.argv[1] == "--smoke"
    if smoke:
        _, model_path, device, *dll_dirs = sys.argv[1:]
    else:
        audio, model_path, output, language, device, *dll_dirs = sys.argv[1:]
    with ExitStack() as stack:
        for directory in dll_dirs:
            stack.enter_context(os.add_dll_directory(directory))
            os.environ["PATH"] = directory + os.pathsep + os.environ.get("PATH", "")
        if smoke:
            # Exercise the actual decoder and model on the requested device, without user audio.
            transcribe(generated_audio(), model_path, "en", device)
        else:
            source = BytesIO(sys.stdin.buffer.read()) if audio == "-" else audio
            text = transcribe(source, model_path, language, device)
            Path(output).write_text(text, encoding="utf-8")


def generated_audio() -> BytesIO:
    audio = BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        frames = (int(1200 * math.sin(2 * math.pi * 440 * i / 16000)) for i in range(16000))
        wav.writeframes(b"".join(struct.pack("<h", frame) for frame in frames))
    audio.seek(0)
    return audio


def transcribe(audio: str | BytesIO, model_path: str, language: str, device: str) -> str:
    from faster_whisper import WhisperModel

    model = WhisperModel(
        model_path,
        device=device,
        compute_type="int8" if device == "cpu" else "float16",
        cpu_threads=4,
        local_files_only=True,
    )
    segments, _ = model.transcribe(
        audio,
        language=None if language == "auto" else language,
        beam_size=1,
    )
    return " ".join(segment.text.strip() for segment in segments).strip()


if __name__ == "__main__":
    main()
