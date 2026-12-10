# Public non-commercial Windows release

> Work only in this isolated release checkout. Leave the existing installation and system dependencies intact.

1. Preserve the upstream Git history and license, copy only approved files, validate authenticated repository/release access and audit staged content.
2. Build and smoke-test a per-user installer with private Node/.NET runtimes, local user-data, backup/rollback, and reproducible Windows CI.
3. Verify secure setup and optional voice dependency discovery/downloads. Keep CPU/NVIDIA packages app-local and require explicit installation.
4. Add passive, stable-release update checks and a tray action. Download only after consent, verify size/hash and never execute unsigned downloads from the updater.
5. Run full suites and independent high-effort review. Back up the running bridge, test a single instance of the candidate with Codex Desktop and Telegram, and restore the old autostart if any live test fails.
6. Publish under the unchanged upstream non-commercial license, verify branch and release artifact, and document exact install/check/upgrade/recovery commands for people and agents.

On Windows, sandboxed Git can fail in MSYS with `NtCreateDirectoryObject ... 0xC0000022`. For the approved read-only local clone or Git operation, rerun in the eligible native terminal. Do not treat this as a broken remote or replace Git history.

Windows CI may expose temporary folders through 8.3 aliases. When a tested API intentionally returns a real path, canonicalize the expected fixture with `realpath` too; a lowercase string comparison cannot resolve a short-name alias.

Run the full Windows suite in a native shell if the restricted sandbox blocks the Desktop test server with loopback `EACCES` or fixtures with junction `EPERM`. Keep those tests enabled.

If piping tray 1.1.3 JSON to PowerShell reports an unexpected character at position 0, strip leading U+FEFF or run the bundled Node updater directly. Tray 1.1.4 uses BOM-free UTF-8 on the attached console; the layout suite asserts its raw bytes.

Use `BindingFlags.DeclaredOnly` when reflecting the tray's private `OnFormClosed()` helper in a fixture. WinForms also defines `OnFormClosed(FormClosedEventArgs)`; name-only reflection can throw `AmbiguousMatchException`.

The tray starts Windows PowerShell for the update handoff. A PowerShell 7 parent can supply an incompatible `PSModulePath`, leaving `Get-FileHash` unavailable. Reset the child module path and hash the open file with .NET SHA-256. The handoff writes `logs/update-helper.log` separately from Inno Setup's log, so a failure before Setup starts is visible.

On the disposable runner, after proving that the installed tray restarted, wait for its bundled Node startup check to exit before testing uninstall. Setup correctly refuses to alter an active payload even when the tray itself has already stopped.

If the tray is visible but says Bridge is stopped and startup only logged `TypeError: fetch failed`, probe Telegram `getMe` without logging the token, then restart only the tray once Telegram is reachable. The startup retry belongs to the Telegram RPC, not to the whole bridge; rerunning the latter would register handlers twice. Do not acknowledge or drop pending updates during diagnostics.

An HTTP 200 does not guarantee a complete Telegram response: a reset during `response.json()` can surface as `TypeError: terminated` with `UND_ERR_SOCKET` rather than `fetch failed`. The startup suite covers both transport failures.
