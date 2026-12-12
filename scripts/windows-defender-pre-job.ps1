$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Assert-DefenderAssignment {
  param($Approval, [string]$MachineImage, [System.Collections.IDictionary]$Job)

  if ($Approval -isnot [pscustomobject] -or
      $Approval.runId -isnot [string] -or $Approval.runId -cnotmatch '\A[1-9][0-9]*\z' -or
      $Approval.attempt -isnot [string] -or $Approval.attempt -cnotmatch '\A[1-9][0-9]*\z' -or
      $Approval.tag -isnot [string] -or $Approval.tag -cnotmatch '\Av[0-9]+\.[0-9]+\.[0-9]+\z' -or
      $Approval.sha -isnot [string] -or $Approval.sha -cnotmatch '\A[0-9a-f]{40}\z' -or
      $Approval.imageId -isnot [string] -or [string]::IsNullOrWhiteSpace($Approval.imageId) -or
      -not [string]::Equals($Approval.imageId, $MachineImage, [StringComparison]::Ordinal)) {
    throw 'Missing or invalid host approval or image identity.'
  }

  $expected = @{
    GITHUB_REPOSITORY = 'dantraynor/tailchrome'
    GITHUB_WORKFLOW = 'Release Candidate'
    GITHUB_WORKFLOW_REF = "dantraynor/tailchrome/.github/workflows/release.yml@refs/tags/$($Approval.tag)"
    GITHUB_WORKFLOW_SHA = $Approval.sha
    GITHUB_JOB = 'scan-windows-defender'
    GITHUB_RUN_ID = $Approval.runId
    GITHUB_RUN_ATTEMPT = $Approval.attempt
    GITHUB_REF = "refs/tags/$($Approval.tag)"
    GITHUB_REF_TYPE = 'tag'
    GITHUB_REF_NAME = $Approval.tag
    GITHUB_SHA = $Approval.sha
    RUNNER_ENVIRONMENT = 'self-hosted'
    RUNNER_OS = 'Windows'
    RUNNER_ARCH = 'X64'
  }
  foreach ($key in $expected.Keys) {
    if (-not [string]::Equals($expected[$key], $Job[$key], [StringComparison]::Ordinal)) {
      throw "Unapproved Defender assignment: $key."
    }
  }
  if ($Job['GITHUB_EVENT_NAME'] -cnotin @('push', 'workflow_dispatch')) {
    throw 'Unapproved Defender assignment: GITHUB_EVENT_NAME.'
  }
}

$approvalPath = Join-Path $PSScriptRoot 'approval.json'
$approval = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $approvalPath -Raw)
$machineImage = [Environment]::GetEnvironmentVariable('TAILCHROME_DEFENDER_IMAGE_ID', 'Machine')
Assert-DefenderAssignment $approval $machineImage ([Environment]::GetEnvironmentVariables())
