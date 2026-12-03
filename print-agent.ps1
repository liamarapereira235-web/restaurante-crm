# Programa de impressão de pedidos (Windows). Gerado pelo painel com o endereço e a chave já preenchidos.
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$u = '__URL__'; $h = @{ 'X-Print-Key' = '__KEY__' }
Add-Type -AssemblyName System.Drawing
try {
  $dest = Join-Path ([Environment]::GetFolderPath('Startup')) 'impressora-pedidos.bat'
  if ($env:SELF -and ($env:SELF -ne $dest)) { Copy-Item $env:SELF $dest -Force; Write-Host 'Instalado para abrir sozinho quando o computador ligar.' }
} catch {}
$script:f = New-Object System.Drawing.Font('Consolas', 9, [System.Drawing.FontStyle]::Bold)
function Imprimir([string]$texto) {
  $script:t = $texto
  $pd = New-Object System.Drawing.Printing.PrintDocument
  $pd.DocumentName = 'Pedido'
  $pd.add_PrintPage({ param($s, $e)
    $r = New-Object System.Drawing.RectangleF(4, 4, ($e.PageBounds.Width - 8), 100000)
    $e.Graphics.DrawString($script:t, $script:f, [System.Drawing.Brushes]::Black, $r)
    $e.HasMorePages = $false })
  $pd.Print(); $pd.Dispose()
}
Write-Host ('Impressora: ' + (New-Object System.Drawing.Printing.PrinterSettings).PrinterName)
Write-Host 'Programa ligado. Deixe esta janela aberta (pode minimizar).'
while ($true) {
  try {
    $fila = Invoke-RestMethod -Uri "$u/print/queue" -Headers $h -TimeoutSec 20
    foreach ($o in @($fila)) {
      if (-not $o -or -not $o.id) { continue }
      Imprimir $o.text
      Invoke-RestMethod -Method Post -Uri "$u/print/done/$($o.id)" -Headers $h -TimeoutSec 20 | Out-Null
      Write-Host ((Get-Date -Format 'HH:mm') + ' Impresso: ' + $o.id)
    }
  } catch { Write-Host ((Get-Date -Format 'HH:mm') + ' Erro: ' + $_.Exception.Message) }
  Start-Sleep -Seconds 5
}
