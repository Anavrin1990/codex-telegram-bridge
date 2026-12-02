import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CodexDesktopStatus {
  installed: boolean;
  installLocation: string | null;
  packageFamilyName: string | null;
  running: boolean;
  uiProcessCount: number;
  appServerProcessCount: number;
}

interface DesktopProcessInfo {
  commandLine?: string | null;
  executablePath?: string | null;
  processId?: number | string | null;
}

export async function getCodexDesktopStatus(): Promise<CodexDesktopStatus> {
  const packageResult = await runPowerShellJson<{
    installLocation?: string;
    packageFamilyName?: string;
  }>(
    `
$pkg = Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1 PackageFamilyName, InstallLocation
if (-not $pkg) { 'null' } else { $pkg | ConvertTo-Json -Compress }
`
  );

  const processResult = await runPowerShellJson<DesktopProcessInfo[] | DesktopProcessInfo>(
    `
$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object {
    $_.ExecutablePath -like '*\\OpenAI.Codex_*\\app\\Codex.exe' -or
    $_.ExecutablePath -like '*\\OpenAI.Codex_*\\app\\resources\\codex.exe'
  } |
  Select-Object ProcessId, ExecutablePath, CommandLine
if (-not $procs) { '[]' } else { $procs | ConvertTo-Json -Compress }
`
  );

  const processes = normalizeProcessList(processResult);
  const uiProcesses = processes.filter((entry) => (entry.executablePath || "").toLowerCase().endsWith("\\app\\codex.exe"));
  const appServerProcesses = processes.filter((entry) =>
    (entry.executablePath || "").toLowerCase().endsWith("\\app\\resources\\codex.exe")
  );

  return {
    installed: Boolean(packageResult?.packageFamilyName),
    installLocation: packageResult?.installLocation ?? null,
    packageFamilyName: packageResult?.packageFamilyName ?? null,
    running: processes.length > 0,
    uiProcessCount: uiProcesses.length,
    appServerProcessCount: appServerProcesses.length
  };
}

export async function startCodexDesktop(): Promise<CodexDesktopStatus> {
  const status = await getCodexDesktopStatus();
  if (!status.installed || !status.packageFamilyName) {
    throw new Error("Codex Desktop is not installed.");
  }

  await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `Start-Process explorer.exe "shell:AppsFolder\\${status.packageFamilyName}!App"`
  ]);

  return getCodexDesktopStatus();
}

export async function stopCodexDesktop(): Promise<CodexDesktopStatus> {
  await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `
$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object {
    $_.ExecutablePath -like '*\\OpenAI.Codex_*\\app\\Codex.exe' -or
    $_.ExecutablePath -like '*\\OpenAI.Codex_*\\app\\resources\\codex.exe'
  }
foreach ($proc in $procs) {
  Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
}
`
  ]);

  return getCodexDesktopStatus();
}

async function runPowerShellJson<T>(script: string): Promise<T | null> {
  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    script
  ]);

  const trimmed = stdout.trim();
  if (!trimmed || trimmed === "null") {
    return null;
  }

  return JSON.parse(trimmed) as T;
}

function normalizeProcessList(value: DesktopProcessInfo[] | DesktopProcessInfo | null): DesktopProcessInfo[] {
  if (!value) {
    return [];
  }

  return Array.isArray(value) ? value : [value];
}
