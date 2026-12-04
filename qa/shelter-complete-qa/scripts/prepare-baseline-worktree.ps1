#Requires -Version 7.4
param(
    [string] $BaselineSha = 'd9acdf528b6425aa689cb5c675fb9f8e7f63326d'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$parent = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$wt = Join-Path $parent ("civ-shelter-qa-baseline-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$git = (Get-Command git.exe).Source
& $git -C $root worktree add --detach $wt $BaselineSha | Out-Null
Write-Output $wt