/**
 * wb_publish — prepare (and, only with explicit confirmation, perform) a Workshop
 * publication of an addon from the Workbench.
 *
 * Findings (Workbench 1.x, checked 2026-11):
 *  - No script API: addon publishing is native C++ (PublishProjectDialog). Script-side
 *    "publish" classes only cover in-game save publishing.
 *  - CLI flags exist (-publishAddon, -publishAddonVersion, -publishAddonChangeNote[File],
 *    -publishAddonPreviewImage, -publishAddonScreenshots, -publishAddonDir, -publishAddonCacheDir)
 *    but per docs/Page_CLI.html they are for UPDATES ONLY, not the initial publish.
 *  - The "File > Publish to Workshop" dialog is a Qt dialog whose child widgets are NOT
 *    exposed over UI Automation (only the window). The menu item is. So the GUI path opens
 *    the dialog through UIA and fills fields by mouse click (offsets relative to dialog height: update 660 vs first publish 574; Publish = bottom-29) + clipboard paste.
 *    Needs an unlocked interactive desktop. Enter is never sent (default button = Publish).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Config } from "../config.js";
import { findWorkbenchExe } from "../utils/game-paths.js";
import { WB_LOGS_DIR } from "../utils/wb-log.js";

const WORK_DIR = join(tmpdir(), "emcp-publish");

const PS_COMMON = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
$A = [System.Windows.Automation.AutomationElement]
$CT = [System.Windows.Automation.ControlType]
function Get-Dialog([int]$procId) {
  $pc = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $procId)
  $nc = New-Object System.Windows.Automation.PropertyCondition($A::NameProperty, 'Publish Project')
  return $A::RootElement.FindFirst('Descendants', (New-Object System.Windows.Automation.AndCondition($pc, $nc)))
}
function Get-TopWin([int]$procId, [string]$name) {
  $pc = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $procId)
  return $A::RootElement.FindAll('Children', $pc) | Where-Object { $_.Current.Name -eq $name } | Select-Object -First 1
}
Add-Type @"
using System; using System.Runtime.InteropServices;
public class EmcpIn {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
  public static uint PidOf(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  public static uint Pid = 0;
  // Click only if the foreground window AND the window under the point belong to the target process.
  public static bool Click(int x, int y) {
    PT pt; pt.X = x; pt.Y = y;
    if (Pid != 0 && (PidOf(GetForegroundWindow()) != Pid || PidOf(GetAncestor(WindowFromPoint(pt), 2)) != Pid)) return false;
    SetCursorPos(x, y); System.Threading.Thread.Sleep(80); mouse_event(2,0,0,0,UIntPtr.Zero); mouse_event(4,0,0,0,UIntPtr.Zero); return true;
  }
  // Robust foreground: Alt-key trick + AttachThreadInput, then VERIFY.
  public static bool Fg(IntPtr h) {
    for (int i = 0; i < 6; i++) {
      if (GetForegroundWindow() == h || (Pid != 0 && PidOf(GetForegroundWindow()) == Pid)) return true;
      uint dummy; uint ft = GetWindowThreadProcessId(GetForegroundWindow(), out dummy);
      uint me = GetCurrentThreadId();
      bool att = ft != 0 && ft != me && AttachThreadInput(me, ft, true);
      keybd_event(0x12, 0, 0, UIntPtr.Zero); keybd_event(0x12, 0, 2, UIntPtr.Zero);
      ShowWindow(h, 5); BringWindowToTop(h); SetForegroundWindow(h);
      if (att) AttachThreadInput(me, ft, false);
      System.Threading.Thread.Sleep(250);
    }
    return GetForegroundWindow() == h || (Pid != 0 && PidOf(GetForegroundWindow()) == Pid);
  }
}
"@
function Do-Click([int]$x, [int]$y) {
  if (-not [EmcpIn]::Click($x, $y)) { Write-Output ("ABORT_FOREGROUND click (" + $x + "," + $y + ") not on target process; fg=" + [EmcpIn]::GetForegroundWindow()); exit 0 }
}
function Assert-Fg([IntPtr]$h) {
  if (-not [EmcpIn]::Fg($h)) { Write-Output ('ABORT_FOREGROUND fg=' + [EmcpIn]::GetForegroundWindow() + ' target=' + $h); exit 0 }
  Start-Sleep -Milliseconds 120
}
function Save-Shot($r, [string]$path) {
  $b = New-Object System.Drawing.Bitmap([int]$r.Width, [int]$r.Height)
  [System.Drawing.Graphics]::FromImage($b).CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $b.Size)
  $b.Save($path); Write-Output ('SHOT ' + $path)
}
`;

/** Find (pid) of a Workbench whose command line opens this gproj; prints PID or NONE. */
const PS_FIND = `
param([string]$Gproj)
$g = $Gproj.ToLower()
$p = Get-CimInstance Win32_Process -Filter "Name='ArmaReforgerWorkbenchSteamDiag.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($g) } | Select-Object -First 1
if ($p) { Write-Output ('PID ' + $p.ProcessId) } else { Write-Output 'NONE' }
`;

/** Wait for the main ResourceManager window of a pid. */
const PS_WAIT_MAIN = `
param([int]$ProcId, [int]$TimeoutSec = 240)
` + PS_COMMON + `
$pc = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $ProcId)
$t = 0
while ($t -lt $TimeoutSec) {
  $w = $A::RootElement.FindAll('Children', $pc) | Where-Object { $_.Current.Name -like 'Enfusion Workbench*' -or $_.Current.Name -eq 'Publish Project' } | Select-Object -First 1
  if ($w) { Write-Output ('READY ' + $w.Current.Name); exit 0 }
  if (-not (Get-Process -Id $ProcId -ErrorAction SilentlyContinue)) { Write-Output 'EXITED'; exit 0 }
  Start-Sleep -Seconds 3; $t += 3
}
Write-Output 'TIMEOUT'
`;

/** Open File > Publish to Workshop. InvokePattern blocks while the modal dialog is open,
 *  so this script is run detached and killed by the caller once the dialog appears. */
const PS_OPEN = `
param([int]$ProcId)
` + PS_COMMON + `
$pc = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $ProcId)
$mi = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $CT::MenuItem)
for ($i = 0; $i -lt 4; $i++) {
  $it = $A::RootElement.FindAll('Children', $pc) | ForEach-Object { $_.FindAll('Descendants', $mi) } | Where-Object { $_.Current.Name -eq 'Publish to Workshop' } | Select-Object -First 1
  if ($it) { Write-Output 'INVOKE'; $it.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); exit 0 }
  $w = $A::RootElement.FindAll('Children', $pc) | Where-Object { $_.Current.ClassName -eq 'ResourceManager' } | Select-Object -First 1
  if ($w) {
    $m = $w.FindAll('Descendants', $mi) | Where-Object { $_.Current.Name -eq 'File' } | Select-Object -First 1
    if ($m) { try { $m.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern).Expand() } catch {} }
  }
  Start-Sleep -Milliseconds 800
}
Write-Output 'NOT_FOUND'
`;

const PS_HAS_DIALOG = `
param([int]$ProcId)
` + PS_COMMON + `
$d = Get-Dialog $ProcId
if ($d) { Write-Output 'DIALOG' } else { Write-Output 'NO_DIALOG' }
`;

/** Fill the dialog. Offsets measured on the 496x574 dialog (rows fixed, fields stretch). */
const PS_FILL = `
param([int]$ProcId, [string]$JsonPath)
` + PS_COMMON + `
[EmcpIn]::Pid = [uint32]$ProcId
$cfg = Get-Content -Raw -Encoding UTF8 $JsonPath | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$d = Get-Dialog $ProcId
if (-not $d) { Write-Output 'NO_DIALOG'; exit 0 }
$r = $d.Current.BoundingRectangle
$sx = $r.Width / 496.0
function P($ox, $oy) { return @([int]($r.X + $ox * $sx), [int]($r.Y + $oy)) }
$fields = @{
  title = (P 287 53); previewImage = (P 272 82); screenshots = (P 272 126); tags = (P 287 258)
  version = (P 148 316); summary = (P 287 400); description = (P 287 485)
}
# UPDATE dialog (already published) is 660 high vs 574 for a first publish and has a
# "Change Notes" field above Publish. Bottom-anchored: Change Notes = bottom-90, Publish = bottom-29.
$isUpdate = ($r.Height -gt 620)
$fields['changeNotes'] = (P 285 ([int]$r.Height - 90))
$publishPos = (P 431 ([int]$r.Height - 29))
Write-Output ('DIALOG_KIND ' + $(if ($isUpdate) { 'update' } else { 'first-publish' }))
$hd = [IntPtr]$d.Current.NativeWindowHandle
function Focus-Dialog { Assert-Fg $hd }
function Set-Field($key, $text) {
  if ($null -eq $text) { return }
  $p = $fields[$key]; Focus-Dialog
  Do-Click $p[0] $p[1]; Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait('^a'); [System.Windows.Forms.SendKeys]::SendWait('{DEL}')
  if ([string]$text -ne '') { [System.Windows.Forms.Clipboard]::SetText([string]$text); [System.Windows.Forms.SendKeys]::SendWait('^v') }
  Start-Sleep -Milliseconds 150
  Write-Output ('SET ' + $key)
}
$oldClip = $null; try { $oldClip = [System.Windows.Forms.Clipboard]::GetText() } catch {}
Set-Field 'title' $cfg.title
Set-Field 'previewImage' $cfg.previewImage
Set-Field 'tags' $cfg.tags
Set-Field 'version' $cfg.version
Set-Field 'summary' $cfg.summary
Set-Field 'description' $cfg.description
if ($isUpdate) { Set-Field 'changeNotes' $cfg.changelog }
elseif ($cfg.changelog) { Write-Output 'WARN changelog ignored: first publish has no Change Notes field' }
if ($cfg.visibility) {
  # Closed QComboBox selects by keyboard search without opening its popup. Never Enter.
  $p = $fields['version']; Focus-Dialog
  Do-Click $p[0] $p[1]; Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait('{TAB}'); Start-Sleep -Milliseconds 150
  [System.Windows.Forms.SendKeys]::SendWait([string]$cfg.visibility); Start-Sleep -Milliseconds 200
  Write-Output 'SET visibility'
}
if ($cfg.categoryRow) {
  # Checkbox dropdown (not UIA-readable): open combo, tick the row, close by clicking a label.
  Focus-Dialog
  $p = P 287 229; Do-Click $p[0] $p[1]; Start-Sleep -Milliseconds 500
  if ($cfg.categoryShot) { Save-Shot @{X=$r.X; Y=$r.Y; Width=$r.Width; Height=[Math]::Min($r.Height + 120, 800)} $cfg.categoryShot }
  Focus-Dialog
  $y = 431 - (10 - [int]$cfg.categoryRow) * [double]$cfg.categoryRowH
  $p = P 287 $y; Do-Click $p[0] $p[1]; Start-Sleep -Milliseconds 300
  Focus-Dialog
  $p = P 40 229; Do-Click $p[0] $p[1]; Start-Sleep -Milliseconds 300
  Write-Output ('SET category row ' + $cfg.categoryRow)
}
if ($oldClip) { try { [System.Windows.Forms.Clipboard]::SetText($oldClip) } catch {} }
[EmcpIn]::SetCursorPos([int]($r.X + 40), [int]($r.Y + 15)) | Out-Null
Start-Sleep -Milliseconds 300
Save-Shot $r $cfg.screenshot
if ($cfg.pressPublish -eq $true) {
  $p = $publishPos; Focus-Dialog
  Do-Click $p[0] $p[1]; Write-Output 'PUBLISH_CLICKED'
}
Write-Output ('DONE ' + [int]$r.Width + 'x' + [int]$r.Height)
`;

/** After Publish: confirm "Publish Addon" (Yes not UIA-exposed -> click), then collect result dialogs. */
const PS_CONFIRM = `
param([int]$ProcId, [int]$TimeoutSec = 1800)
` + PS_COMMON + `
[EmcpIn]::Pid = [uint32]$ProcId
function Texts($w) { ($w.FindAll('Descendants', [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique) -join ' | ' }
$t = 0; $c = $null
while ($t -lt 60 -and -not $c) { $c = Get-TopWin $ProcId 'Publish Addon'; if (-not $c) { Start-Sleep -Seconds 1; $t++ } }
if (-not $c) { Write-Output 'NO_CONFIRM_WINDOW'; exit 0 }
Write-Output ('CONFIRM_TEXT ' + (Texts $c))
$h = [IntPtr]$c.Current.NativeWindowHandle; $r = $c.Current.BoundingRectangle
Assert-Fg $h
Do-Click ([int]($r.X + 237)) ([int]($r.Y + 107)); Write-Output 'YES_CLICKED'
Start-Sleep -Seconds 2
if (Get-TopWin $ProcId 'Publish Addon') { Write-Output 'CONFIRM_STILL_OPEN' }
# Result is read from the Workbench console.log by the caller; do not rely on dialogs.
Write-Output 'CONFIRM_DONE'
exit 0
$skip = @('Publish Project', 'Publish Addon')
$t = 0
while ($t -lt $TimeoutSec) {
  $pc = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $ProcId)
  $ws = $A::RootElement.FindAll('Children', $pc) | Where-Object { $_.Current.ClassName -ne 'ResourceManager' -and $_.Current.Name -notlike 'Enfusion Workbench*' -and $skip -notcontains $_.Current.Name -and $_.Current.Name -notmatch '(?i)progress|uploading' }
  foreach ($w in $ws) {
    $txt = $w.Current.Name + ' :: ' + (Texts $w)
    Write-Output ('RESULT ' + $txt)
    try { $w.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close() } catch { Write-Output 'DISMISS_FAILED' }
    if ($txt -match '(?i)success|published|uploaded|fail|error|denied|invalid') { exit 0 }
  }
  if (-not (Get-Process -Id $ProcId -ErrorAction SilentlyContinue)) { Write-Output 'EXITED'; exit 0 }
  Start-Sleep -Seconds 3; $t += 3
}
Write-Output 'RESULT_TIMEOUT'
`;

const PS_CLOSE = `
param([int]$ProcId)
` + PS_COMMON + `
$d = Get-Dialog $ProcId
if ($d) { $d.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Close(); Write-Output 'CLOSED' } else { Write-Output 'NO_DIALOG' }
`;

function scriptFile(name: string, body: string): string {
  mkdirSync(WORK_DIR, { recursive: true });
  const p = join(WORK_DIR, name);
  // BOM so Windows PowerShell 5.1 reads the file as UTF-8.
  writeFileSync(p, "﻿" + body, "utf8");
  return p;
}

function runPs(name: string, body: string, args: string[], timeoutMs = 60_000): Promise<string> {
  const file = scriptFile(name, body);
  return new Promise((res) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", file, ...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4_000_000 },
      (err, stdout, stderr) => {
        const out = (stdout || "").replace(/\r/g, "").trim();
        res(out || (stderr || "").trim() || (err ? `ERROR ${err.message}` : ""));
      }
    );
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function findWorkbenchPid(gproj: string): Promise<number | null> {
  const out = await runPs("find.ps1", PS_FIND, [gproj]);
  const m = out.match(/PID (\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

async function openDialog(pid: number): Promise<boolean> {
  if ((await runPs("has.ps1", PS_HAS_DIALOG, [String(pid)])).startsWith("DIALOG")) return true;
  const file = scriptFile("open.ps1", PS_OPEN);
  const opener = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, String(pid)],
    { windowsHide: true, stdio: "ignore" }
  );
  let ok = false;
  for (let i = 0; i < 15 && !ok; i++) {
    await sleep(1500);
    const s = await runPs("has.ps1", PS_HAS_DIALOG, [String(pid)]);
    ok = s.startsWith("DIALOG");
  }
  // The opener stays blocked in Invoke() while the modal is up: kill only our own process.
  try { opener.kill(); } catch { /* already gone */ }
  return ok;
}

/** Category dropdown rows (1-based). Row 10 = SCENARIOS_MP at dialog y≈431 (measured). */
const CATEGORIES = ["VEHICLES", "WEAPONS", "CHARACTERS", "EQUIPMENT", "COMPOSITIONS", "TERRAINS", "EFFECTS", "UI", "SCENARIOS_SP", "SCENARIOS_MP", "SYSTEMS", "MISC"] as const;
const CATEGORY_ROW_H = 18;

function gprojGuid(gproj: string): string | null {
  try { return readFileSync(gproj, "utf8").match(/GUID\s+"([0-9A-Fa-f]{16})"/)?.[1] ?? null; } catch { return null; }
}

function newestLogDir(after: number): string | null {
  try {
    const dirs = readdirSync(WB_LOGS_DIR).map((n) => join(WB_LOGS_DIR, n))
      .filter((d) => { try { return statSync(d).isDirectory() && statSync(d).mtimeMs >= after; } catch { return false; } })
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return dirs[0] ?? null;
  } catch { return null; }
}

/** Newest Workbench console.log (by file mtime), written at/after `after`. */
function newestConsoleLog(after: number): string | null {
  try {
    let best: { f: string; m: number } | null = null;
    for (const n of readdirSync(WB_LOGS_DIR)) {
      const f = join(WB_LOGS_DIR, n, "console.log");
      try { const m = statSync(f).mtimeMs; if (m >= after && (!best || m > best.m)) best = { f, m }; } catch { /* no log */ }
    }
    return best?.f ?? null;
  } catch { return null; }
}

/** Poll the newest console.log for the publish verdict. */
async function pollPublishLog(after: number, timeoutMs: number): Promise<{ verdict: "SUCCESS" | "FAILURE" | "TIMEOUT"; lines: string[] }> {
  const t0 = Date.now();
  let lines: string[] = [];
  while (Date.now() - t0 < timeoutMs) {
    const f = newestConsoleLog(after);
    if (f) {
      try {
        const all = readFileSync(f, "utf8").split(/\r?\n/);
        lines = all.filter((l) => /publish|workshop|upload/i.test(l)).slice(-15);
        if (all.some((l) => /Project uploaded successfully/i.test(l))) return { verdict: "SUCCESS", lines };
        const idx = all.map((l) => /Publishing project/i.test(l)).lastIndexOf(true);
        if (idx >= 0 && all.slice(idx).some((l) => /fail|error/i.test(l))) return { verdict: "FAILURE", lines };
      } catch { /* log being written */ }
    }
    await sleep(3000);
  }
  return { verdict: "TIMEOUT", lines };
}

function cliArgs(gproj: string, o: { version?: string; changelog?: string; previewImage?: string; screenshotsDir?: string; publishDir?: string }): string[] {
  const a = ["-gproj", gproj, "-publishAddon"];
  if (o.version) a.push("-publishAddonVersion", o.version);
  if (o.changelog) a.push("-publishAddonChangeNote", o.changelog);
  if (o.previewImage) a.push("-publishAddonPreviewImage", o.previewImage);
  if (o.screenshotsDir) a.push("-publishAddonScreenshots", o.screenshotsDir);
  if (o.publishDir) a.push("-publishAddonDir", o.publishDir);
  return a;
}

export function registerWbPublish(server: McpServer, config: Config): void {
  server.registerTool(
    "wb_publish",
    {
      description:
        "Prepare a Workshop publication of an addon. mode 'gui' (default, required for a FIRST publish): opens (or launches) the Workbench on the .gproj, opens File > Publish to Workshop and fills the dialog (title, preview image, tags, version, visibility, summary, description), then returns a screenshot path for review. " +
        "mode 'cli': builds the -publishAddon command line (UPDATES of an already-published addon only; changelog supported). " +
        "SAFETY: nothing is published unless dryRun=false AND confirm=true, which must only be set after the user explicitly approved this exact publication. Needs an unlocked desktop (mouse/keyboard input). Bohemia account must be linked in Workbench (File > User Profile).",
      inputSchema: {
        gprojPath: z.string().describe("Absolute path to the addon .gproj"),
        mode: z.enum(["gui", "cli"]).default("gui"),
        title: z.string().optional().describe("Workshop name (max 30 chars). Omit to keep the gproj title."),
        previewImage: z.string().optional().describe("Absolute path to the preview image (png/jpg)"),
        tags: z.string().optional().describe("Tags text as typed in the dialog"),
        version: z.string().optional().describe("Version, e.g. 1.0.0"),
        visibility: z.enum(["Public", "Unlisted", "Test"]).optional().describe("Dialog options are exactly Public / Unlisted / Test"),
        summary: z.string().optional(),
        description: z.string().optional(),
        changelog: z.string().optional().describe("Change note (updates only: pasted into the Change Notes field in gui mode; -publishAddonChangeNote in cli mode)"),
        screenshotsDir: z.string().optional().describe("Folder of screenshots (cli mode only)"),
        publishDir: z.string().optional().describe("Output dir for PAKs (cli mode, -publishAddonDir)"),
        category: z.enum(CATEGORIES).optional().describe("Workshop category (gui mode; checkbox dropdown ticked by click, verify on the screenshot)"),
        cliTimeoutSec: z.number().default(300).describe("cli mode: HARD max wait (s) for the publish; the process is killed on expiry. CLI is known to stall; prefer gui mode"),
        launch: z.boolean().default(true).describe("Launch a Workbench on the gproj if none is open on it"),
        closeDialog: z.boolean().default(false).describe("Close the dialog after the screenshot (dry-run test)"),
        dryRun: z.boolean().default(true),
        confirm: z.boolean().default(false).describe("Must be true (with dryRun=false) to actually press Publish / run the CLI publish. Only after explicit user approval."),
      },
    },
    async (p) => {
      const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
      const gproj = resolve(p.gprojPath);
      if (!existsSync(gproj)) return text(`gproj not found: ${gproj}`);
      if (p.title && p.title.length > 30) return text("title exceeds 30 characters (Workshop limit).");
      const exe = findWorkbenchExe(config.workbenchPath);
      if (!exe) return text(`Workbench exe not found under ${config.workbenchPath}`);
      const really = p.dryRun === false && p.confirm === true;

      if (p.mode === "cli") {
        const args = cliArgs(gproj, p);
        const cmd = `cd "${config.gamePath}" && "${exe}" ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`;
        if (!really) return text(`DRY RUN (cli, updates only — not for a first publish). Command that would run:\n${cmd}`);
        const t0 = Date.now();
        const child = spawn(exe, args, { cwd: config.gamePath, stdio: "ignore", windowsHide: true });
        const timeoutMs = p.cliTimeoutSec * 1000;
        const okRe = /Project uploaded successfully|publish(ing)?\s.*(success|finished|completed|done)|successfully (published|uploaded)|upload(ed)? (success|complete)/i;
        const errRe = /publish.*(fail|error)|upload.*(fail|error)|\(E\).*(publish|workshop|backend)/i;
        let verdict = "TIMEOUT"; let hits: string[] = [];
        const exited = new Promise<number | null>((r) => child.on("exit", (c) => r(c)));
        let code: number | null | undefined;
        while (Date.now() - t0 < timeoutMs) {
          code = await Promise.race([exited, sleep(5000).then(() => undefined)]);
          const dir = newestLogDir(t0 - 5000);
          if (dir && existsSync(join(dir, "console.log"))) {
            const lines = readFileSync(join(dir, "console.log"), "utf8").split(/\r?\n/);
            hits = lines.filter((l) => /publish|workshop|upload/i.test(l)).slice(-15);
            if (lines.some((l) => errRe.test(l))) verdict = "FAILURE";
            else if (lines.some((l) => okRe.test(l))) verdict = "SUCCESS";
          }
          if (code !== undefined || verdict !== "TIMEOUT") break;
        }
        // The Diag exe may not self-quit: kill only the process we spawned.
        if (code === undefined && child.exitCode === null) { try { child.kill(); } catch { /* gone */ } }
        const guid = gprojGuid(gproj);
        const stall = verdict === "TIMEOUT"
          ? `ERROR: CLI publish timed out after ${p.cliTimeoutSec}s (known stall at "Pending workshop invites request done" without packing). Workbench process killed. CLI mode is unreliable: use mode 'gui' (reliable path, also supports updates + changelog).`
          : "";
        return text([stall, `CLI publish ${verdict} (PID ${child.pid}, exit ${code ?? "killed/none"}).`,
          verdict === "SUCCESS" && guid ? `Workshop ID: ${guid} — https://reforger.armaplatform.com/workshop/${guid}` : "",
          cmd, "Log lines:", ...hits].filter(Boolean).join("\n"));
      }

      const log: string[] = [];
      let pid = await findWorkbenchPid(gproj);
      if (pid) log.push(`Using running Workbench PID ${pid}.`);
      else {
        if (!p.launch) return text("No Workbench open on this gproj (launch=false).");
        const addonDirs = [join(config.gamePath, "addons"), join(homedir(), "Documents", "My Games", "ArmaReforger", "addons")].filter((d) => existsSync(d));
        const child = spawn(exe, ["-gproj", gproj, ...(addonDirs.length ? ["-addonsDir", addonDirs.join(",")] : [])], { cwd: config.gamePath, detached: true, stdio: "ignore" });
        child.unref();
        pid = child.pid ?? null;
        if (!pid) return text("Failed to launch Workbench.");
        log.push(`Launched Workbench PID ${pid} (close it yourself when done).`);
      }
      const ready = await runPs("wait.ps1", PS_WAIT_MAIN, [String(pid), "240"], 260_000);
      if (!ready.startsWith("READY")) return text(log.concat(`Workbench window not ready: ${ready}`).join("\n"));

      if (!(await openDialog(pid))) return text(log.concat("Could not open File > Publish to Workshop dialog.").join("\n"));
      log.push("Publish dialog open.");

      const shot = join(WORK_DIR, `publish_${Date.now()}.png`);
      const cfgPath = join(WORK_DIR, "fill.json");
      writeFileSync(cfgPath, JSON.stringify({
        title: p.title, previewImage: p.previewImage, tags: p.tags, version: p.version,
        visibility: p.visibility, summary: p.summary, description: p.description, changelog: p.changelog,
        screenshot: shot, pressPublish: really,
        categoryRow: p.category ? CATEGORIES.indexOf(p.category) + 1 : 0, categoryRowH: CATEGORY_ROW_H,
        categoryShot: p.category ? join(WORK_DIR, `category_${Date.now()}.png`) : undefined,
      }), "utf8");
      const out = await runPs("fill.ps1", PS_FILL, [String(pid), cfgPath], 120_000);
      log.push(out);
      if (out.includes("ABORT_FOREGROUND")) return text(log.concat("ABORTED: Workbench could not be brought to the foreground; no further clicks sent.").join("\n"));

      if (really && out.includes("PUBLISH_CLICKED")) {
        const tPub = Date.now() - 10_000;
        const res = await runPs("confirm.ps1", PS_CONFIRM, [String(pid), "1800"], 120_000);
        log.push(res);
        if (res.includes("ABORT_FOREGROUND")) return text(log.concat("PUBLISH ABORTED (foreground lost).").join("\n"));
        // Verdict comes from the Workbench console.log, not from dialogs (NO_CONFIRM_WINDOW is not fatal).
        const r = await pollPublishLog(tPub, 1_800_000);
        log.push(...r.lines);
        const guid = gprojGuid(gproj);
        log.push(r.verdict === "SUCCESS" ? `PUBLISH SUCCESS. Workshop ID: ${guid} - https://reforger.armaplatform.com/workshop/${guid}`
          : r.verdict === "FAILURE" ? "PUBLISH FAILED (see log lines above)." : "Publish result unclear (log timeout) - check Workbench / Workshop page.");
        return text(log.join("\n"));
      }

      if (!really && p.closeDialog) log.push(await runPs("close.ps1", PS_CLOSE, [String(pid)]));
      log.push(
        really
          ? "Publish was pressed. Check the Workbench for login prompts / upload progress."
          : `DRY RUN: dialog filled, NOT published. Review the screenshot: ${shot}. Category, License, Contributors and Screenshots are left to the user. To publish, the user clicks Publish in Workbench (or re-run with dryRun=false, confirm=true after explicit approval).`
      );
      return text(log.join("\n"));
    }
  );
}
