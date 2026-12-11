# Instalador da Clara CRM no computador do restaurante
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Dest = Join-Path $env:LOCALAPPDATA 'ClaraCRM'
$Dados = Join-Path $Dest 'dados'
$Porta = 3000
function Passo($t) { Write-Host ''; Write-Host "==> $t" -ForegroundColor Yellow }
function AtualizaPath { $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User') }

Write-Host '=============================================' -ForegroundColor Cyan
Write-Host '   Instalador da Clara CRM (D''Costa Assados)' -ForegroundColor Cyan
Write-Host '=============================================' -ForegroundColor Cyan

# 1) Node.js
Passo '1/6 Verificando o Node.js'
AtualizaPath
$precisa = $true
if (Get-Command node -ErrorAction SilentlyContinue) {
  $v = (& node -v).TrimStart('v').Split('.')
  if ([int]$v[0] -gt 22 -or ([int]$v[0] -eq 22 -and [int]$v[1] -ge 13)) { $precisa = $false; Write-Host "Node.js $(& node -v) ja instalado." }
}
if ($precisa) {
  Write-Host 'Instalando o Node.js (pode pedir permissao do Windows, clique em Sim)...'
  $ok = $false
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    try { & winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements; $ok = $true } catch {}
  }
  AtualizaPath
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    $msi = Join-Path $env:TEMP 'node-instalador.msi'
    Invoke-WebRequest 'https://nodejs.org/dist/v22.23.5/node-v22.23.5-x64.msi' -OutFile $msi -UseBasicParsing
    Start-Process msiexec.exe -ArgumentList '/i', "`"$msi`"", '/passive' -Wait
    AtualizaPath
  }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Nao consegui instalar o Node.js. Instale pelo site nodejs.org (versao LTS) e rode este instalador de novo.' }
  Write-Host "Node.js $(& node -v) instalado."
}

# 2) Copia o sistema
Passo '2/6 Copiando o sistema'
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*iniciar-clara.bat*' -or ($_.Name -eq 'node.exe' -and $_.CommandLine -like '*server.js*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Force -Path $Dest, $Dados | Out-Null
Copy-Item -Path (Join-Path $PSScriptRoot 'app\*') -Destination $Dest -Recurse -Force
Push-Location $Dest
Write-Host 'Baixando os componentes (1 a 3 minutos)...'
& npm.cmd ci --omit=dev --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { & npm.cmd install --omit=dev --no-audit --no-fund }
Pop-Location

# 3) Chaves
Passo '3/6 Configurando as chaves'
$envFile = Join-Path $Dest '.env'
$senha = ''
if (Test-Path $envFile) { $senha = ((Get-Content $envFile | Where-Object { $_ -like 'ADMIN_PASSWORD=*' }) -replace '^ADMIN_PASSWORD=', '') }
$chaveIA = ''
if (Test-Path $envFile) { $chaveIA = ((Get-Content $envFile | Where-Object { $_ -like 'ANTHROPIC_API_KEY=*' }) -replace '^ANTHROPIC_API_KEY=', '').Trim() }
if ((Test-Path $envFile) -and $senha -and $chaveIA) {
  Write-Host 'Configuracao ja existe, mantendo as chaves.'
} else {
  Write-Host 'Copie os valores do Railway: projeto > servico > aba Variables.'
  do { $senha = (Read-Host 'Senha do painel (ADMIN_PASSWORD) - obrigatoria').Trim() } while (-not $senha)
  do { $claude = (Read-Host 'Chave da IA (ANTHROPIC_API_KEY, comeca com sk-ant) - obrigatoria').Trim() } while (-not $claude)
  $groq = (Read-Host 'Chave do audio (GROQ_API_KEY) - se nao tiver, aperte Enter').Trim()
  $segredo = -join ((48..57) + (97..122) | Get-Random -Count 40 | ForEach-Object { [char]$_ })
  $linhas = @(
    "ADMIN_PASSWORD=$senha", "ANTHROPIC_API_KEY=$claude", "GROQ_API_KEY=$groq",
    "SESSION_SECRET=$segredo", "DB_PATH=$Dados\data.db", "PORT=$Porta", "PUBLIC_URL=http://localhost:$Porta"
  )
  [IO.File]::WriteAllLines($envFile, $linhas)
}

# 4) Traz os dados do Railway
Passo '4/6 Trazendo pedidos, conversas e configuracoes do Railway'
$dbLocal = Join-Path $Dados 'data.db'
$okFile = Join-Path $Dados 'copiado-do-railway.ok'
if (Test-Path $okFile) { Write-Host 'Os dados ja estao neste computador.' } else {
  Remove-Item "$dbLocal*" -Force -ErrorAction SilentlyContinue
  $base = Read-Host 'Endereco do painel atual (Enter = https://restaurante-crm-production.up.railway.app)'
  if (-not $base) { $base = 'https://restaurante-crm-production.up.railway.app' }
  $base = $base.TrimEnd('/')
  try {
    Invoke-RestMethod -Method Post -Uri "$base/api/login" -ContentType 'application/json' -Body (@{ password = $senha } | ConvertTo-Json) -SessionVariable s | Out-Null
    Invoke-WebRequest -Uri "$base/api/migrate/db" -WebSession $s -OutFile $dbLocal -UseBasicParsing
    $up = Join-Path $Dados 'uploads'; New-Item -ItemType Directory -Force -Path $up | Out-Null
    foreach ($f in (Invoke-RestMethod -Uri "$base/api/migrate/files" -WebSession $s)) {
      Invoke-WebRequest -Uri "$base/uploads/$f" -OutFile (Join-Path $up $f) -UseBasicParsing
    }
    Invoke-RestMethod -Method Post -Uri "$base/api/migrate/finish" -WebSession $s -ContentType 'application/json' -Body '{}' | Out-Null
    Set-Content $okFile 'ok'
    Write-Host 'Dados copiados. A Clara do Railway foi desligada para nao responder em dobro.' -ForegroundColor Green
  } catch {
    Write-Host "Nao consegui copiar do Railway ($($_.Exception.Message)). O sistema comeca do zero, com o cardapio padrao." -ForegroundColor Red
    Remove-Item $dbLocal -ErrorAction SilentlyContinue
  }
}

# 5) Liga sozinho com o Windows
Passo '5/6 Configurando para ligar sozinho'
$bat = Join-Path $Dest 'iniciar-clara.bat'
[IO.File]::WriteAllLines($bat, @('@echo off', "cd /d `"$Dest`"", ':loop', 'powershell -NoProfile -ExecutionPolicy Bypass -File atualizar.ps1 >> clara.log 2>&1', 'node server.js >> clara.log 2>&1', 'timeout /t 5 /nobreak >nul', 'goto loop'))
$vbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'clara-crm.vbs'
[IO.File]::WriteAllLines($vbs, @('Set s = CreateObject("WScript.Shell")', "s.Run """"""$bat"""""", 0, False"))
# Impressora: aponta o programa de impressao para este computador
$imp = Join-Path ([Environment]::GetFolderPath('Startup')) 'impressora-pedidos.bat'
if (Test-Path $imp) {
  $t = [IO.File]::ReadAllText($imp)
  $m = [regex]::Match($t, '-EncodedCommand (\S+)')
  if ($m.Success) {
    $cod = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($m.Groups[1].Value))
    $cod = [regex]::Replace($cod, "\`$u = '[^']*'", "`$`$u = 'http://localhost:$Porta'")
    $t = $t.Replace($m.Groups[1].Value, [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($cod)))
    [IO.File]::WriteAllText($imp, $t)
    Write-Host 'Impressora configurada para este computador.'
  }
}
# Nao deixa o computador dormir enquanto estiver na tomada
try { & powercfg /change standby-timeout-ac 0; & powercfg /change hibernate-timeout-ac 0 } catch {}

# 6) Liga agora
Passo '6/6 Ligando a Clara'
Start-Process wscript.exe -ArgumentList "`"$vbs`""
Start-Sleep -Seconds 8
Start-Process "http://localhost:$Porta/#whatsapp"
Write-Host ''
Write-Host 'PRONTO!' -ForegroundColor Green
Write-Host '1. No painel que abriu, entre com a senha e leia o QR code do WhatsApp com o celular do restaurante.'
Write-Host '2. Reinicie o computador uma vez para a impressora passar a usar este computador.'
Write-Host "Painel: http://localhost:$Porta"
