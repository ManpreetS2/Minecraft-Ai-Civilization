#Requires -Version 7.4
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[0-9a-f]{40}$')]
    [string] $ExpectedSha,
    [switch] $FullWorkspace,
    [switch] $EvidenceBundles
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if (-not $IsWindows) {
    [Console]::Error.WriteLine('Native Windows is required. Offline Windows checks: NOT_RUN.')
    exit 2
}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$temp = [IO.Path]::GetTempPath()
foreach ($path in @($root, $temp)) {
    if ($path -notmatch '^[A-Za-z]:\\') { throw "Use a local NTFS drive for $path" }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
    if ($drive.DriveType -notin @([IO.DriveType]::Fixed, [IO.DriveType]::Removable) -or $drive.DriveFormat -ne 'NTFS') {
        throw "Local NTFS is required for the checkout and temporary fixtures: $path"
    }
}

$runId = [guid]::NewGuid().ToString('N').Substring(0, 12)
$evidence = Join-Path $temp "civ-v1-win-$runId"
New-Item -ItemType Directory -Path $evidence | Out-Null
$steps = [System.Collections.Generic.List[object]]::new()
$report = [ordered]@{
    expectedSha = $ExpectedSha
    windowsVersion = [Environment]::OSVersion.VersionString
    osArchitecture = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    powershell = $PSVersionTable.PSVersion.ToString()
    mode = 'offline_simulated'
    physicalMinecraft = 'NOT_PROVEN'
    appContainer = 'NOT_PROVEN'
    hostedCI = 'NOT_PROVEN'
    functionalStatus = 'NOT_RUN'
    releaseStatus = 'NOT_EVALUATED'
    shortNameCoverage = 'NOT_PROVEN_BY_THIS_RUNNER'
    status = 'INCOMPLETE'
    steps = $steps
}
$savedEnvironment = @{}

function Set-RunEnvironment([string] $Name, [AllowNull()] $Value) {
    if (-not $savedEnvironment.ContainsKey($Name)) {
        $savedEnvironment[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process')
    }
    [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
}

function Invoke-LoggedStep([string] $Name, [string] $Program, [string[]] $Arguments) {
    $logName = "$Name.log"
    Write-Host "Running $Name"
    & $Program @Arguments 2>&1 | Tee-Object -LiteralPath (Join-Path $evidence $logName) | Out-Host
    $code = $LASTEXITCODE
    $steps.Add([ordered]@{ name = $Name; command = @($Program) + $Arguments; exitCode = $code; log = $logName })
    if ($code -ne 0) { throw "$Name exited $code. See $logName." }
}

function Invoke-Vitest([string] $Name, [string[]] $Selection) {
    $jsonName = "$Name.vitest.json"
    $reportPath = Join-Path $evidence $jsonName
    $arguments = @('exec', 'vitest', 'run') + $Selection + @(
        '--maxWorkers=2', '--testTimeout=60000', '--hookTimeout=60000',
        '--reporter=default', '--reporter=json', "--outputFile.json=$reportPath"
    )
    Invoke-LoggedStep $Name $pnpm $arguments
    $counts = Get-Content -Raw -LiteralPath $reportPath | ConvertFrom-Json
    if ($counts.numPassedTests -lt 1 -or $counts.numFailedTests -ne 0) {
        throw "$Name did not report a nonempty successful test run."
    }
    $steps[$steps.Count - 1].testReport = $jsonName
    $steps[$steps.Count - 1].passed = $counts.numPassedTests
    $steps[$steps.Count - 1].skipped = $counts.numPendingTests + $counts.numTodoTests
}

$exitCode = 1
Push-Location $root
try {
    Get-ChildItem Env: | Where-Object {
        $_.Name -match '^(OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_API_KEY$|KEY_|CIV_APPROVE_|GIT_|NODE_OPTIONS$|SIM_CITIZEN_COUNT$)'
    } | ForEach-Object { Set-RunEnvironment $_.Name $null }
    Set-RunEnvironment 'LLM_PROVIDER' 'none'
    Set-RunEnvironment 'CLOUD_LLM_ENABLED' 'false'
    Set-RunEnvironment 'AUTO_START_PAPER' 'false'

    $git = (Get-Command git.exe -CommandType Application).Source
    $node = (Get-Command node.exe -CommandType Application).Source
    $pnpm = (Get-Command pnpm.cmd -CommandType Application).Source
    $head = & $git rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $head -ne $ExpectedSha) {
        throw "Checkout HEAD must equal the exact published source $ExpectedSha. Actual: $head"
    }
    $report.sourceSha = $head
    $dirty = & $git status --porcelain --untracked-files=normal
    if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Use a clean disposable checkout of the requested SHA.' }
    foreach ($file in @('.env', 'apps/orchestrator/.env')) {
        if (Test-Path -LiteralPath $file) { throw "Use a disposable checkout without $file." }
    }

    $nodeInfo = & $node -p 'JSON.stringify({platform:process.platform,arch:process.arch,node:process.version,abi:process.versions.modules})'
    if ($LASTEXITCODE -ne 0) { throw 'Could not query the Node executable.' }
    $report.node = $nodeInfo | ConvertFrom-Json
    if ($report.node.platform -ne 'win32' -or $report.node.node -ne 'v22.17.1') {
        throw 'Use native Windows Node 22.17.1, matching the repository CI.'
    }
    $report.pnpm = & $pnpm --version
    if ($LASTEXITCODE -ne 0 -or $report.pnpm -ne '10.16.0') {
        throw 'Use pnpm 10.16.0, matching Offline Acceptance Verification.'
    }

    Invoke-LoggedStep 'install' $pnpm @('install', '--frozen-lockfile')
    Invoke-LoggedStep 'native-sqlite' $pnpm @(
        '--filter', '@civ/agent-core', 'exec', 'node', '-e',
        "const Database = require('better-sqlite3'); const db = new Database(':memory:'); console.log(db.prepare('select sqlite_version() as version').get()); db.close()"
    )

    Invoke-Vitest 'filesystem-and-launch-refusal' @(
        'apps/orchestrator/src/construction-path-isolation.test.ts',
        'apps/orchestrator/src/construction-experiment-guard.test.ts',
        'apps/orchestrator/src/construction-live-boundaries.test.ts',
        'apps/orchestrator/src/off13-qa39-regressions.test.ts',
        'apps/orchestrator/src/runtime-sqlite-launch.test.ts'
    )
    Invoke-Vitest 'offline-runtime-and-authorization' @(
        'v1-demo-entrypoint', 'v1-offline-demo', 'v1-civilization', 'independent-offline-runtime',
        'planner-food-backoff', 'approval-journal', 'owner-stop-recovery', 'provider-durable-revocation'
    )
    Invoke-LoggedStep 'security' $pnpm @('test:security', '--maxWorkers=2')
    Invoke-Vitest 'cognition' @('--config', 'qa/ai-cognition/vitest.config.ts')
    Invoke-Vitest 'v1-suites' @('--config', 'tools/vitest.config.ts')
    Invoke-Vitest 'c1-r24-independent-acceptance' @('--config', 'qa/c1-r24/vitest.config.ts', '--maxWorkers=2')
    Invoke-Vitest 'physical-survival-r24' @('--config', 'qa/c1-r24-survival-release/vitest.config.ts')
    Invoke-LoggedStep 'v1-hunt-gate' $node @('qa/c1-r24-survival-release/scripts/v1-hunt-gate-report.mjs')
    Invoke-Vitest 'runtime-containment' @(
        'packages/agent-core/src/runtime-containment.test.ts',
        'apps/orchestrator/src/runtime-sqlite-launch.test.ts'
    )
    Invoke-Vitest 'shelter-round27-contract' @(
        '-c', 'qa/shelter-complete-qa/vitest.config.ts',
        'test/t8-round27-contract.test.ts',
        'test/t1-completion.test.ts',
        'test/t7-two-citizens.test.ts', '-t', 'T7.1|T7.3|T7.5|T12'
    )
    Invoke-LoggedStep 'action-audit-types' $pnpm @('exec', 'tsc', '-p', 'qa/action-audit/tsconfig.json')
    Invoke-LoggedStep 'action-audit-classifier-selftest' $node @('tools/ci/classify-action-audit.selftest.mjs')
    Invoke-LoggedStep 'action-audit-adjudicated' $pnpm @(
        'exec', 'bash', 'tools/ci/run-action-audit-with-adjudication.sh', (Join-Path $evidence 'action-audit.json')
    )

    $rosters = [ordered]@{ one_citizen = 'gpt'; one_v_one = 'claude,gpt'; two_v_two = 'claude,claude,gpt,gpt' }
    foreach ($mode in $rosters.Keys) {
        Invoke-LoggedStep "demo-$mode" $pnpm @('--filter', '@civ/orchestrator', 'v1:demo', '--', '--mode', $mode)
        $output = Get-Content -Raw -LiteralPath (Join-Path $evidence "demo-$mode.log")
        $start = $output.IndexOf("`n{")
        if ($start -lt 0) { throw "Missing JSON receipt for $mode." }
        $receipt = $output.Substring($start + 1) | ConvertFrom-Json
        $families = ($receipt.citizens.family | Sort-Object) -join ','
        if ($receipt.mode -ne $mode -or $receipt.environment -ne 'offline_simulated' -or
            $receipt.physicalMinecraft -ne 'NOT_PROVEN' -or $null -eq $receipt.actualPaidRequests -or
            $receipt.actualPaidRequests -ne 0 -or $families -ne $rosters[$mode]) {
            throw "Unexpected roster, receipt label or paid request count for $mode."
        }
        $uniqueIds = @($receipt.citizens.citizenId | Sort-Object -Unique)
        $uniqueNames = @($receipt.citizens.username | Sort-Object -Unique)
        if ($uniqueIds.Count -ne $receipt.citizens.Count -or $uniqueNames.Count -ne $receipt.citizens.Count) {
            throw "Repeated citizen identity or username in $mode."
        }
        foreach ($citizen in $receipt.citizens) {
            if ($null -eq $citizen.initial.inventoryCount -or $citizen.initial.inventoryCount -ne 0 -or
                $citizen.berryPickupEvents -lt 1 -or $citizen.hunger -le $citizen.initial.hunger -or
                $citizen.scriptedRequests -lt 1) {
                throw "Missing observed food, hunger or mock-provider evidence for $mode."
            }
        }
        $receipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $evidence "demo-$mode.json") -Encoding utf8
    }

    Invoke-LoggedStep 'typecheck' $pnpm @('typecheck')
    Invoke-LoggedStep 'typecheck-tools' $pnpm @('typecheck:tools')
    Invoke-LoggedStep 'lint' $pnpm @('lint')

    if ($EvidenceBundles) {
        $bundleRoot = "artifacts/v1/windows-$runId"
        Invoke-LoggedStep 'bundle-2' $pnpm @('v1:offline', '2', "$bundleRoot/scenario-2")
        Invoke-LoggedStep 'bundle-4' $pnpm @('v1:offline', '4', "$bundleRoot/scenario-4")
        Invoke-LoggedStep 'verify-bundles' $pnpm @(
            'exec', 'tsx', 'tools/ci/verify-offline-acceptance.ts',
            '--scenario2', "$bundleRoot/scenario-2", '--scenario4', "$bundleRoot/scenario-4",
            '--sha', $head, '--output', $bundleRoot
        )
        $report.bundleDirectory = $bundleRoot
    }
    if ($FullWorkspace) {
        Invoke-Vitest 'full-workspace' @()
    }

    $report.functionalStatus = if (@($steps | Where-Object { $_.skipped -gt 0 }).Count) {
        'OFFLINE_CHECKS_COMPLETED_WITH_SKIPS'
    } else { 'OFFLINE_CHECKS_COMPLETED' }

    # Archive only the missing QA directories from the pinned, independent source.
    $qaSha = '8c6e984faef0e6a1194a517ab57632e550b1562c'
    $report.independentQaSha = $qaSha
    $qaPaths = @('qa/c1-r18-food', 'qa/c1-r21-food', 'qa/c1-r22-food')
    foreach ($path in $qaPaths) {
        if (Test-Path -LiteralPath $path) { throw "QA overlay destination already exists: $path" }
    }
    $qaArchive = Join-Path $evidence 'independent-qa.tar'
    Invoke-LoggedStep 'fetch-independent-qa' $git @(
        'fetch', 'https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup.git',
        'refs/heads/qa/c1-r22-food-acceptance'
    )
    Invoke-LoggedStep 'archive-independent-qa' $git (@('archive', "--output=$qaArchive", $qaSha) + $qaPaths)
    $tar = (Get-Command tar.exe -CommandType Application).Source
    $expected = [ordered]@{
        'c1-r17-food' = 23; 'c1-r18-food' = 21; 'c1-r21-food' = 33; 'c1-r22-food' = 23; 'action-audit' = 77
    }
    $historical = @{
        'c1-r17-food' = ' A3 | B4 | C1 | D1 '
        'c1-r18-food' = ' H3 | K1 | K4 | O-a '
        'c1-r22-food' = ' HUNT-7 '
        'action-audit' = 'AUD-H1 huntAnimal never checks the signal|every mutating call site in production code is in the table|smelts when the furnace is not cancelled|reports the ingot when cancellation arrives|hunts successfully when the animal is removed|smeltItem checks the signal before taking furnace output'
    }
    $report.huntingScopeDecision = 'https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/51#issuecomment-7401557890'
    $report.independent = [ordered]@{}
    $blocked = $false
    try {
        Invoke-LoggedStep 'extract-independent-qa' $tar @('-xf', $qaArchive)
        foreach ($line in Get-Content 'qa/c1-r22-food/BYTE-MANIFEST.txt') {
            $blob, $path = $line -split '\s+', 2
            $actual = & $git hash-object --no-filters -- ($path.Trim())
            if ($LASTEXITCODE -ne 0 -or $actual -ne $blob) { throw "QA byte mismatch: $path" }
        }
        foreach ($suite in $expected.Keys) {
            $name = "$suite.vitest.json"
            $path = Join-Path $evidence $name
            $arguments = @('exec', 'vitest', 'run', '--config', "qa/$suite/vitest.config.ts",
                '--maxWorkers=2', '--reporter=default', '--reporter=json', "--outputFile.json=$path")
            $failure = $null
            try { Invoke-LoggedStep $suite $pnpm $arguments } catch { $failure = $_.Exception.Message }
            $counts = if (Test-Path -LiteralPath $path) { Get-Content -Raw -LiteralPath $path | ConvertFrom-Json }
            $cases = @($counts.testResults | ForEach-Object { $_.assertionResults } |
                Where-Object { $_.status -eq 'failed' } | ForEach-Object {
                    $classification = if ($historical[$suite] -and $_.fullName -cmatch $historical[$suite]) {
                        'HISTORICAL_CONTRACT'
                    } elseif ($suite -eq 'c1-r22-food' -and $_.fullName -cmatch ' HUNT-PROD-[12] ') {
                        'DEFERRED_NOT_IMPLEMENTED'
                    } else { 'RELEASE_BLOCKER' }
                    [ordered]@{ name = $_.fullName; classification = $classification }
                })
            $incomplete = $null -eq $counts -or $counts.numTotalTests -ne $expected[$suite] -or
                $counts.numPendingTests -ne 0 -or $counts.numTodoTests -ne 0 -or
                ($failure -and $cases.Count -eq 0)
            if ($suite -eq 'c1-r22-food') {
                $huntSafety = @($counts.testResults | ForEach-Object { $_.assertionResults } |
                    Where-Object { $_.fullName -cmatch ' HUNT-8 ' -and $_.status -eq 'passed' })
                if ($huntSafety.Count -ne 1) { $incomplete = $true }
            }
            $report.independent[$suite] = [ordered]@{
                expected = $expected[$suite]; passed = $counts.numPassedTests; failed = $counts.numFailedTests
                incomplete = [bool]$incomplete; commandFailure = $failure; failures = $cases; testReport = $name
            }
            if ($incomplete -or @($cases | Where-Object { $_.classification -eq 'RELEASE_BLOCKER' }).Count) {
                $blocked = $true
            }
        }
    } finally {
        foreach ($path in $qaPaths) {
            if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse }
        }
    }

    $report.releaseStatus = if ($blocked) { 'BLOCKED' } else { 'OFFLINE_GATES_PASSED_WITH_APPROVED_SCOPE_DEFERRAL' }
    $report.status = if ($blocked) { 'FUNCTIONAL_COMPLETE_RELEASE_BLOCKED' } else { $report.functionalStatus }
    if (-not $blocked) { $exitCode = 0 }

} catch {
    $report.status = 'FAILED_OR_BLOCKED'
    $report.failure = $_.Exception.Message
    [Console]::Error.WriteLine($report.failure)
} finally {
    $report.exitCode = $exitCode
    $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $evidence 'summary.json') -Encoding utf8
    Write-Host "Evidence: $evidence"
    foreach ($name in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], 'Process')
    }
    Pop-Location
}
exit $exitCode
