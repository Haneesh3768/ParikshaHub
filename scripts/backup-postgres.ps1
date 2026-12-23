param(
  [Parameter(Mandatory = $true)][string]$DatabaseUrl,
  [string]$OutputDirectory = "$(Get-Location)\backups"
)

$ErrorActionPreference = 'Stop'
$resolvedOutput = [System.IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Path $resolvedOutput -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupPath = Join-Path $resolvedOutput "pariksha-hub-$stamp.dump"

& pg_dump --format=custom --no-owner --file $backupPath $DatabaseUrl
if ($LASTEXITCODE -ne 0) { throw "pg_dump failed with exit code $LASTEXITCODE" }
$hash = Get-FileHash -Algorithm SHA256 -LiteralPath $backupPath
"Backup: $backupPath`nSHA256: $($hash.Hash)"
