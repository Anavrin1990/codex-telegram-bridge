# Local voice transcription on Windows

[По-русски](voice-pack.md) · [Bridge installation](../INSTALL.md)

Open **Voice recognition…** from the tray. Select CPU or NVIDIA, then choose **Find installed**. You can provide paths yourself or leave them blank to search standard folders. Use **Download missing…** only if you need the model or runtime, then choose **Test and save**. Restart the bridge to apply the saved setting.

A compatible faster-whisper/CTranslate2 model contains `model.bin`, `config.json`, `tokenizer.json` and `vocabulary.txt` or `vocabulary.json`. The bridge checks supported model folders in `%USERPROFILE%\.cache\huggingface\hub` and can reuse a model without copying it. GGML, GGUF and PyTorch models are not supported by this setup. The optional downloads are about 90 MB for the CPU runtime and 486 MB for the `small` model.

NVIDIA requires an existing compatible driver for CUDA 12 and a GPU with FP16 support. Select the directory containing `cudart64_12.dll`, `cublas64_12.dll`, `cublasLt64_12.dll` and `cudnn64_9.dll`, or let the bridge download the libraries. The NVIDIA download is about 1.24 GB and needs several GB to unpack. The bridge does not install a GPU driver or change the system `PATH`.

From the app or source directory, use the following commands. In the installed app, `runtime\node.exe` can replace `node`.

```powershell
node scripts/voice-pack.mjs probe --device cpu
node scripts/voice-pack.mjs prepare --device cpu --download-runtime --download-model
node scripts/voice-pack.mjs smoke --device cpu
```

The download switches are independent; use `--device nvidia --download-cuda` to obtain NVIDIA libraries. `--model-path`, `--python-path` and `--cuda-dll-dir` accept absolute paths. Use the same paths with `smoke`. It transcribes generated audio on the requested device; `smokePassed: true` confirms it ran there, without falling back to CPU on an NVIDIA test. The CLI prints JSON and does not save your Telegram or voice settings.

Optional downloads go into `%LOCALAPPDATA%\CodexTelegramBridge\user-data\voice`. URLs and checksums for Python, the wheels, the model, CUDA and cuDNN are pinned in [`scripts/voice-pack-lock.json`](../scripts/voice-pack-lock.json). Disabling voice in the tray does not delete downloaded or existing files.
