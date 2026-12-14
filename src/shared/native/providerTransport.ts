import { tryResolveHostdBinary } from "@/shared/native/hostdBinary";

export function providerTransportCommand(
  provider: "acp" | "codex" | "pi" | "muse" | "acp-terminal" | "one-shot",
) {
  const command = tryResolveHostdBinary();
  if (!command)
    throw new Error("Missing native provider transport. Rebuild or reinstall Poracode.");
  return {
    command,
    args: [provider === "acp-terminal" ? "--acp-terminal" : "--" + provider + "-transport"],
  };
}
