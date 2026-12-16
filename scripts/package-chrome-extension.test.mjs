import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  externalizeBootstrapScripts,
  keepWoff2FontSources,
  pruneCatalogMessages,
  pruneUnreferencedFiles,
  stripPwaHeadLinks,
  manifestExtensionId,
  verifyStoreIdentity,
  verifyPackagedExtension,
  packageStoreExtension,
} from "./package-chrome-extension.mjs";

void test("MV3 packaging keeps canonical boot order without inline or remote executable code", () => {
  const source =
    '<script>window.theme = "dark";</script><script type="module" src="./assets/app.js"></script><script type="module">await boot();</script>';
  const output = externalizeBootstrapScripts(source);
  assert.deepEqual(output.scripts, [
    { filename: "bootstrap-0.js", source: 'window.theme = "dark";' },
    { filename: "bootstrap-1.js", source: "await boot();" },
  ]);
  assert.equal(
    output.html,
    '<script src="./bootstrap-0.js"></script><script type="module" src="./assets/app.js"></script><script type="module" src="./bootstrap-1.js"></script>',
  );
});

void test("the independently shipped worker mirrors the host protocol and pinned identity", async () => {
  const [worker, protocol, sourceManifest] = await Promise.all([
    readFile(new URL("../chrome-extension/background.js", import.meta.url), "utf8"),
    readFile(new URL("../src/shared/chromeSidebarProtocol.ts", import.meta.url), "utf8"),
    readFile(new URL("../chrome-extension/manifest.json", import.meta.url), "utf8"),
  ]);
  const workerVersion = /const SIDEBAR_PROTOCOL_VERSION = (\d+)/u.exec(worker)?.[1];
  const hostVersion = /const CHROME_SIDEBAR_PROTOCOL_VERSION = (\d+)/u.exec(protocol)?.[1];
  assert.ok(workerVersion);
  assert.equal(workerVersion, hostVersion);
  const manifest = JSON.parse(sourceManifest);
  assert.ok(manifest.key, "unpacked builds need a stable native-host identity");
  const id = manifestExtensionId(manifest);
  const allowedIds = /CHROME_SIDEBAR_EXTENSION_IDS[^=]*=\s*\[([^\]]*)\]/u.exec(protocol)?.[1];
  assert.ok(
    allowedIds?.includes(`"${id}"`),
    "native-host allowlist must include the manifest identity",
  );
  assert.ok(
    allowedIds?.includes('"nebjdbpljbmgchnecchddbiondbcdbbd"'),
    "unpacked 0.2.x installs keep the development key's identity",
  );
  verifyStoreIdentity(manifest, id);
  assert.throws(() => verifyStoreIdentity(manifest, undefined));
  assert.throws(() => verifyStoreIdentity(manifest, "a".repeat(32)));
});

void test("MV3 validates packaged local scripts and WASM while rejecting unsafe artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "poracode-extension-package-"));
  try {
    const manifest = JSON.parse(
      await readFile(new URL("../chrome-extension/manifest.json", import.meta.url), "utf8"),
    );
    await mkdir(join(root, "client"));
    const page = join(root, manifest.side_panel.default_path);
    await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
    await writeFile(join(root, "client/app.js"), "void 0;");
    await writeFile(page, '<script type="module" src="./app.js"></script>');
    await verifyPackagedExtension(root);
    for (const html of [
      "<script>boot();</script>",
      '<script src="https://example.com/app.js"></script>',
      '<script src="../../outside.js"></script>',
    ]) {
      await writeFile(page, html);
      await assert.rejects(verifyPackagedExtension(root));
    }
    await writeFile(page, '<script type="module" src="./app.js"></script>');
    for (const policy of [
      "script-src 'self';",
      "script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval';",
    ]) {
      manifest.content_security_policy.extension_pages = policy;
      await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
      await assert.rejects(verifyPackagedExtension(root));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("the release copy strips the public key while leaving the unpacked identity intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "poracode-extension-store-"));
  try {
    const source = join(root, "dist/chrome-extension");
    const manifest = JSON.parse(
      await readFile(new URL("../chrome-extension/manifest.json", import.meta.url), "utf8"),
    );
    await mkdir(join(source, "client"), { recursive: true });
    const original = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeFile(join(source, "manifest.json"), original);
    await writeFile(join(source, "client/index.html"), '<script src="./app.js"></script>');
    await writeFile(join(source, "client/app.js"), "void 0;");
    const output = await packageStoreExtension(root);
    const releaseManifest = JSON.parse(await readFile(join(output, "manifest.json"), "utf8"));
    const { key: _key, ...expected } = manifest;
    assert.deepEqual(releaseManifest, expected);
    assert.equal(await readFile(join(source, "manifest.json"), "utf8"), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

void test("release identity uses the upload environment and blocks tag pushes on failure", async () => {
  const workflow = parse(
    await readFile(
      new URL("../.github/workflows/release-chrome-extension.yml", import.meta.url),
      "utf8",
    ),
  );
  const jobs = Object.entries(workflow.jobs);
  const [identityName, identityJob] = jobs.find(([, job]) =>
    job.steps?.some((step) => step.run?.includes("--verify-store-identity")),
  );
  const identityStep = identityJob.steps.find((step) =>
    step.run?.includes("--verify-store-identity"),
  );
  const [, uploadJob] = jobs.find(([, job]) => job.steps?.some((step) => step.env?.EXTENSION_ID));
  assert.equal(identityJob.environment, "chrome-extension");
  assert.equal(identityJob.environment, uploadJob.environment);
  assert.equal(identityStep.env.CHROME_EXTENSION_ID, "${{ secrets.CHROME_EXTENSION_ID }}");
  assert.equal(
    uploadJob.steps.find((step) => step.env?.EXTENSION_ID).env.EXTENSION_ID,
    identityStep.env.CHROME_EXTENSION_ID,
  );
  const evaluate = (expression, context) =>
    runInNewContext(expression.replace(/^\$\{\{|\}\}$/gu, ""), context);
  assert.equal(evaluate(identityJob.if, { inputs: { dry_run: true } }), false);
  assert.equal(evaluate(identityJob.if, { inputs: { dry_run: false } }), true);
  const pushJobs = jobs.filter(([, job]) =>
    job.steps?.some((step) => /git push/u.test(step.run ?? "")),
  );
  assert.ok(pushJobs.length > 0);
  for (const [, job] of pushJobs) {
    assert.ok(
      [job.needs].flat().includes(identityName),
      "tag push must depend on identity preflight",
    );
    for (const [dryRun, result, cancelled, allowed] of [
      [false, "success", false, true],
      [false, "failure", false, false],
      [false, "skipped", false, false],
      [true, "skipped", false, true],
      [true, "failure", false, false],
      [false, "success", true, false],
    ]) {
      assert.equal(
        evaluate(job.if, {
          inputs: { dry_run: dryRun },
          needs: { [identityName]: { result } },
          cancelled: () => cancelled,
        }),
        allowed,
      );
    }
  }

  for (const result of ["success", "failure", "skipped", "cancelled"]) {
    assert.equal(
      evaluate(workflow.jobs.package.if, {
        needs: { prepare: { result } },
        cancelled: () => false,
      }),
      result === "success",
    );
  }

  // Exercise the actual preflight CLI with only the environment-provided identity.
  const root = new URL("../", import.meta.url);
  const manifest = JSON.parse(
    await readFile(new URL("chrome-extension/manifest.json", root), "utf8"),
  );
  for (const identity of [manifestExtensionId(manifest), "", "a".repeat(32)]) {
    const run = () =>
      execFileSync(
        process.execPath,
        ["scripts/package-chrome-extension.mjs", "--verify-store-identity"],
        {
          cwd: root,
          env: { CHROME_EXTENSION_ID: identity },
          stdio: "pipe",
        },
      );
    if (identity === manifestExtensionId(manifest)) assert.doesNotThrow(run);
    else assert.throws(run);
  }
});

void test("extension preparation rejects invalid overrides and incomplete configured stores before pushing", async (t) => {
  const root = new URL("../", import.meta.url);
  const { jobs } = parse(
    await readFile(new URL(".github/workflows/release-chrome-extension.yml", root), "utf8"),
  );
  const resolve = jobs.prepare.steps.find((step) => step.id === "resolve");
  assert.equal(resolve.env.INPUT_VERSION, "${{ inputs.version }}");
  assert.ok(!resolve.run.includes("${{ inputs."));
  const stores = jobs.preflight.steps.find((step) => step.id === "stores");
  const secrets = {};
  for (const job of [jobs.publish, jobs["publish-edge"]]) {
    for (const step of job.steps) {
      for (const value of Object.values(step.env ?? {})) {
        const key = /^\$\{\{ secrets\.(\w+) \}\}$/u.exec(value)?.[1];
        if (key) secrets[key] = "configured";
      }
    }
  }
  const dir = await mkdtemp(join(tmpdir(), "extension-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = (step, env) =>
    spawnSync("bash", ["-ec", ' : > "$GITHUB_OUTPUT"\n' + step.run + '\ncat "$GITHUB_OUTPUT"'], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: join(dir, "output"), ...env },
    });
  for (const version of ["1.2.3\nextra=1", "1.2.03", "1.2.3-rc"]) {
    assert.equal(run(resolve, { INPUT_VERSION: version }).status, 1);
  }
  assert.match(
    run(resolve, { INPUT_VERSION: "12.34.56" }).stdout,
    /tag=chrome-extension-v12\.34\.56/u,
  );
  const autoResolved = run(resolve, { INPUT_VERSION: "" });
  assert.equal(autoResolved.status, 0);
  assert.match(autoResolved.stdout, /version=\d+\.\d+\.\d+\ntag=chrome-extension-v\d+\.\d+\.\d+/u);
  const check = (values) =>
    run(
      stores,
      Object.fromEntries(
        Object.entries(stores.env).map(([key, expression]) => [
          key,
          String(runInNewContext(expression.slice(3, -2), { secrets: values })),
        ]),
      ),
    );
  assert.match(check(secrets).stdout, /chrome=true\nedge=true/u);
  for (const key of Object.keys(secrets)) {
    const result = check({ ...secrets, [key]: "" });
    if (key === "CHROME_EXTENSION_ID" || key === "EDGE_ADDONS_PRODUCT_ID") {
      assert.equal(result.status, 0);
      assert.match(result.stdout, key === "CHROME_EXTENSION_ID" ? /chrome=false/u : /edge=false/u);
    } else assert.equal(result.status, 1, key);
  }
});

void test("the side panel drops PWA head links but keeps its icon", () => {
  const html = [
    "<head>",
    `    <link rel="manifest" href="./manifest.webmanifest" />`,
    `    <link rel="icon" href="./app-icon.svg" />`,
    `    <link rel="apple-touch-icon" href="./icons/apple-touch-icon.png" />`,
    "</head>",
  ].join("\n");
  assert.equal(
    stripPwaHeadLinks(html),
    `<head>\n    <link rel="icon" href="./app-icon.svg" />\n</head>`,
  );
});

void test("font faces keep only their woff2 sources, including inlined ones", () => {
  const css =
    '@font-face{font-family:A;src:url(./a.woff2)format("woff2"),url(./a.woff)format("woff"),url(./a.ttf)format("truetype")}' +
    '@font-face{font-family:B;src:url(data:font/woff2;base64,AAAA)format("woff2"),url(./b.ttf)format("truetype")}' +
    '@font-face{font-family:C;src:url(./c.ttf)format("truetype")}';
  assert.equal(
    keepWoff2FontSources(css),
    '@font-face{font-family:A;src:url(./a.woff2)format("woff2")}' +
      '@font-face{font-family:B;src:url(data:font/woff2;base64,AAAA)format("woff2")}' +
      '@font-face{font-family:C;src:url(./c.ttf)format("truetype")}',
  );
});

void test("packaging removes only files no shipped file references", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "extension-prune-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  await mkdir(join(output, "client/assets"), { recursive: true });
  await mkdir(join(output, "icons"), { recursive: true });
  const files = {
    "manifest.json": JSON.stringify({
      background: { service_worker: "background.js" },
      side_panel: { default_path: "client/index.html" },
      icons: { 16: "icons/icon-16.png" },
    }),
    "background.js": "connect();",
    "icons/icon-16.png": "png",
    "client/index.html": `<script type="module" src="./assets/app-1.js"></script>`,
    "client/assets/app-1.js": `import("./lazy-2.js"); new URL("./worker-3.js", import.meta.url);`,
    "client/assets/lazy-2.js": `const css = "main-4.css"; fetch("./data-8.json");`,
    "client/assets/worker-3.js": "self.onmessage = () => {};",
    "client/assets/main-4.css": "@font-face{src:url(./font-5.woff2)}",
    "client/assets/font-5.woff2": "font",
    "client/assets/omitted-6.js": `import "./omitted-dep-7.js";`,
    "client/assets/omitted-dep-7.js": "",
    "client/assets/data-8.json": "{}",
  };
  for (const [path, content] of Object.entries(files)) await writeFile(join(output, path), content);

  assert.equal(await pruneUnreferencedFiles(output), 2);
  const remaining = (await readdir(join(output, "client/assets"))).sort();
  assert.deepEqual(remaining, [
    "app-1.js",
    "data-8.json",
    "font-5.woff2",
    "lazy-2.js",
    "main-4.css",
    "worker-3.js",
  ]);
});

void test("catalogs keep only the messages shipped scripts can look up", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "extension-catalogs-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const catalog = (local, exported, messages) =>
    `var ${local}=JSON.parse(\`${JSON.stringify(messages).replaceAll("\\", "\\\\")}\`);export{${local} as ${exported}};`;
  const files = {
    "app.js": 'i18n._({id:`kept01`});const d={id:"kept02"};',
    "worker.js": "t({id:'kept03'})",
    "messages-en.js": catalog("e", "t", {
      kept01: ["Open"],
      kept02: ["Line\\none ", ["name"]],
      kept03: ["Close"],
      gone01: ["Settings"],
    }),
    "messages-ru.js": catalog("e", "messages", { kept01: ["Открыть"], gone01: ["Настройки"] }),
    "messages-alias.js": `export{t as messages}from"./messages-en.js";`,
    "data-9.js": catalog("d", "data", { row01: ["not a catalog"] }),
  };
  for (const [path, content] of Object.entries(files)) await writeFile(join(output, path), content);

  assert.equal(await pruneCatalogMessages(output), 2);
  const load = async (file) => await import(`${pathToFileURL(join(output, file)).href}?t`);
  assert.deepEqual((await load("messages-en.js")).t, {
    kept01: ["Open"],
    kept02: ["Line\\none ", ["name"]],
    kept03: ["Close"],
  });
  assert.deepEqual((await load("messages-ru.js")).messages, { kept01: ["Открыть"] });
  for (const untouched of ["messages-alias.js", "data-9.js"]) {
    assert.equal(await readFile(join(output, untouched), "utf8"), files[untouched]);
  }
  await rm(join(output, "messages-en.js"));
  await rm(join(output, "messages-ru.js"));
  await assert.rejects(pruneCatalogMessages(output), /No Lingui catalog chunk matched/u);
});
