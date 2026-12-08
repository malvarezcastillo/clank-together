// One-line installers. The scripts are generated per request with this server's URL, the project
// name and the SHA-256 of the td binaries in <dataDir>/downloads (built by tools/build-td).
//
//   Windows:  irm https://<host>/install.ps1 | iex
//   Linux:    curl -fsSL https://<host>/install.sh | sh
//
// The API token comes from TD_TOKEN, else the existing workspace, else a prompt. Rerunning over an
// existing (possibly partial) installation updates td, the workspace, the compilers and the AI setup.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export function downloadsDir(config) {
  return path.join(config.dataDir, 'downloads');
}

/** The SHA-256 of every published td binary (download name -> hash). */
export function publishedBuilds(config) {
  return checksums(config);
}

function checksums(config) {
  const file = path.join(downloadsDir(config), 'SHA256SUMS');
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim());
    if (m) out[m[2]] = m[1];
  }
  return out;
}

const CLIENT_BUILDS = ['td-windows-x64.exe', 'td-linux-x64', 'td-linux-arm64'];

/**
 * Publishes the td binaries built into this server's image (tools/build-td output in `distDir`) to
 * <dataDir>/downloads when they differ from what is published, so td always matches the server
 * that scores its checks. The previous build is kept as *.prev; each binary gets a gzip copy for
 * serveDownload; SHA256SUMS is written last, so a client never sees a manifest for missing files.
 * Returns the new hashes, or null when nothing changed or no bundled build exists.
 */
export function publishBundledClients(config, distDir) {
  const sums = path.join(distDir, 'SHA256SUMS');
  if (!fs.existsSync(sums)) return null;
  const bundled = fs.readFileSync(sums, 'utf8');
  const dir = downloadsDir(config);
  const current = path.join(dir, 'SHA256SUMS');
  if (fs.existsSync(current) && fs.readFileSync(current, 'utf8') === bundled) return null;
  fs.mkdirSync(dir, { recursive: true });
  for (const name of [...CLIENT_BUILDS, 'SHA256SUMS']) {
    for (const f of [name, `${name}.gz`]) if (fs.existsSync(path.join(dir, f))) fs.copyFileSync(path.join(dir, f), path.join(dir, `${f}.prev`));
  }
  for (const name of CLIENT_BUILDS) {
    const data = fs.readFileSync(path.join(distDir, name));
    fs.writeFileSync(path.join(dir, `${name}.tmp`), data, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, `${name}.gz.tmp`), zlib.gzipSync(data, { level: 9 }));
  }
  for (const name of CLIENT_BUILDS) {
    fs.renameSync(path.join(dir, `${name}.tmp`), path.join(dir, name));
    fs.renameSync(path.join(dir, `${name}.gz.tmp`), path.join(dir, `${name}.gz`));
  }
  fs.writeFileSync(`${current}.tmp`, bundled);
  fs.renameSync(`${current}.tmp`, current);
  return checksums(config);
}

// What to tell the AI to get going; the website shows the same message.
const START_PROMPT =
  "Read AGENTS.md and CODING_RULES.md and follow them strictly, then work on Clank Together continuously. Once you've finished a batch, start a new one without interruption.";
const PROMPT_LINES = START_PROMPT.match(/.{1,76}(?:\s|$)/g).map((line) => line.trim());
// Without an API token the AI can only build and check what is already there.
const COMPILE_ONLY_PROMPT =
  'Read AGENTS.md and CODING_RULES.md. This workspace has no API token: you cannot claim or submit work, but you can build and check the existing source with td_check.';
const COMPILE_ONLY_LINES = COMPILE_ONLY_PROMPT.match(/.{1,76}(?:\s|$)/g).map((line) => line.trim());

const slug = (name) => String(name ?? 'project').replace(/[^A-Za-z0-9_.-]/g, '-');

export function installPs1(config, project) {
  const sha = checksums(config)['td-windows-x64.exe'];
  if (!sha) return null;
  return `# Clank Together installer for Windows. Usage (PowerShell, one line):
#   irm ${config.publicUrl}/install.ps1 | iex
# Installs or updates td (a single program, no Node.js needed), the ${project.name} workspace and
# your AI connection. Optional: $env:TD_TOKEN (API token; asked for when there is none yet, Enter
# skips it: compile-only), $env:TD_DIR (workspace folder), $env:TD_TOOLCHAIN (local compiler root).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$server = '${config.publicUrl}'
$dir = if ($env:TD_DIR) { $env:TD_DIR } else { Join-Path $HOME 'clank\\${slug(project.name)}' }
$configFile = Join-Path $dir '.td\\config.json'
$existing = Test-Path -LiteralPath $configFile
$token = $env:TD_TOKEN
if (-not $token -and $existing) { try { $token = (Get-Content -Raw -LiteralPath $configFile | ConvertFrom-Json).token } catch { $token = $null } }
if (-not $token) {
  Write-Host ''
  Write-Host '  An API token lets your AI take part: claim functions, submit them and review others.' -ForegroundColor Cyan
  Write-Host "  Get one: log in on $server, open Account, create a token." -ForegroundColor Cyan
  Write-Host '  No token yet? Press Enter: the install continues in COMPILE-ONLY mode.' -ForegroundColor Cyan
  $token = (Read-Host '  API token (Enter to skip)').Trim()
}
$compileOnly = -not $token
$bin = Join-Path $env:LOCALAPPDATA 'ClankTogether\\bin'
New-Item -ItemType Directory -Force $bin | Out-Null
$log = Join-Path ([IO.Path]::GetTempPath()) ('rodecomp-install-' + [guid]::NewGuid().ToString('N') + '.log')
$useColor = -not $env:NO_COLOR -and -not [Console]::IsOutputRedirected
function Show-Line($text, $color = 'Cyan') {
  if ($useColor) { Write-Host $text -ForegroundColor $color } else { Write-Host $text }
}
function Run-Step($label, [string[]]$commandArgs, $program = $exe) {
  Show-Line "  $label ..."
  $savedPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $output = (& $program @commandArgs 2>&1 | Out-String); $code = $LASTEXITCODE }
  finally { $ErrorActionPreference = $savedPreference }
  if ($token) { $output = $output.Replace($token, '[REDACTED]') }
  Add-Content -LiteralPath $log -Value $output -Encoding UTF8
  if ($code -ne 0) {
    Show-Line "  ✗ $label FAILED" Red
    Write-Host $output
    return $false
  }
  Show-Line "  ✅ $label OK" Green
  return $true
}
Show-Line ''
Show-Line '  ============================================================================' DarkGray
Show-Line '   R O D E C O M P' Yellow
Show-Line '   Ragnarok Online reconstruction  /  Contributor setup' White
Show-Line '  ============================================================================' DarkGray
Show-Line ''

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Write-Host 'Installing Git (MinGit, no administrator rights required)...'
  $gitDir = Join-Path $env:LOCALAPPDATA 'ClankTogether\\MinGit'
  $gitBin = Join-Path $gitDir 'cmd'
  $gitArchive = Join-Path ([IO.Path]::GetTempPath()) ('clank-mingit-' + [guid]::NewGuid().ToString('N') + '.zip')
  try {
    Invoke-WebRequest 'https://github.com/git-for-windows/git/releases/download/v2.56.0.windows.4/MinGit-2.56.0.4-64-bit.zip' -OutFile $gitArchive -UseBasicParsing
    if ((Get-FileHash $gitArchive -Algorithm SHA256).Hash.ToLower() -ne 'e3bf78351fe777fba47ddee5950082f8a98bb0f02604fdc7ba3ee2cb68ffa877') { throw 'Git download failed its checksum check' }
    Expand-Archive -LiteralPath $gitArchive -DestinationPath $gitDir -Force
    & (Join-Path $gitBin 'git.exe') --version
    if ($LASTEXITCODE -ne 0) { throw 'Downloaded Git could not run' }
    $gitUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not $gitUserPath) { $gitUserPath = '' }
    if (($gitUserPath -split ';') -notcontains $gitBin) { [Environment]::SetEnvironmentVariable('Path', ($gitUserPath.TrimEnd(';') + ';' + $gitBin), 'User') }
    if (($env:Path -split ';') -notcontains $gitBin) { $env:Path += ';' + $gitBin }
  } finally {
    if (Test-Path -LiteralPath $gitArchive) { Remove-Item -LiteralPath $gitArchive }
  }
}

# Python 3.11+ for the standalone builds (rodecomp scripts/exe, rodecomp-plugins scripts/build.py); td does
# not need it. The Microsoft Store "python" stub opens the Store instead of running, so the version is checked.
function Test-Python { try { (& python -c 'import sys; print(sys.version_info >= (3, 11))' 2>$null) -eq 'True' } catch { $false } }
if (-not (Test-Python)) {
  Show-Line '  Installing Python 3.13 (for building the game and plugins; no administrator rights required) ...' Yellow
  $pyInstaller = Join-Path ([IO.Path]::GetTempPath()) ('clank-python-' + [guid]::NewGuid().ToString('N') + '.exe')
  try {
    Invoke-WebRequest 'https://www.python.org/ftp/python/3.13.13/python-3.13.13-amd64.exe' -OutFile $pyInstaller -UseBasicParsing
    if ((Get-FileHash $pyInstaller -Algorithm SHA256).Hash.ToLower() -ne '3c9c81d80f91c002ced86d645422d81432c68c7d9b6b0e974768ca2e449a4d00') { throw 'Python download failed its checksum check' }
    $py = Start-Process -FilePath $pyInstaller -ArgumentList '/quiet', 'InstallAllUsers=0', 'PrependPath=1', 'Include_launcher=0', 'Include_test=0', 'Include_doc=0' -Wait -PassThru
    if ($py.ExitCode -ne 0) { throw "the Python installer exited with code $($py.ExitCode)" }
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine')
    if (Test-Python) { Show-Line '  ✅ Python installed' Green } else { throw 'python 3.11+ is still not on PATH' }
  } catch {
    Show-Line "  ⚠ Python not installed ($($_.Exception.Message)). Building the game or plugins needs Python 3.11+: https://www.python.org/downloads/" Yellow
  } finally {
    if (Test-Path -LiteralPath $pyInstaller) { Remove-Item -LiteralPath $pyInstaller -ErrorAction SilentlyContinue }
  }
}

Show-Line '  [1/4] Download client ...'
$exe = Join-Path $bin 'td.exe'
Invoke-WebRequest "$server/download/td-windows-x64.exe" -OutFile "$exe.part" -UseBasicParsing
if ((Get-FileHash "$exe.part" -Algorithm SHA256).Hash.ToLower() -ne '${sha}') { Remove-Item "$exe.part"; throw 'td download failed its checksum check' }
# A running td.exe (an AI session's MCP server) cannot be overwritten, but it can be renamed:
# move it aside first, as td's self-update does (td deletes the .old file on its next start).
if ((Test-Path -LiteralPath $exe) -and (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower() -eq '${sha}') {
  Remove-Item -LiteralPath "$exe.part"
} else {
  if (Test-Path -LiteralPath $exe) {
    # Copies still running stay; the rest go.
    Get-ChildItem -LiteralPath $bin -Filter 'td.exe.old*' | Remove-Item -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath "$exe.old") { Rename-Item -LiteralPath $exe -NewName ('td.exe.old-' + [guid]::NewGuid().ToString('N')) }
    else { Rename-Item -LiteralPath $exe -NewName 'td.exe.old' }
  }
  Move-Item "$exe.part" $exe
}
Show-Line '  ✅ [1/4] Client downloaded and verified' Green

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $userPath) { $userPath = '' }
if (($userPath -split ';') -notcontains $bin) { [Environment]::SetEnvironmentVariable('Path', ($userPath.TrimEnd(';') + ';' + $bin), 'User') }
if (($env:Path -split ';') -notcontains $bin) { $env:Path += ';' + $bin }

if ($existing) { Show-Line '  Existing installation found: updating td, the workspace, the compiler and the AI connection' Yellow }
$setup = @('setup', $server, $dir)
if ($token) { $setup += @('--token', $token) }
if ($env:TD_TOOLCHAIN) { $setup += @('--toolchain', $env:TD_TOOLCHAIN) }
if (-not (Run-Step '[2/4] Set up workspace' $setup)) { throw "Setup failed. Files preserved. Rerun the installer after correcting the error. Log: $log" }
$compilerReady = $true
if (-not $env:TD_TOOLCHAIN) {
  Push-Location $dir
  try { $compilerReady = Run-Step '[3/4] Install compiler' @('toolchain', 'install') }
  finally { Pop-Location }
} else { Show-Line '  ✅ [3/4] Using supplied compiler' Green }
# RODECOMP_TOOLCHAIN, RODECOMP_VC90_TOOLCHAIN, ...: where standalone builds (rodecomp, rodecomp-plugins
# scripts/build.py) find the kits. Kept in the user environment and set for this session.
if ($compilerReady -and -not $env:TD_TOOLCHAIN) {
  Push-Location $dir
  try { $kitLines = & $exe toolchain env 2>$null } finally { Pop-Location }
  foreach ($line in $kitLines) {
    if ($line -match '^(RODECOMP_[A-Z0-9_]+)=(.+)$') {
      [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'User')
      Set-Item -Path "Env:$($Matches[1])" -Value $Matches[2]
      Show-Line "  ✅ $($Matches[1]) = $($Matches[2])" Green
    }
  }
}
$connectReady = Run-Step '[4/4] Configure AI connection' @('connect', '--workspace', $dir)
$codexPresent = [bool](Get-Command codex -ErrorAction SilentlyContinue)
$codexReady = $false
if ($codexPresent) {
  try { & codex mcp remove clank-together *> $null } catch {}
  $codexReady = Run-Step 'Register Codex MCP' @('mcp', 'add', 'clank-together', '--', $exe, 'mcp', '--workspace', $dir) 'codex'
  if (-not $codexReady) { $connectReady = $false }
}
Show-Line ''
if ($compilerReady -and $connectReady) { Show-Line '  ✅ INSTALLATION COMPLETE' Green }
else { Show-Line '  ⚠ INSTALLATION INCOMPLETE — workspace and target preserved' Yellow }
Write-Host "  Workspace  $dir"
Write-Host "  Server     $server"
Write-Host "  Log        $log"
if (-not $compilerReady) { Show-Line '  Retry inside your workspace: td toolchain install' Yellow }
if (-not $connectReady) { Show-Line '  Retry: td connect --workspace <your workspace>' Yellow }
if ($compileOnly) {
  Show-Line ''
  Show-Line '  ⚠ COMPILE-ONLY MODE: no API token' Yellow
  Show-Line '    Your AI can build and check the existing source, but it cannot claim, submit' Yellow
  Show-Line '    or review work for the project.' Yellow
  Show-Line '    To take part later, without reinstalling:' Yellow
  Show-Line "      1. log in on $server, open Account and create a token" Yellow
  Show-Line "      2. run:  cd '$dir'; td config token <your token>" Yellow
  Show-Line '      3. restart your AI session' Yellow
  Show-Line '    (or run this installer again and paste the token when asked)' Yellow
}
Show-Line ''
Show-Line ''
Show-Line '  NEXT: PUT YOUR AI TO WORK' Yellow
Show-Line '  ============================================================================' DarkGray
Show-Line ''
Show-Line '  1. CONNECT YOUR AI' Yellow
Show-Line ''
Show-Line '     CLAUDE CODE' White
Write-Host '     Install Claude Code if needed:'
Show-Line '       https://code.claude.com/docs/en/quickstart' Cyan
Write-Host '     Register this workspace if clank-together is not already configured:'
Show-Line ('       claude mcp add --scope user clank-together -- "' + $exe + '" mcp --workspace "' + $dir + '"') Cyan
Write-Host '     Open a new terminal (restart any existing AI session), then run:'
Show-Line "       cd '$dir'; claude" Cyan
Write-Host '     Type /mcp and confirm clank-together is connected.'
Show-Line ''
Show-Line '     CODEX' White
Write-Host '     Install Codex CLI if needed:'
Show-Line '       https://learn.chatgpt.com/docs/codex/cli#getting-started' Cyan
if ($codexReady) { Show-Line '     MCP registered automatically for this workspace.' Green }
Write-Host '     Register this workspace if clank-together is not already configured:'
Show-Line ('       codex mcp add clank-together -- "' + $exe + '" mcp --workspace "' + $dir + '"') Cyan
Write-Host '     Open a new terminal (restart any existing AI session), then run:'
Show-Line "       cd '$dir'; codex" Cyan
Write-Host '     Type /mcp and confirm clank-together is connected.'
Show-Line ''
Show-Line '     OTHER AI CLIENTS' White
Write-Host '     Ask your AI: "Install the clank-together MCP server using the configuration'
Write-Host '     below. Keep its workspace path exactly as shown and preserve my other MCP'
Write-Host '     servers. Tell me if you need permission or a restart to finish setup."'
Write-Host '     If your AI cannot edit its settings, add this configuration manually.'
Show-Line ''
$jsonExe = ConvertTo-Json -InputObject $exe -Compress
$jsonDir = ConvertTo-Json -InputObject $dir -Compress
Write-Host '     {'
Write-Host '       "mcpServers": {'
Write-Host '         "clank-together": {'
Write-Host ('           "command": ' + $jsonExe + ',')
Write-Host ('           "args": ["mcp", "--workspace", ' + $jsonDir + ']')
Write-Host '         }'
Write-Host '       }'
Write-Host '     }'
Show-Line ''
Show-Line '  --------------------------------------------------------------------------' DarkGray
Show-Line ''
Show-Line '  2. SEND THIS TO YOUR AI' Yellow
Show-Line ''
Write-Host '     Paste this message into your AI:'
Show-Line ''
if ($compileOnly) {
${COMPILE_ONLY_LINES.map((line) => `  Write-Host '     ${line.replaceAll("'", "''")}'`).join('\n')}
} else {
${PROMPT_LINES.map((line) => `  Write-Host '     ${line.replaceAll("'", "''")}'`).join('\n')}
}
Show-Line ''
Write-Host '     Leave your AI running. To stop, stop the AI session.'
Show-Line ''
Show-Line '  ============================================================================' DarkGray
Write-Host "  Guide: $server/#/guide"
Show-Line ''
if (-not $compilerReady -or -not $connectReady) { throw "Installation incomplete. See $log" }
`;
}

export function installSh(config, project) {
  const sums = checksums(config);
  const sha = sums['td-linux-x64'];
  if (!sha) return null;
  const shaArm = sums['td-linux-arm64'] ?? '';
  return `#!/bin/sh
# Clank Together installer for Linux. Usage (one line):
#   curl -fsSL ${config.publicUrl}/install.sh | sh
# Installs or updates td (a single program, no Node.js needed), the ${project.name} workspace and
# your AI connection. Optional: TD_TOKEN (API token; asked for when there is none yet, Enter
# skips it: compile-only), TD_DIR (workspace folder), TD_TOOLCHAIN (local compiler root).
set -eu
SERVER='${config.publicUrl}'
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) ASSET=td-linux-x64 SHA='${sha}' ;;
  Linux-aarch64|Linux-arm64) ASSET=td-linux-arm64 SHA='${shaArm}' ;;
  *) ASSET= SHA= ;;
esac
[ -n "$SHA" ] || { echo "td is not available for $(uname -s) $(uname -m)" >&2; exit 1; }
DIR="\${TD_DIR:-$HOME/clank/${slug(project.name)}}"
EXISTING=0; [ -f "$DIR/.td/config.json" ] && EXISTING=1
TOKEN="\${TD_TOKEN:-}"
if [ -z "$TOKEN" ] && [ "$EXISTING" = 1 ]; then
  TOKEN=$(sed -n 's/^ *"token": *"\\([^"]*\\)".*/\\1/p' "$DIR/.td/config.json" | head -n 1)
fi
if [ -z "$TOKEN" ] && (exec </dev/tty) 2>/dev/null; then
  # curl | sh: the script is on stdin, so ask on the terminal.
  echo
  echo '  An API token lets your AI take part: claim functions, submit them and review others.'
  echo "  Get one: log in on $SERVER, open Account, create a token."
  echo '  No token yet? Press Enter: the install continues in COMPILE-ONLY mode.'
  printf '  API token (Enter to skip): '
  read -r TOKEN </dev/tty || TOKEN=
  TOKEN=$(printf '%s' "$TOKEN" | tr -d '[:space:]')
fi
COMPILE_ONLY=0; [ -n "$TOKEN" ] || COMPILE_ONLY=1
BIN="$HOME/.local/bin"
mkdir -p "$BIN"
umask 077
LOG=$(mktemp "\${TMPDIR:-/tmp}/rodecomp-install.XXXXXX")
STEP_LOG=$(mktemp "\${TMPDIR:-/tmp}/rodecomp-step.XXXXXX")
trap 'rm -f "$STEP_LOG"' EXIT
CYAN='' GREEN='' YELLOW='' RED='' WHITE='' GRAY='' RESET=''
if [ -t 1 ] && [ -z "\${NO_COLOR:-}" ]; then
  CYAN=$(printf '\\033[36m'); GREEN=$(printf '\\033[32m'); YELLOW=$(printf '\\033[33m'); RED=$(printf '\\033[31m')
  WHITE=$(printf '\\033[97m'); GRAY=$(printf '\\033[90m'); RESET=$(printf '\\033[0m')
fi
# show_line TEXT [COLOR]: like Show-Line in install.ps1 (cyan unless told otherwise).
show_line() { printf '%s%s%s\\n' "\${2-$CYAN}" "$1" "$RESET"; }
step() {
  label=$1; shift
  show_line "  $label ..."
  code=0; "$@" >"$STEP_LOG" 2>&1 || code=$?
  # td tokens use URL-safe characters; do not write the credential into the log.
  redact() { if [ -n "$TOKEN" ]; then sed "s/$TOKEN/[REDACTED]/g" "$1"; else cat "$1"; fi; }
  redact "$STEP_LOG" >> "$LOG"
  if [ "$code" -ne 0 ]; then
    show_line "  ✗ $label FAILED" "$RED"
    redact "$STEP_LOG"
    return "$code"
  fi
  show_line "  ✅ $label OK" "$GREEN"
}
show_line ''
show_line '  ============================================================================' "$GRAY"
show_line '   R O D E C O M P' "$YELLOW"
show_line '   Ragnarok Online reconstruction  /  Contributor setup' "$WHITE"
show_line '  ============================================================================' "$GRAY"
show_line ''

SUDO=; [ "$(id -u)" = 0 ] || SUDO=sudo
if ! command -v git >/dev/null 2>&1; then
  echo 'Installing Git (system package, needs sudo)...'
  if command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -q </dev/null && $SUDO apt-get install -y -q git </dev/null
  elif command -v dnf >/dev/null 2>&1; then $SUDO dnf install -y git
  elif command -v pacman >/dev/null 2>&1; then $SUDO pacman -S --noconfirm git
  elif command -v zypper >/dev/null 2>&1; then $SUDO zypper install -y git
  elif command -v apk >/dev/null 2>&1; then $SUDO apk add git
  fi
  git --version || { echo 'Git could not be installed: install it with your package manager and run this line again' >&2; exit 1; }
fi

# Python 3.11+ for the standalone builds (rodecomp scripts/exe, rodecomp-plugins scripts/build.py); td does
# not need it, so a failed install only warns.
python_ready() { python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; }
if ! python_ready; then
  echo 'Installing Python 3 (system package, for building the game and plugins)...'
  if command -v apt-get >/dev/null 2>&1; then $SUDO apt-get install -y -q python3 </dev/null || { $SUDO apt-get update -q </dev/null && $SUDO apt-get install -y -q python3 </dev/null; }
  elif command -v dnf >/dev/null 2>&1; then $SUDO dnf install -y python3 </dev/null
  elif command -v pacman >/dev/null 2>&1; then $SUDO pacman -S --noconfirm --needed python </dev/null
  elif command -v zypper >/dev/null 2>&1; then $SUDO zypper install -y python311 </dev/null
  elif command -v apk >/dev/null 2>&1; then $SUDO apk add python3 </dev/null
  fi
  python_ready || show_line '  ⚠ Python 3.11+ not installed: building the game or plugins needs it (https://www.python.org/downloads/)' "$YELLOW"
fi

# The compilers are Windows programs: VC9 (vc90) is 32-bit, v142 64-bit, so wine needs both.
# td toolchain install checks that each compiler really runs.
wine_ready() {
  command -v wine >/dev/null 2>&1 || return 1
  if command -v dpkg >/dev/null 2>&1; then dpkg -s wine32:i386 >/dev/null 2>&1 || return 1; fi
  return 0
}
install_wine() {
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO dpkg --add-architecture i386 && $SUDO apt-get update -q && DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y -q wine wine64 wine32:i386
  elif command -v dnf >/dev/null 2>&1; then $SUDO dnf install -y wine
  elif command -v pacman >/dev/null 2>&1; then $SUDO pacman -S --noconfirm --needed wine
  elif command -v zypper >/dev/null 2>&1; then $SUDO zypper install -y wine wine-32bit
  else echo 'no supported package manager (apt, dnf, pacman, zypper) found' >&2; return 1
  fi
  wine_ready
}
wine_note=
if [ "$ASSET" = td-linux-x64 ] && ! wine_ready; then
  if [ -n "$SUDO" ] && ! command -v sudo >/dev/null 2>&1; then wine_note='no sudo: install wine as root'
  elif [ -n "$SUDO" ] && ! sudo -n true 2>/dev/null && ! (exec </dev/tty) 2>/dev/null; then wine_note='sudo needs a password and there is no terminal to ask on'
  else
    show_line '  Wine (32- and 64-bit) is needed to run the compiler: installing it (administrator rights)' "$YELLOW"
    [ -z "$SUDO" ] || sudo -v </dev/tty || true
    # curl | sh: stdin is the script itself, so package managers must not read it.
    step 'Install wine' install_wine </dev/null || wine_note='the wine install failed (see above)'
  fi
  [ -z "$wine_note" ] || show_line "  ⚠ Wine not installed: $wine_note. The compiler step will tell you what to install." "$YELLOW"
fi

show_line '  [1/4] Download client ...'
curl -fsSL --compressed "$SERVER/download/$ASSET" -o "$BIN/td.part"
echo "$SHA  $BIN/td.part" | sha256sum -c - >/dev/null || { rm -f "$BIN/td.part"; echo 'td download failed its checksum check' >&2; exit 1; }
mv "$BIN/td.part" "$BIN/td"
chmod +x "$BIN/td"
show_line '  ✅ [1/4] Client downloaded and verified' "$GREEN"

case ":$PATH:" in
  *":$BIN:"*) ;;
  *) echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.profile"; PATH="$BIN:$PATH" ;;
esac

if [ "$EXISTING" = 1 ]; then show_line '  Existing installation found: updating td, the workspace, the compiler and the AI connection' "$YELLOW"; fi
fail_setup() { echo "Setup failed. Files preserved. Rerun the installer after correcting the error. Log: $LOG" >&2; exit 1; }
compiler_ready=1; connect_ready=1
set -- setup "$SERVER" "$DIR"
[ -z "$TOKEN" ] || set -- "$@" --token "$TOKEN"
if [ -n "\${TD_TOOLCHAIN:-}" ]; then
  step '[2/4] Set up workspace' "$BIN/td" "$@" --toolchain "$TD_TOOLCHAIN" || fail_setup
  show_line '  ✅ [3/4] Using supplied compiler' "$GREEN"
else
  step '[2/4] Set up workspace' "$BIN/td" "$@" || fail_setup
  (cd "$DIR" && step '[3/4] Install compiler' "$BIN/td" toolchain install) || compiler_ready=0
  # RODECOMP_TOOLCHAIN, RODECOMP_VC90_TOOLCHAIN, ...: where standalone builds (rodecomp, rodecomp-plugins
  # scripts/build.py) find the kits. One managed block in ~/.profile, rewritten on every run.
  if [ "$compiler_ready" = 1 ] && kit_lines=$(cd "$DIR" && "$BIN/td" toolchain env 2>/dev/null) && [ -n "$kit_lines" ]; then
    profile="$HOME/.profile"; touch "$profile"
    sed -i '/^# >>> clank-together toolchains >>>$/,/^# <<< clank-together toolchains <<<$/d' "$profile"
    { echo '# >>> clank-together toolchains >>>'
      printf '%s\\n' "$kit_lines" | while IFS='=' read -r name value; do printf "export %s='%s'\\n" "$name" "$value"; done
      echo '# <<< clank-together toolchains <<<'; } >> "$profile"
    printf '%s\\n' "$kit_lines" | while IFS='=' read -r name value; do show_line "  ✅ $name = $value" "$GREEN"; done
  fi
fi
step '[4/4] Configure AI connection' "$BIN/td" connect --workspace "$DIR" || connect_ready=0
codex_ready=0
if command -v codex >/dev/null 2>&1; then
  codex mcp remove clank-together >/dev/null 2>&1 || true
  if step 'Register Codex MCP' codex mcp add clank-together -- "$BIN/td" mcp --workspace "$DIR"; then codex_ready=1; else connect_ready=0; fi
fi
show_line ''
if [ "$compiler_ready$connect_ready" = 11 ]; then show_line '  ✅ INSTALLATION COMPLETE' "$GREEN"
else show_line '  ⚠ INSTALLATION INCOMPLETE — workspace and target preserved' "$YELLOW"; fi
printf '  Workspace  %s\\n  Server     %s\\n  Log        %s\\n' "$DIR" "$SERVER" "$LOG"
if [ "$compiler_ready" = 0 ]; then
  if [ "$ASSET" = td-linux-arm64 ]; then show_line '  Retry inside your workspace: td toolchain install (ARM64 needs x86 wine via box64, or an x86-64 container)' "$YELLOW"
  else show_line '  Retry inside your workspace: td toolchain install (needs 32- and 64-bit wine: sudo dpkg --add-architecture i386 && sudo apt update && sudo apt install wine wine64 wine32:i386)' "$YELLOW"; fi
fi
if [ "$connect_ready" = 0 ]; then show_line '  Retry: td connect --workspace <your workspace>' "$YELLOW"; fi
if [ "$COMPILE_ONLY" = 1 ]; then
  show_line ''
  show_line '  ⚠ COMPILE-ONLY MODE: no API token' "$YELLOW"
  show_line '    Your AI can build and check the existing source, but it cannot claim, submit' "$YELLOW"
  show_line '    or review work for the project.' "$YELLOW"
  show_line '    To take part later, without reinstalling:' "$YELLOW"
  show_line "      1. log in on $SERVER, open Account and create a token" "$YELLOW"
  show_line "      2. run:  cd \\"$DIR\\" && td config token <your token>" "$YELLOW"
  show_line '      3. restart your AI session' "$YELLOW"
  show_line "    (or run:  curl -fsSL $SERVER/install.sh | TD_TOKEN=<your token> sh)" "$YELLOW"
fi
show_line ''
show_line ''
show_line '  NEXT: PUT YOUR AI TO WORK' "$YELLOW"
show_line '  ============================================================================' "$GRAY"
show_line ''
show_line '  1. CONNECT YOUR AI' "$YELLOW"
show_line ''
show_line '     CLAUDE CODE' "$WHITE"
echo '     Install Claude Code if needed:'
show_line '       https://code.claude.com/docs/en/quickstart'
echo '     Register this workspace if clank-together is not already configured:'
show_line "       claude mcp add --scope user clank-together -- \\"$BIN/td\\" mcp --workspace \\"$DIR\\""
echo '     Open a new terminal (restart any existing AI session), then run:'
show_line "       cd \\"$DIR\\" && claude"
echo '     Type /mcp and confirm clank-together is connected.'
show_line ''
show_line '     CODEX' "$WHITE"
echo '     Install Codex CLI if needed:'
show_line '       https://learn.chatgpt.com/docs/codex/cli#getting-started'
if [ "$codex_ready" = 1 ]; then show_line '     MCP registered automatically for this workspace.' "$GREEN"; fi
echo '     Register this workspace if clank-together is not already configured:'
show_line "       codex mcp add clank-together -- \\"$BIN/td\\" mcp --workspace \\"$DIR\\""
echo '     Open a new terminal (restart any existing AI session), then run:'
show_line "       cd \\"$DIR\\" && codex"
echo '     Type /mcp and confirm clank-together is connected.'
show_line ''
show_line '     OTHER AI CLIENTS' "$WHITE"
echo '     Ask your AI: "Install the clank-together MCP server using the configuration'
echo '     below. Keep its workspace path exactly as shown and preserve my other MCP'
echo '     servers. Tell me if you need permission or a restart to finish setup."'
echo '     If your AI cannot edit its settings, add this configuration manually.'
show_line ''
json() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g')"; }
echo '     {'
echo '       "mcpServers": {'
echo '         "clank-together": {'
printf '           "command": %s,\\n' "$(json "$BIN/td")"
printf '           "args": ["mcp", "--workspace", %s]\\n' "$(json "$DIR")"
echo '         }'
echo '       }'
echo '     }'
show_line ''
show_line '  --------------------------------------------------------------------------' "$GRAY"
show_line ''
show_line '  2. SEND THIS TO YOUR AI' "$YELLOW"
show_line ''
echo '     Paste this message into your AI:'
show_line ''
if [ "$COMPILE_ONLY" = 1 ]; then
cat <<'RODECOMP_PROMPT'
${COMPILE_ONLY_LINES.map((line) => '     ' + line).join('\n')}
RODECOMP_PROMPT
else
cat <<'RODECOMP_PROMPT'
${PROMPT_LINES.map((line) => '     ' + line).join('\n')}
RODECOMP_PROMPT
fi
show_line ''
echo '     Leave your AI running. To stop, stop the AI session.'
show_line ''
show_line '  ============================================================================' "$GRAY"
echo "  Guide: $SERVER/#/guide"
show_line ''
[ "$compiler_ready$connect_ready" = 11 ] || { echo "Installation incomplete. See $LOG" >&2; exit 1; }
`;
}
