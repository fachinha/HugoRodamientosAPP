# Publica el sistema en producción (Cloudflare + Turso). Correr desde la carpeta del proyecto, en PowerShell:
#   powershell -ExecutionPolicy Bypass -File scripts\deploy-corte.ps1
# Pide lo que necesita y frena ante cualquier error.
$ErrorActionPreference = 'Stop'
function Paso($t) { Write-Host "`n=== $t ===" -ForegroundColor Cyan }
function Correr($cmd) { Write-Host "> $cmd"; cmd /c $cmd; if ($LASTEXITCODE -ne 0) { throw "Falló: $cmd" } }

Paso '1. Dependencias'
Correr 'npm.cmd install'

Paso '2. Chequeo de tipos y tests'
Correr 'npm.cmd run typecheck'
Correr 'npm.cmd test'

Paso '3. Migraciones en la base local'
Correr 'npm.cmd run db:migrate:local'

Paso '4. Migraciones en Turso (producción)'
Write-Host 'Antes de seguir, conviene tener un respaldo: en el panel de Turso la base tiene restauración a un punto en el tiempo.'
if (-not $env:TURSO_DATABASE_URL) { $env:TURSO_DATABASE_URL = Read-Host 'TURSO_DATABASE_URL (libsql://...)' }
if (-not $env:TURSO_AUTH_TOKEN) {
  $sec = Read-Host 'TURSO_AUTH_TOKEN' -AsSecureString
  $env:TURSO_AUTH_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
Correr 'node scripts/migrate-turso.mjs --dry-run'
if ((Read-Host '¿Aplicar esas migraciones en Turso? (s/n)') -ne 's') { throw 'Cancelado.' }
Correr 'node scripts/migrate-turso.mjs'

Paso '5. Secretos'
$secretos = (cmd /c 'npx.cmd wrangler secret list 2>nul') -join "`n"
if ($secretos -notmatch 'PORTAL_CREDENTIALS_KEY') {
  Write-Host 'Creando PORTAL_CREDENTIALS_KEY (cifra las contraseñas de los portales de proveedores).'
  $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  $k = [Convert]::ToBase64String($b)
  $k | cmd /c 'npx.cmd wrangler secret put PORTAL_CREDENTIALS_KEY'
  Write-Host 'Guardá esta clave en un lugar seguro (si se pierde hay que recargar las contraseñas de los portales):' -ForegroundColor Yellow
  Write-Host $k
} else { Write-Host 'PORTAL_CREDENTIALS_KEY ya existe: no se toca.' }

$crt = 'arca-sistema\hugo_arca.crt'
if (Test-Path $crt) {
  if ((Read-Host '¿Cargar el certificado de ARCA del sistema (arca-sistema\hugo_arca.crt)? (s/n)') -eq 's') {
    Get-Content $crt -Raw | cmd /c 'npx.cmd wrangler secret put ARCA_CERT'
    Get-Content 'arca-sistema\hugo_arca.key' -Raw | cmd /c 'npx.cmd wrangler secret put ARCA_PRIVATE_KEY'
    '20290455325' | cmd /c 'npx.cmd wrangler secret put ARCA_CUIT'
    $pv = Read-Host 'Punto de venta del sistema en ARCA (el nuevo, RECE web services)'
    $pv | cmd /c 'npx.cmd wrangler secret put ARCA_PTO_VTA'
    $amb = Read-Host 'Ambiente: homologacion o produccion'
    $amb | cmd /c 'npx.cmd wrangler secret put ARCA_ENV'
  }
} else {
  Write-Host 'Todavía no está arca-sistema\hugo_arca.crt (lo baja Hugo de ARCA). La facturación queda apagada hasta cargarlo; el resto funciona.' -ForegroundColor Yellow
}

Paso '6. Deploy'
Correr 'npm.cmd run deploy:prod'

Paso '7. Subir el código a GitHub'
Correr 'git push -u origin sistema-listo-para-corte'

Write-Host "`nListo. Probá https://hugorodamientosapp.lucas00709lh.workers.dev" -ForegroundColor Green
