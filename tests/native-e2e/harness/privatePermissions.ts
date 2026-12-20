import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { chmodSync, statSync } from "node:fs";

function windowsAcl(path: string, operation: "protect" | "check", directory: boolean): boolean {
  const script = `
$ErrorActionPreference = 'Stop'
$path = $env:PORACODE_ACL_PATH
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
if ($env:PORACODE_ACL_OPERATION -eq 'protect') {
  $acl = $(if ($env:PORACODE_ACL_DIRECTORY -eq "1") { (New-Object System.IO.DirectoryInfo($path)).GetAccessControl() } else { (New-Object System.IO.FileInfo($path)).GetAccessControl() })
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.Access)) { [void]$acl.RemoveAccessRuleSpecific($rule) }
  $inherit = if ($env:PORACODE_ACL_DIRECTORY -eq '1') { 'ContainerInherit, ObjectInherit' } else { 'None' }
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', $inherit, 'None', 'Allow')
  $acl.AddAccessRule($rule)
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($system, 'FullControl', $inherit, 'None', 'Allow'))
  (New-Object System.IO.DirectoryInfo($path)).SetAccessControl($acl)
}
$acl = $(if ($env:PORACODE_ACL_DIRECTORY -eq "1") { (New-Object System.IO.DirectoryInfo($path)).GetAccessControl() } else { (New-Object System.IO.FileInfo($path)).GetAccessControl() })
$owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier])
if ($owner.Value -ne $sid.Value) { exit 1 }
$rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
$own = $false
foreach ($rule in $rules) {
  if ($rule.AccessControlType -ne 'Allow') { continue }
  if ($rule.IdentityReference.Value -notin @($sid.Value, $system.Value)) { exit 1 }
  if ($rule.IdentityReference.Value -eq $sid.Value -and ($rule.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::ReadData)) { $own = $true }
}
if (!$own) { exit 1 }
`;
  try {
    execFileSync(
      join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      {
        windowsHide: true,
        timeout: 10000,
        env: {
          ...process.env,
          PSModulePath: join(
            process.env.SystemRoot!,
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "Modules",
          ),
          PORACODE_ACL_PATH: path,
          PORACODE_ACL_OPERATION: operation,
          PORACODE_ACL_DIRECTORY: directory ? "1" : "0",
        },
        stdio: "pipe",
      },
    );
    return true;
  } catch {
    return false;
  }
}

export function protectNewDirectory(path: string): void {
  if (process.platform === "win32") {
    if (!windowsAcl(path, "protect", true)) throw new Error("Cannot secure native-e2e directory");
  } else chmodSync(path, 0o700);
}

export function isPrivatePath(path: string, directory = false): boolean {
  if (process.platform === "win32") return windowsAcl(path, "check", directory);
  return (statSync(path).mode & 0o777) === (directory ? 0o700 : 0o600);
}
