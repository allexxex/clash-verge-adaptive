#Requires -Version 7.0
# Stages a verified Microsoft runtime without changing the standard installer.
param(
    [Parameter(Mandatory)][ValidateSet('x86_64-pc-windows-msvc','aarch64-pc-windows-msvc')][string]$Target,
    [string]$TauriRoot = (Join-Path $PSScriptRoot '../src-tauri'),
    [string]$CacheDirectory = [IO.Path]::GetTempPath()
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'A Windows build host is required.' }
$arch = if ($Target.StartsWith('x86_64')) { 'x64' } else { 'arm64' }
$lock = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'adaptive-webview2.json') | ConvertFrom-Json
$asset = $lock.$arch
$url = [Uri]$asset.url
$name = "Microsoft.WebView2.FixedVersionRuntime.$($lock.version).$arch.cab"
if ($url.Scheme -cne 'https' -or $url.Host -cne 'msedge.sf.dl.delivery.mp.microsoft.com' -or
    [IO.Path]::GetFileName($url.LocalPath) -cne $name -or $asset.sha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'Invalid runtime lock.' }
$cab = Join-Path $CacheDirectory $name
$root = (Resolve-Path -LiteralPath $TauriRoot).Path
$runtime = Join-Path $root 'WebView2'
$overlay = Join-Path $root 'adaptive-fixed.json'
if ((Test-Path -LiteralPath $runtime) -or (Test-Path -LiteralPath $overlay)) {
    throw 'Use a clean staging directory without a previous runtime or overlay.'
}
if (!(Test-Path -LiteralPath $cab)) {
    curl.exe --fail --location --retry 3 --silent --show-error --max-time 600 --output $cab $url.AbsoluteUri
    if ($LASTEXITCODE) { throw 'Microsoft WebView2 runtime download failed.' }
}
if ((Get-Item -LiteralPath $cab).Length -ne $asset.size -or (Get-FileHash -LiteralPath $cab).Hash -ne $asset.sha256) {
    throw 'Microsoft WebView2 CAB checksum or size mismatch.'
}
function Assert-MicrosoftRuntimeSignature([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
        throw "Invalid Microsoft publisher signature for $([IO.Path]::GetFileName($Path))."
    }
}
Assert-MicrosoftRuntimeSignature $cab
$scratch = Join-Path $CacheDirectory ('cva-webview-' + [Guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($scratch)
& "$env:SystemRoot\System32\expand.exe" $cab '-F:*' $scratch | Out-Null
if ($LASTEXITCODE) { throw 'The runtime CAB could not be expanded.' }
$browser = @(Get-ChildItem -LiteralPath $scratch -Recurse -File -Filter 'msedgewebview2.exe')
if ($browser.Count -ne 1) { throw 'Expected one WebView2 binary.' }
Assert-MicrosoftRuntimeSignature $browser[0].FullName
if ((Get-FileHash -LiteralPath $browser[0].FullName).Hash -ne $asset.browserSha256) { throw 'WebView2 browser digest mismatch.' }
if ($browser[0].VersionInfo.ProductVersion -ne $lock.version) { throw 'WebView2 version mismatch.' }
Copy-Item -LiteralPath $browser[0].DirectoryName -Destination $runtime -Recurse
$config = @{ bundle = @{ windows = @{ webviewInstallMode = @{ type = 'fixedRuntime'; path = 'WebView2' } } } }
[IO.File]::WriteAllText($overlay, ($config | ConvertTo-Json -Depth 7), [Text.UTF8Encoding]::new($false))
"Verified Microsoft WebView2 $($lock.version) $arch"
(Get-FileHash -LiteralPath (Join-Path $runtime 'msedgewebview2.exe')).Hash
