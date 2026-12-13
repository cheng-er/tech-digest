#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidatePattern('^([01]\d|2[0-3]):[0-5]\d$')]
    [string]$At = '18:45',
    [string]$NodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source),
    [string]$StateDir,
    [ValidateNotNullOrEmpty()]
    [ValidatePattern('\S')]
    [string]$TaskName = 'TechDigestEvening'
)

$ErrorActionPreference = 'Stop'
if ($PSBoundParameters.ContainsKey('StateDir') -and $StateDir.Trim().Length -eq 0) {
    throw 'StateDir must contain a non-whitespace character.'
}
$triggerAt = [datetime]::ParseExact($At, 'HH:mm', [Globalization.CultureInfo]::InvariantCulture)
$nodeFile = Get-Item -LiteralPath $NodePath -Force -ErrorAction SilentlyContinue
if ($nodeFile -isnot [IO.FileInfo]) {
    throw 'NodePath must point to an existing Node.js executable.'
}
$version = (& $nodeFile.FullName --version) -join ""
if ($LASTEXITCODE -ne 0 -or $version -cnotmatch '^v24\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$') {
    throw 'Node.js 24 is required.'
}

function Quote-NativePath([string]$Path) {
    $fullPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    # Native argv parsing consumes one backslash from each pair before the closing quote.
    return '"' + ([IO.Path]::GetFullPath($fullPath) -replace '\\+$', '$0$0') + '"'
}

$repo = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $repo 'bin\tech-digest.mjs'
$arguments = '--headless ' + (Quote-NativePath $nodeFile.FullName) + ' ' + (Quote-NativePath $entry) + ' run'
if ($StateDir) {
    $arguments += ' --state-dir ' + (Quote-NativePath $StateDir)
}

$actionOptions = @{
    Execute = Join-Path $env:SystemRoot 'System32\conhost.exe'
    Argument = $arguments
    WorkingDirectory = $repo
}
$principalOptions = @{
    UserId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    LogonType = 'Interactive'
    RunLevel = 'Limited'
}
$settingsOptions = @{
    StartWhenAvailable = $true
    MultipleInstances = 'IgnoreNew'
    ExecutionTimeLimit = New-TimeSpan -Minutes 25
    AllowStartIfOnBatteries = $true
    DontStopIfGoingOnBatteries = $true
}

if ($WhatIfPreference) {
    [pscustomobject]@{
        Action = 'Register-ScheduledTask'
        TaskName = $TaskName
        Trigger = 'Daily'
        At = $At
        Execute = $actionOptions.Execute
        Arguments = $actionOptions.Argument
        WorkingDirectory = $actionOptions.WorkingDirectory
        UserId = $principalOptions.UserId
        LogonType = $principalOptions.LogonType
        RunLevel = $principalOptions.RunLevel
        StartWhenAvailable = $settingsOptions.StartWhenAvailable
        MultipleInstances = $settingsOptions.MultipleInstances
        ExecutionTimeLimitMinutes = $settingsOptions.ExecutionTimeLimit.TotalMinutes
        AllowStartIfOnBatteries = $settingsOptions.AllowStartIfOnBatteries
        DontStopIfGoingOnBatteries = $settingsOptions.DontStopIfGoingOnBatteries
    } | ConvertTo-Json
    return
}

if ($PSCmdlet.ShouldProcess($TaskName, 'Register daily scheduled task')) {
    $action = New-ScheduledTaskAction @actionOptions
    $trigger = New-ScheduledTaskTrigger -Daily -At $triggerAt
    $principal = New-ScheduledTaskPrincipal @principalOptions
    $settings = New-ScheduledTaskSettingsSet @settingsOptions
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force
}
