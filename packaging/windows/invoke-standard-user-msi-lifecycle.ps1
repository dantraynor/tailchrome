#Requires -Version 7
<#
.SYNOPSIS
Runs test-msi-lifecycle.ps1 as a new, temporary standard local user.

.DESCRIPTION
For disposable Windows runners only. Run it as LocalSystem, the account that
the controlled Defender runner's jobs use. It:

1. creates a local user that belongs only to Users, with a random password
   that is never written out;
2. sets the Windows Installer machine policy DisableMSI to 0, the Windows 11
   client default, because Windows Server blocks unmanaged per-user installs;
3. gives the user access to this session's interactive desktop, WinSta0\Default,
   where Windows Installer starts custom actions;
4. logs the user on interactively, as Windows does for a person at the
   keyboard, loads the user's profile and runs the lifecycle check in that
   logon session on that desktop (a scheduled task's batch logon cannot
   connect to the Windows Installer service); and
5. ends the logon session, removes the desktop access, restores the policy,
   and removes the user and its profile.

It writes a JSON summary to -ResultPath and throws unless the check passed.
#>
param(
  [Parameter(Mandatory = $true)][string]$Msi,
  [Parameter(Mandatory = $true)][string]$RawExe,
  [Parameter(Mandatory = $true)][ValidatePattern('^v\d+\.\d+\.\d+$')][string]$Version,
  [Parameter(Mandatory = $true)][string]$WorkRoot,
  [Parameter(Mandatory = $true)][string]$ResultPath,
  [ValidatePattern('^[0-9a-f]{64}$')][string]$ExpectedMsiSha256,
  [ValidatePattern('^[0-9a-f]{64}$')][string]$ExpectedRawSha256,
  [ValidateRange(120, 3600)][int]$TimeoutSeconds = 900
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$policyKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Installer'

$startedAt = [DateTime]::UtcNow
$summary = [ordered]@{
  schemaVersion = 1
  check = 'standard-user-msi-lifecycle'
  result = 'failed'
  account = 'standard'
  helperVersion = $Version
  msiSha256 = $null
  rawSha256 = $null
  steps = @()
  nativeMessaging = @()
  installerPolicy = $null
  cleanup = [ordered]@{
    logon = 'not started'
    desktopAccess = 'not granted'
    profile = 'not created'
    user = 'not created'
    policy = 'unchanged'
  }
  failure = $null
  startedAt = $startedAt.ToString('o')
  completedAt = $null
}

function Get-Sha256([string]$Path) {
  (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

# Process.Start with a password does not work from LocalSystem, so log on and
# start the process directly.
if (-not ('Tailchrome.InteractiveLogon' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;

namespace Tailchrome {
  // Adds or removes a user's entries on WinSta0 and WinSta0\Default in this
  // session, leaving the rest of each access list as it was. Windows
  // Installer starts custom actions on that desktop, and the runas-style
  // CreateProcessWithLogonW grants the same access.
  public static class InteractiveDesktop {
    private const uint ReadControl = 0x00020000;
    private const uint WriteDac = 0x00040000;
    private const uint DaclSecurityInformation = 0x00000004;
    private const int WindowStationAllAccess = 0x000F037F;
    private const int DesktopAllAccess = 0x000F01FF;
    private const int ErrorInsufficientBuffer = 122;

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenWindowStationW(string name, bool inherit, uint desiredAccess);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenDesktopW(string name, uint flags, bool inherit, uint desiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetProcessWindowStation(IntPtr windowStation);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseWindowStation(IntPtr windowStation);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetUserObjectSecurity(IntPtr handle, ref uint requested, byte[] descriptor, uint length, out uint lengthNeeded);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetUserObjectSecurity(IntPtr handle, ref uint information, byte[] descriptor);

    public static void Grant(string sid) {
      Change(new SecurityIdentifier(sid), true);
    }

    public static void Revoke(string sid) {
      Change(new SecurityIdentifier(sid), false);
    }

    private static void Change(SecurityIdentifier sid, bool grant) {
      IntPtr station = OpenWindowStationW("WinSta0", false, ReadControl | WriteDac);
      if (station == IntPtr.Zero) {
        Fail("OpenWindowStation", Marshal.GetLastWin32Error());
      }
      try {
        IntPtr desktop = OpenDefaultDesktop(station);
        try {
          Apply(station, sid, WindowStationAllAccess, grant);
          Apply(desktop, sid, DesktopAllAccess, grant);
        } finally {
          CloseDesktop(desktop);
        }
      } finally {
        CloseWindowStation(station);
      }
    }

    // OpenDesktop only opens desktops of the process's own window station.
    private static IntPtr OpenDefaultDesktop(IntPtr station) {
      IntPtr previous = GetProcessWindowStation();
      if (previous == IntPtr.Zero) {
        Fail("GetProcessWindowStation", Marshal.GetLastWin32Error());
      }
      if (!SetProcessWindowStation(station)) {
        Fail("SetProcessWindowStation", Marshal.GetLastWin32Error());
      }
      IntPtr desktop = OpenDesktopW("Default", 0, false, ReadControl | WriteDac);
      int error = Marshal.GetLastWin32Error();
      if (!SetProcessWindowStation(previous)) {
        int restoreError = Marshal.GetLastWin32Error();
        if (desktop != IntPtr.Zero) {
          CloseDesktop(desktop);
        }
        Fail("SetProcessWindowStation", restoreError);
      }
      if (desktop == IntPtr.Zero) {
        Fail("OpenDesktop", error);
      }
      return desktop;
    }

    private static void Apply(IntPtr handle, SecurityIdentifier sid, int accessMask, bool grant) {
      uint information = DaclSecurityInformation;
      uint needed;
      if (!GetUserObjectSecurity(handle, ref information, null, 0, out needed) &&
          Marshal.GetLastWin32Error() != ErrorInsufficientBuffer) {
        Fail("GetUserObjectSecurity", Marshal.GetLastWin32Error());
      }
      byte[] buffer = new byte[needed];
      if (!GetUserObjectSecurity(handle, ref information, buffer, needed, out needed)) {
        Fail("GetUserObjectSecurity", Marshal.GetLastWin32Error());
      }
      RawSecurityDescriptor descriptor = new RawSecurityDescriptor(buffer, 0);
      RawAcl acl = descriptor.DiscretionaryAcl;
      if (acl == null) {
        // No access list means that everyone already has access.
        return;
      }
      for (int index = acl.Count - 1; index >= 0; index--) {
        CommonAce existing = acl[index] as CommonAce;
        if (existing != null && existing.SecurityIdentifier == sid) {
          acl.RemoveAce(index);
        }
      }
      if (grant) {
        // Explicit deny entries come first in canonical order.
        int position = 0;
        while (position < acl.Count && acl[position] is CommonAce &&
            ((CommonAce)acl[position]).AceQualifier == AceQualifier.AccessDenied &&
            (acl[position].AceFlags & AceFlags.Inherited) == 0) {
          position++;
        }
        acl.InsertAce(position, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, accessMask, sid, false, null));
      }
      byte[] updated = new byte[descriptor.BinaryLength];
      descriptor.GetBinaryForm(updated, 0);
      information = DaclSecurityInformation;
      if (!SetUserObjectSecurity(handle, ref information, updated)) {
        Fail("SetUserObjectSecurity", Marshal.GetLastWin32Error());
      }
    }

    private static void Fail(string operation, int error) {
      throw new Win32Exception(error, operation + " failed with Windows error " + error + ": " + new Win32Exception(error).Message);
    }
  }

  public sealed class InteractiveLogon : IDisposable {
    private const int LogonInteractive = 2;
    private const int LogonProviderDefault = 0;
    private const int ProfileNoUi = 1;
    private const uint CreateSuspended = 0x00000004;
    private const uint CreateUnicodeEnvironment = 0x00000400;
    private const uint CreateNoWindow = 0x08000000;
    private const uint WaitObject0 = 0x00000000;
    private const uint WaitTimeout = 0x00000102;
    private const int JobBasicAccountingInformation = 1;
    private const int JobExtendedLimitInformation = 9;
    private const uint JobKillOnClose = 0x00002000;
    private const uint TokenAdjustPrivileges = 0x0020;
    private const uint TokenQuery = 0x0008;
    private const uint PrivilegeEnabled = 0x00000002;
    private const int ErrorNotAllAssigned = 1300;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProfileInfo {
      public int Size;
      public int Flags;
      public string UserName;
      public string ProfilePath;
      public string DefaultPath;
      public string ServerName;
      public string PolicyPath;
      public IntPtr Profile;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo {
      public int Size;
      public string Reserved;
      public string Desktop;
      public string Title;
      public int X;
      public int Y;
      public int XSize;
      public int YSize;
      public int XCountChars;
      public int YCountChars;
      public int FillAttribute;
      public int Flags;
      public short ShowWindow;
      public short Reserved2Size;
      public IntPtr Reserved2;
      public IntPtr StdInput;
      public IntPtr StdOutput;
      public IntPtr StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation {
      public IntPtr Process;
      public IntPtr Thread;
      public int ProcessId;
      public int ThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobBasicLimits {
      public long PerProcessUserTimeLimit;
      public long PerJobUserTimeLimit;
      public uint LimitFlags;
      public UIntPtr MinimumWorkingSetSize;
      public UIntPtr MaximumWorkingSetSize;
      public uint ActiveProcessLimit;
      public UIntPtr Affinity;
      public uint PriorityClass;
      public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters {
      public ulong ReadOperationCount;
      public ulong WriteOperationCount;
      public ulong OtherOperationCount;
      public ulong ReadTransferCount;
      public ulong WriteTransferCount;
      public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobExtendedLimits {
      public JobBasicLimits BasicLimits;
      public IoCounters IoInfo;
      public UIntPtr ProcessMemoryLimit;
      public UIntPtr JobMemoryLimit;
      public UIntPtr PeakProcessMemoryUsed;
      public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobAccounting {
      public long TotalUserTime;
      public long TotalKernelTime;
      public long ThisPeriodTotalUserTime;
      public long ThisPeriodTotalKernelTime;
      public uint TotalPageFaultCount;
      public uint TotalProcesses;
      public uint ActiveProcesses;
      public uint TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid {
      public uint LowPart;
      public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenPrivilege {
      public int PrivilegeCount;
      public Luid Luid;
      public uint Attributes;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LogonUserW(string userName, string domain, string password, int logonType, int logonProvider, out IntPtr token);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LoadUserProfileW(IntPtr token, ref ProfileInfo profileInfo);

    [DllImport("userenv.dll", SetLastError = true)]
    private static extern bool UnloadUserProfile(IntPtr token, IntPtr profile);

    [DllImport("userenv.dll", SetLastError = true)]
    private static extern bool CreateEnvironmentBlock(out IntPtr environment, IntPtr token, bool inherit);

    [DllImport("userenv.dll", SetLastError = true)]
    private static extern bool DestroyEnvironmentBlock(IntPtr environment);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessAsUserW(IntPtr token, string applicationName, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory, ref StartupInfo startupInfo, out ProcessInformation processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr jobAttributes, IntPtr name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobExtendedLimits info, int length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out JobAccounting info, int length, IntPtr returnLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint desiredAccess, out IntPtr token);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool LookupPrivilegeValueW(string systemName, string name, out Luid luid);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAllPrivileges, ref TokenPrivilege newState, int bufferLength, IntPtr previousState, IntPtr returnLength);

    private IntPtr token;
    private IntPtr profile;
    private IntPtr environment;
    private IntPtr job;
    private IntPtr process;

    // Logs the user on interactively, then loads the user's profile and
    // environment the way Windows does at sign-in.
    public InteractiveLogon(string userName, string password) {
      // CreateProcessAsUser needs both for a token from LogonUser.
      EnablePrivilege("SeAssignPrimaryTokenPrivilege");
      EnablePrivilege("SeIncreaseQuotaPrivilege");
      try {
        IntPtr logonToken;
        if (!LogonUserW(userName, ".", password, LogonInteractive, LogonProviderDefault, out logonToken)) {
          Fail("LogonUser");
        }
        token = logonToken;
        ProfileInfo info = new ProfileInfo();
        info.Size = Marshal.SizeOf(typeof(ProfileInfo));
        info.Flags = ProfileNoUi;
        info.UserName = userName;
        if (!LoadUserProfileW(token, ref info)) {
          Fail("LoadUserProfile");
        }
        profile = info.Profile;
        IntPtr block;
        if (!CreateEnvironmentBlock(out block, token, false)) {
          Fail("CreateEnvironmentBlock");
        }
        environment = block;
      } catch {
        Close();
        throw;
      }
    }

    // Starts the command in a job, so that Close can end anything it leaves
    // running, and returns the process ID.
    public int Start(string applicationName, string commandLine, string currentDirectory) {
      if (token == IntPtr.Zero || process != IntPtr.Zero) {
        throw new InvalidOperationException("The logon is closed or already has a process");
      }
      job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
      if (job == IntPtr.Zero) {
        Fail("CreateJobObject");
      }
      JobExtendedLimits limits = new JobExtendedLimits();
      limits.BasicLimits.LimitFlags = JobKillOnClose;
      if (!SetInformationJobObject(job, JobExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(JobExtendedLimits)))) {
        Fail("SetInformationJobObject");
      }
      StartupInfo startup = new StartupInfo();
      startup.Size = Marshal.SizeOf(typeof(StartupInfo));
      // The desktop a person at the keyboard would use; see InteractiveDesktop.
      startup.Desktop = @"WinSta0\Default";
      ProcessInformation created;
      if (!CreateProcessAsUserW(token, applicationName, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false,
          CreateSuspended | CreateUnicodeEnvironment | CreateNoWindow, environment, currentDirectory, ref startup, out created)) {
        Fail("CreateProcessAsUser");
      }
      process = created.Process;
      try {
        if (!AssignProcessToJobObject(job, process)) {
          int error = Marshal.GetLastWin32Error();
          TerminateProcess(process, 1);
          Fail("AssignProcessToJobObject", error);
        }
        if (ResumeThread(created.Thread) == uint.MaxValue) {
          Fail("ResumeThread");
        }
      } finally {
        CloseHandle(created.Thread);
      }
      return created.ProcessId;
    }

    public bool WaitForExit(int milliseconds) {
      uint result = WaitForSingleObject(process, (uint)milliseconds);
      if (result == WaitObject0) {
        return true;
      }
      if (result != WaitTimeout) {
        Fail("WaitForSingleObject");
      }
      return false;
    }

    public uint ExitCode {
      get {
        uint code;
        if (!GetExitCodeProcess(process, out code)) {
          Fail("GetExitCodeProcess");
        }
        return code;
      }
    }

    // Ends every process in the job, unloads the profile and closes the
    // token, which ends the logon session. Returns "closed" or the problems.
    public string Close() {
      StringBuilder problems = new StringBuilder();
      if (job != IntPtr.Zero) {
        if (!TerminateJobObject(job, 1)) {
          Note(problems, "TerminateJobObject", Marshal.GetLastWin32Error());
        }
        for (int attempt = 0; attempt < 60; attempt++) {
          JobAccounting accounting;
          if (!QueryInformationJobObject(job, JobBasicAccountingInformation, out accounting, Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero) ||
              accounting.ActiveProcesses == 0) {
            break;
          }
          Thread.Sleep(500);
        }
        CloseHandle(job);
        job = IntPtr.Zero;
      }
      if (process != IntPtr.Zero) {
        CloseHandle(process);
        process = IntPtr.Zero;
      }
      if (environment != IntPtr.Zero) {
        DestroyEnvironmentBlock(environment);
        environment = IntPtr.Zero;
      }
      if (profile != IntPtr.Zero) {
        if (!UnloadUserProfile(token, profile)) {
          Note(problems, "UnloadUserProfile", Marshal.GetLastWin32Error());
        }
        profile = IntPtr.Zero;
      }
      if (token != IntPtr.Zero) {
        CloseHandle(token);
        token = IntPtr.Zero;
      }
      return problems.Length == 0 ? "closed" : problems.ToString();
    }

    public void Dispose() {
      Close();
    }

    private static void EnablePrivilege(string name) {
      IntPtr processToken;
      if (!OpenProcessToken(GetCurrentProcess(), TokenAdjustPrivileges | TokenQuery, out processToken)) {
        Fail("OpenProcessToken");
      }
      try {
        TokenPrivilege privilege = new TokenPrivilege();
        privilege.PrivilegeCount = 1;
        privilege.Attributes = PrivilegeEnabled;
        if (!LookupPrivilegeValueW(null, name, out privilege.Luid)) {
          Fail("LookupPrivilegeValue");
        }
        if (!AdjustTokenPrivileges(processToken, false, ref privilege, 0, IntPtr.Zero, IntPtr.Zero)) {
          Fail("AdjustTokenPrivileges");
        }
        if (Marshal.GetLastWin32Error() == ErrorNotAllAssigned) {
          throw new InvalidOperationException("This account does not hold " + name + "; run as LocalSystem");
        }
      } finally {
        CloseHandle(processToken);
      }
    }

    private static void Note(StringBuilder problems, string operation, int error) {
      if (problems.Length != 0) {
        problems.Append("; ");
      }
      problems.Append(Describe(operation, error));
    }

    private static string Describe(string operation, int error) {
      return operation + " failed with Windows error " + error + ": " + new Win32Exception(error).Message;
    }

    private static void Fail(string operation) {
      Fail(operation, Marshal.GetLastWin32Error());
    }

    private static void Fail(string operation, int error) {
      throw new Win32Exception(error, Describe(operation, error));
    }
  }
}
'@
}

function Format-Argument([string]$Value) {
  if ($Value -match '"') { throw "Unsupported argument: $Value" }
  if ($Value -match '\s') { return '"' + $Value + '"' }
  return $Value
}

if (-not [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) {
  throw 'Run this script as LocalSystem, as the controlled Defender runner does.'
}

$userName = 'tcmsi' + [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(4)).ToLowerInvariant()
$userCreated = $false
$policyChanged = $false
$previousPolicy = $null
$userSid = $null
$desktopGranted = $false
$logon = $null
$failure = $null

try {
  $Msi = (Resolve-Path -LiteralPath $Msi).Path
  $RawExe = (Resolve-Path -LiteralPath $RawExe).Path
  $summary.msiSha256 = Get-Sha256 $Msi
  $summary.rawSha256 = Get-Sha256 $RawExe
  if ($ExpectedMsiSha256 -and $summary.msiSha256 -ne $ExpectedMsiSha256) { throw "The MSI is $($summary.msiSha256), not $ExpectedMsiSha256" }
  if ($ExpectedRawSha256 -and $summary.rawSha256 -ne $ExpectedRawSha256) { throw "The raw helper is $($summary.rawSha256), not $ExpectedRawSha256" }

  if (Test-Path -LiteralPath $WorkRoot) { throw "$WorkRoot already exists" }
  $WorkRoot = (New-Item -ItemType Directory -Path $WorkRoot).FullName
  $logRoot = Join-Path $WorkRoot 'logs'
  $childLog = Join-Path $logRoot 'lifecycle.log'
  $childResultPath = Join-Path $WorkRoot 'result.json'
  $testScript = Join-Path $WorkRoot 'test-msi-lifecycle.ps1'
  $msiCopy = Join-Path $WorkRoot (Split-Path -Leaf $Msi)
  $rawCopy = Join-Path $WorkRoot (Split-Path -Leaf $RawExe)
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'test-msi-lifecycle.ps1') -Destination $testScript
  Copy-Item -LiteralPath $Msi -Destination $msiCopy
  Copy-Item -LiteralPath $RawExe -Destination $rawCopy
  if ((Get-Sha256 $msiCopy) -ne $summary.msiSha256 -or (Get-Sha256 $rawCopy) -ne $summary.rawSha256) {
    throw 'A copied file changed'
  }

  $passwordBytes = [Security.Cryptography.RandomNumberGenerator]::GetBytes(24)
  $password = 'Tc1!' + [Convert]::ToBase64String($passwordBytes)
  $securePassword = ConvertTo-SecureString $password -AsPlainText -Force
  New-LocalUser -Name $userName -Password $securePassword -PasswordNeverExpires -AccountNeverExpires `
    -UserMayNotChangePassword -Description 'Temporary user for the Tailchrome MSI check' | Out-Null
  $userCreated = $true
  $userSid = (Get-LocalUser -Name $userName).SID.Value
  if (-not (Get-LocalGroupMember -SID 'S-1-5-32-545' | Where-Object { $_.SID.Value -eq $userSid })) {
    Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $userName
  }
  if (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID.Value -eq $userSid }) {
    throw "$userName must not be an administrator"
  }
  icacls $WorkRoot /grant "*${userSid}:(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls exited $LASTEXITCODE" }
  Write-Host "Created temporary standard user $userName ($userSid)"

  $keyExisted = Test-Path $policyKey
  if ($keyExisted) {
    $property = (Get-ItemProperty $policyKey).PSObject.Properties['DisableMSI']
    if ($property) { $previousPolicy = [int]$property.Value }
  }
  $summary.installerPolicy = [ordered]@{
    key = $policyKey
    keyExisted = $keyExisted
    previousDisableMsi = $previousPolicy
    disableMsiDuringCheck = 0
  }
  if (-not (Test-Path $policyKey)) { New-Item -Path $policyKey -Force | Out-Null }
  New-ItemProperty -Path $policyKey -Name DisableMSI -PropertyType DWord -Value 0 -Force | Out-Null
  $policyChanged = $true
  Write-Host 'Windows Installer DisableMSI=0 for the check (Windows 11 client default)'

  $pwsh = (Get-Process -Id $PID).Path
  $arguments = @(
    $pwsh, '-NoLogo', '-NoProfile', '-NonInteractive', '-File', $testScript,
    '-Msi', $msiCopy, '-RawExe', $rawCopy, '-Version', $Version,
    '-LogRoot', $logRoot, '-Account', 'Standard', '-ResultPath', $childResultPath
  )
  if ($ExpectedMsiSha256) { $arguments += @('-ExpectedMsiSha256', $ExpectedMsiSha256) }
  if ($ExpectedRawSha256) { $arguments += @('-ExpectedRawSha256', $ExpectedRawSha256) }
  $commandLine = ($arguments | ForEach-Object { Format-Argument $_ }) -join ' '

  [Tailchrome.InteractiveDesktop]::Grant($userSid)
  $desktopGranted = $true
  $summary.cleanup.desktopAccess = 'granted'
  $logon = [Tailchrome.InteractiveLogon]::new($userName, $password)
  $password = $null
  $childId = $logon.Start($pwsh, $commandLine, $WorkRoot)
  Write-Host "Started the lifecycle check as $userName in an interactive logon (process $childId)"
  $finished = $logon.WaitForExit($TimeoutSeconds * 1000)
  if (Test-Path -LiteralPath $childLog) { Get-Content -LiteralPath $childLog | Write-Host }
  if (-not $finished) { throw "The lifecycle check did not finish within $TimeoutSeconds seconds" }
  $exitCode = $logon.ExitCode

  if (-not (Test-Path -LiteralPath $childResultPath)) {
    throw ('The lifecycle check exited 0x{0:X8} without a result' -f $exitCode)
  }
  $child = Get-Content -LiteralPath $childResultPath -Raw | ConvertFrom-Json
  $summary.steps = @($child.steps | ForEach-Object { $_.name })
  $summary.nativeMessaging = @($child.nativeMessaging)
  if ($exitCode -ne 0 -or $child.result -ne 'passed') {
    throw ('The lifecycle check failed (exit 0x{0:X8}): {1}' -f $exitCode, $child.failure)
  }
  if ($null -eq $child.account -or $child.account.requested -ne 'Standard' -or $child.account.elevated -ne $false -or
      $child.account.administratorsMember -ne $false -or $child.account.interactiveLogon -ne $true -or
      $child.account.sid -ne $userSid) {
    throw 'The lifecycle check did not run as the temporary standard user in an interactive logon'
  }
  if ($child.msiSha256 -ne $summary.msiSha256 -or $child.rawSha256 -ne $summary.rawSha256 -or $child.helperVersion -ne $Version) {
    throw 'The lifecycle check tested different files or a different version'
  }
  if (@($child.nativeMessaging | Where-Object { $_.version -eq $Version -and $_.pong -eq $true }).Count -ne 2) {
    throw 'The lifecycle check did not record native messaging after install and repair'
  }
  $summary.result = 'passed'
} catch {
  $failure = $_
  $summary.failure = $_.Exception.Message
} finally {
  $password = $null
  if ($logon) {
    try {
      $summary.cleanup.logon = $logon.Close()
    } catch { $summary.cleanup.logon = "not closed: $($_.Exception.Message)" }
  }
  if ($desktopGranted) {
    try {
      [Tailchrome.InteractiveDesktop]::Revoke($userSid)
      $summary.cleanup.desktopAccess = 'removed'
    } catch { $summary.cleanup.desktopAccess = "not removed: $($_.Exception.Message)" }
  }
  if ($policyChanged) {
    try {
      if ($summary.installerPolicy.keyExisted -eq $false) {
        Remove-Item -Path $policyKey -Recurse -Force
      } elseif ($null -eq $previousPolicy) {
        Remove-ItemProperty -Path $policyKey -Name DisableMSI
      } else {
        New-ItemProperty -Path $policyKey -Name DisableMSI -PropertyType DWord -Value $previousPolicy -Force | Out-Null
      }
      $summary.cleanup.policy = 'restored'
    } catch { $summary.cleanup.policy = "not restored: $($_.Exception.Message)" }
  }
  if ($userSid) {
    # Windows can take a few seconds to unload the profile after the logoff.
    $summary.cleanup.profile = 'not found'
    for ($attempt = 1; $attempt -le 20; $attempt++) {
      try {
        $userProfile = Get-CimInstance Win32_UserProfile -Filter "SID = '$userSid'"
        if (-not $userProfile) { break }
        if (-not $userProfile.Loaded) {
          $userProfile | Remove-CimInstance
          $summary.cleanup.profile = 'removed'
          break
        }
        $summary.cleanup.profile = 'still loaded'
      } catch { $summary.cleanup.profile = "not removed: $($_.Exception.Message)" }
      Start-Sleep -Seconds 3
    }
  }
  if ($userCreated) {
    try {
      Remove-LocalUser -Name $userName
      $summary.cleanup.user = 'removed'
    } catch { $summary.cleanup.user = "not removed: $($_.Exception.Message)" }
  }
  $summary.completedAt = [DateTime]::UtcNow.ToString('o')
  $summary | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $ResultPath -Encoding utf8NoBOM
  Write-Host ("Cleanup: logon {0}, desktop access {1}, profile {2}, user {3}, policy {4}" -f
    $summary.cleanup.logon, $summary.cleanup.desktopAccess, $summary.cleanup.profile,
    $summary.cleanup.user, $summary.cleanup.policy)
}

if ($failure) { throw $failure }
Write-Host "PASS: a new standard user installed, repaired and removed the MSI for $Version"
