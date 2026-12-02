# Installs or updates lyrics-overlay on Windows and is safe to rerun:
#   - creates settings.json from settings.example.json if missing;
#   - builds the .NET WPF desktop overlay (windows/desktop);
#   - registers and starts two AtLogOn scheduled tasks:
#       LyricsOverlayService (headless Node.js service on 127.0.0.1:<port>)
#       LyricsOverlayDesktop (transparent click-through WPF overlay + tray icon)
#   - verifies the service HTTP endpoint and running desktop process.
#
#   powershell -ExecutionPolicy Bypass -File windows\install.ps1 [-InstallAddon]
param(
    [switch]$InstallAddon
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$serviceTask = 'LyricsOverlayService'
$desktopTask = 'LyricsOverlayDesktop'
$runner = Join-Path $PSScriptRoot 'run-service.ps1'
$csproj = Join-Path $PSScriptRoot 'desktop\LyricsOverlayDesktop.csproj'
$desktopExe = Join-Path $PSScriptRoot 'desktop\bin\Release\net10.0-windows\LyricsOverlayDesktop.exe'

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw 'Node.js (node.exe) is required on PATH.' }
$dotnetCmd = Get-Command dotnet.exe -ErrorAction SilentlyContinue
if (-not $dotnetCmd) { throw '.NET SDK (dotnet.exe) is required on PATH.' }

$settingsPath = Join-Path $repo 'settings.json'
if (-not (Test-Path $settingsPath)) {
    Copy-Item (Join-Path $repo 'settings.example.json') $settingsPath
    Write-Host 'Created settings.json from settings.example.json.'
}
$settings = Get-Content -Raw -Path $settingsPath | ConvertFrom-Json
$port = [int]$settings.port
if ($port -le 0) { throw "Invalid port in settings.json: $port" }

function Test-Port {
    param([int]$TargetPort)
    $client = [Net.Sockets.TcpClient]::new()
    try {
        $client.Connect('127.0.0.1', $TargetPort)
        return $true
    } catch [Net.Sockets.SocketException] {
        return $false
    } finally {
        $client.Dispose()
    }
}

# Stop existing desktop overlay before rebuilding so the executable is unlocked.
Stop-ScheduledTask -TaskName $desktopTask -ErrorAction SilentlyContinue
Get-Process -Name 'LyricsOverlayDesktop' -ErrorAction SilentlyContinue | ForEach-Object {
    $_.Kill()
    $_.WaitForExit(5000) | Out-Null
}

Write-Host 'Building LyricsOverlayDesktop (Release)...'
& $dotnetCmd.Source build $csproj -c Release --nologo
if ($LASTEXITCODE -ne 0) { throw "dotnet build failed with exit code $LASTEXITCODE" }
if (-not (Test-Path $desktopExe)) { throw "Expected desktop binary not found: $desktopExe" }

$userId = "$env:USERDOMAIN\$env:USERNAME"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$taskSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited

$serviceAction = New-ScheduledTaskAction `
    -Execute "$env:SystemRoot\System32\conhost.exe" `
    -WorkingDirectory $repo `
    -Argument "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`""
Register-ScheduledTask `
    -TaskName $serviceTask `
    -Action $serviceAction `
    -Trigger $trigger `
    -Settings $taskSettings `
    -Principal $principal `
    -Description "Lyrics overlay local service (Node.js, http://localhost:$port/settings)" `
    -Force | Out-Null

$desktopAction = New-ScheduledTaskAction `
    -Execute $desktopExe `
    -WorkingDirectory $repo `
    -Argument "--port $port"
Register-ScheduledTask `
    -TaskName $desktopTask `
    -Action $desktopAction `
    -Trigger $trigger `
    -Settings $taskSettings `
    -Principal $principal `
    -Description 'Lyrics overlay desktop window and system tray indicator' `
    -Force | Out-Null

# Stop existing service runner and listener on $port before starting fresh.
Stop-ScheduledTask -TaskName $serviceTask -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'run-service\.ps1' -and $_.CommandLine -match 'lyrics-overlay' } |
    ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
$owners = @(Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue |
    Where-Object { $_.RemotePort -eq 0 -and $_.OwningProcess -gt 0 } |
    ForEach-Object OwningProcess | Sort-Object -Unique)
foreach ($pidOwner in $owners) {
    $cmdLine = (Get-CimInstance Win32_Process -Filter "ProcessId = $pidOwner" -ErrorAction SilentlyContinue).CommandLine
    if ($cmdLine -notmatch 'lyrics-overlay') {
        throw "Port $port is held by process $pidOwner, which is not lyrics-overlay: $cmdLine"
    }
    $proc = Get-Process -Id $pidOwner -ErrorAction SilentlyContinue
    if ($proc) {
        $proc.Kill()
        if (-not $proc.WaitForExit(10000)) { throw "lyrics-overlay service (PID $pidOwner) did not exit within 10 s." }
    }
}
if (Test-Port -TargetPort $port) {
    throw "Port $port is still in use after stopping previous service processes."
}

Start-ScheduledTask -TaskName $serviceTask
$deadline = (Get-Date).AddSeconds(15)
while (-not (Test-Port -TargetPort $port)) {
    if ((Get-Date) -gt $deadline) { throw "LyricsOverlayService did not listen on 127.0.0.1:$port within 15 s." }
    Start-Sleep -Milliseconds 250
}

$state = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/state" -TimeoutSec 5
if ($null -eq $state.state) { throw "Unexpected /api/state response from http://127.0.0.1:$port/api/state" }

Start-ScheduledTask -TaskName $desktopTask
$desktopDeadline = (Get-Date).AddSeconds(10)
while (-not (Get-Process -Name 'LyricsOverlayDesktop' -ErrorAction SilentlyContinue)) {
    if ((Get-Date) -gt $desktopDeadline) { throw 'LyricsOverlayDesktop did not start within 10 s.' }
    Start-Sleep -Milliseconds 250
}

Write-Host "Started $serviceTask and $desktopTask."
Write-Host "Settings page: http://localhost:$port/settings"

$xpiUrl = 'https://github.com/ernop/lyrics-overlay/releases/latest/download/lyrics-overlay.xpi'
if ($InstallAddon) {
    $firefoxPaths = @(
        "$env:ProgramFiles\Mozilla Firefox\firefox.exe",
        "${env:ProgramFiles(x86)}\Mozilla Firefox\firefox.exe"
    )
    $firefox = $firefoxPaths | Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($firefox) {
        Start-Process -FilePath $firefox -ArgumentList $xpiUrl
        Write-Host "Opened Firefox to install the signed add-on from $xpiUrl"
    } else {
        Write-Host "Firefox not found in Program Files. Open $xpiUrl in Firefox and click Add."
    }
} else {
    Write-Host "Firefox add-on: open $xpiUrl in Firefox and click Add."
}
