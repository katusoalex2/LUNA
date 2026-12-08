# Builds "Luna Invoice Generator - website pack.zip" to send to the website manager.
# Contains:  web/ (static app)  +  wordpress/ (plugin zip)  +  setup instructions.
# Run again after any change:  right-click → "Run with PowerShell"

$ErrorActionPreference = 'Stop'
$root  = $PSScriptRoot
$stage = Join-Path $root 'handover\_pack'
$out   = Join-Path $root 'Luna Invoice Generator - website pack.zip'

# 1. Fresh WordPress plugin zip
& (Join-Path $root 'build-wordpress-plugin.ps1')

# 2. Stage the pack
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force (Join-Path $stage 'web\assets'), (Join-Path $stage 'wordpress') | Out-Null
Copy-Item (Join-Path $root 'index.html'), (Join-Path $root 'styles.css'), (Join-Path $root 'app.js') (Join-Path $stage 'web')
Copy-Item (Join-Path $root 'assets\logo.png') (Join-Path $stage 'web\assets')
Copy-Item (Join-Path $root 'luna-invoice-generator.zip') (Join-Path $stage 'wordpress')
Copy-Item (Join-Path $root 'handover\READ ME FIRST - setup instructions.txt') $stage

# 3. Zip with forward-slash paths
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
if (Test-Path $out) { Remove-Item $out -Force }
$archive = [IO.Compression.ZipFile]::Open($out, 'Create')
try {
    Get-ChildItem $stage -Recurse -File -Force | ForEach-Object {
        $entry = $_.FullName.Substring($stage.Length + 1).Replace('\', '/')
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $entry)
    }
} finally { $archive.Dispose() }
Remove-Item $stage -Recurse -Force

Write-Host "Built $out"
