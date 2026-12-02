# Optional Windows Voice Pack Implementation Plan

> Delegated implementation in the public release staging copy. No live installation or system-level changes.

**Goal:** Enable opt-in local faster-whisper on Windows x64, using CPU or a user-selected NVIDIA runtime.

**Architecture:** A Node CLI resolves trusted local paths without downloads by default. Explicit download flags stage hash-pinned Python, wheels, model assets, or NVIDIA DLLs separately. A separate smoke command runs the existing transcriber on generated audio and never falls back to CPU.

1. Test cache boundaries, explicit path precedence, CPU/NVIDIA selection, and download opt-in with controlled fixtures. Implement the CLI discovery and validation.
2. Test checksum rejection and redirect allowlisting. Lock official artifact URLs, sizes and hashes; extract only in temporary directories and atomically promote complete components. Test the download route in an isolated staging directory.
3. Use a local-only inference smoke for CPU and NVIDIA, report any hardware limits, and document the setup contract without exposing credentials or changing the live bridge.
