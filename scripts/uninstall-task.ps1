#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateNotNullOrEmpty()]
    [ValidatePattern('\S')]
    [string]$TaskName = 'TechDigestEvening'
)

$ErrorActionPreference = 'Stop'
if ($WhatIfPreference) {
    [pscustomobject]@{
        Action = 'Unregister-ScheduledTask'
        TaskName = $TaskName
    } | ConvertTo-Json
    return
}

if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister scheduled task')) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
