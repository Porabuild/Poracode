/** Never copy ambient credentials or a previous owner's bootstrap into probes
 * or delegated processes. Windows treats different spellings as the same key. */
export function launchEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (
      /(?:^|_)(?:TOKEN|NONCE|SECRET|PASSWORD|PASSPHRASE|API_KEY|PRIVATE_KEY|AUTHORIZATION|PAIRING|ATTACH_URL|DEVICE_WORKSPACE_AGENT_KEY)(?:_|$)/iu.test(
        key,
      )
    )
      delete env[key];
  }
  return env;
}

// Host and CLI processes need operator configuration and provider credentials.
// Only discard private channels inherited from the launching instance.
const privateHostKeys =
  /^PORACODE_(?:SERVER_DELEGATED|HOOK_SECRET|HOSTD_(?:FRAMED_IPC_TOKEN|SUPERVISOR_FRAMED_TOKEN|HOOK_SECRET|RELAY_(?:ORIGIN_)?SECRET)|ATTACH_URL|PAIRING_(?:URL|TOKEN)|DEVICE_WORKSPACE_AGENT_KEY|(?:.*_)?MCP_TOKEN|(?:.*_)?NONCE)$/iu;

export function hostLaunchEnvironment(
  source: NodeJS.ProcessEnv,
  options: { storageKeyProvided?: boolean; relaySecretProvided?: boolean } = {},
): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (
      privateHostKeys.test(key) ||
      (options.storageKeyProvided && key.toUpperCase() === "PORACODE_SECRET_STORAGE_KEY") ||
      (options.relaySecretProvided && key.toUpperCase() === "PORACODE_REMOTE_RELAY_SECRET")
    )
      delete env[key];
  }
  return env;
}

/** A staged Blood path is eligible only through this launch's verified plan. */
export function isBloodHelperPath(path: string | undefined): boolean {
  return !!path && /(?:^|[\\/])blood-helpers(?:[\\/]|$)/iu.test(path);
}
