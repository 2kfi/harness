$ErrorActionPreference = "Stop"

$Repo = "2kfi/harness"
$Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "Accept" = "application/vnd.github+json"; "User-Agent" = "Harness-Installer" }
$Tag = $Release.tag_name
if (-not $Tag) { throw "No published Harness release was found. See https://github.com/$Repo/releases." }

$Arch = $env:PROCESSOR_ARCHITECTURE
if ($Arch -ne "AMD64") {
    throw "This installer currently supports Windows x64 only. Detected: $Arch"
}

$Assets = @(
    @{ Name = "harness-windows-x64.exe"; Command = "harness.exe" },
    @{ Name = "harness-worker-windows-x64.exe"; Command = "harness-worker.exe" },
    @{ Name = "harness-server-windows-x64.exe"; Command = "harness-server.exe" }
)
$InstallDir = if ($env:HARNESS_INSTALL_DIR) { $env:HARNESS_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\Harness\bin" }
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("harness-" + [guid]::NewGuid().ToString("N"))

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null
try {
    $Sums = Join-Path $TempDir "SHA256SUMS"
    Invoke-WebRequest -Uri "https://github.com/$Repo/releases/download/$Tag/SHA256SUMS" -OutFile $Sums

    foreach ($Asset in $Assets) {
        $Temp = Join-Path $TempDir $Asset.Name
        $Uri = "https://github.com/$Repo/releases/download/$Tag/$($Asset.Name)"
        Write-Host "Downloading Harness $Tag artifact $($Asset.Name)..."
        Invoke-WebRequest -Uri $Uri -OutFile $Temp

        $Entry = Get-Content -LiteralPath $Sums | Where-Object {
            $Fields = $_ -split '\s+'
            $Fields[-1].TrimStart('*') -eq $Asset.Name
        } | Select-Object -First 1
        if (-not $Entry) { throw "No checksum entry found for $($Asset.Name)" }
        $Expected = ($Entry -split '\s+')[0].ToLowerInvariant()
        $Actual = (Get-FileHash -Path $Temp -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($Expected -ne $Actual) { throw "Harness checksum verification failed for $($Asset.Name)." }

        Move-Item -Force $Temp (Join-Path $InstallDir $Asset.Command)
        Write-Host "Installed $($Asset.Command) to $InstallDir"
    }
}
finally {
    if (Test-Path $TempDir) { Remove-Item -Force -Recurse $TempDir }
}

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Parts = @($UserPath -split ";" | Where-Object { $_ })
if ($Parts -notcontains $InstallDir) {
    [Environment]::SetEnvironmentVariable("Path", (($Parts + $InstallDir) -join ";"), "User")
}
if (($env:Path -split ";") -notcontains $InstallDir) { $env:Path += ";$InstallDir" }

Write-Host "Harness $Tag installed to $InstallDir"
Write-Host "Client: harness · Worker: harness-worker · Control plane: harness-server"
Write-Host "Settings and Worker state live in $HOME\.harness; Server data lives in $HOME\.harness-server"
