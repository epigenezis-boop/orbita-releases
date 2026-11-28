<#
.SYNOPSIS
Independent, read-only verification of the Orbita Alpha 2.0.0-alpha.5 NSIS installer.

.DESCRIPTION
Checks the installer file itself (name, size, SHA-256, PE subsystem, version
resources) and, when -Unpacked is supplied, the electron-builder unpacked
output (app.asar presence, absence of updater metadata, executable version,
best-effort appId inspection). A best-effort scan of alpha/dist reports any
stable (Orbita.Player, without .Alpha) app id or stable artifact name.

The script never installs, executes, copies, moves or deletes the installer.
It requires no administrator rights. Output uses ASCII only; paths are passed
through -LiteralPath so spaces and Cyrillic characters are safe.

Exit code: 0 when every hard check passes, 1 otherwise. Warnings never change
the exit code.

.PARAMETER Path
Path to the installer .exe (required).

.PARAMETER Unpacked
Optional path to the unpacked executable (for example
alpha/dist/win-unpacked/Orbita Alpha.exe) or to the win-unpacked directory.

.PARAMETER DistRoot
Optional path to the electron-builder output directory used by the
report-only stable-payload scan. Defaults to <repo>/alpha/dist, then to the
installer's directory.

.PARAMETER ExpectedVersion
Version string the installer must carry. Defaults to 2.0.0-alpha.5.

.PARAMETER ExpectedAppId
appId that must be visible in inspected metadata. Defaults to
Orbita.Player.Alpha.

.EXAMPLE
pwsh -File tools/verify-alpha5-installer.ps1 -Path alpha/dist/Orbita-Alpha-Setup-2.0.0-alpha.5-x64.exe

.EXAMPLE
powershell -File tools/verify-alpha5-installer.ps1 `
  -Path 'alpha/dist/Orbita-Alpha-Setup-2.0.0-alpha.5-x64.exe' `
  -Unpacked 'alpha/dist/win-unpacked/Orbita Alpha.exe'
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Path,

    [string]$Unpacked,

    [string]$DistRoot,

    [string]$ExpectedVersion = '2.0.0-alpha.5',

    [string]$ExpectedAppId = 'Orbita.Player.Alpha'
)

$ErrorActionPreference = 'Stop'

# Keep redirected logs readable when the repository path contains Cyrillic.
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false) } catch { }

$ExpectedProductName = 'Orbita Alpha'
$ExpectedFileName = 'Orbita-Alpha-Setup-' + $ExpectedVersion + '-x64.exe'
$MinInstallerBytes = 50MB
$AppIdToken = 'Orbita.Player'
$script:Results = New-Object System.Collections.ArrayList

function Add-Result {
    param(
        [string]$Name,
        [ValidateSet('PASS', 'WARN', 'FAIL', 'INFO')]
        [string]$Status,
        [string]$Detail
    )

    [void]$script:Results.Add([pscustomobject]@{
        Name   = $Name
        Status = $Status
        Detail = $Detail
    })

    $color = 'Gray'
    if ($Status -eq 'PASS') { $color = 'Green' }
    elseif ($Status -eq 'WARN') { $color = 'Yellow' }
    elseif ($Status -eq 'FAIL') { $color = 'Red' }

    Write-Host ('[{0}] {1}' -f $Status, $Name) -ForegroundColor $color
    if (-not [string]::IsNullOrWhiteSpace($Detail)) {
        foreach ($line in ($Detail -split "`n")) {
            Write-Host ('       ' + $line.TrimEnd("`r"))
        }
    }
}

function Test-TextContains {
    param([string]$Value, [string]$Needle)
    if ([string]::IsNullOrWhiteSpace($Value)) { return $false }
    return $Value.IndexOf($Needle, [StringComparison]::OrdinalIgnoreCase) -ge 0
}

function Format-Bytes {
    param([long]$Bytes)
    $ci = [Globalization.CultureInfo]::InvariantCulture
    if ($Bytes -ge 1GB) { return ((($Bytes / 1GB).ToString('N2', $ci)) + ' GB') }
    if ($Bytes -ge 1MB) { return ((($Bytes / 1MB).ToString('N2', $ci)) + ' MB') }
    if ($Bytes -ge 1KB) { return ((($Bytes / 1KB).ToString('N2', $ci)) + ' KB') }
    return ([string]$Bytes + ' bytes')
}

function Get-PeInfo {
    param([string]$FilePath)

    $stream = $null
    try {
        $stream = [IO.File]::Open($FilePath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        if ($stream.Length -lt 512) { throw 'File is too small to be a PE image.' }

        $reader = New-Object IO.BinaryReader($stream)
        $stream.Position = 0x3C
        $peOffset = $reader.ReadInt32()
        if ($peOffset -lt 0 -or ($peOffset + 92) -gt $stream.Length) {
            throw ('Invalid PE header offset: {0}' -f $peOffset)
        }

        $stream.Position = $peOffset
        $signature = $reader.ReadBytes(4)
        if ($signature.Length -ne 4 -or $signature[0] -ne 0x50 -or $signature[1] -ne 0x45 -or
            $signature[2] -ne 0x00 -or $signature[3] -ne 0x00) {
            throw 'Missing PE signature.'
        }

        $stream.Position = $peOffset + 24
        $magic = $reader.ReadUInt16()
        if ($magic -ne 0x10B -and $magic -ne 0x20B) {
            throw ('Unsupported optional header magic: 0x{0:X}' -f $magic)
        }

        $stream.Position = $peOffset + 24 + 68
        $subsystem = $reader.ReadUInt16()

        return [pscustomobject]@{
            Ok        = $true
            Magic     = $magic
            Subsystem = $subsystem
            Error     = $null
        }
    }
    catch {
        return [pscustomobject]@{
            Ok        = $false
            Magic     = 0
            Subsystem = 0
            Error     = $_.Exception.Message
        }
    }
    finally {
        if ($null -ne $stream) { $stream.Dispose() }
    }
}

function Get-SubsystemName {
    param([int]$Subsystem)
    switch ($Subsystem) {
        1 { return 'Native' }
        2 { return 'Windows GUI' }
        3 { return 'Windows CUI' }
        5 { return 'OS/2 CUI' }
        7 { return 'POSIX CUI' }
        9 { return 'Windows CE GUI' }
        10 { return 'EFI application' }
        11 { return 'Xbox' }
        12 { return 'Windows boot' }
        14 { return 'Xbox code catalog' }
        default { return ('Unknown ({0})' -f $Subsystem) }
    }
}

function Get-AppIdHits {
    param([string]$Text, [string]$Token)

    $stable = $false
    $expected = $false
    $firstStable = -1
    $firstExpected = -1

    if (-not [string]::IsNullOrEmpty($Text) -and -not [string]::IsNullOrEmpty($Token)) {
        $start = 0
        while ($start -lt $Text.Length) {
            $index = $Text.IndexOf($Token, $start, [StringComparison]::Ordinal)
            if ($index -lt 0) { break }

            $followStart = $index + $Token.Length
            $follow = ''
            if ($followStart -lt $Text.Length) {
                $followLength = [Math]::Min(6, $Text.Length - $followStart)
                $follow = $Text.Substring($followStart, $followLength)
            }

            if ($follow.StartsWith('.Alpha', [StringComparison]::Ordinal)) {
                if (-not $expected) {
                    $expected = $true
                    $firstExpected = $index
                }
            }
            else {
                if (-not $stable) {
                    $stable = $true
                    $firstStable = $index
                }
            }

            $start = $followStart
        }
    }

    return [pscustomobject]@{
        Stable        = $stable
        Expected      = $expected
        FirstStable   = $firstStable
        FirstExpected = $firstExpected
    }
}

function Get-Snippet {
    param([string]$Text, [int]$Index, [int]$Radius = 40)

    if ($Index -lt 0 -or [string]::IsNullOrEmpty($Text)) { return '' }
    $start = [Math]::Max(0, $Index - $Radius)
    $length = [Math]::Min($Text.Length - $start, ($Radius * 2) + 32)
    $snippet = $Text.Substring($start, $length)
    $snippet = $snippet -replace "[`r`n`t]", ' '
    return $snippet.Trim()
}

function Read-FileAscii {
    param([string]$FilePath, [long]$MaxBytes = 33MB)

    $item = Get-Item -LiteralPath $FilePath -ErrorAction Stop
    if ($item.Length -gt $MaxBytes) { return $null }
    if ($item.Length -eq 0) { return '' }
    $bytes = [IO.File]::ReadAllBytes($item.FullName)
    return [Text.Encoding]::ASCII.GetString($bytes)
}

function Show-Summary {
    $passes = @($script:Results | Where-Object { $_.Status -eq 'PASS' })
    $warns = @($script:Results | Where-Object { $_.Status -eq 'WARN' })
    $fails = @($script:Results | Where-Object { $_.Status -eq 'FAIL' })

    Write-Host ''
    Write-Host '=== Summary ==='
    Write-Host ('PASS: {0}   WARN: {1}   FAIL: {2}' -f $passes.Count, $warns.Count, $fails.Count)

    if ($fails.Count -gt 0) {
        Write-Host 'Hard failures (exit code 1):' -ForegroundColor Red
        foreach ($failure in $fails) {
            Write-Host ('  - ' + $failure.Name) -ForegroundColor Red
        }
    }
    if ($warns.Count -gt 0) {
        Write-Host 'Warnings (reported only, not fatal):' -ForegroundColor Yellow
        foreach ($warning in $warns) {
            Write-Host ('  - ' + $warning.Name) -ForegroundColor Yellow
        }
    }

    if ($fails.Count -gt 0) {
        Write-Host 'RESULT=FAIL'
        return 1
    }

    Write-Host 'RESULT=PASS'
    return 0
}

Write-Host '=== Orbita Alpha installer verification ===' -ForegroundColor Cyan
Write-Host ('Expected version : ' + $ExpectedVersion)
Write-Host ('Expected appId   : ' + $ExpectedAppId)
Write-Host ('Expected file    : ' + $ExpectedFileName)
Write-Host ''

# ---------------------------------------------------------------- 1. file
$installerPath = $null
if (Test-Path -LiteralPath $Path -PathType Leaf) {
    $installerPath = (Resolve-Path -LiteralPath $Path).Path
}

if ($null -eq $installerPath) {
    Add-Result 'Installer file exists' 'FAIL' ('Not found or not a file: ' + $Path)
    $code = Show-Summary
    exit $code
}

Add-Result 'Installer file exists' 'PASS' $installerPath

$installerItem = Get-Item -LiteralPath $installerPath
$extension = [IO.Path]::GetExtension($installerPath)

if ([string]::Equals($extension, '.exe', [StringComparison]::OrdinalIgnoreCase)) {
    Add-Result 'Installer extension is .exe' 'PASS' ('Extension: ' + $extension)
}
else {
    Add-Result 'Installer extension is .exe' 'FAIL' ('Extension: ' + $extension)
}

if ($installerItem.Length -gt $MinInstallerBytes) {
    Add-Result 'Installer size above 50 MB' 'PASS' ('{0} bytes ({1})' -f $installerItem.Length, (Format-Bytes $installerItem.Length))
}
else {
    Add-Result 'Installer size above 50 MB' 'FAIL' ('{0} bytes ({1}); expected more than 50 MB' -f $installerItem.Length, (Format-Bytes $installerItem.Length))
}

# ---------------------------------------------------------------- 2. hash
try {
    $hash = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash.ToUpperInvariant()
    Write-Host ''
    Write-Host ('SHA256=' + $hash)
    Write-Host ('SHA-256 (uppercase): ' + $hash)
    Write-Host ''
    Add-Result 'SHA-256 computed and printed' 'PASS' ('SHA256=' + $hash)
}
catch {
    Add-Result 'SHA-256 computed and printed' 'FAIL' $_.Exception.Message
}

# ---------------------------------------------------------------- 3. name
$actualName = [IO.Path]::GetFileName($installerPath)
if ([string]::Equals($actualName, $ExpectedFileName, [StringComparison]::OrdinalIgnoreCase)) {
    Add-Result 'Installer filename matches expected pattern' 'PASS' $actualName
}
else {
    Add-Result 'Installer filename matches expected pattern' 'FAIL' (
        'expected: ' + $ExpectedFileName + "`n" +
        'actual:   ' + $actualName
    )
}

# ---------------------------------------------------------------- 4. PE
$pe = Get-PeInfo -FilePath $installerPath
if (-not $pe.Ok) {
    Add-Result 'Installer is a valid PE image' 'FAIL' ('PE parse error: ' + $pe.Error)
}
else {
    $magicName = 'PE32'
    if ($pe.Magic -eq 0x20B) { $magicName = 'PE32+' }
    if ($pe.Subsystem -eq 2) {
        Add-Result 'Installer PE subsystem is Windows GUI' 'PASS' (
            'magic: 0x{0:X} ({1}); subsystem: {2} ({3})' -f $pe.Magic, $magicName, $pe.Subsystem, (Get-SubsystemName $pe.Subsystem)
        )
    }
    else {
        Add-Result 'Installer PE subsystem is Windows GUI' 'FAIL' (
            'magic: 0x{0:X} ({1}); subsystem: {2} ({3})' -f $pe.Magic, $magicName, $pe.Subsystem, (Get-SubsystemName $pe.Subsystem)
        )
    }
}

# ---------------------------------------------------------------- 5. version resources
$versionInfo = $installerItem.VersionInfo
$productName = $versionInfo.ProductName
$fileVersion = $versionInfo.FileVersion
$productVersion = $versionInfo.ProductVersion
$versionDetail = (
    'ProductName    : ' + $productName + "`n" +
    'FileVersion    : ' + $fileVersion + "`n" +
    'ProductVersion : ' + $productVersion
)

if (Test-TextContains $productName $ExpectedProductName) {
    Add-Result ('Installer ProductName contains "{0}"' -f $ExpectedProductName) 'PASS' $versionDetail
}
else {
    Add-Result ('Installer ProductName contains "{0}"' -f $ExpectedProductName) 'FAIL' $versionDetail
}

$hasExpectedVersion = (Test-TextContains $fileVersion $ExpectedVersion) -or (Test-TextContains $productVersion $ExpectedVersion)
if ($hasExpectedVersion) {
    Add-Result ('Installer FileVersion/ProductVersion contains "{0}"' -f $ExpectedVersion) 'PASS' $versionDetail
}
else {
    Add-Result ('Installer FileVersion/ProductVersion contains "{0}"' -f $ExpectedVersion) 'FAIL' $versionDetail
}

# ---------------------------------------------------------------- 6. dist root (for report-only scan)
$dist = $DistRoot
if ([string]::IsNullOrWhiteSpace($dist)) {
    $repoRoot = Split-Path -Parent $PSScriptRoot
    $candidate = Join-Path $repoRoot 'alpha/dist'
    if (Test-Path -LiteralPath $candidate -PathType Container) {
        $dist = (Resolve-Path -LiteralPath $candidate).Path
    }
    else {
        $installerDir = Split-Path -Parent $installerPath
        if (Test-Path -LiteralPath $installerDir -PathType Container) { $dist = $installerDir }
    }
}

if (-not [string]::IsNullOrWhiteSpace($DistRoot) -and -not (Test-Path -LiteralPath $DistRoot -PathType Container)) {
    Add-Result 'Dist output directory available for scan' 'WARN' ('Not found: ' + $DistRoot)
}
elseif (-not [string]::IsNullOrWhiteSpace($dist) -and (Test-Path -LiteralPath $dist -PathType Container)) {
    $dist = (Resolve-Path -LiteralPath $dist).Path
    Add-Result 'Dist output directory available for scan' 'INFO' $dist
}
else {
    Add-Result 'Dist output directory available for scan' 'WARN' 'No alpha/dist directory found; stable-payload scan skipped.'
    $dist = $null
}

# ---------------------------------------------------------------- 7. unpacked output
if (-not [string]::IsNullOrWhiteSpace($Unpacked)) {
    $unpackedRoot = $null
    $unpackedExe = $null

    if (Test-Path -LiteralPath $Unpacked -PathType Container) {
        $unpackedRoot = (Resolve-Path -LiteralPath $Unpacked).Path
        $unpackedExe = Join-Path $unpackedRoot 'Orbita Alpha.exe'
    }
    elseif (Test-Path -LiteralPath $Unpacked -PathType Leaf) {
        $unpackedExe = (Resolve-Path -LiteralPath $Unpacked).Path
        $unpackedRoot = Split-Path -Parent $unpackedExe
    }

    if ($null -eq $unpackedRoot) {
        Add-Result 'Unpacked output exists' 'FAIL' ('Not found: ' + $Unpacked)
    }
    else {
        Add-Result 'Unpacked output exists' 'PASS' $unpackedRoot

        $resourcesDir = Join-Path $unpackedRoot 'resources'
        $appUpdateYml = Join-Path $resourcesDir 'app-update.yml'
        $asarPath = Join-Path $resourcesDir 'app.asar'

        # 7a. app-update.yml must not be packaged in alpha builds
        if (Test-Path -LiteralPath $appUpdateYml) {
            Add-Result 'Updater metadata resources/app-update.yml is absent' 'FAIL' ('Found: ' + $appUpdateYml)
        }
        else {
            Add-Result 'Updater metadata resources/app-update.yml is absent' 'PASS' ('Not present: ' + $appUpdateYml)
        }

        # 7b. latest.yml must not be emitted by --publish never
        $latestCandidates = New-Object System.Collections.ArrayList
        [void]$latestCandidates.Add((Join-Path $unpackedRoot 'latest.yml'))
        if (-not [string]::IsNullOrWhiteSpace($dist)) {
            [void]$latestCandidates.Add((Join-Path $dist 'latest.yml'))
        }
        $latestFound = @()
        foreach ($candidatePath in $latestCandidates) {
            if (Test-Path -LiteralPath $candidatePath) { $latestFound += $candidatePath }
        }
        if ($latestFound.Count -eq 0) {
            Add-Result 'Updater metadata latest.yml is absent' 'PASS' ('Checked: ' + ($latestCandidates -join '; '))
        }
        else {
            Add-Result 'Updater metadata latest.yml is absent' 'FAIL' ('Found: ' + ($latestFound -join '; '))
        }

        # 7c. app.asar must exist
        $asarOk = $false
        if (Test-Path -LiteralPath $asarPath -PathType Leaf) {
            $asarItem = Get-Item -LiteralPath $asarPath
            if ($asarItem.Length -gt 0) {
                $asarOk = $true
                Add-Result 'Unpacked resources/app.asar exists' 'PASS' ('{0} bytes ({1})' -f $asarItem.Length, (Format-Bytes $asarItem.Length))
            }
            else {
                Add-Result 'Unpacked resources/app.asar exists' 'FAIL' ('File is empty: ' + $asarPath)
            }
        }
        else {
            Add-Result 'Unpacked resources/app.asar exists' 'FAIL' ('Not found: ' + $asarPath)
        }

        # 7d. unpacked executable version resources
        if (Test-Path -LiteralPath $unpackedExe -PathType Leaf) {
            $unpackedInfo = (Get-Item -LiteralPath $unpackedExe).VersionInfo
            $unpackedProductName = $unpackedInfo.ProductName
            $unpackedFileVersion = $unpackedInfo.FileVersion
            $unpackedProductVersion = $unpackedInfo.ProductVersion
            $unpackedDetail = (
                'path           : ' + $unpackedExe + "`n" +
                'ProductName    : ' + $unpackedProductName + "`n" +
                'FileVersion    : ' + $unpackedFileVersion + "`n" +
                'ProductVersion : ' + $unpackedProductVersion
            )

            if (Test-TextContains $unpackedProductName $ExpectedProductName) {
                Add-Result ('Unpacked ProductName contains "{0}"' -f $ExpectedProductName) 'PASS' $unpackedDetail
            }
            else {
                Add-Result ('Unpacked ProductName contains "{0}"' -f $ExpectedProductName) 'FAIL' $unpackedDetail
            }

            $unpackedHasVersion = (Test-TextContains $unpackedFileVersion $ExpectedVersion) -or (Test-TextContains $unpackedProductVersion $ExpectedVersion)
            if ($unpackedHasVersion) {
                Add-Result ('Unpacked FileVersion/ProductVersion contains "{0}"' -f $ExpectedVersion) 'PASS' $unpackedDetail
            }
            else {
                Add-Result ('Unpacked FileVersion/ProductVersion contains "{0}"' -f $ExpectedVersion) 'FAIL' $unpackedDetail
            }

            $unpackedPe = Get-PeInfo -FilePath $unpackedExe
            if ($unpackedPe.Ok -and $unpackedPe.Subsystem -eq 2) {
                Add-Result 'Unpacked PE subsystem is Windows GUI' 'PASS' ('subsystem: ' + $unpackedPe.Subsystem + ' (' + (Get-SubsystemName $unpackedPe.Subsystem) + ')')
            }
            else {
                $peReason = $unpackedPe.Error
                if ($unpackedPe.Ok) { $peReason = 'subsystem: ' + $unpackedPe.Subsystem + ' (' + (Get-SubsystemName $unpackedPe.Subsystem) + ')' }
                Add-Result 'Unpacked PE subsystem is Windows GUI' 'FAIL' $peReason
            }
        }
        else {
            Add-Result 'Unpacked executable exists' 'FAIL' ('Not found: ' + $unpackedExe)
        }

        # 7e. appId, best effort from app.asar text
        $appIdDetail = $null
        $appIdStatus = 'WARN'
        if ($asarOk) {
            try {
                $asarText = Read-FileAscii -FilePath $asarPath -MaxBytes 64MB
                if ($null -eq $asarText) {
                    $appIdStatus = 'WARN'
                    $appIdDetail = 'app.asar is too large to inspect as text; appId not verified.'
                }
                else {
                    $appIdHits = Get-AppIdHits -Text $asarText -Token $AppIdToken
                    if ($appIdHits.Expected -and -not $appIdHits.Stable) {
                        $appIdStatus = 'PASS'
                        $appIdDetail = ('Found "' + $ExpectedAppId + '" in resources/app.asar')
                    }
                    elseif ($appIdHits.Stable) {
                        $appIdStatus = 'FAIL'
                        $appIdDetail = (
                            'Found stable app id "' + $AppIdToken + '" without ".Alpha" in resources/app.asar' + "`n" +
                            'context: ' + (Get-Snippet $asarText $appIdHits.FirstStable)
                        )
                    }
                    else {
                        $appIdStatus = 'WARN'
                        $appIdDetail = 'appId string not found in resources/app.asar; metadata not inspectable.'
                    }
                }
            }
            catch {
                $appIdStatus = 'WARN'
                $appIdDetail = ('app.asar could not be inspected: ' + $_.Exception.Message)
            }
        }
        else {
            $appIdDetail = 'resources/app.asar is unavailable; appId not inspected.'
        }
        Add-Result ('Unpacked appId is "' + $ExpectedAppId + '" (best effort)') $appIdStatus $appIdDetail
    }
}

# ---------------------------------------------------------------- 8. report-only stable-payload scan
if (-not [string]::IsNullOrWhiteSpace($dist)) {
    $scanExtensions = @('.yml', '.yaml', '.json', '.asar', '.txt', '.html', '.htm', '.js', '.cjs', '.mjs', '.nsh', '.xml', '.config', '.ini')
    $maxScanBytes = 33MB

    $scanFiles = @()
    try {
        $scanFiles = @(Get-ChildItem -LiteralPath $dist -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object {
            $scanExtensions -contains $_.Extension.ToLowerInvariant() -and $_.Length -le $maxScanBytes
        })
    }
    catch {
        Add-Result 'Stable app id scan of dist' 'WARN' ('Scan failed: ' + $_.Exception.Message)
    }

    $stableHits = New-Object System.Collections.ArrayList
    $expectedHits = 0
    $scanned = 0

    foreach ($file in $scanFiles) {
        try {
            $text = Read-FileAscii -FilePath $file.FullName -MaxBytes $maxScanBytes
            if ($null -eq $text) { continue }
            $scanned++
            $hits = Get-AppIdHits -Text $text -Token $AppIdToken
            if ($hits.Expected) { $expectedHits++ }
            if ($hits.Stable) {
                $relative = $file.FullName.Substring($dist.Length).TrimStart('\', '/')
                [void]$stableHits.Add(('{0}: {1}' -f $relative, (Get-Snippet $text $hits.FirstStable)))
            }
        }
        catch {
            # Best effort only; unreadable files are ignored by design.
        }
    }

    if ($stableHits.Count -eq 0) {
        Add-Result 'No stable Orbita.Player app id in text-inspectable dist files' 'PASS' (
            'Scanned {0} file(s) under {1}; compressed .exe/.dll payloads are not scanned by design.' -f $scanned, $dist
        )
    }
    else {
        $preview = @($stableHits | Select-Object -First 10)
        $detail = 'Scanned {0} file(s) under {1}. Occurrences of "{2}" not followed by ".Alpha":' -f $scanned, $dist, $AppIdToken
        foreach ($line in $preview) { $detail = $detail + "`n" + $line }
        if ($stableHits.Count -gt $preview.Count) {
            $detail = $detail + "`n" + ('... and {0} more' -f ($stableHits.Count - $preview.Count))
        }
        Add-Result 'No stable Orbita.Player app id in text-inspectable dist files' 'WARN' $detail
    }

    Add-Result 'Expected appId occurrences in dist (informational)' 'INFO' (
        'Files containing "' + $ExpectedAppId + '": ' + $expectedHits
    )

    # Stable artifact naming (e.g. Orbita-Setup-1.8.0-x64.exe) is report-only.
    $stableNamed = @()
    try {
        $stableNamed = @(Get-ChildItem -LiteralPath $dist -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object {
            $_.Name -like 'Orbita-Setup-*' -or $_.Name -like 'Orbita-Setup-1.8*'
        })
    }
    catch {
        # Best effort only.
    }

    if ($stableNamed.Count -eq 0) {
        Add-Result 'No stable artifact names in dist' 'PASS' 'No Orbita-Setup-* files found.'
    }
    else {
        $names = @($stableNamed | ForEach-Object { $_.FullName.Substring($dist.Length).TrimStart('\', '/') })
        Add-Result 'No stable artifact names in dist' 'WARN' ('Found: ' + ($names -join '; '))
    }
}

$exitCode = Show-Summary
exit $exitCode
