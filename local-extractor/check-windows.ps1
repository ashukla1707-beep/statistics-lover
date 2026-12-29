$ErrorActionPreference = "Continue"
Write-Host ""
Write-Host "Statistics Lover - Windows local AI compatibility check" -ForegroundColor Cyan
Write-Host "This script only checks your PC. It does not install or download anything."
Write-Host ""
$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$ram = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
$free = [math]::Round((Get-PSDrive -Name ([System.IO.Path]::GetPathRoot($PWD).Substring(0,1))).Free / 1GB, 1)
$gpu = Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name
$python = Get-Command py -ErrorAction SilentlyContinue
Write-Host ("OS: {0} {1}" -f $os.Caption, $os.Version)
Write-Host ("Architecture: {0}" -f $os.OSArchitecture)
Write-Host ("CPU: {0}" -f $cpu.Name)
Write-Host ("Logical processors: {0}" -f $cpu.NumberOfLogicalProcessors)
Write-Host ("RAM: {0} GB" -f $ram)
Write-Host ("Free disk on current drive: {0} GB" -f $free)
Write-Host ("GPU: {0}" -f ($gpu -join "; "))
if ($python) { py -0p } else { Write-Host "Python launcher: not found" -ForegroundColor Yellow }
Write-Host ""
if ($os.OSArchitecture -ne "64-bit") {
  Write-Host "Result: unsupported architecture for the planned x64 runtime." -ForegroundColor Red
} elseif ($ram -lt 8) {
  Write-Host "Result: low-memory profile. Full PaddleOCR-VL may not be practical; test lightweight CPU path first." -ForegroundColor Yellow
} elseif ($free -lt 12) {
  Write-Host "Result: insufficient free disk for a safe model/runtime installation." -ForegroundColor Yellow
} else {
  Write-Host "Result: candidate Windows x64 device. Exact model support must be confirmed by installing the supported runtime and running its smoke test." -ForegroundColor Green
}
Write-Host ""
Read-Host "Press Enter to close"
