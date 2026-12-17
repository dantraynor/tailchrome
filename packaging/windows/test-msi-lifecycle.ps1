#Requires -Version 7
<#
.SYNOPSIS
Installs, repairs and removes the Tailchrome helper MSI as the current user.

.DESCRIPTION
Run on a disposable Windows machine as a disposable account; it installs
software into the account's profile. The check reads the MSI tables, extracts
the MSI to confirm that it embeds the exact raw helper, installs it per user,
verifies the native messaging registrations and a native messaging ping,
repairs and verifies again, then uninstalls and confirms that only Tailchrome
files and registrations were removed.

It writes a log to <LogRoot>\lifecycle.log, writes a JSON result when
-ResultPath is set, and exits 0 only when every step passes. Use
invoke-standard-user-msi-lifecycle.ps1 to run it as a new standard user.
#>
param(
  [Parameter(Mandatory = $true)][string]$Msi,
  [Parameter(Mandatory = $true)][string]$RawExe,
  [Parameter(Mandatory = $true)][ValidatePattern('^v\d+\.\d+\.\d+$')][string]$Version,
  [Parameter(Mandatory = $true)][string]$LogRoot,
  [Parameter(Mandatory = $true)][ValidateSet('Administrator', 'Standard')][string]$Account,
  [ValidatePattern('^[0-9a-f]{64}$')][string]$ExpectedMsiSha256,
  [ValidatePattern('^[0-9a-f]{64}$')][string]$ExpectedRawSha256,
  [string]$ResultPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$upgradeCode = '{4ADE97ED-5BE9-43D2-B426-AAD1C67CEFF8}'
$chromeOrigin = 'chrome-extension://bhfeceecialgilpedkoflminjgcjljll/'
$firefoxId = 'tailchrome@tesseras.org'
$administratorsSid = 'S-1-5-32-544'
$interactiveSid = 'S-1-5-4'
# Defender may hold a new executable for a cloud verdict on first run.
$helperReadTimeoutMilliseconds = 60000

$startedAt = [DateTime]::UtcNow
$steps = [System.Collections.Generic.List[object]]::new()
$nativeMessaging = [System.Collections.Generic.List[object]]::new()
$record = [ordered]@{
  schemaVersion = 1
  check = 'msi-lifecycle'
  result = 'failed'
  helperVersion = $Version
  account = $null
  msiSha256 = $null
  rawSha256 = $null
  msi = $null
  nativeMessaging = $nativeMessaging
  steps = $steps
  failure = $null
  startedAt = $startedAt.ToString('o')
  completedAt = $null
}

New-Item -ItemType Directory -Force -Path $LogRoot | Out-Null
$LogRoot = (Resolve-Path -LiteralPath $LogRoot).Path
$logPath = Join-Path $LogRoot 'lifecycle.log'
$msiLogs = New-Item -ItemType Directory -Force -Path (Join-Path $LogRoot 'msi-logs')

function Write-Log([string]$Message) {
  Add-Content -LiteralPath $logPath -Value ('{0} {1}' -f [DateTime]::UtcNow.ToString('o'), $Message) -Encoding utf8
  Write-Host $Message
}

function Add-Step([string]$Name, [string]$Detail = '') {
  $steps.Add([ordered]@{ name = $Name; detail = $Detail; completedAt = [DateTime]::UtcNow.ToString('o') })
  Write-Log ("PASS {0}{1}" -f $Name, $(if ($Detail) { ": $Detail" } else { '' }))
}

function Get-Sha256([string]$Path) {
  (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-MsiRows([string]$Sql) {
  # Plain .NET values only: PowerShell-wrapped pipeline values make COM
  # automation fail with DISP_E_TYPEMISMATCH.
  $call = [Reflection.BindingFlags]::InvokeMethod
  $get = [Reflection.BindingFlags]::GetProperty
  $installer = New-Object -ComObject WindowsInstaller.Installer
  $database = $installer.GetType().InvokeMember('OpenDatabase', $call, $null, $installer, [object[]]@([string]$Msi, [int]0))
  $view = $database.GetType().InvokeMember('OpenView', $call, $null, $database, [object[]]@([string]$Sql))
  [void]$view.GetType().InvokeMember('Execute', $call, $null, $view, $null)
  $rows = [System.Collections.Generic.List[object]]::new()
  while ($true) {
    $row = $view.GetType().InvokeMember('Fetch', $call, $null, $view, $null)
    if ($null -eq $row) { break }
    $count = [int]$row.GetType().InvokeMember('FieldCount', $get, $null, $row, $null)
    $fields = New-Object 'string[]' $count
    for ($i = 1; $i -le $count; $i++) {
      $fields[$i - 1] = [string]$row.GetType().InvokeMember('StringData', $get, $null, $row, [object[]]@([int]$i))
    }
    $rows.Add($fields)
  }
  [void]$view.GetType().InvokeMember('Close', $call, $null, $view, $null)
  return , $rows.ToArray()
}

function Invoke-Msi([string]$Action, [string]$Extra = '') {
  $log = Join-Path $msiLogs.FullName (($Action.TrimStart('/')) + '.log')
  # 1618: another installation is in progress, as on a freshly booted machine.
  for ($attempt = 1; $attempt -le 10; $attempt++) {
    $process = Start-Process msiexec.exe -ArgumentList "$Action `"$Msi`" /qn /norestart $Extra /lv `"$log`"" -Wait -PassThru
    if ($process.ExitCode -ne 1618) { break }
    Write-Log "msiexec $Action is waiting for another installation (attempt $attempt)"
    Start-Sleep -Seconds 30
  }
  if ($process.ExitCode -ne 0) {
    # The action that failed is logged just before the first "Return value 3".
    $lines = @(Get-Content -LiteralPath $log -ErrorAction SilentlyContinue)
    $end = $lines.Count - 1
    for ($index = 0; $index -lt $lines.Count; $index++) {
      if ($lines[$index] -match 'Return value 3') { $end = $index; break }
    }
    $excerpt = @(if ($end -ge 0) { $lines[[Math]::Max(0, $end - 20)..$end] | Where-Object { $_.Trim() } })
    foreach ($line in $excerpt) { Write-Log "msiexec $Action log: $line" }
    throw "msiexec $Action returned $($process.ExitCode): $(($excerpt | Select-Object -Last 6) -join ' | ')"
  }
  Add-Step "msiexec $Action"
}

function Read-Exact([IO.Stream]$Stream, [int]$Length) {
  $buffer = New-Object byte[] $Length
  $offset = 0
  while ($offset -lt $Length) {
    $task = $Stream.ReadAsync($buffer, $offset, $Length - $offset)
    if (-not $task.Wait($helperReadTimeoutMilliseconds)) { throw 'Timed out reading from the helper' }
    if ($task.Result -le 0) { throw 'The helper closed its output early' }
    $offset += $task.Result
  }
  return , $buffer
}

function Test-NativeMessaging([string]$Path, [string]$Phase) {
  $info = [Diagnostics.ProcessStartInfo]::new($Path)
  $info.UseShellExecute = $false
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $info.WorkingDirectory = Split-Path -Parent $Path
  $process = [Diagnostics.Process]::Start($info)
  $stderr = $process.StandardError.ReadToEndAsync()
  try {
    $payload = [Text.Encoding]::UTF8.GetBytes('{"cmd":"ping"}')
    $process.StandardInput.BaseStream.Write([BitConverter]::GetBytes([uint32]$payload.Length), 0, 4)
    $process.StandardInput.BaseStream.Write($payload, 0, $payload.Length)
    $process.StandardInput.BaseStream.Flush()
    $process.StandardInput.Close()
    $replies = foreach ($i in 1..2) {
      $length = [BitConverter]::ToUInt32((Read-Exact $process.StandardOutput.BaseStream 4), 0)
      if ($length -eq 0 -or $length -gt 1048576) { throw "The helper sent a $length-byte message" }
      [Text.Encoding]::UTF8.GetString((Read-Exact $process.StandardOutput.BaseStream ([int]$length))) | ConvertFrom-Json
    }
    if ($replies[0].cmd -ne 'procRunning' -or $replies[0].procRunning.version -ne $Version -or
        [int]$replies[0].procRunning.port -le 0 -or $replies[1].cmd -ne 'pong') {
      throw "Unexpected native messaging replies: $($replies | ConvertTo-Json -Compress -Depth 5)"
    }
    if (-not $process.WaitForExit(30000)) { throw 'The helper did not exit after its input closed' }
    $process.WaitForExit()
    $nativeMessaging.Add([ordered]@{
      phase = $Phase
      version = [string]$replies[0].procRunning.version
      port = [int]$replies[0].procRunning.port
      pong = $true
      exitCode = $process.ExitCode
    })
    Add-Step "native messaging after $Phase" "procRunning $($replies[0].procRunning.version), pong, exit $($process.ExitCode)"
  } finally {
    if (-not $process.HasExited) { $process.Kill($true) }
    if ($stderr.Wait(5000) -and $stderr.Result) {
      Write-Log ("helper stderr ({0}): {1}" -f $Phase, $stderr.Result.Trim())
    }
    $process.Dispose()
  }
}

try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $elevated = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  # Claims include deny-only groups, so this also finds an unelevated administrator.
  $administratorsMember = @($identity.Claims | Where-Object { $_.Value -eq $administratorsSid }).Count -gt 0
  $interactiveLogon = @($identity.Claims | Where-Object { $_.Value -eq $interactiveSid }).Count -gt 0
  # The token's known folder, not the inherited environment block.
  $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
  $profileDirectory = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($identity.User.Value)").ProfileImagePath
  $record.account = [ordered]@{
    name = $identity.Name
    sid = $identity.User.Value
    requested = $Account
    elevated = $elevated
    administratorsMember = $administratorsMember
    interactiveLogon = $interactiveLogon
    profile = $profileDirectory
    localAppData = $localAppData
  }
  Write-Log "account $($identity.Name), elevated $elevated, Administrators member $administratorsMember, interactive logon $interactiveLogon"
  if ($Account -eq 'Standard' -and ($elevated -or $administratorsMember)) { throw 'Expected a standard account outside the Administrators group' }
  if ($Account -eq 'Administrator' -and -not $elevated) { throw 'Expected an elevated administrator' }
  if (-not $localAppData.StartsWith($profileDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw "Local application data $localAppData is outside this account's profile $profileDirectory"
  }
  Add-Step 'account' "$Account account $($identity.Name) with profile $profileDirectory"

  $Msi = (Resolve-Path -LiteralPath $Msi).Path
  $RawExe = (Resolve-Path -LiteralPath $RawExe).Path
  $record.msiSha256 = Get-Sha256 $Msi
  $record.rawSha256 = Get-Sha256 $RawExe
  if ($ExpectedMsiSha256 -and $record.msiSha256 -ne $ExpectedMsiSha256) { throw "The MSI is $($record.msiSha256), not $ExpectedMsiSha256" }
  if ($ExpectedRawSha256 -and $record.rawSha256 -ne $ExpectedRawSha256) { throw "The raw helper is $($record.rawSha256), not $ExpectedRawSha256" }
  Add-Step 'hashes' "MSI $($record.msiSha256), raw helper $($record.rawSha256)"

  $properties = @{}
  foreach ($row in (Get-MsiRows 'SELECT `Property`, `Value` FROM `Property`')) { $properties[$row[0]] = $row[1] }
  # Assign before piping: Get-MsiRows returns its rows as one array.
  $files = Get-MsiRows 'SELECT `File`, `FileName` FROM `File`'
  $customActionRows = Get-MsiRows 'SELECT `Action`, `Type`, `Source`, `Target` FROM `CustomAction`'
  $customActions = @($customActionRows | ForEach-Object { $_ -join ' | ' })
  $record.msi = [ordered]@{
    productName = $properties['ProductName']
    productVersion = $properties['ProductVersion']
    manufacturer = $properties['Manufacturer']
    upgradeCode = $properties['UpgradeCode']
    allUsers = $properties['ALLUSERS']
    msiInstallPerUser = $properties['MSIINSTALLPERUSER']
    files = @($files | ForEach-Object { $_ -join ' | ' })
    customActions = $customActions
  }
  if ($properties['ProductVersion'] -ne $Version.TrimStart('v')) { throw "ProductVersion is $($properties['ProductVersion']), not $($Version.TrimStart('v'))" }
  if ($properties['UpgradeCode'] -ne $upgradeCode) { throw "UpgradeCode is $($properties['UpgradeCode'])" }
  if ($files.Count -ne 1 -or $files[0][1] -notmatch '(^|\|)tailscale-browser-ext\.exe$') { throw "Unexpected File table: $($record.msi.files -join '; ')" }
  Add-Step 'MSI tables' "ProductVersion $($properties['ProductVersion']), one file, $($customActions.Count) custom actions"

  $extracted = Join-Path $LogRoot 'msi-admin'
  Invoke-Msi '/a' "TARGETDIR=`"$extracted`""
  $embedded = @(Get-ChildItem -LiteralPath $extracted -Recurse -File -Filter 'tailscale-browser-ext.exe')
  if ($embedded.Count -ne 1) { throw "Expected one embedded helper, found $($embedded.Count)" }
  if ((Get-Sha256 $embedded[0].FullName) -ne $record.rawSha256) { throw 'The embedded helper differs from the raw helper' }
  Add-Step 'embedded helper' 'equals the raw helper'

  $installed = Join-Path $localAppData 'Tailscale\BrowserExt\installer\tailscale-browser-ext.exe'
  $chromium = @(
    'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.tailscale.browserext.chrome',
    'HKCU:\Software\Chromium\NativeMessagingHosts\com.tailscale.browserext.chrome',
    'HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.tailscale.browserext.chrome',
    'HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\com.tailscale.browserext.chrome',
    'HKCU:\Software\Vivaldi\NativeMessagingHosts\com.tailscale.browserext.chrome',
    'HKCU:\Software\Opera Software\Opera Stable\NativeMessagingHosts\com.tailscale.browserext.chrome'
  )
  $firefox = 'HKCU:\Software\Mozilla\NativeMessagingHosts\com.tailscale.browserext.firefox'
  $required = @($chromium[0], $firefox)

  function Test-Installed([string]$Phase) {
    if ((Get-Sha256 $installed) -ne $record.rawSha256) { throw "The installed helper differs from the raw helper after $Phase" }
    foreach ($key in $required) {
      if (-not (Test-Path $key)) { throw "Missing registration $key after $Phase" }
    }
    $registered = foreach ($key in @($chromium + $firefox) | Where-Object { Test-Path $_ }) {
      $manifest = Get-Content -LiteralPath (Get-Item $key).GetValue('') -Raw | ConvertFrom-Json
      if ($manifest.path -ne $installed) { throw "$key points at $($manifest.path)" }
      if ($key -eq $firefox) {
        if ($manifest.allowed_extensions -notcontains $firefoxId) { throw 'The Firefox manifest lacks the extension ID' }
      } elseif ($manifest.allowed_origins -notcontains $chromeOrigin) {
        throw "$key lacks the Chrome Web Store origin"
      }
      $key.Substring(6)
    }
    Add-Step "registrations after $Phase" ($registered -join ', ')
    Test-NativeMessaging $installed $Phase
  }

  if ((Test-Path $installed) -or @($required | Where-Object { Test-Path $_ }).Count -gt 0) { throw 'The profile already has a Tailchrome installation' }
  Invoke-Msi '/i'
  Test-Installed 'install'
  Invoke-Msi '/fa'
  Test-Installed 'repair'

  $sentinel = Join-Path $localAppData 'Tailscale\BrowserExt\unrelated.test'
  New-Item -ItemType File -Path $sentinel -Force | Out-Null
  Invoke-Msi '/x'
  if (Test-Path $installed) { throw 'Uninstall left the helper' }
  foreach ($key in @($chromium + $firefox)) {
    if ((Test-Path $key) -and (Get-Item $key).GetValue('')) { throw "Uninstall left $key" }
  }
  if (-not (Test-Path $sentinel)) { throw 'Uninstall removed an unrelated file' }
  Remove-Item -LiteralPath $sentinel
  Add-Step 'uninstall' 'helper and registrations removed, unrelated file kept'

  $record.result = 'passed'
  Write-Log "PASS ($Account): tables, extraction, install, repair and uninstall of the MSI"
} catch {
  $record.failure = $_.Exception.Message
  Write-Log "FAILED: $($_.Exception.Message)"
} finally {
  $record.completedAt = [DateTime]::UtcNow.ToString('o')
  if ($ResultPath) {
    $record | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $ResultPath -Encoding utf8NoBOM
  }
}
exit $(if ($record.result -eq 'passed') { 0 } else { 1 })
