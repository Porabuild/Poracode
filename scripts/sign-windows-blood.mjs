import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { parse } from "yaml";
import blood from "../build/blood-helpers.cjs";
import { isMain } from "./lib/native-helper-prepare.mjs";

export function windowsSigningOptions(env) {
  const options = parse(readFileSync(new URL("../build/signing.yml", import.meta.url), "utf8")).win;
  for (const [key, value] of Object.entries(options.azureSignOptions)) {
    const variable = /^\$\{([A-Z_]+)\}$/u.exec(value)?.[1];
    if (!variable) continue;
    if (!env[variable]?.trim()) throw new Error("Missing Azure signing setting " + variable);
    options.azureSignOptions[key] = env[variable];
  }
  return options;
}

// Programs for WSL are Linux images, which Authenticode does not cover.
export function windowsBloodImages(root) {
  return blood.verifyBlood(root, "win32", ["x64"]).filter((path) => path.endsWith(".exe"));
}

export async function signWindowsBlood(root, sign, verify) {
  const files = windowsBloodImages(root);
  for (const path of files) {
    await sign(path);
    verify(path);
  }
  blood.verifyBlood(root, "win32", ["x64"], { refresh: true });
}

function verifyAuthenticode(path) {
  execFileSync(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `
    $ErrorActionPreference = 'Stop'
    $signature = Get-AuthenticodeSignature -LiteralPath $env:BLOOD_SIGNED_FILE
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
        $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne $env:AZURE_SIGNING_PUBLISHER_NAME) {
      throw 'Expected a valid, timestamped Blood helper signature from the configured publisher'
    }
  `,
    ],
    { env: { ...process.env, BLOOD_SIGNED_FILE: path } },
  );
}

if (isMain(import.meta.url)) {
  const root = resolve(process.argv[2] ?? "resources/blood-helpers");
  if (process.argv[2]) {
    for (const path of windowsBloodImages(root)) verifyAuthenticode(path);
  } else {
    // Sign before packaging, including execd-v1.exe, which electron-builder
    // excludes to preserve the hash in its already-published Rust manifest.
    const options = windowsSigningOptions(process.env);
    const require = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
    const {
      WindowsSignAzureManager,
    } = require("app-builder-lib/out/codeSign/windowsSignAzureManager");
    const { VmManager } = require("app-builder-lib/out/vm/vm");
    const manager = new WindowsSignAzureManager({
      platformSpecificBuildOptions: options,
      vm: { value: new VmManager() },
    });
    await manager.initialize();
    await signWindowsBlood(root, (path) => manager.signFile({ path, options }), verifyAuthenticode);
  }
}
