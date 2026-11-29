# Свой установщик Holo: заготовка HoloSetup.exe (installer\) + zip с приложением + манифест.
# Перед запуском: npm run build и electron-builder --win dir (появится <out>\win-unpacked).
# Итог: <out>\Holo-Setup-<версия>.exe
param([string]$OutDir = '')
$ErrorActionPreference = 'Stop'
$client = Split-Path -Parent $PSScriptRoot
$pkg = Get-Content (Join-Path $client 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $OutDir) { $OutDir = $pkg.build.directories.output }
$out = if ([IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $client $OutDir }
$unpacked = Join-Path $out 'win-unpacked'
$version = $pkg.version
if (-not (Test-Path (Join-Path $unpacked 'Holo.exe'))) { throw "Нет $unpacked\Holo.exe — сначала: npx electron-builder --win dir --x64" }

# 1) заготовка установщика (WPF, .NET Framework 4.8)
if (-not (Test-Path (Join-Path $client 'installer\holo.ico'))) { & (Join-Path $PSScriptRoot 'make-ico.ps1') }
& dotnet build (Join-Path $client 'installer\HoloSetup.csproj') -c Release -nologo -v quiet -p:Version=$version | Out-Host
if ($LASTEXITCODE) { throw 'dotnet build: ошибка сборки установщика' }
$stub = Join-Path $client 'installer\bin\Release\net48\HoloSetup.exe'

# 2) архив приложения
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$zip = Join-Path ([IO.Path]::GetTempPath()) "holo-payload-$version.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
[IO.Compression.ZipFile]::CreateFromDirectory($unpacked, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)

# 3) сборка: [заготовка][zip][манифест][длина манифеста, 4 байта][метка]
$files = Get-ChildItem $unpacked -Recurse -File
$unpackedBytes = ($files | Measure-Object Length -Sum).Sum
$stubLen = (Get-Item $stub).Length
$zipLen = (Get-Item $zip).Length
$sha = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
$manifest = "version=$version`nname=Holo`nexe=Holo.exe`noffset=$stubLen`nlength=$zipLen`nsha256=$sha`nfiles=$($files.Count)`nunpacked=$unpackedBytes`n"
$mb = [Text.Encoding]::UTF8.GetBytes($manifest)
$magic = [Text.Encoding]::ASCII.GetBytes('HOLOSETUP/PAYLD1')
$target = Join-Path $out "Holo-Setup-$version.exe"
$fs = [IO.File]::Create($target)
try {
  foreach ($p in @($stub, $zip)) {
    $in = [IO.File]::OpenRead($p)
    try { $in.CopyTo($fs) } finally { $in.Dispose() }
  }
  $fs.Write($mb, 0, $mb.Length)
  $fs.Write([BitConverter]::GetBytes([int]$mb.Length), 0, 4)
  $fs.Write($magic, 0, $magic.Length)
} finally { $fs.Dispose() }
Remove-Item $zip -Force
"Готово: $target ({0:N1} МБ; приложение {1:N0} файлов, {2:N0} МБ)" -f ((Get-Item $target).Length / 1MB), $files.Count, ($unpackedBytes / 1MB)
