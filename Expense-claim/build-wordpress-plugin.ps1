# Builds luna-expense-claims.zip - upload it in WordPress -> Plugins -> Add New -> Upload Plugin.
# Run again whenever you change index.html, styles.css, app.js, the logo or the PHP.
#   Right-click -> "Run with PowerShell"   (or: powershell -ExecutionPolicy Bypass -File build-wordpress-plugin.ps1)

$ErrorActionPreference = 'Stop'
$root   = $PSScriptRoot
$plugin = Join-Path $root 'wordpress-plugin\luna-expense-claims'
$app    = Join-Path $plugin 'app'
$zip    = Join-Path $root 'luna-expense-claims.zip'

if (Test-Path $app) { Remove-Item $app -Recurse -Force }
New-Item -ItemType Directory -Force (Join-Path $app 'assets\vendor') | Out-Null
Copy-Item (Join-Path $root 'index.html'), (Join-Path $root 'styles.css'), (Join-Path $root 'app.js') $app
Copy-Item (Join-Path $root 'assets\logo.png') (Join-Path $app 'assets')
Copy-Item (Join-Path $root 'assets\vendor\*.js') (Join-Path $app 'assets\vendor')

# The plugin serves these files itself; block direct downloads.
$deny = "<IfModule mod_authz_core.c>`r`n  Require all denied`r`n</IfModule>`r`n<IfModule !mod_authz_core.c>`r`n  Deny from all`r`n</IfModule>`r`n"
[IO.File]::WriteAllText((Join-Path $app '.htaccess'), $deny)
[IO.File]::WriteAllText((Join-Path $app 'index.php'), "<?php // Silence is golden.`n")

Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
if (Test-Path $zip) { Remove-Item $zip -Force }
$archive = [IO.Compression.ZipFile]::Open($zip, 'Create')
try {
    $base = Split-Path $plugin -Parent
    Get-ChildItem $plugin -Recurse -File -Force | ForEach-Object {
        $entry = $_.FullName.Substring($base.Length + 1).Replace('\', '/')
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $entry)
    }
} finally { $archive.Dispose() }
Write-Host "Built $zip"
