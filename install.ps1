$ErrorActionPreference = "Stop"

$Repo = "2kfi/harness"
$Release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "Accept" = "application/vnd.github+json"; "User-Agent" = "Harness-Installer" }
$Tag = $Release.tag_name
if (-not $Tag) { throw "No published Harness release was found. See https://github.com/$Repo/releases." }

$Arch = $env:PROCESSOR_ARCHITECTURE
if ($Arch -ne "AMD64") {
    throw "This installer currently supports Windows x64 only. Detected: $Arch"
}

$Asset = "harness-windows-x64.exe"
$Uri = "https://github.com/$Repo/releases/download/$Tag/$Asset"
$InstallDir = if ($env:HARNESS_INSTALL_DIR) { $env:HARNESS_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\Harness\bin" }
$Target = Join-Path $InstallDir "harness.exe"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$Temp = Join-Path ([System.IO.Path]::GetTempPath()) ("harness-" + [guid]::NewGuid().ToString("N") + ".exe")
try {
    Invoke-WebRequest -Uri $Uri -OutFile $Temp
    $Sums = Join-Path ([System.IO.Path]::GetTempPath()) ("harness-sums-" + [guid]::NewGuid().ToString("N") + ".txt")
    try {
        Invoke-WebRequest -Uri "https://github.com/$Repo/releases/download/$Tag/SHA256SUMS" -OutFile $Sums
        $Entry = Get-Content $Sums | Where-Object { ($_ -split '\s+')[-1].TrimStart('*') -eq $Asset } | Select-Object -First 1
        if (-not $Entry) { throw "No checksum entry found for $Asset" }
        $Expected = ($Entry -split '\s+')[0].ToLowerInvariant()
        $Actual = (Get-FileHash -Path $Temp -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($Expected -ne $Actual) { throw "Harness binary checksum verification failed." }
        Move-Item -Force $Temp $Target
    }
    finally {
        if (Test-Path $Sums) { Remove-Item -Force $Sums }
    }
}
finally {
    if (Test-Path $Temp) { Remove-Item -Force $Temp }
}

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Parts = @($UserPath -split ";" | Where-Object { $_ })
if ($Parts -notcontains $InstallDir) {
    [Environment]::SetEnvironmentVariable("Path", (($Parts + $InstallDir) -join ";"), "User")
}
if (($env:Path -split ";") -notcontains $InstallDir) { $env:Path += ";$InstallDir" }

Write-Host "Harness $Tag installed to $Target"
Write-Host "Run: harness"
Write-Host "Settings and data live in $HOME\.harness"
