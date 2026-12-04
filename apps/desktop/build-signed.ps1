# Build VORP with Tauri signing enabled
# Run from: apps/desktop/
# Usage: powershell -ExecutionPolicy Bypass -File build-signed.ps1
#
# Signing trap (v0.6.6 incident, 2026-05-01):
# Setting $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "" in PowerShell does
# NOT propagate the empty value to child processes spawned by pnpm.
# Windows CreateProcess strips empty env vars when inheriting, so the
# Tauri signer sees the password as unset, falls back to interactive
# prompt, and silently skips signing in non-interactive contexts. The
# build still produces an installer .exe, but no .exe.sig — and the
# old `*.sig` glob below catches stale sig files from previous versions,
# falsely passing the check.
#
# Fix: spawn pnpm tauri build via .NET ProcessStartInfo with the env
# vars populated explicitly. ProcessStartInfo.EnvironmentVariables
# preserves empty strings across the spawn boundary. Also: filter the
# post-build sig check by current version so stale .sigs don't mask a
# silent signing failure.

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$KeyFile = Join-Path $PSScriptRoot ".tauri-signing-key"
$ConfPath = Join-Path $PSScriptRoot "src-tauri\tauri.conf.json"

if (-not (Test-Path $KeyFile)) {
    Write-Error "Signing key not found at $KeyFile"
    Write-Host "Generate one with: pnpm tauri signer generate -w .tauri-signing-key -p '' --ci"
    exit 1
}

# Read version up front so we can validate the version-specific sig
# file actually got produced (instead of trusting any leftover .sig).
$Conf = Get-Content $ConfPath -Raw | ConvertFrom-Json
$Version = $Conf.version
Write-Host "Building VORP $Version..."

# Use ProcessStartInfo so the empty TAURI_SIGNING_PRIVATE_KEY_PASSWORD
# survives the spawn — see header note.
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "pnpm.cmd"
$psi.Arguments = "tauri build"
$psi.WorkingDirectory = $PSScriptRoot
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $false
$psi.RedirectStandardError = $false
$psi.EnvironmentVariables["TAURI_SIGNING_PRIVATE_KEY"] = (Get-Content $KeyFile -Raw).Trim()
$psi.EnvironmentVariables["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"] = ""

$proc = [System.Diagnostics.Process]::Start($psi)
$proc.WaitForExit()
if ($proc.ExitCode -ne 0) {
    Write-Error "pnpm tauri build failed with exit code $($proc.ExitCode)"
    exit 1
}

# Verify the signature file for THIS version exists. Globbing *.sig
# would match leftover sigs from prior versions and falsely pass.
$NsisDir = Join-Path $PSScriptRoot "src-tauri\target\release\bundle\nsis"
$SigFile = Join-Path $NsisDir "VORP_${Version}_x64-setup.exe.sig"
$ExeFile = Join-Path $NsisDir "VORP_${Version}_x64-setup.exe"

if (-not (Test-Path $ExeFile)) {
    Write-Error "Expected installer not found at $ExeFile"
    exit 1
}

if (-not (Test-Path $SigFile)) {
    Write-Warning "No .sig found for version $Version at $SigFile"
    Write-Host "Signing skipped during build. Re-running signer with explicit env..."
    # Fallback: explicitly invoke `tauri signer sign` via the same
    # ProcessStartInfo dance. Only happens if the build-time signing
    # step was skipped silently. Pass the key as the literal value
    # (not a path) since `-k` accepts either and value form is more
    # reliable across pnpm wrappers.
    $signPsi = New-Object System.Diagnostics.ProcessStartInfo
    $signPsi.FileName = "pnpm.cmd"
    $keyContent = (Get-Content $KeyFile -Raw).Trim()
    $signPsi.Arguments = "tauri signer sign -k `"$keyContent`" -p `"`" `"$ExeFile`""
    $signPsi.WorkingDirectory = $PSScriptRoot
    $signPsi.UseShellExecute = $false
    $signPsi.EnvironmentVariables["TAURI_SIGNING_PRIVATE_KEY_PASSWORD"] = ""
    $signProc = [System.Diagnostics.Process]::Start($signPsi)
    $signProc.WaitForExit()
    if ($signProc.ExitCode -ne 0 -or -not (Test-Path $SigFile)) {
        Write-Error "Fallback signer failed with exit code $($signProc.ExitCode)"
        exit 1
    }
    Write-Host "Fallback sign successful."
}

Write-Host "`nSigned artifacts:"
Write-Host "  $ExeFile"
Write-Host "  $SigFile"
Write-Host "`nBuild successful - uploading release..."

if ($env:VORP_RELEASE_NOTES) {
    & (Join-Path $PSScriptRoot "release.ps1") -Notes $env:VORP_RELEASE_NOTES
} else {
    & (Join-Path $PSScriptRoot "release.ps1")
}
