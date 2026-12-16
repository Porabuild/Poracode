import { z } from "zod";
import { bindManagedHost } from "@/host/managedHost";
import { remoteTlsCertPaths } from "../config";

const tlsMaterial = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  certPath: z.string().min(1),
  keyPath: z.string().min(1),
});

/** Only absent configuration selects plaintext. A missing or malformed
 * response for configured TLS must abort startup without logging key data. */
export async function loadManagedRemoteAccessTlsMaterial(
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<z.infer<typeof tlsMaterial> | null> {
  const paths = remoteTlsCertPaths(env);
  if (!paths) return null;
  const response = await bindManagedHost(baseDir)("host.tls.load", paths);
  const material = tlsMaterial.safeParse(response);
  if (!material.success) throw new Error("Native host returned invalid TLS material.");
  return material.data;
}
