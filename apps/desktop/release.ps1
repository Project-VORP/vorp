# Upload signed VORP build to GitHub releases and update latest.json
# Supports Windows + macOS artifacts from CI
# Usage: powershell -ExecutionPolicy Bypass -File release.ps1 [-Notes "Release notes"]

param(
    [string]$Notes = "Bug fixes and improvements"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# ---- Config ----
$Repo     = "Project-VORP/vorp-releases"
$ConfPath = Join-Path $PSScriptRoot "src-tauri\tauri.conf.json"
$RootDir  = (Get-Item $PSScriptRoot).Parent.Parent.FullName

# ---- Read version from tauri.conf.json ----
$Conf    = Get-Content $ConfPath -Raw | ConvertFrom-Json
$Version = $Conf.version
$Tag     = "v$Version"
Write-Host "Version: $Version  Tag: $Tag"

# ---- Locate Windows artifacts ----
# In CI: artifacts are downloaded to $RootDir/artifacts/windows-artifacts/
# Local: artifacts are in src-tauri/target/release/bundle/nsis/
$NsisDir = Join-Path $PSScriptRoot "src-tauri\target\release\bundle\nsis"
$CiWinDir = Join-Path $RootDir "artifacts\windows-artifacts"

if (Test-Path $CiWinDir) {
    $Exe = Get-ChildItem -Path $CiWinDir -Filter "*${Version}*.exe" -Recurse | Where-Object { $_.Name -notlike "*.sig" } | Select-Object -First 1
    $Sig = Get-ChildItem -Path $CiWinDir -Filter "*${Version}*.exe.sig" -Recurse | Select-Object -First 1
} else {
    $Exe = Get-ChildItem -Path $NsisDir -Filter "*${Version}*.exe" | Where-Object { $_.Name -notlike "*.sig" } | Select-Object -First 1
    $Sig = Get-ChildItem -Path $NsisDir -Filter "*${Version}*.exe.sig" | Select-Object -First 1
}

if (-not $Exe) { throw "No Windows .exe found" }
if (-not $Sig) { throw "No Windows .exe.sig found - was the build signed?" }

Write-Host "Windows artifacts:"
Write-Host "  Installer : $($Exe.Name)"
Write-Host "  Signature : $($Sig.Name)"

# ---- Verify the .sig actually matches THIS .exe before publishing ----
# Guards against the v0.6.47 incident: a rebuild between signing and upload
# changes the NSIS exe bytes and silently breaks the signature, so the
# updater rejects it with "signature failed". Abort hard if they mismatch.
Write-Host "`nVerifying signature matches installer..."
& node (Join-Path $PSScriptRoot "verify-sig.mjs") $Exe.FullName $Sig.FullName
if ($LASTEXITCODE -ne 0) { throw "Signature does not match installer - refusing to release. Rebuild cleanly (the .exe and .sig must come from the same build)." }

# ---- Locate the MSI (web-download alternative to the NSIS setup.exe) ----
# `bundle.targets: "all"` builds an MSI alongside the NSIS installer. NSIS
# stays the AUTO-UPDATER format (latest.json below still points at the .exe,
# so existing installs keep updating), but the MSI is uploaded as an extra
# release asset because MSI trips antivirus heuristics far less than NSIS —
# it's the cleaner thing to hand someone downloading VORP from the web.
# Best-effort + non-fatal: a missing MSI must never block an NSIS release.
$MsiDir = Join-Path $PSScriptRoot "src-tauri\target\release\bundle\msi"
if (Test-Path $CiWinDir) {
    $Msi = Get-ChildItem -Path $CiWinDir -Filter "*${Version}*.msi" -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike "*.sig" } | Select-Object -First 1
} else {
    $Msi = Get-ChildItem -Path $MsiDir -Filter "*${Version}*.msi" -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike "*.sig" } | Select-Object -First 1
}
if ($Msi) {
    Write-Host "  MSI       : $($Msi.Name)  (extra web-download asset; not the updater)"
} else {
    Write-Warning "No MSI found in bundle/msi - shipping NSIS only. (Is bundle.targets set to `"all`" or including `"msi`"?)"
}

# ---- Locate macOS artifacts ----
$UploadFiles = @($Exe.FullName, $Sig.FullName)
if ($Msi) { $UploadFiles += $Msi.FullName }
$MacArmSig = $null
$MacArmUrl = $null
$MacX64Sig = $null
$MacX64Url = $null

# aarch64 (Apple Silicon)
$CiMacArmDir = Join-Path $RootDir "artifacts\macos-aarch64-apple-darwin"
if (Test-Path $CiMacArmDir) {
    $MacArmDmg = Get-ChildItem -Path $CiMacArmDir -Filter "*.dmg" -Recurse | Select-Object -First 1
    $MacArmTar = Get-ChildItem -Path $CiMacArmDir -Filter "*.app.tar.gz" -Recurse | Where-Object { $_.Name -notlike "*.sig" } | Select-Object -First 1
    $MacArmTarSig = Get-ChildItem -Path $CiMacArmDir -Filter "*.app.tar.gz.sig" -Recurse | Select-Object -First 1

    if ($MacArmDmg) {
        $UploadFiles += $MacArmDmg.FullName
        Write-Host "macOS (ARM) DMG: $($MacArmDmg.Name)"
    }
    if ($MacArmTar) {
        $UploadFiles += $MacArmTar.FullName
        Write-Host "macOS (ARM) tar: $($MacArmTar.Name)"
    }
    if ($MacArmTarSig) {
        $UploadFiles += $MacArmTarSig.FullName
        $MacArmSig = (Get-Content $MacArmTarSig.FullName -Raw).Trim()
        Write-Host "macOS (ARM) sig: $($MacArmTarSig.Name)"
    }
    if ($MacArmTar) {
        $MacArmUrl = "https://github.com/$Repo/releases/download/$Tag/$($MacArmTar.Name)"
    }
}

# x86_64 (Intel)
$CiMacX64Dir = Join-Path $RootDir "artifacts\macos-x86_64-apple-darwin"
if (Test-Path $CiMacX64Dir) {
    $MacX64Dmg = Get-ChildItem -Path $CiMacX64Dir -Filter "*.dmg" -Recurse | Select-Object -First 1
    $MacX64Tar = Get-ChildItem -Path $CiMacX64Dir -Filter "*.app.tar.gz" -Recurse | Where-Object { $_.Name -notlike "*.sig" } | Select-Object -First 1
    $MacX64TarSig = Get-ChildItem -Path $CiMacX64Dir -Filter "*.app.tar.gz.sig" -Recurse | Select-Object -First 1

    if ($MacX64Dmg) {
        $UploadFiles += $MacX64Dmg.FullName
        Write-Host "macOS (x64) DMG: $($MacX64Dmg.Name)"
    }
    if ($MacX64Tar) {
        $UploadFiles += $MacX64Tar.FullName
        Write-Host "macOS (x64) tar: $($MacX64Tar.Name)"
    }
    if ($MacX64TarSig) {
        $UploadFiles += $MacX64TarSig.FullName
        $MacX64Sig = (Get-Content $MacX64TarSig.FullName -Raw).Trim()
        Write-Host "macOS (x64) sig: $($MacX64TarSig.Name)"
    }
    if ($MacX64Tar) {
        $MacX64Url = "https://github.com/$Repo/releases/download/$Tag/$($MacX64Tar.Name)"
    }
}

# ---- Check gh CLI ----
if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    throw "GitHub CLI (gh) not found. Install from https://cli.github.com/"
}

# ---- Delete existing release/tag if it exists (idempotent re-release) ----
Write-Host "`nChecking for existing release $Tag..."
$ErrorActionPreference = "SilentlyContinue"
$null = gh release view $Tag --repo $Repo 2>&1
$releaseExists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = "Stop"
if ($releaseExists) {
    Write-Host "Deleting existing release $Tag..."
    $null = gh release delete $Tag --repo $Repo --yes --cleanup-tag 2>&1
} else {
    Write-Host "No existing release - creating fresh."
}

# ---- Create GitHub release and upload all artifacts ----
Write-Host "`nCreating release $Tag on $Repo with $($UploadFiles.Count) files..."
$TempNotes = [System.IO.Path]::GetTempFileName()
$Notes | Set-Content $TempNotes -Encoding UTF8
$ghArgs = @("release", "create", $Tag, "--repo", $Repo, "--title", "VORP $Version", "--notes-file", $TempNotes) + $UploadFiles
& gh @ghArgs
Remove-Item $TempNotes -ErrorAction SilentlyContinue

if ($LASTEXITCODE -ne 0) { throw "gh release create failed" }
Write-Host "Release created."

# ---- Build latest.json (Tauri v2 updater format) ----
$WinSigContent = (Get-Content $Sig.FullName -Raw).Trim()
$PubDate       = (Get-Date -Format "yyyy-MM-ddTHH:mm:ssZ")
$WinExeUrl     = "https://github.com/$Repo/releases/download/$Tag/$($Exe.Name)"

$Platforms = [ordered]@{
    "windows-x86_64" = [ordered]@{
        signature = $WinSigContent
        url       = $WinExeUrl
    }
}

if ($MacArmSig -and $MacArmUrl) {
    $Platforms["darwin-aarch64"] = [ordered]@{
        signature = $MacArmSig
        url       = $MacArmUrl
    }
}

if ($MacX64Sig -and $MacX64Url) {
    $Platforms["darwin-x86_64"] = [ordered]@{
        signature = $MacX64Sig
        url       = $MacX64Url
    }
}

$LatestJson = [ordered]@{
    version   = $Version
    notes     = $Notes
    pub_date  = $PubDate
    platforms = $Platforms
} | ConvertTo-Json -Depth 5

Write-Host "`nlatest.json:"
Write-Host $LatestJson

# ---- Push latest.json to vorp-releases repo via GitHub API ----
Write-Host "`nUpdating latest.json in $Repo..."

$ApiFile = "latest.json"
$FileSha = $null
try {
    $FileInfo = gh api "repos/$Repo/contents/$ApiFile" 2>&1 | ConvertFrom-Json
    $FileSha  = $FileInfo.sha
    Write-Host "Existing latest.json found (sha: $FileSha) - will update."
} catch {
    Write-Host "No existing latest.json - will create."
}

$B64Content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($LatestJson))

$Body = [ordered]@{
    message = "Release $Tag"
    content = $B64Content
}
if ($FileSha) { $Body.sha = $FileSha }

# `gh api --input -` choked on PowerShell's pretty-printed multi-line JSON
# (HTTP 400 "Problems parsing JSON"). Write a compact body to a temp file
# and pass it via --input <path>, which gh's parser accepts cleanly.
$BodyJson = $Body | ConvertTo-Json -Compress
$BodyTmp  = New-TemporaryFile
[System.IO.File]::WriteAllText($BodyTmp.FullName, $BodyJson)

gh api "repos/$Repo/contents/$ApiFile" --method PUT --input $BodyTmp.FullName | Out-Null
$ghExit = $LASTEXITCODE
Remove-Item $BodyTmp.FullName -ErrorAction SilentlyContinue
if ($ghExit -ne 0) { throw "Failed to update latest.json" }

# Purge jsDelivr cache. The updater now hits raw.githubusercontent FIRST
# (near-realtime), with jsDelivr as fallback — so this purge is belt-and-
# suspenders. NOTE: jsDelivr caches branch URLs (@main) by resolving main to a
# commit SHA and holding it ~12h; a SINGLE purge often only steps the file
# forward one commit, not to HEAD (the v0.7.6-stuck incident). So purge a few
# times with short waits + verify it actually reflects $Version before giving
# up. Non-fatal — raw is primary now.
$PurgeUrl = "https://purge.jsdelivr.net/gh/$Repo@main/latest.json"
$CdnUrl   = "https://cdn.jsdelivr.net/gh/$Repo@main/latest.json"
Write-Host "`nPurging jsDelivr cache (multi-pass): $PurgeUrl"
$purged = $false
for ($i = 1; $i -le 4; $i++) {
    try { Invoke-WebRequest -Uri $PurgeUrl -Method Get -UseBasicParsing -TimeoutSec 15 | Out-Null } catch {}
    Start-Sleep -Seconds 4
    try {
        $served = (Invoke-WebRequest -Uri $CdnUrl -Method Get -UseBasicParsing -TimeoutSec 15 | ConvertFrom-Json).version
        Write-Host "  pass $i : jsDelivr serves $served"
        if ($served -eq $Version) { $purged = $true; break }
    } catch { Write-Host "  pass $i : check failed" }
}
if ($purged) { Write-Host "jsDelivr now serving $Version." }
else { Write-Warning "jsDelivr still stale after retries; raw (primary) is current, so updates still work." }

# ---- Final guard: verify the HOSTED exe matches the published signature ----
# Catches upload corruption / wrong-asset uploads that local verification
# can't see. Downloads what GitHub actually serves and re-verifies.
Write-Host "`nVerifying the hosted installer matches the published signature..."
try {
    $HostedExe = Join-Path $env:TEMP "vorp-hosted-$Version.exe"
    Invoke-WebRequest -Uri $WinExeUrl -OutFile $HostedExe -UseBasicParsing -TimeoutSec 120
    & node (Join-Path $PSScriptRoot "verify-sig.mjs") $HostedExe $Sig.FullName
    if ($LASTEXITCODE -ne 0) {
        throw "HOSTED installer does NOT match the signature. Auto-update WILL fail. Re-upload the matching .exe before announcing."
    }
    Write-Host "Hosted installer verified - auto-update will succeed."
    Remove-Item $HostedExe -ErrorAction SilentlyContinue
} catch {
    Write-Warning "Hosted-file verification problem: $_"
    throw
}

Write-Host "`nDone! Update endpoints are live:"
Write-Host "  https://cdn.jsdelivr.net/gh/$Repo@main/latest.json"
Write-Host "  https://raw.githubusercontent.com/$Repo/main/latest.json  (fallback)"
Write-Host "`nPlatforms in this release:"
Write-Host "  Windows x64: YES"
if ($MacArmSig) { Write-Host "  macOS ARM:    YES" } else { Write-Host "  macOS ARM:    NO (not built)" }
if ($MacX64Sig) { Write-Host "  macOS x64:    YES" } else { Write-Host "  macOS x64:    NO (not built)" }
