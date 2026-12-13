import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const system32 = join(process.env.SystemRoot, "System32");
const powerShell = join(system32, "WindowsPowerShell", "v1.0", "powershell.exe");
const entry = join(repo, "bin", "tech-digest.mjs");
const defaultNode = process.execPath;

const previewHarness = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Import-Module Microsoft.PowerShell.Management
Import-Module Microsoft.PowerShell.Utility
$PSModuleAutoloadingPreference = 'None'
if (Get-Module -Name ScheduledTasks) {
    throw 'ScheduledTasks must stay unloaded in the test process'
}
function New-ScheduledTaskAction { throw 'SCHEDULER_CALLED: New-ScheduledTaskAction' }
function New-ScheduledTaskTrigger { throw 'SCHEDULER_CALLED: New-ScheduledTaskTrigger' }
function New-ScheduledTaskPrincipal { throw 'SCHEDULER_CALLED: New-ScheduledTaskPrincipal' }
function New-ScheduledTaskSettingsSet { throw 'SCHEDULER_CALLED: New-ScheduledTaskSettingsSet' }
function Register-ScheduledTask { throw 'SCHEDULER_CALLED: Register-ScheduledTask' }
function Unregister-ScheduledTask { throw 'SCHEDULER_CALLED: Unregister-ScheduledTask' }
foreach ($name in @('New-ScheduledTaskAction', 'New-ScheduledTaskTrigger', 'New-ScheduledTaskPrincipal',
    'New-ScheduledTaskSettingsSet', 'Register-ScheduledTask', 'Unregister-ScheduledTask')) {
    $command = Get-Command -Name $name -ListImported
    if ($command.CommandType -ne 'Function' -or $command.ModuleName) {
        throw "Missing scheduler test guard for $name"
    }
}
$inputData = ConvertFrom-Json $env:TECH_DIGEST_TEST_TASK_ARGS
$options = @{ WhatIf = $true }
foreach ($property in $inputData.PSObject.Properties) {
    $options[$property.Name] = $property.Value
}
& $env:TECH_DIGEST_TEST_TASK_SCRIPT @options
`;

function runPowerShell(command, env = {}) {
  return spawnSync(powerShell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64"),
  ], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
}

function taskPreview(operation, options = {}) {
  return runPowerShell(previewHarness, {
    TECH_DIGEST_TEST_TASK_SCRIPT: join(repo, "scripts", operation + "-task.ps1"),
    TECH_DIGEST_TEST_TASK_ARGS: JSON.stringify(options),
  });
}

function assertPreview(result) {
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.doesNotMatch(result.stderr, /SCHEDULER_CALLED/);
  return JSON.parse(result.stdout);
}

function assertRejected(result, message) {
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.match(result.stderr, message);
  assert.doesNotMatch(result.stderr, /SCHEDULER_CALLED/);
  assert.equal(result.stdout, "");
}

test("install WhatIf previews the default 18:45 interactive, limited daily task without scheduler cmdlets", () => {
  const preview = assertPreview(taskPreview("install"));
  assert.deepEqual(preview, {
    Action: "Register-ScheduledTask",
    TaskName: "TechDigestEvening",
    Trigger: "Daily",
    At: "18:45",
    Execute: join(system32, "conhost.exe"),
    Arguments: '--headless "' + defaultNode + '" "' + entry + '" run',
    WorkingDirectory: resolve(repo),
    UserId: preview.UserId,
    LogonType: "Interactive",
    RunLevel: "Limited",
    StartWhenAvailable: true,
    MultipleInstances: "IgnoreNew",
    ExecutionTimeLimitMinutes: 25,
    AllowStartIfOnBatteries: true,
    DontStopIfGoingOnBatteries: true,
  });
  assert.match(preview.UserId, /\\.+/);
});

test("install WhatIf quotes the explicit Node and a spaced state directory with a trailing backslash", () => {
  const stateDir = join(tmpdir(), "Digest Test State") + "\\";
  const preview = assertPreview(taskPreview("install", {
    At: "19:00",
    NodePath: process.execPath,
    StateDir: stateDir,
    TaskName: "TechDigestTest",
  }));
  assert.equal(preview.At, "19:00");
  assert.equal(preview.TaskName, "TechDigestTest");
  assert.equal(preview.Arguments,
    '--headless "' + process.execPath + '" "' + entry + '" run --state-dir "' + stateDir + '\\"');
});

test("install WhatIf rejects malformed times and missing Node paths without reaching the scheduler", () => {
  assertRejected(taskPreview("install", { At: "25:99" }), /25:99/);
  assertRejected(taskPreview("install", { At: "8:45" }), /8:45/);
  assertRejected(taskPreview("install", {
    NodePath: join(tmpdir(), "tech-digest-test-missing-node.exe"),
  }), /NodePath/);
});

test("install WhatIf rejects whitespace-only task names without reaching the scheduler", () => {
  assertRejected(taskPreview("install", { TaskName: "   " }), /TaskName/);
});

test("install WhatIf rejects explicitly blank state directories without reaching the scheduler", () => {
  for (const StateDir of ["   ", ""]) {
    assertRejected(taskPreview("install", { StateDir }), /StateDir must contain a non-whitespace character/);
  }
});

test("install WhatIf rejects older and newer Node majors", t => {
  const dir = mkdtempSync(join(tmpdir(), "digest-task-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const version of ["23.9.0", "25.0.0"]) {
    const nodePath = join(dir, "node-" + version + ".exe");
    const build = runPowerShell(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -OutputType ConsoleApplication -OutputAssembly $env:TECH_DIGEST_TEST_NODE_OUTPUT -TypeDefinition @"
using System;
public static class FakeNode {
    public static void Main() {
        Console.WriteLine("v$($env:TECH_DIGEST_TEST_NODE_VERSION)");
    }
}
"@
`, {
      TECH_DIGEST_TEST_NODE_OUTPUT: nodePath,
      TECH_DIGEST_TEST_NODE_VERSION: version,
    });
    assert.equal(build.status, 0, build.error?.message ?? build.stderr);
    assertRejected(taskPreview("install", { NodePath: nodePath }), /Node\.js 24/);
  }
});

test("uninstall WhatIf previews default and custom task names without scheduler cmdlets", () => {
  for (const TaskName of ["TechDigestEvening", "TechDigestTest"]) {
    const options = TaskName === "TechDigestEvening" ? undefined : { TaskName };
    assert.deepEqual(assertPreview(taskPreview("uninstall", options)), {
      Action: "Unregister-ScheduledTask",
      TaskName,
    });
  }
});

test("uninstall WhatIf rejects whitespace-only task names without reaching the scheduler", () => {
  assertRejected(taskPreview("uninstall", { TaskName: "   " }), /TaskName/);
});
