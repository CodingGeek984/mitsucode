# MitsuCode v1.1.0 — One-line standalone installer for Windows (PowerShell 5.1 & 7+)
# Usage:
#   irm https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.ps1 | iex
#   powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/CodingGeek984/mitsucode/main/install.ps1 | iex"

[CmdletBinding()]
param(
    [string]$Version = $env:MITSUCODE_VERSION,
    [string]$InstallDir = $env:MITSUCODE_INSTALL_DIR,
    [string]$Repo = $env:MITSUCODE_REPO,
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

# Ensure TLS 1.2 is enabled on Windows PowerShell 5.1
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

if ([string]::IsNullOrWhiteSpace($Repo)) {
    $Repo = "CodingGeek984/mitsucode"
}

$DefaultVersion = "v1.1.0"
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $LocalBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
    $InstallDir = Join-Path $LocalBase "MitsuCode\bin"
}

$BinName = "mitsucode.exe"
$BinPath = Join-Path $InstallDir $BinName

if ($Uninstall -or $env:MITSUCODE_UNINSTALL -eq "1") {
    if (Test-Path $BinPath) {
        Remove-Item -Force $BinPath
        Write-Host "[ok] Removed $BinPath" -ForegroundColor Green
    } else {
        Write-Host "[mitsucode] No binary found at $BinPath" -ForegroundColor Cyan
    }
    Write-Host "[ok] MitsuCode uninstalled cleanly." -ForegroundColor Green
    return
}

# Detect Windows architecture (x64 and arm64 both use mitsucode-windows-x64.zip)
$Arch = $env:PROCESSOR_ARCHITECTURE
if ([string]::IsNullOrWhiteSpace($Arch)) {
    $Arch = "AMD64"
}
$ArchiveName = "mitsucode-windows-x64.zip"

function Resolve-MitsuVersion {
    param([string]$Requested, [string]$Repository, [string]$Fallback)
    if (-not [string]::IsNullOrWhiteSpace($Requested)) {
        if ($Requested.StartsWith("v")) { return $Requested }
        return "v$Requested"
    }
    $ApiUrl = "https://api.github.com/repos/$Repository/releases/latest"
    try {
        $Headers = @{ "User-Agent" = "MitsuCode-Installer"; "Accept" = "application/vnd.github+json" }
        $Resp = Invoke-RestMethod -Uri $ApiUrl -Headers $Headers -TimeoutSec 10
        if ($Resp -and $Resp.tag_name) {
            return [string]$Resp.tag_name
        }
    } catch {
        Write-Host "[warn] Could not query latest release from GitHub API; falling back to $Fallback" -ForegroundColor Yellow
    }
    return $Fallback
}

$ReleaseTag = Resolve-MitsuVersion -Requested $Version -Repository $Repo -Fallback $DefaultVersion
$BaseUrl = "https://github.com/$Repo/releases/download/$ReleaseTag"

Write-Host ""
Write-Host "  MitsuCode $ReleaseTag  (windows-x64 / host: $Arch)" -ForegroundColor Red
Write-Host ""

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("mitsucode-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    $ArchivePath = Join-Path $TempDir $ArchiveName
    $ChecksumsPath = Join-Path $TempDir "checksums.txt"

    Write-Host "[mitsucode] Downloading $ArchiveName..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "$BaseUrl/$ArchiveName" -OutFile $ArchivePath -UseBasicParsing

    Write-Host "[mitsucode] Verifying SHA-256 checksum..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri "$BaseUrl/checksums.txt" -OutFile $ChecksumsPath -UseBasicParsing

    $ExpectedHash = $null
    foreach ($Line in (Get-Content -Path $ChecksumsPath)) {
        $Trimmed = $Line.Trim()
        if ($Trimmed -match '^([a-fA-F0-9]{64})\s+\*?(.+)$') {
            if ($Matches[2].Trim() -eq $ArchiveName) {
                $ExpectedHash = $Matches[1].ToLowerInvariant()
                break
            }
        }
    }

    if (-not $ExpectedHash) {
        throw "Checksum entry for $ArchiveName not found in checksums.txt"
    }

    $ActualHash = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualHash -ne $ExpectedHash) {
        throw "SHA-256 checksum mismatch for $ArchiveName (expected $ExpectedHash, got $ActualHash)"
    }
    Write-Host ("[ok] Checksum verified (" + $ActualHash.Substring(0, 16) + "...)") -ForegroundColor Green

    Write-Host "[mitsucode] Extracting to $InstallDir..." -ForegroundColor Cyan
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    $ExtractDir = Join-Path $TempDir "extract"
    Expand-Archive -Path $ArchivePath -DestinationPath $ExtractDir -Force

    $ExtractedBin = Join-Path $ExtractDir $BinName
    if (-not (Test-Path $ExtractedBin)) {
        throw "Archive did not contain expected binary '$BinName'"
    }

    Copy-Item -Path $ExtractedBin -Destination $BinPath -Force

    # Add InstallDir to User PATH without duplicates and update current session PATH
    $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $PathEntries = @()
    if (-not [string]::IsNullOrWhiteSpace($UserPath)) {
        $PathEntries = $UserPath.Split(';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    }
    $NormalizedTarget = $InstallDir.TrimEnd('\').ToLowerInvariant()
    $AlreadyInUserPath = $false
    foreach ($Entry in $PathEntries) {
        if ($Entry.TrimEnd('\').ToLowerInvariant() -eq $NormalizedTarget) {
            $AlreadyInUserPath = $true
            break
        }
    }
    if (-not $AlreadyInUserPath) {
        $NewUserPath = if ([string]::IsNullOrWhiteSpace($UserPath)) { $InstallDir } else { "$UserPath;$InstallDir" }
        [Environment]::SetEnvironmentVariable("Path", $NewUserPath, "User")
        Write-Host "[ok] Added $InstallDir to User PATH" -ForegroundColor Green
    }

    $SessionEntries = $env:Path.Split(';') | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    $AlreadyInSession = $false
    foreach ($Entry in $SessionEntries) {
        if ($Entry.TrimEnd('\').ToLowerInvariant() -eq $NormalizedTarget) {
            $AlreadyInSession = $true
            break
        }
    }
    if (-not $AlreadyInSession) {
        $env:Path = "$InstallDir;$env:Path"
    }

    $InstalledVersion = $ReleaseTag
    try {
        $VerOut = (& $BinPath --version 2>$null | Out-String).Trim()
        if ($VerOut) { $InstalledVersion = $VerOut }
    } catch {
        # keep fallback tag
    }

    Write-Host ""
    Write-Host "[ok] MitsuCode installed: $InstalledVersion" -ForegroundColor Green
    Write-Host "  Binary: $BinPath"
    Write-Host "  Next:   Run 'mitsucode doctor' to verify your setup, then 'mitsucode' to launch."
    Write-Host "  Tip:    For best 24-bit TrueColor & Braille katana rendering, use Windows Terminal." -ForegroundColor DarkGray
    Write-Host ""
} finally {
    if (Test-Path $TempDir) {
        Remove-Item -Recurse -Force $TempDir -ErrorAction SilentlyContinue
    }
}
