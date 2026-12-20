$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest
[Console]::InputEncoding = New-Object Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
function Assert-Fields($value,[string]$fields) {
  if ($null -eq $value -or ($value.PSObject.Properties.Name | Sort-Object) -join ',' -cne $fields) { throw 'Invalid task-control fields.' }
}
function Same-Path([string]$a,[string]$b) {
  if ($a.StartsWith('\\?\UNC\')) { $a = '\\' + $a.Substring(8) } elseif ($a.StartsWith('\\?\')) { $a = $a.Substring(4) }
  if ($b.StartsWith('\\?\UNC\')) { $b = '\\' + $b.Substring(8) } elseif ($b.StartsWith('\\?\')) { $b = $b.Substring(4) }
  return $a -ieq $b
}
function Assert-Path([string]$path) {
  if (-not [IO.Path]::IsPathRooted($path) -or $path -match '[\x00-\x1f]' -or [IO.Path]::GetFullPath($path) -cne $path) { throw 'Invalid task path.' }
}
function Assert-Account($process) {
  $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -OperationTimeoutSec 3
  if ($owner.ReturnValue -ne 0 -or $owner.Sid -cne $sid) { throw 'Process account differs.' }
}
function Assert-Args($actual,$wanted) {
  if ($actual.Count -ne $wanted.Count) { throw 'Process arguments differ.' }
  for ($i=0;$i -lt $actual.Count;$i++) { if ([IO.Path]::IsPathRooted($wanted[$i])) { if (-not (Same-Path $actual[$i] $wanted[$i])) { throw 'Process arguments differ.' } } elseif ($actual[$i] -cne $wanted[$i]) { throw 'Process arguments differ.' } }
}
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  Assert-Fields $request 'definition,id,operation,previous,version'
  if ($request.version -ne 2 -or $request.operation -cnotin @('context','inspect','register','start','remove','replace')) { throw 'Unsupported task-control request.' }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $sid = $identity.User.Value
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Use the selected unelevated Windows user.' }
  $result = [ordered]@{accountSid=$sid;task=$null}
  if ($request.operation -eq 'context') {
    if ($null -ne $request.id -or $null -ne $request.definition -or $null -ne $request.previous) { throw 'Context does not accept a task selection.' }
  } else {
    if ($request.id -isnot [string] -or $request.id -cnotmatch '^poracode-[a-f0-9]{32}\z') { throw 'Invalid task identity.' }
    if ($request.operation -ne 'replace' -and $null -ne $request.previous) { throw 'Unexpected previous definition.' }
    $service = New-Object -ComObject 'Schedule.Service'
    $service.Connect()
    $folder = $service.GetFolder('\')
    $task = $null
    try { $task = $folder.GetTask($request.id) } catch { if ($_.Exception.HResult -ne -2147024894) { throw } }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PoracodeTaskArgv {
  [DllImport("shell32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CommandLineToArgvW(string s,out int count);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  public static string[] Parse(string s) {
    int n; var p=CommandLineToArgvW(s,out n);
    if(p==IntPtr.Zero) throw new InvalidOperationException("Cannot inspect native process argv.");
    try { var a=new string[n]; for(int i=0;i<n;i++) a[i]=Marshal.PtrToStringUni(Marshal.ReadIntPtr(p,i*IntPtr.Size)); return a; }
    finally { LocalFree(p); }
  }
}
'@
    function New-Definition($selection) {
      Assert-Fields $selection 'accountSid,arguments,cli,executable,hostd,nonce,prefix,root'
      foreach ($property in $selection.PSObject.Properties) {
        if ($property.Value -isnot [string] -or [string]::IsNullOrWhiteSpace($property.Value)) { throw 'Invalid definition value.' }
      }
      if ($selection.accountSid -cne $sid -or $selection.nonce -cnotmatch '^[a-f0-9]{48}\z') { throw 'Task account or nonce differs.' }
      foreach ($path in @($selection.executable,$selection.prefix,$selection.cli,$selection.hostd,$selection.root)) { Assert-Path $path }
      if (-not (Same-Path $selection.executable (Join-Path $selection.prefix 'service-launcher-v2.exe'))) { throw 'Invalid launcher path.' }
      $cliDir = Split-Path -Parent $selection.cli
      $release = Split-Path -Parent $cliDir
      if ((Split-Path -Leaf $selection.cli) -cne 'poracode.exe' -or (Split-Path -Leaf $cliDir) -cne 'bin' -or
          -not (Same-Path (Split-Path -Parent $release) (Join-Path $selection.prefix 'releases'))) { throw 'Invalid CLI path.' }
      $target = switch ($env:PROCESSOR_ARCHITECTURE) { 'AMD64' { 'win32-x64' } 'ARM64' { 'win32-arm64' } default { throw 'Unsupported native architecture.' } }
      if (-not (Same-Path $selection.hostd (Join-Path $release "resources\hostd\$target\poracode-hostd.exe"))) { throw 'Invalid host path.' }
      $argv = @([PoracodeTaskArgv]::Parse('launcher ' + $selection.arguments) | Select-Object -Skip 1)
      if ($argv.Count -ne 10 -or $argv[0] -cne '--run-native-v2' -or $argv[1] -cne $selection.nonce -or
          -not (Same-Path $argv[2] $selection.prefix) -or -not (Same-Path $argv[9] $selection.root)) { throw 'Invalid launcher arguments.' }
      Assert-Path $argv[3]
      $profile = if ($selection.root.EndsWith('.host-v1', [StringComparison]::Ordinal)) { $selection.root.Substring(0,$selection.root.Length - 8) } else { $selection.root }
      if (-not (Same-Path $argv[3] $profile)) { throw 'Invalid profile root.' }
      for ($i=4;$i -lt 9;$i++) { if ($argv[$i] -cnotmatch '^[a-f0-9]{64}\z') { throw 'Invalid launcher digest.' } }
      foreach ($image in @(@($selection.cli,$argv[4]),@($selection.hostd,$argv[5]))) {
        $item = Get-Item -LiteralPath $image[0] -Force
        if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Get-FileHash -LiteralPath $image[0] -Algorithm SHA256).Hash -ine $image[1]) { throw 'Selected image differs.' }
      }
      $expected = $service.NewTask(0)
      $expected.RegistrationInfo.Description = 'Poracode ' + $selection.nonce
      $expected.RegistrationInfo.URI = '\' + $request.id
      $expected.RegistrationInfo.SecurityDescriptor = "D:P(A;;FA;;;$sid)"
      $expected.Principal.Id = 'PoracodeUser'
      $expected.Principal.UserId = $sid
      $expected.Principal.LogonType = 3
      $expected.Principal.RunLevel = 0
      $expected.Settings.AllowDemandStart = $true
      $expected.Settings.AllowHardTerminate = $false
      $expected.Settings.Enabled = $true
      $expected.Settings.Hidden = $false
      $expected.Settings.DisallowStartIfOnBatteries = $false
      $expected.Settings.StopIfGoingOnBatteries = $false
      $expected.Settings.RunOnlyIfIdle = $false
      $expected.Settings.IdleSettings.StopOnIdleEnd = $false
      $expected.Settings.IdleSettings.RestartOnIdle = $false
      $expected.Settings.ExecutionTimeLimit = 'PT0S'
      $expected.Settings.MultipleInstances = 2
      $expected.Settings.RestartCount = 0
      $trigger = $expected.Triggers.Create(9)
      $trigger.Id = 'UserLogon'
      $identifier = New-Object Security.Principal.SecurityIdentifier($sid)
      $trigger.UserId = $identifier.Translate([Security.Principal.NTAccount]).Value
      $trigger.Enabled = $true
      $action = $expected.Actions.Create(0)
      $expected.Actions.Context = 'PoracodeUser'
      $action.Id = 'PoracodeHost'
      $action.Path = $selection.executable
      $action.Arguments = $selection.arguments
      $action.WorkingDirectory = $selection.prefix
      return $expected
    }
    function Assert-Definition($expected) {
      if ($null -eq $task -or $null -eq $expected) { throw 'The registered task is absent or has no qualified definition.' }
      # Use the same native serializer for loaded and generated definitions;
      # Scheduler omits defaults and changes XML element ordering at registration.
      $loaded = $service.NewTask(0)
      $loaded.XmlText = [string]$task.Xml
      $expected.Settings.Enabled = $loaded.Settings.Enabled
      if ([string]$loaded.XmlText -cne [string]$expected.XmlText) { throw 'The loaded task definition differs; refusing further native effects.' }
      $acl = New-Object Security.AccessControl.RawSecurityDescriptor([string]$task.GetSecurityDescriptor(7))
      if ($acl.Owner.Value -cne $sid -or $null -eq $acl.DiscretionaryAcl) { throw 'Native task access is not owned by the selected account.' }
      # Scheduler may add a redundant read ACE for the same principal. Permit
      # only unconditional grants to that SID, with exactly full-control rights.
      $access = 0
      foreach ($ace in $acl.DiscretionaryAcl) {
        if ([int]$ace.AceType -ne 0 -or [int]$ace.AceFlags -ne 0 -or $ace.SecurityIdentifier.Value -cne $sid) { throw 'The native task access control differs from the selected account policy.' }
        $access = $access -bor $ace.AccessMask
      }
      if ($access -ne 0x1f01ff) { throw 'The native task access rights differ from the selected account policy.' }
    }
    $selection = $request.definition
    $expected = $null
    if ($request.operation -eq 'replace') {
      if ($null -eq $request.previous -or $null -eq $selection) { throw 'Replacement requires both definitions.' }
      $expected = New-Definition $request.previous
      if ($request.previous.prefix -ine $selection.prefix -or $request.previous.root -ine $selection.root) { throw 'Replacement changes task custody.' }
      $null = New-Definition $selection
      $selection = $request.previous
    } elseif ($null -ne $selection) { $expected = New-Definition $selection }
    elseif ($request.operation -ne 'inspect') { throw 'A definition is required.' }
    if ($null -ne $task) { Assert-Definition $expected }
    $snapshot = if ($null -ne $task) { [string]$task.Xml } else { $null }
    function Inspect-Processes($selection) {
      $instances = $null
      if ($null -ne $task) { $instances = $task.GetInstances(0) }
      $count = if ($null -ne $instances) { [int]$instances.Count } else { 0 }
      $state = if ($null -ne $task) { [ordered]@{enabled=[bool]$task.Enabled;instances=$count;wrapperPid=0;hostPid=0} } else { $null }
      if ($null -eq $selection) { return $state }
      $processes = @(Get-CimInstance Win32_Process -Filter "Name='service-launcher-v2.exe' OR Name='poracode.exe' OR Name='poracode-hostd.exe'" -OperationTimeoutSec 5)
      function Is-SelectedServe($process,[string]$mode) {
        if ([string]::IsNullOrWhiteSpace([string]$process.CommandLine)) { throw 'Cannot inspect selected process arguments.' }
        $args = @([PoracodeTaskArgv]::Parse([string]$process.CommandLine))
        if ($args.Count -lt 2 -or $args[1] -cne $mode) { return $false }
        $flags = @()
        for ($i=2;$i -lt $args.Count;$i++) { if ($args[$i] -ceq '--root') { $flags += $i } }
        if ($mode -ceq 'serve' -and $flags.Count -eq 0) { return $false }
        if ($flags.Count -ne 1 -or $flags[0]+1 -ge $args.Count) { throw 'Cannot identify selected serve root.' }
        return (Same-Path $args[($flags[0]+1)] $selection.root)
      }
      $wrappers = @($processes | Where-Object { Same-Path ([string]$_.ExecutablePath) $selection.executable })
      $clients = @($processes | Where-Object { (Same-Path ([string]$_.ExecutablePath) $selection.cli) -and (Is-SelectedServe $_ 'serve') })
      $hosts = @($processes | Where-Object { (Same-Path ([string]$_.ExecutablePath) $selection.hostd) -and (Is-SelectedServe $_ '--serve') })
      if ($count -gt 1 -or $wrappers.Count -gt 1 -or $clients.Count -gt 1 -or $hosts.Count -gt 1) { throw 'Ambiguous task process topology.' }
      if ($count -eq 0) {
        if ($wrappers.Count -or $clients.Count -or $hosts.Count) { throw 'Orphan task process remains.' }
        return $state
      }
      if ($null -eq $state) { throw 'Task launcher is not attested.' }
      if ($wrappers.Count -eq 0) {
        if ($clients.Count -or $hosts.Count) { throw 'Task launcher is not attested.' }
        return $state
      }
      $wrapper = $wrappers[0]
      $enginePid = [int]$instances.Item(1).EnginePID
      if ($enginePid -ne [int]$wrapper.ProcessId) {
        if ($enginePid -le 0 -or $enginePid -ne [int]$wrapper.ParentProcessId) { throw 'Task engine differs.' }
        $engine = Get-CimInstance Win32_Process -Filter "ProcessId=$enginePid" -OperationTimeoutSec 3
        if ($null -eq $engine -or $engine.CreationDate -gt $wrapper.CreationDate) { throw 'Task engine differs.' }
      }
      Assert-Account $wrapper
      $actual = @([PoracodeTaskArgv]::Parse([string]$wrapper.CommandLine))
      $wanted = @($selection.executable) + @([PoracodeTaskArgv]::Parse('launcher ' + $selection.arguments) | Select-Object -Skip 1)
      Assert-Args $actual $wanted
      $state.wrapperPid = [int]$wrapper.ProcessId
      if ($clients.Count -eq 0) {
        if ($hosts.Count) { throw 'Host has no selected CLI parent.' }
        return $state
      }
      $client = $clients[0]
      Assert-Account $client
      if ([int]$client.ParentProcessId -ne [int]$wrapper.ProcessId -or $client.CreationDate -lt $wrapper.CreationDate) { throw 'CLI ancestry differs.' }
      $actual = @([PoracodeTaskArgv]::Parse([string]$client.CommandLine))
      Assert-Args $actual @($selection.cli,'serve','--root',$selection.root)
      if ($hosts.Count) {
        $hostProcess = $hosts[0]
        Assert-Account $hostProcess
        if ([int]$hostProcess.ParentProcessId -ne [int]$client.ProcessId -or $hostProcess.CreationDate -lt $client.CreationDate) { throw 'Host ancestry differs.' }
        $actual = @([PoracodeTaskArgv]::Parse([string]$hostProcess.CommandLine))
        if ($actual.Count -lt 4 -or -not (Same-Path $actual[0] $selection.hostd) -or $actual[1] -cne '--serve') { throw 'Host arguments differ.' }
        $rootFlags = @()
        for ($i=2;$i -lt $actual.Count;$i++) { if ($actual[$i] -ceq '--root') { $rootFlags += $i } }
        if ($rootFlags.Count -ne 1 -or $rootFlags[0]+1 -ge $actual.Count -or -not (Same-Path $actual[($rootFlags[0]+1)] $selection.root)) { throw 'Host root differs.' }
        $state.hostPid = [int]$hostProcess.ProcessId
      }
      return $state
    }
    $state = Inspect-Processes $selection
    if ($null -ne $task -and [string]$task.Xml -cne $snapshot) { throw 'Task changed during inspection.' }
    if ($request.operation -eq 'register' -and $null -eq $task) {
      $task = $folder.RegisterTaskDefinition($request.id,$expected,34,$sid,$null,3,"D:P(A;;FA;;;$sid)")
      Assert-Definition $expected
      $state = Inspect-Processes $selection
    } elseif ($request.operation -in @('start','remove','replace')) {
      if ($null -eq $task -and $request.operation -ne 'remove') { throw 'Task is absent.' }
      if ($null -ne $state -and $state.instances -eq 1 -and $state.wrapperPid -eq 0) {
        # The wrapper exit event can precede Scheduler retiring its instance.
        $deadline = [Diagnostics.Stopwatch]::StartNew()
        while ($task.GetInstances(0).Count -and $deadline.ElapsedMilliseconds -lt 2000) { Start-Sleep -Milliseconds 100 }
        $state = Inspect-Processes $selection
        if ([string]$task.Xml -cne $snapshot) { throw 'Task changed during retirement.' }
      }
      if ($null -ne $state -and $state.instances -ne 0) { throw 'Task is active.' }
      if ($request.operation -eq 'start') {
        if (-not $state.enabled) { throw 'Task is disabled.' }
        [void]$task.Run($null)
        # Process ancestry is checked once the host publishes its owner record.
      } elseif ($request.operation -eq 'remove' -and $null -ne $task) {
        $folder.DeleteTask($request.id,0)
        $task = $null
        $state = $null
      } elseif ($request.operation -eq 'replace') {
        $expected = New-Definition $request.definition
        $task = $folder.RegisterTaskDefinition($request.id,$expected,36,$sid,$null,3,"D:P(A;;FA;;;$sid)")
        Assert-Definition $expected
        $state = Inspect-Processes $request.definition
      }
    }
    $result.task = $state
  }
  [Console]::Out.WriteLine(($result | ConvertTo-Json -Depth 8 -Compress))
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
