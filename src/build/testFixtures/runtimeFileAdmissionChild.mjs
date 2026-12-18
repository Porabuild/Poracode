import { once } from "node:events";

const [spec] = await once(process, "message");
try {
  const module = await import(spec.module);
  const run = spec.kind.startsWith("source")
    ? () => module.readRuntimeSourceDeclaration(spec.root, { fixture: true })
    : () => module.stageAgentPlugins(spec.options);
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
  process.send({ kind: "ready" });
} catch (error) {
  process.send({ kind: "bootstrap-error", error: String(error) }, () => process.disconnect());
}
