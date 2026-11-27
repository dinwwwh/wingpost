# Installs the Wingpost binary on Windows (x64):
#   irm https://raw.githubusercontent.com/dinwwwh/wingpost/main/install.ps1 | iex
# WINGPOST_VERSION   a release tag like v0.1.0 (default: the latest release)
# WINGPOST_DIR       where to put it (default: %LOCALAPPDATA%\Programs\wingpost), added to your PATH
# GITHUB_TOKEN       a token that can read the repository, while it is private
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Windows PowerShell 5.1 needs TLS 1.2 turned on for GitHub.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$repo = 'dinwwwh/wingpost'
$releases = if ($env:WINGPOST_RELEASES) { $env:WINGPOST_RELEASES } else { "https://github.com/$repo/releases" }
$api = if ($env:WINGPOST_API) { $env:WINGPOST_API } else { "https://api.github.com/repos/$repo/releases" }
$version = if ($env:WINGPOST_VERSION) { $env:WINGPOST_VERSION } else { 'latest' }
$dir = if ($env:WINGPOST_DIR) { $env:WINGPOST_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\wingpost' }
$asset = 'wingpost-windows-x64.exe'

if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
  Write-Error "There is no Wingpost build for Windows $env:PROCESSOR_ARCHITECTURE yet."
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
New-Item -ItemType Directory -Path $tmp | Out-Null

# A public download, or through the API with GITHUB_TOKEN.
function Get-Asset($name, $file) {
  if ($env:GITHUB_TOKEN) {
    $auth = @{ Authorization = "Bearer $env:GITHUB_TOKEN" }
    $rel = if ($version -eq 'latest') { 'latest' } else { "tags/$version" }
    $info = Invoke-RestMethod -Headers $auth -Uri "$api/$rel"
    $a = $info.assets | Where-Object { $_.name -eq $name } | Select-Object -First 1
    if (-not $a) { throw "Release $version has no $name." }
    # The API redirects to storage; PowerShell drops the token on the redirect.
    Invoke-WebRequest -Headers ($auth + @{ Accept = 'application/octet-stream' }) -Uri $a.url -OutFile $file -UseBasicParsing
  } else {
    $path = if ($version -eq 'latest') { 'latest/download' } else { "download/$version" }
    Invoke-WebRequest -Uri "$releases/$path/$name" -OutFile $file -UseBasicParsing
  }
}

try {
  Write-Host "Downloading $asset ($version)..."
  Get-Asset $asset (Join-Path $tmp $asset)
  Get-Asset 'SHA256SUMS' (Join-Path $tmp 'SHA256SUMS')

  $want = Get-Content (Join-Path $tmp 'SHA256SUMS') | ForEach-Object { $p = $_ -split '\s+'; if ($p[1] -eq $asset) { $p[0] } }
  $got = (Get-FileHash (Join-Path $tmp $asset) -Algorithm SHA256).Hash.ToLower()
  if (-not $want -or $want -ne $got) { throw 'Checksum does not match. Nothing was installed.' }

  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $exe = Join-Path $dir 'wingpost.exe'
  # A running wingpost.exe can't be replaced, but it can be renamed aside.
  if (Test-Path $exe) {
    Remove-Item -Force "$exe.old" -ErrorAction SilentlyContinue
    Move-Item -Force $exe "$exe.old"
  }
  Move-Item -Force (Join-Path $tmp $asset) $exe

  Write-Host "Installed $(& $exe version) to $exe"
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $dir)) {
    [Environment]::SetEnvironmentVariable('Path', "$userPath;$dir".TrimStart(';'), 'User')
    Write-Host "Added $dir to your PATH. Open a new terminal to run it as wingpost."
  }
  Write-Host 'Start it:  wingpost serve --data .\data --url https://your.domain'
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
