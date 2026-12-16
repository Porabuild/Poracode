import { once } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const [spec] = await once(process, "message");
try {
  const module = spec.kind.startsWith("archive")
    ? // eslint-disable-next-line import/no-dynamic-require -- parent names the actual fixture-compiled helper
      require(spec.module)
    : await import(spec.module);
  const run = spec.kind.startsWith("archive")
    ? () => module.ensureSshRuntimeBundle(spec.options)
    : spec.kind.startsWith("source")
      ? () => module.readRuntimeSourceDeclaration(spec.root, { fixture: true })
      : () => module.stageAgentPlugins(spec.options);
  // Build the real tarball before the FIFO backstop starts. An explicit
  // command changes the in-memory cache key but leaves the archive hash
  // identical. The measured call must still inspect and replace the marker.
  if (spec.kind === "archive-marker")
    module.ensureSshRuntimeBundle({ ...spec.options, tarCommand: "tar" });
  const archivePath = spec.kind === "archive-cached" ? run().archivePath : undefined;
  process.once("message", () => {
    try {
      run();
      process.send({ kind: "result", completed: true }, () => process.disconnect());
    } catch (error) {
      process.send({ kind: "result", completed: false, error: String(error) }, () =>
        process.disconnect(),
      );
    }
  });
  process.send({ kind: "ready", archivePath });
} catch (error) {
  process.send({ kind: "bootstrap-error", error: String(error) }, () => process.disconnect());
}
