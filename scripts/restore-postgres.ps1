param(
  [Parameter(Mandatory = $true)][string]$BackupFile,
  [Parameter(Mandatory = $true)][string]$TargetDatabaseUrl
)

$ErrorActionPreference = 'Stop'
$resolvedBackup = (Resolve-Path -LiteralPath $BackupFile).Path
$hash = Get-FileHash -Algorithm SHA256 -LiteralPath $resolvedBackup
Write-Host "Backup SHA256: $($hash.Hash)"
Write-Warning 'Restore replaces objects in the target database. Use a disposable target for drills.'
$confirmation = Read-Host 'Type RESTORE to continue'
if ($confirmation -cne 'RESTORE') { throw 'Restore cancelled.' }

& pg_restore --clean --if-exists --no-owner --dbname $TargetDatabaseUrl $resolvedBackup
if ($LASTEXITCODE -ne 0) { throw "pg_restore failed with exit code $LASTEXITCODE" }
Write-Host 'Restore command completed. Validate application health and data invariants before use.'
