$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tokens = $null
$errors = $null
$path = Join-Path $PSScriptRoot 'windows-defender-pre-job.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
$definition = $ast.Find({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Assert-DefenderAssignment'
}, $true)
. ([scriptblock]::Create($definition.Extent.Text))

$approval = [pscustomobject]@{
  runId = '123'; attempt = '1'; tag = 'v0.1.16'; sha = 'a' * 40; imageId = 'fixture'
}
$job = @{
  GITHUB_REPOSITORY = 'dantraynor/tailchrome'
  GITHUB_WORKFLOW = 'Release Candidate'
  GITHUB_WORKFLOW_REF = 'dantraynor/tailchrome/.github/workflows/release.yml@refs/tags/v0.1.16'
  GITHUB_WORKFLOW_SHA = 'a' * 40
  GITHUB_JOB = 'scan-windows-defender'
  GITHUB_RUN_ID = '123'
  GITHUB_RUN_ATTEMPT = '1'
  GITHUB_REF = 'refs/tags/v0.1.16'
  GITHUB_REF_TYPE = 'tag'
  GITHUB_REF_NAME = 'v0.1.16'
  GITHUB_SHA = 'a' * 40
  RUNNER_ENVIRONMENT = 'self-hosted'
  RUNNER_OS = 'Windows'
  RUNNER_ARCH = 'X64'
  GITHUB_EVENT_NAME = 'push'
}
Assert-DefenderAssignment $approval 'fixture' $job
$job.GITHUB_EVENT_NAME = 'workflow_dispatch'
Assert-DefenderAssignment $approval 'fixture' $job
foreach ($key in $job.Keys) {
  foreach ($value in @($null, 'unexpected')) {
    $changed = $job.Clone()
    $changed[$key] = $value
    try { Assert-DefenderAssignment $approval 'fixture' $changed } catch {
      if ($_.Exception.Message -cne "Unapproved Defender assignment: $key.") { throw }
      continue
    }
    throw "Accepted incorrect $key"
  }
}
foreach ($image in @('', 'other')) {
  try { Assert-DefenderAssignment $approval $image $job } catch {
    if ($_.Exception.Message -notlike 'Missing or invalid host approval*') { throw }
    continue
  }
  throw 'Accepted incorrect image'
}
Write-Output 'PASS: Defender pre-job assignment policy'
