# Atualiza o sistema sozinho a partir do GitHub (roda antes de ligar o servidor)
$ErrorActionPreference = 'Stop'
$Dest = $PSScriptRoot
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $tmp = Join-Path $env:TEMP 'clara-atualizacao'
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Path $tmp | Out-Null
  $zip = Join-Path $tmp 'a.zip'
  Invoke-WebRequest -Uri 'https://codeload.github.com/liamarapereira235-web/restaurante-crm/zip/refs/heads/main' -OutFile $zip -UseBasicParsing -TimeoutSec 40
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $src = Get-ChildItem $tmp -Directory | Select-Object -First 1
  if (-not (Test-Path (Join-Path $src.FullName 'server.js'))) { throw 'pacote sem server.js' }
  $lockAntes = ''
  if (Test-Path (Join-Path $Dest 'package-lock.json')) { $lockAntes = (Get-FileHash (Join-Path $Dest 'package-lock.json')).Hash }
  Get-ChildItem $src.FullName -File | Where-Object { $_.Extension -in '.js', '.json', '.ps1' } | ForEach-Object { Copy-Item $_.FullName -Destination $Dest -Force }
  foreach ($d in 'public', 'status-padrao') { if (Test-Path (Join-Path $src.FullName $d)) { Copy-Item (Join-Path $src.FullName $d) -Destination $Dest -Recurse -Force } }
  if ((Get-FileHash (Join-Path $Dest 'package-lock.json')).Hash -ne $lockAntes) {
    Push-Location $Dest; & npm.cmd ci --omit=dev --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { & npm.cmd install --omit=dev --no-audit --no-fund }; Pop-Location
  }
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "$(Get-Date) Atualizacao OK"
} catch { Write-Host "$(Get-Date) Atualizacao nao feita (segue com a versao atual): $($_.Exception.Message)" }
