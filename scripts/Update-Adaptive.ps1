# Run from the extracted portable folder. Checking never installs or launches anything.
[CmdletBinding()]
param([switch]$Stage)
$ErrorActionPreference = 'Stop'
$repository = 'yarik1390/tailremote'
$prefix = 'TailRemote-Adaptive'
$local = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'BUILD.txt') -TotalCount 1
if ($local -cnotmatch '^TailRemote Adaptive (\d+\.\d+\.\d+)-adaptive\.(\d+)$') {
    throw 'Missing or invalid portable build version.'
}
$current = [version]($Matches[1] + '.' + $Matches[2])
$headers = @{ Accept = 'application/vnd.github+json'; 'User-Agent' = 'TailRemote-Adaptive' }
$releases = Invoke-RestMethod -Headers $headers -TimeoutSec 30 -Uri "https://api.github.com/repos/$repository/releases?per_page=100"
$best = $current
foreach ($release in $releases) {
    if ($release.draft -or $release.tag_name -cnotmatch '^adaptive-(\d+\.\d+\.\d+)\.(\d+)$') { continue }
    $candidate = [version]($Matches[1] + '.' + $Matches[2])
    if ($candidate -le $best) { continue }
    $best = $candidate
    $version = $Matches[1] + '-adaptive.' + $Matches[2]
    $tag = $release.tag_name
    $selected = $release
}
if ($best -eq $current) {
    Write-Output "No newer Adaptive release found for $current."
    return
}
Write-Output "Available: https://github.com/$repository/releases/tag/$tag"
if (!$Stage) {
    Write-Output 'Run .\Update-Adaptive.ps1 -Stage to prepare a separate portable copy.'
    return
}

$name = "$prefix-$best-win64.zip"
$assets = @($selected.assets | Where-Object { $_.name -ceq $name })
$url = "https://github.com/$repository/releases/download/$tag/$name"
if ($assets.Count -ne 1 -or $assets[0].browser_download_url -cne $url -or
    $assets[0].digest -cnotmatch '^sha256:[a-f0-9]{64}$') {
    throw 'Expected a unique portable ZIP with a GitHub SHA-256 digest.'
}
$parent = Split-Path -Parent $PSScriptRoot
$destination = Join-Path $parent "$prefix-$best"
if (Test-Path -LiteralPath $destination) { throw "Already exists: $destination" }
$staging = Join-Path $parent ('.adaptive-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($staging)
$file = Join-Path $staging $name
Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file -TimeoutSec 120
if ("sha256:$((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash)" -ne $assets[0].digest) {
    throw 'Digest mismatch. Refusing to unpack this release.'
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($file)
try {
    $total = 0
    $seen = @{}
    $files = @('TailRemote.exe','tailremote.com','Update-Adaptive.ps1','Source.zip','trusted-peers.txt',
               'BUILD.txt','ADAPTIVE.md','LICENSE','THIRD_PARTY_LICENSES.md')
    $asset = '^Web/[a-zA-Z0-9_-]+(?:\.(?:js|css)(?:\.[0-9a-f]{64}\.gz)?|\.(?:png|svg|webp|webmanifest))\z'
    foreach ($entry in $archive.Entries) {
        $total += $entry.Length
        $path = $entry.FullName.Replace('\','/')
        if (!$path.StartsWith("$prefix/", [StringComparison]::Ordinal)) {
            throw 'Unexpected release layout.'
        }
        $relative = $path.Substring($prefix.Length + 1)
        if (($files -cnotcontains $relative -and $relative -cne 'Web/index.html' -and $relative -cnotmatch $asset) -or
            $seen.ContainsKey($relative) -or $seen.Count -ge 256 -or $total -gt 128MB) {
            throw 'Unexpected release layout or size.'
        }
        $seen[$relative] = $true
    }
    [IO.Compression.ZipFileExtensions]::ExtractToDirectory($archive, $staging)
} finally {
    $archive.Dispose()
}
$next = Join-Path $staging $prefix
foreach ($required in 'TailRemote.exe','tailremote.com','Web/index.html','Update-Adaptive.ps1','Source.zip','trusted-peers.txt') {
    if (!(Test-Path -LiteralPath (Join-Path $next $required) -PathType Leaf)) { throw "Missing $required" }
}
if ((Get-Content -LiteralPath (Join-Path $next 'BUILD.txt') -TotalCount 1) -cne "TailRemote Adaptive $version") {
    throw 'Release version mismatch.'
}
$target = Join-Path $next 'trusted-peers.txt'
if (Get-Content -LiteralPath $target | Where-Object { $_ -notmatch '^\s*(#.*)?$' }) {
    throw 'A release must have an empty viewer list.'
}
$peers = Join-Path $PSScriptRoot 'trusted-peers.txt'
if (Test-Path -LiteralPath $peers -PathType Leaf) {
    [IO.File]::Copy($peers, $target, $true)
}
[IO.Directory]::Move($next, $destination)
[IO.File]::Delete($file)
[IO.Directory]::Delete($staging)
Write-Output "Verified and staged in $destination"
Write-Output 'Check the trusted viewers, then quit the old host before starting the new one. Keep your old folder for rollback.'
