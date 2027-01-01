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
