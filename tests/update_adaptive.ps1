# Offline tests. The fake GitHub responses and ZIP stay under a temporary directory.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Join-Path ([IO.Path]::GetTempPath()) ('adaptive-test-' + [guid]::NewGuid().ToString('N'))
$source = Join-Path $root 'old'
$fixture = Join-Path $root 'fixture'
$package = Join-Path $fixture 'TailRemote-Adaptive'
$zip = Join-Path $root 'fixture.zip'
$script = Join-Path $source 'Update-Adaptive.ps1'
$name = 'TailRemote-Adaptive-2.4.0.11-win64.zip'
$tag = 'adaptive-2.4.0.11'
$assetUrl = "https://github.com/yarik1390/tailremote/releases/download/$tag/$name"
$dest = Join-Path $root 'TailRemote-Adaptive-2.4.0.11'
$sample = "# fixture only" + [Environment]::NewLine + "192.0.2.1"
function Invoke-RestMethod($Uri, $Headers, $TimeoutSec) {
    if ($Uri -ne 'https://api.github.com/repos/yarik1390/tailremote/releases?per_page=100') { throw 'Wrong repository' }
    @(
        @{draft=$true; tag_name='adaptive-9.0.0.1'}
        @{draft=$false; tag_name='v20.0.0'}
        @{draft=$false; tag_name='adaptive-2.4.0.11'; assets=@(@{name=$name; digest=$digest; browser_download_url=$assetUrl})}
        @{draft=$false; tag_name='adaptive-2.1.0.2'}
    )
}
function Invoke-WebRequest($Uri, $OutFile, $TimeoutSec, [switch]$UseBasicParsing) {
    if ($Uri -ne $assetUrl) { throw 'Wrong asset URL' }
    Copy-Item -LiteralPath $zip -Destination $OutFile
}
function Assert-Refused($message) {
    try { & $script -Stage | Out-Null }
    catch {
        if ($_.Exception.Message -like "$message*") { return }
        throw
    }
    throw "Expected refusal: $message"
}
try {
    [void][IO.Directory]::CreateDirectory($source)
    [void][IO.Directory]::CreateDirectory((Join-Path $package 'Web'))
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../scripts/Update-Adaptive.ps1') -Destination $source
    [IO.File]::WriteAllText((Join-Path $source 'BUILD.txt'), 'TailRemote Adaptive 2.2.0-adaptive.10')
    [IO.File]::WriteAllText((Join-Path $source 'trusted-peers.txt'), $sample)
    [IO.File]::WriteAllText((Join-Path $package 'BUILD.txt'), 'TailRemote Adaptive 2.4.0-adaptive.11')
    foreach ($item in 'TailRemote.exe','tailremote.com','Web/index.html','Source.zip','Update-Adaptive.ps1','trusted-peers.txt') {
        [IO.File]::WriteAllText((Join-Path $package $item), '')
    }
    [IO.Compression.ZipFile]::CreateFromDirectory($fixture, $zip)
    $digest = 'sha256:' + ('0' * 64)
    $expectedNotice = "Available: https://github.com/yarik1390/tailremote/releases/tag/$tag"
    if ((& $script) -cnotcontains $expectedNotice -or (Test-Path $dest)) { throw 'Check failed' }
    Assert-Refused 'Digest mismatch'
    $digest = 'sha256:' + (Get-FileHash $zip).Hash.ToLowerInvariant()
    $assetUrl = 'https://example.invalid/fixture.zip'
    Assert-Refused 'Expected a unique portable ZIP'
    $assetUrl = "https://github.com/yarik1390/tailremote/releases/download/$tag/$name"
    $valid = $zip
    $zip = Join-Path $root 'preconfigured.zip'
    [IO.File]::WriteAllText((Join-Path $package 'trusted-peers.txt'), $sample)
    [IO.Compression.ZipFile]::CreateFromDirectory($fixture, $zip)
    $digest = 'sha256:' + (Get-FileHash $zip).Hash.ToLowerInvariant()
    Assert-Refused 'A release must have an empty viewer list'
    $zip = Join-Path $root 'unexpected.zip'
    [IO.File]::WriteAllText((Join-Path $fixture 'outside.txt'), 'unexpected')
    [IO.Compression.ZipFile]::CreateFromDirectory($fixture, $zip)
    $digest = 'sha256:' + (Get-FileHash $zip).Hash.ToLowerInvariant()
    Assert-Refused 'Unexpected release layout'
    [IO.File]::WriteAllText((Join-Path $package 'trusted-peers.txt'), '')
    [IO.File]::Delete((Join-Path $fixture 'outside.txt'))
    foreach ($extra in 'extra.dll','Web/extra.ps1','Web/unknown.js.gz') {
        $zip = Join-Path $root ([guid]::NewGuid().ToString('N') + '.zip')
        $entry = Join-Path $package $extra
        [IO.File]::WriteAllText($entry, 'unexpected')
        [IO.Compression.ZipFile]::CreateFromDirectory($fixture, $zip)
        $digest = 'sha256:' + (Get-FileHash $zip).Hash.ToLowerInvariant()
        Assert-Refused 'Unexpected release layout'
        [IO.File]::Delete($entry)
    }
    $zip = $valid
    $digest = 'sha256:' + (Get-FileHash $zip).Hash.ToLowerInvariant()
    & $script -Stage
    foreach ($dir in $source, $dest) {
        if ([IO.File]::ReadAllText((Join-Path $dir 'trusted-peers.txt')) -cne $sample) { throw 'Viewer list changed' }
    }
    Assert-Refused 'Already exists'
    [IO.File]::WriteAllText((Join-Path $source 'BUILD.txt'), 'TailRemote Adaptive 2.4.0-adaptive.12')
    if ((& $script -Stage | Out-String) -notmatch 'No newer') { throw 'Downgrade attempted' }
    Write-Output 'PASS: offline release selection, digest, URL, staging, rollback and downgrade checks'
} finally {
    $expectedRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($root)) -eq $expectedRoot -and
        (Split-Path -Leaf $root) -match '^adaptive-test-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
