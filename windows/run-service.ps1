# Runs the Node.js lyrics-overlay service in a restart loop, logging directly
# to <stateDir>\service.log. Launched headless by the LyricsOverlayService task.
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$settingsPath = Join-Path $repo 'settings.json'
$settings = Get-Content -Raw -Path $settingsPath | ConvertFrom-Json
$stateDir = $settings.stateDir
if ($stateDir -match '^~[/\\]') {
    $stateDir = Join-Path $env:USERPROFILE ($stateDir.Substring(2))
}
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$errLog = Join-Path $stateDir 'service.log'
$outLog = Join-Path $stateDir 'service.stdout.log'

$node = (Get-Command node.exe -ErrorAction Stop).Source
$entry = Join-Path $repo 'windows\service\main.js'

while ($true) {
    $proc = Start-Process `
        -FilePath $node `
        -ArgumentList @($entry, '--settings', $settingsPath) `
        -WorkingDirectory $repo `
        -WindowStyle Hidden `
        -RedirectStandardError $errLog `
        -RedirectStandardOutput $outLog `
        -PassThru
    $proc.WaitForExit()
    Start-Sleep -Seconds 5
}
