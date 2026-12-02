# Stops and unregisters the Windows lyrics-overlay scheduled tasks.
$ErrorActionPreference = 'Stop'

foreach ($name in @('LyricsOverlayDesktop', 'LyricsOverlayService')) {
    Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
}

Get-Process -Name 'LyricsOverlayDesktop' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'run-service\.ps1' -and $_.CommandLine -match 'lyrics-overlay' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'windows\\service\\main\.js' -and $_.CommandLine -match 'lyrics-overlay' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

Write-Host 'Removed LyricsOverlayService and LyricsOverlayDesktop tasks.'
