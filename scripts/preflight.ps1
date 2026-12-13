# Local release gate for Windows PowerShell 5.1 and PowerShell 7.
# Keep console strings ASCII so a checkout without a UTF-8 BOM works too.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Write-Host '=== PREFLIGHT - Velocity Music ===' -ForegroundColor Cyan
Push-Location -LiteralPath $root
try {
  & npm.cmd run verify
  if ($LASTEXITCODE -ne 0) {
    Write-Host 'Fallo la verificacion. No promociones.' -ForegroundColor Red
    exit $LASTEXITCODE
  }
} finally {
  Pop-Location
}
Write-Host 'PREFLIGHT VERDE' -ForegroundColor Green
Write-Host 'Checklist antes de promocionar a produccion (docs/GUARDRAILS.md)'
Write-Host '  [ ] No rompi continuidad de audio ni el streaming'
Write-Host '  [ ] Caratulas cargan y no desaparecen al cambiar de cancion'
Write-Host '  [ ] No expuse datos sensibles (JWT_SECRET / ADMIN_KEY / passwords)'
Write-Host '  [ ] Si toque el Service Worker, subi la version de cache'
Write-Host '  [ ] Probe en STAGING (rama develop / preview de Pages) antes de main'
Write-Host '  [ ] Cambio minimo, sin duplicar logica existente'
