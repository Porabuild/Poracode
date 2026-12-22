import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parse } from "yaml";
import { foundationOptions, requireHostEvidence } from "./native-foundation.mjs";

void test("the remote-v3 contract and core lint jobs lock the committed operation map", async () => {
  const native = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const steps = native.jobs.remote_v3_contract.steps;
  const checkIndex = steps.findIndex((step) => step.run === "bun run protocol:remote:v3:check");
  const lockIndex = steps.findIndex(
    (step) =>
      step.run?.includes("tests/native-e2e/vitest.config.ts") &&
      step.run?.includes("operationMap.test.ts"),
  );
  assert.ok(checkIndex >= 0, "the remote-v3 contract job must run the bindings check");
  assert.ok(
    lockIndex > checkIndex,
    "the operation-map lock must run after the bindings check, before any expensive lane",
  );
  assert.match(
    steps[lockIndex].run,
    /operationMap\.test\.ts/u,
    "the lock step runs the single drift-detector file",
  );

  // Protocol changes classify as core (core == shared in ci-change-scope), so
  // core CI must run the same lock where protocol changes are made.
  const core = parse(
    await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const coreLock = core.jobs.lint.steps.find((step) => step.run?.includes("operationMap.test.ts"));
  assert.ok(coreLock, "the core Lint job must run the operation-map lock");
  assert.match(coreLock.run, /tests\/native-e2e\/vitest\.config\.ts/u);
});

void test("core lint runs the native supervisor's interruption regressions", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const step = workflow.jobs.lint.steps.find(
    (item) => item.name === "Native test supervisor regressions",
  );
  assert.ok(step, "the required lint job must run native supervisor regression tests");
  assert.match(step.run, /node --test .*scripts\/native-e2e-signals\.test\.mjs/u);
});

void test("Linux setups recover mirror DNS failures without hiding install errors", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  const step = workflow.jobs.rust_helper.steps.find(
    (item) => item.name === "Install Linux integration-test tools",
  );
  assert.ok(step);
  const browser = parse(
    await readFile(new URL("../.github/workflows/browser-layout.yml", import.meta.url), "utf8"),
  );
  const browserSteps = browser.jobs.browser_layout.steps;
  const browserStep = browserSteps.find((item) => item.name === "Prepare Ubuntu package mirrors");
  assert.ok(browserStep);
  assert.ok(
    browserSteps.indexOf(browserStep) <
      browserSteps.findIndex((item) => item.name === "Install Chromium for Playwright"),
  );
  const temporaryRoot = fileURLToPath(new URL("../tmp/", import.meta.url));
  await mkdir(temporaryRoot, { recursive: true });
  const temporary = await mkdtemp(join(temporaryRoot, "ci-mirror-"));
  try {
    const bin = join(temporary, "bin");
    const mirrors = join(temporary, "mirrors");
    const hosts = join(temporary, "hosts");
    const calls = join(temporary, "calls");
    await mkdir(bin);
    await Promise.all([
      writeFile(
        join(bin, "getent"),
        [
          "#!/bin/sh",
          'case "$MOCK_DNS:$2" in',
          "  ok:*) exit 0 ;;",
          "  azure-down:azure.archive.ubuntu.com) exit 1 ;;",
          "  azure-down:*) exit 0 ;;",
          "  all-down:*) exit 1 ;;",
          "esac",
          "exit 2",
          "",
        ].join("\n"),
        { mode: 0o755 },
      ),
      writeFile(
        join(bin, "curl"),
        [
          "#!/bin/sh",
          'if [ "$DNS_BAD" = "1" ]; then',
          "  printf '%s\\n' '{\"Status\":2,\"Answer\":[]}'",
          "else",
          '  printf \'%s\\n\' \'{"Status":0,"Answer":[{"type":1,"data":"203.0.113.42"}]}\'',
          "fi",
          "",
        ].join("\n"),
        { mode: 0o755 },
      ),
      writeFile(
        join(bin, "sudo"),
        [
          "#!/bin/sh",
          'case "$1" in',
          '  sed) shift; [ "$1" = "-i" ] || exit 2; shift; expr="$1"; shift; [ "$1" = "/etc/apt/apt-mirrors.txt" ] || exit 2; sed "$expr" "$MIRROR_FILE" > "$MIRROR_FILE.new" && mv "$MIRROR_FILE.new" "$MIRROR_FILE" ;;',
          '  tee) [ "$2" = "-a" ] && [ "$3" = "/etc/hosts" ] || exit 2; cat >> "$HOSTS_FILE" ;;',
          '  apt-get) printf "%s\\n" "$*" >> "$CALLS_FILE"; [ "$FAIL_APT" != "$2" ] ;;',
          "  *) exit 3 ;;",
          "esac",
          "",
        ].join("\n"),
        { mode: 0o755 },
      ),
    ]);
    for (const [setup, dns, dnsBad, failApt] of [
      [step, "ok", "0", ""],
      [step, "azure-down", "0", ""],
      [step, "all-down", "0", ""],
      [step, "all-down", "1", ""],
      [step, "ok", "0", "update"],
      [browserStep, "ok", "0", ""],
      [browserStep, "azure-down", "0", ""],
      [browserStep, "all-down", "0", ""],
      [browserStep, "all-down", "1", ""],
    ]) {
      await writeFile(
        mirrors,
        "http://azure.archive.ubuntu.com/ubuntu/ priority:1\n" +
          "https://archive.ubuntu.com/ubuntu/ priority:2\n" +
          "https://security.ubuntu.com/ubuntu/ priority:3\n",
      );
      await Promise.all([writeFile(hosts, ""), writeFile(calls, "")]);
      const result = spawnSync("bash", ["-e", "-c", setup.run], {
        cwd: temporary,
        env: {
          ...process.env,
          PATH: bin + ":" + process.env.PATH,
          MIRROR_FILE: mirrors,
          HOSTS_FILE: hosts,
          CALLS_FILE: calls,
          MOCK_DNS: dns,
          DNS_BAD: dnsBad,
          FAIL_APT: failApt,
        },
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status === 0, dnsBad === "0" && failApt === "", result.stderr);
      const mirrorList = await readFile(mirrors, "utf8");
      assert.equal(mirrorList.includes("azure.archive.ubuntu.com"), dns === "ok");
      assert.match(mirrorList, /https:\/\/archive\.ubuntu\.com\/ubuntu\//u);
      assert.match(mirrorList, /https:\/\/security\.ubuntu\.com\/ubuntu\//u);
      const hostEntries = await readFile(hosts, "utf8");
      if (dns === "all-down" && dnsBad === "0") {
        assert.equal(
          hostEntries,
          "203.0.113.42 archive.ubuntu.com\n203.0.113.42 security.ubuntu.com\n",
        );
      } else {
        assert.equal(hostEntries, "");
      }
      const aptCalls = await readFile(calls, "utf8");
      if (setup === browserStep || dnsBad === "1") assert.equal(aptCalls, "");
      else if (failApt) assert.equal(aptCalls, "apt-get update\n");
      else assert.equal(aptCalls, "apt-get update\napt-get install --yes dbus-x11 xvfb\n");
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("portable Swift suites run concurrently, join every suite, and propagate failures", async () => {
  const native = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const step = native.jobs.ios_swift_contracts.steps.find(
    (item) => item.name === "Run portable Swift contract suites",
  );
  assert.ok(step, "the portable Swift contract step must stay present");
  const temporaryRoot = fileURLToPath(new URL("../tmp/", import.meta.url));
  await mkdir(temporaryRoot, { recursive: true });
  const temporary = await mkdtemp(join(temporaryRoot, "swift-ci-"));
  try {
    const bin = join(temporary, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "swift"),
      `#!${process.execPath}\n` +
        `import fs from 'node:fs';\n` +
        `const suite = process.argv[process.argv.indexOf('--package-path') + 1].split('/').pop();\n` +
        `const events = process.env.RUNNER_TEMP + '/events.log';\n` +
        `fs.appendFileSync(events, Date.now() + ' ' + suite + ' start\\n');\n` +
        `console.log(suite + ' start');\n` +
        // Wait for a second start instead of assuming another Node process
        // can start within 100 ms on a busy runner.
        `const deadline = Date.now() + 5000;\n` +
        `const timer = setInterval(() => {\n` +
        `  if (Date.now() > deadline) process.exit(10);\n` +
        `  if (fs.readFileSync(events, "utf8").split(" start").length < 3) return;\n` +
        `  clearInterval(timer);\n` +
        `  fs.appendFileSync(events, Date.now() + ' ' + suite + ' end\\n');\n` +
        `  console.log(suite + ' end');\n` +
        `  process.exit(process.env.FAIL_SUITE === suite ? 9 : 0);\n` +
        `}, 20);\n`,
      { mode: 0o755 },
    );
    for (const failSuite of ["", "BrowserMirror"]) {
      const evidence = join(temporary, failSuite || "success");
      await mkdir(evidence);
      const result = spawnSync("bash", ["-c", step.run], {
        cwd: temporary,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: evidence,
          FAIL_SUITE: failSuite,
        },
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.ifError(result.error);
      if (failSuite) assert.notEqual(result.status, 0, result.stdout + result.stderr);
      else assert.equal(result.status, 0, result.stdout + result.stderr);
      const events = await readFile(join(evidence, "events.log"), "utf8");
      let active = 0;
      let maximum = 0;
      for (const line of events.trim().split("\n")) {
        const [, , phase] = line.split(" ");
        active += phase === "start" ? 1 : -1;
        maximum = Math.max(maximum, active);
      }
      assert.equal(active, 0, `unfinished suites:\n${events}`);
      assert.ok(maximum >= 2, `suites did not overlap:\n${events}`);
      for (const suite of [
        "PortForwarding",
        "BrowserMirror",
        "GitHubOperations",
        "AdvancedOperations",
      ])
        assert.match(
          await readFile(join(evidence, "poracode-swift-contracts", `${suite}.log`), "utf8"),
          new RegExp(`${suite} (start|end)`),
        );
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("Android unit tests use two isolated JVM forks and Gradle build caching", async () => {
  const [gradle, properties, native] = await Promise.all([
    readFile(new URL("../android/app/build.gradle.kts", import.meta.url), "utf8"),
    readFile(new URL("../android/gradle.properties", import.meta.url), "utf8"),
    readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  ]);
  assert.match(gradle, /unitTests\s*\{[\s\S]*?all\s*\{\s*it\.maxParallelForks = 2\s*\}/u);
  assert.match(properties, /^org\.gradle\.caching=true$/mu);
  const workflow = parse(native);
  const androidBuild = workflow.jobs.android.steps.find(
    (item) => item.name === "Test, assemble, and lint Android",
  );
  assert.doesNotMatch(androidBuild.run, /\bclean\b/u);
  assert.equal(
    workflow.jobs.android["timeout-minutes"],
    "${{ github.event_name == 'pull_request' && 20 || 30 }}",
  );
  assert.equal(androidBuild.env.ANDROID_RUNTIME, "${{ needs.changes.outputs.android_runtime }}");
  assert.equal(androidBuild.env.ANDROID_CHECK, "${{ matrix.shard }}");
  assert.deepEqual(workflow.jobs.android.strategy.matrix.shard, ["build", "lint"]);
  const upload = workflow.jobs.android.steps.find(
    (item) => item.name === "Upload Android evidence",
  );
  assert.ok(upload.with.name.includes("${{ matrix.shard }}"));
  for (const [check, runtime, expected] of [
    ["build", "false", "testDebugUnitTest assembleDebug assembleDebugAndroidTest"],
    ["build", "true", "testDebugUnitTest assembleDebug"],
    ["lint", "false", "lintDebug"],
    ["lint", "true", "lintDebug"],
  ]) {
    const result = spawnSync("bash", ["-ec", androidBuild.run.replace("./gradlew ", "echo ")], {
      env: { ...process.env, ANDROID_RUNTIME: runtime, ANDROID_CHECK: check },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.split(" --no-daemon")[0], expected);
    assert.match(result.stdout, /-Pkotlin\.compiler\.execution\.strategy=in-process/u);
    assert.match(result.stdout, /-Dorg\.gradle\.jvmargs=-Xmx4096m/u);
  }
  const iosBuild = workflow.jobs.ios.steps.find(
    (item) => item.name === "Build iOS tests for Simulator",
  );
  const iosSimulator = workflow.jobs.ios.steps.find(
    (item) => item.name === "Create the AppTests simulator",
  );
  assert.ok(
    workflow.jobs.ios.steps.indexOf(iosSimulator) < workflow.jobs.ios.steps.indexOf(iosBuild),
  );
  assert.match(iosSimulator.run, /simctl create/u);
  assert.match(iosSimulator.run, /SimRuntime\.iOS-26-5/u);
  assert.match(iosSimulator.run, /IOS_DESTINATION=platform=iOS Simulator,id=%s/u);
  assert.doesNotMatch(iosSimulator.run, /simctl bootstatus/u);
  assert.match(iosBuild.run, /-only-testing:AppTests/u);
  assert.match(iosBuild.run, /-destination "\$IOS_DESTINATION"/u);
  assert.match(iosBuild.run, /COMPILER_INDEX_STORE_ENABLE=NO/u);
  const iosTest = workflow.jobs.ios.steps.find((item) => item.name === "Run AppTests");
  assert.match(
    iosTest.run,
    /simctl bootstatus "\$IOS_SIMULATOR_ID" -b[\s\S]*xcodebuild test-without-building/u,
  );
  assert.match(iosTest.run, /-destination "\$IOS_DESTINATION"/u);
  assert.match(iosTest.run, /-parallel-testing-enabled NO/u);
  const iosCleanup = workflow.jobs.ios.steps.find(
    (item) => item.name === "Delete the AppTests simulator",
  );
  assert.match(iosCleanup.if, /always\(\)/u);
  assert.match(iosCleanup.run, /simctl delete "\$IOS_SIMULATOR_ID"/u);
  const contractSteps = workflow.jobs.remote_v3_contract.steps;
  const gradleCacheIdx = contractSteps.findIndex((item) =>
    item.uses?.startsWith("gradle/actions/setup-gradle@"),
  );
  const compileIdx = contractSteps.findIndex(
    (item) => item.name === "Compile generated Swift and Kotlin runtime fixtures",
  );
  assert.ok(gradleCacheIdx >= 0 && gradleCacheIdx < compileIdx);
});

void test("AppTests create and clean up their own simulator", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.ios.steps;
  const create = steps.find((step) => step.name === "Create the AppTests simulator");
  const cleanup = steps.find((step) => step.name === "Delete the AppTests simulator");
  const temporaryRoot = fileURLToPath(new URL("../tmp/", import.meta.url));
  await mkdir(temporaryRoot, { recursive: true });
  const temporary = await mkdtemp(join(temporaryRoot, "ios-app-tests-simulator-"));
  try {
    const bin = join(temporary, "bin");
    const envFile = join(temporary, "github-env");
    const callsFile = join(temporary, "calls");
    await mkdir(bin);
    await writeFile(
      join(bin, "xcrun"),
      [
        "#!/bin/sh",
        'printf "%s\\n" "$*" >> "$CALLS_FILE"',
        'if [ "$2" = "create" ]; then printf "%s\\n" "test-simulator-id"; fi',
        'if [ "$2" = "shutdown" ]; then exit 1; fi',
        'if [ "$2" = "boot" ] && [ "$FAIL_BOOT" = "1" ]; then exit 1; fi',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_ENV: envFile,
      GITHUB_RUN_ID: "42",
      CALLS_FILE: callsFile,
    };
    for (const failBoot of ["0", "1"]) {
      await writeFile(envFile, "");
      await writeFile(callsFile, "");
      const result = spawnSync("bash", ["-c", create.run], {
        env: { ...env, FAIL_BOOT: failBoot },
        encoding: "utf8",
      });
      assert.equal(result.status, failBoot === "1" ? 1 : 0, result.stderr);
      assert.equal(
        await readFile(envFile, "utf8"),
        "IOS_SIMULATOR_ID=test-simulator-id\nIOS_DESTINATION=platform=iOS Simulator,id=test-simulator-id\n",
      );
      const calls = await readFile(callsFile, "utf8");
      assert.match(calls, /simctl create Poracode AppTests 42 .*iPhone-17 .*iOS-26-5/u);
      assert.match(calls, /simctl boot test-simulator-id/u);
      if (failBoot === "0") {
        const testStep = steps.find((step) => step.name === "Run AppTests");
        const run = spawnSync(
          "bash",
          ["-e", "-c", 'xcodebuild() { echo test >> "$CALLS_FILE"; }\n' + testStep.run],
          {
            env: { ...env, IOS_SIMULATOR_ID: "test-simulator-id" },
            encoding: "utf8",
          },
        );
        assert.equal(run.status, 0, run.stderr);
        assert.match(
          await readFile(callsFile, "utf8"),
          /simctl bootstatus test-simulator-id -b\ntest/u,
        );
      }
      const deleted = spawnSync("bash", ["-c", cleanup.run], {
        env: { ...env, IOS_SIMULATOR_ID: "test-simulator-id" },
        encoding: "utf8",
      });
      assert.equal(deleted.status, 0, deleted.stderr);
      assert.match(await readFile(callsFile, "utf8"), /simctl delete test-simulator-id/u);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("API 37 workflow preserves shell state, joins its harness, and propagates failures", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const step = workflow.jobs.android_api37_runtime.steps.find((item) =>
    item.uses?.startsWith("ReactiveCircus/android-emulator-runner@"),
  );
  // The second emulator boots afresh, so it needs the same dialog guard.
  const realPeer = workflow.jobs.android_api37_runtime.steps.find(
    (item) => item.name === "Boot Android 17 and run the real-peer family journey",
  );
  assert.deepEqual(realPeer.with.script.trim().split(/\r?\n/), [
    "bash ../scripts/ci-android-system-dialogs.sh",
    "node ../scripts/native-e2e.mjs android-real",
  ]);
  const buildStep = workflow.jobs.android_api37_runtime.steps.find(
    (item) => item.name === "Build Android runtime APKs before boot",
  );
  assert.ok(
    workflow.jobs.android_api37_runtime.steps.indexOf(buildStep) <
      workflow.jobs.android_api37_runtime.steps.indexOf(step),
  );
  const temporaryRoot = fileURLToPath(new URL("../tmp/", import.meta.url));
  await mkdir(temporaryRoot, { recursive: true });
  const temporary = await mkdtemp(join(temporaryRoot, "android-ci-"));
  try {
    const bin = join(temporary, "bin");
    const android = join(temporary, "android");
    const sources = join(android, "app/src/androidTest");
    await Promise.all([
      mkdir(bin),
      mkdir(sources, { recursive: true }),
      mkdir(join(temporary, "scripts")),
    ]);
    await copyFile(
      new URL("./ci-android-api37.sh", import.meta.url),
      join(temporary, "scripts/ci-android-api37.sh"),
    );
    await copyFile(
      new URL("./ci-android-system-dialogs.sh", import.meta.url),
      join(temporary, "scripts/ci-android-system-dialogs.sh"),
    );
    await writeFile(join(sources, "Coverage.kt"), "ACCESS_LOCAL_NETWORK granted denied\n");
    const nodeShebang = `#!${process.execPath}\n`;
    await Promise.all([
      writeFile(
        join(bin, "adb"),
        `#!/bin/sh
case "$*" in
  'pull /data/local/tmp/poracode-background-task-details.png '*) if [ "$FAILURE_STAGE" = screenshot ]; then printf 'not-a-png' > "$3"; else printf '\\211PNG\\r\\n\\032\\n' > "$3"; fi;;
  'shell settings put global hide_error_dialogs 1') touch "$RUNNER_TEMP/dialogs-hidden";;
  'shell settings get global hide_error_dialogs') echo 1;;
  'shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS') test -f "$RUNNER_TEMP/dialogs-hidden" || exit 14;;
  'shell dumpsys window windows') if [ "$FAILURE_STAGE" = system-dialog ]; then echo '  Window #6 Window{975b25f u0 Application Not Responding: com.android.systemui}:'; fi;;
  'install '*) test -f "$RUNNER_TEMP/dialogs-hidden" || exit 15; test "$ANDROID_SERIAL" = emulator-5554 || exit 13; if [ "$FAILURE_STAGE" = install ]; then exit 6; fi; touch "$RUNNER_TEMP/installed";;
  '-s emulator-5554 uninstall com.poracode.mobile') test -f "$RUNNER_TEMP/android-api37-launch.txt" || exit 10; if [ "$FAILURE_STAGE" = uninstall ]; then exit 11; fi; rm "$RUNNER_TEMP/installed";;
  'logcat -d -t '*) if [ "$FAILURE_STAGE" = instrumentation-logcat ]; then echo fixture-logcat-error >&2; exit 8; fi; echo fixture-logcat;;
  'logcat -d '*) echo fixture-logcat;;
  'shell getprop sys.boot_completed') echo 1;;
  'get-serialno') if [ "$FAILURE_STAGE" = physical ]; then echo phone; else echo emulator-5554; fi;;
  'shell pm list packages -u') echo package:android; if [ "$FAILURE_STAGE" = existing ]; then echo package:com.poracode.mobile; fi;;
  'shell getprop ro.build.version.release') echo 17;;
  'shell getprop ro.build.version.sdk') echo 37;;
  'shell getprop ro.build.version.codename') echo REL;;
  'shell pm path '*) echo 'package:/data/app/android.apk';;
  'shell am get-current-user') echo 0;;
  'shell dumpsys package '*) echo 'minSdk=34 targetSdk=37';;
  'shell am start '*) echo 'Status: ok';;
  'shell pidof '*) echo 1234;;
  'shell dumpsys activity activities'*) echo 'mResumedActivity=ComponentInfo{com.poracode.app.MainActivity}'};;
esac
`,
        { mode: 0o755 },
      ),
      writeFile(join(bin, "openssl"), "#!/bin/sh\necho fixture-capability\n", { mode: 0o755 }),
      writeFile(join(bin, "sleep"), nodeShebang + "setTimeout(() => {}, 50);\n", { mode: 0o755 }),
      writeFile(
        join(bin, "node"),
        nodeShebang +
          `import fs from 'node:fs';
const root = process.env.RUNNER_TEMP;
fs.writeFileSync(root + '/harness.json', JSON.stringify({
  cwd: process.cwd(), args: process.argv.slice(2),
  capability: process.env.NATIVE_E2E_CONTROL_CAPABILITY,
  slot: process.env.PORACODE_NATIVE_E2E_SLOT,
  timeout: Number(process.env.NATIVE_E2E_TEST_TIMEOUT_MS),
  built: fs.existsSync(root + '/built'),
}));
if (process.env.FAILURE_STAGE === 'harness') process.exit(9);
const timer = setInterval(() => {}, 1000);
process.on('SIGTERM', () => {
  fs.writeFileSync(root + '/harness-stopped', 'joined');
  clearInterval(timer);
});
process.stderr.write('native-e2e mock host ready\\n');
`,
        { mode: 0o755 },
      ),
      writeFile(
        join(android, "gradlew"),
        nodeShebang +
          `import fs from 'node:fs';
const root = process.env.RUNNER_TEMP;
if (process.argv[2] === 'assembleDebug') {
  if (process.env.FAILURE_STAGE === 'build') process.exit(5);
  fs.writeFileSync(root + '/built', 'yes');
} else {
  if (fs.existsSync(root + '/installed')) process.exit(12);
  fs.writeFileSync(root + '/instrumentation.json', JSON.stringify({
    cwd: process.cwd(), args: process.argv.slice(2),
    harnessStopped: fs.existsSync(root + '/harness-stopped'),
  }));
  if (process.env.FAILURE_STAGE.startsWith('instrumentation')) process.exit(7);
}
`,
        { mode: 0o755 },
      ),
    ]);
    for (const [failureStage, expectedStatus] of [
      ["none", 0],
      ["build", 5],
      ["physical", 1],
      ["existing", 1],
      ["system-dialog", 1],
      ["install", 6],
      ["uninstall", 11],
      ["harness", 1],
      ["instrumentation", 7],
      ["instrumentation-logcat", 7],
      ["screenshot", 1],
    ]) {
      const evidence = join(temporary, failureStage);
      await mkdir(evidence);
      // The pinned emulator action executes each nonempty input line with sh -c.
      let status = null;
      let output = "";
      const commands = [
        { script: buildStep.run, cwd: buildStep["working-directory"] },
        ...step.with.script
          .trim()
          .split(/\r?\n/)
          .map((script) => ({
            script,
            cwd: step.with["working-directory"],
          })),
      ];
      for (const command of commands) {
        const result = spawnSync("sh", ["-c", command.script], {
          cwd: join(temporary, command.cwd),
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: evidence,
            GITHUB_STEP_SUMMARY: join(evidence, "summary"),
            FAILURE_STAGE: failureStage,
          },
          encoding: "utf8",
          timeout: 15_000,
        });
        assert.ifError(result.error);
        status = result.status;
        output += result.stdout + result.stderr;
        if (status !== 0) break;
      }
      assert.equal(status, expectedStatus, output);
      if (failureStage !== "build") {
        const logcat = await readFile(join(evidence, "android-api37-logcat.txt"), "utf8");
        assert.match(logcat, /^fixture-logcat\n/);
        if (failureStage === "instrumentation-logcat") {
          assert.equal(logcat, "fixture-logcat\nfixture-logcat-error\n");
        }
      }
      if (
        ["build", "physical", "existing", "system-dialog", "install", "uninstall"].includes(
          failureStage,
        )
      ) {
        if (["physical", "existing", "system-dialog"].includes(failureStage)) {
          await assert.rejects(readFile(join(evidence, "installed")), { code: "ENOENT" });
          await assert.rejects(readFile(join(evidence, "android-api37-launch.txt")), {
            code: "ENOENT",
          });
        }
        await assert.rejects(readFile(join(evidence, "harness.json")), { code: "ENOENT" });
        await assert.rejects(readFile(join(evidence, "instrumentation.json")), { code: "ENOENT" });
        await assert.rejects(readFile(join(evidence, "summary")), { code: "ENOENT" });
        continue;
      }
      const harness = JSON.parse(await readFile(join(evidence, "harness.json"), "utf8"));
      assert.equal(harness.cwd, temporary);
      assert.equal(harness.capability, "fixture-capability");
      assert.equal(harness.slot, "1");
      assert.ok(harness.timeout > 120_000);
      assert.equal(harness.built, true);
      assert.ok(harness.args.includes("./tests/native-e2e/harness/cli.ts"));
      if (failureStage === "harness") {
        await assert.rejects(readFile(join(evidence, "instrumentation.json")), { code: "ENOENT" });
      } else {
        const instrumentation = JSON.parse(
          await readFile(join(evidence, "instrumentation.json"), "utf8"),
        );
        assert.equal(instrumentation.cwd, android);
        assert.equal(instrumentation.harnessStopped, false);
        assert.ok(
          instrumentation.args.includes(
            "-Pandroid.testInstrumentationRunnerArguments.capability=fixture-capability",
          ),
        );
        const classFilter = instrumentation.args.find((argument) =>
          argument.startsWith("-Pandroid.testInstrumentationRunnerArguments.class="),
        );
        assert.equal(
          classFilter,
          "-Pandroid.testInstrumentationRunnerArguments.class=" +
            [
              "com.poracode.app.Android37ImageLightboxInstrumentedTest",
              "com.poracode.app.Android37MultihostInstrumentedTest",
              "com.poracode.app.Android37WireLabFamilyInstrumentedTest",
              "com.poracode.app.Android37WireLabJourneyInstrumentedTest",
              "com.poracode.app.Android37WireLabSmokeInstrumentedTest",
              "com.poracode.app.BackgroundTaskDetailsInstrumentedTest",
            ].join(","),
        );
        assert.doesNotMatch(classFilter, /CapableHistory|NoticeCapability/u);
        assert.equal(await readFile(join(evidence, "harness-stopped"), "utf8"), "joined");
      }
      if (failureStage === "none") {
        assert.match(
          await readFile(join(evidence, "summary"), "utf8"),
          /instrumentation suite passed/,
        );
      } else {
        await assert.rejects(readFile(join(evidence, "summary")), { code: "ENOENT" });
      }
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("API 34 minimum-supported runtime boots Android 14 and requires launch plus TLS pin evidence", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const job = workflow.jobs.android_api34_runtime;
  assert.ok(job, "The API 26 lane must be replaced by a required Android 14/API 34 lane");
  assert.deepEqual(job.needs, ["changes", "android"]);
  const bootIndex = job.steps.findIndex(
    (item) => item.name === "Boot Android 14 and run the minimum-supported runtime tests",
  );
  const boot = job.steps[bootIndex];
  assert.ok(boot, "The minimum-supported runtime boot step must stay present");
  assert.equal(boot.with["api-level"], 34);
  assert.equal(boot.with.script, "bash ../scripts/ci-android-api34.sh");
  const script = await readFile(new URL("./ci-android-api34.sh", import.meta.url), "utf8");
  assert.match(script, /ro\.build\.version\.sdk \| tr -d '\\r'\)" = "34"/);
  // Both minimum-floor classes stay required on the oldest supported release:
  // the cold-launch pairing entry point and the TLS pin pairing test.
  assert.ok(
    script.includes(
      "-Pandroid.testInstrumentationRunnerArguments.class=com.poracode.app.MinimumSdkLaunchInstrumentedTest,com.poracode.app.transport.TlsPinPairingInstrumentedTest",
    ),
  );
  // APKs are compiled before the emulator boots so Gradle never competes with
  // the emulator for runner memory.
  const buildIndex = job.steps.findIndex(
    (item) => item.name === "Build Android runtime APKs before boot",
  );
  assert.ok(buildIndex >= 0 && buildIndex < bootIndex, "APKs must be built before boot");
  assert.match(job.steps[buildIndex].run, /assembleDebug assembleDebugAndroidTest/);
  const upload = job.steps.find(
    (item) => item.name === "Upload Android 14 minimum-supported runtime evidence",
  );
  assert.ok(upload, "The minimum-supported runtime evidence upload must stay present");
  assert.match(upload.with.name, /^android-api34-runtime-/);
});

void test("API 34 lane retries only infrastructure failures and still fails real test failures", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.android_api34_runtime.steps;
  const boot = steps.find((item) => item.id === "api34_runtime");
  const retry = steps.find((item) => item.id === "api34_runtime_retry");
  const require = steps.find((item) => item.name === "Require a passing Android 14 run");
  assert.equal(boot["continue-on-error"], true);
  assert.ok(retry, "an infrastructure failure gets one retry on a fresh emulator");
  assert.match(retry.if, /steps\.api34_runtime\.outcome == 'failure'/);
  assert.match(retry.if, /hashFiles\('android\/build\/ci\/api34-test-failure'\) == ''/);
  assert.equal(retry["continue-on-error"], undefined, "a failed retry fails the job");
  assert.deepEqual(retry.with, boot.with, "the retry boots the same emulator configuration");
  assert.ok(require, "a real test failure must still fail the job");
  assert.match(require.if, /steps\.api34_runtime\.outcome == 'failure'/);
  assert.match(require.if, /steps\.api34_runtime_retry\.outcome != 'success'/);
  assert.match(require.run, /exit 1/);
  const script = await readFile(new URL("./ci-android-api34.sh", import.meta.url), "utf8");
  // The marker is cleared first and written only when the instrumentation run
  // failed while adb still saw the device; a device that never answers cannot
  // hang the step.
  assert.match(script, /android\/build\/ci\/api34-test-failure/);
  const clear = script.indexOf('rm -f "$test_failure_marker"');
  const write = script.indexOf(': > "$test_failure_marker"');
  assert.ok(clear >= 0 && clear < write, "the marker is cleared before anything can write it");
  assert.match(
    script,
    /if \[ "\$\(adb get-state[^\n]*\)" = "device" \]; then\n\s+mkdir -p "\$\(dirname "\$test_failure_marker"\)"\n\s+: > "\$test_failure_marker"\n\s+else/,
  );
  assert.match(script, /timeout \d+ adb wait-for-device/);
});

void test("CI and native runs cancel superseded pull request pushes but finish branch pushes", async () => {
  for (const file of ["ci.yml", "native-ci.yml"]) {
    const workflow = parse(
      await readFile(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"),
    );
    assert.equal(
      workflow.concurrency["cancel-in-progress"],
      "${{ github.event_name == 'pull_request' }}",
      `${file} must not cancel in-progress runs for landed commits`,
    );
  }
});

void test("iOS UI journeys keep the owned harness alive through a clean Xcode build", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.ios_ui.steps.filter(
    (item) => item.name?.includes("iOS") && item.name?.includes("journey"),
  );
  const mock = steps.find((item) => item.name.includes("mock peer"));
  const real = steps.find((item) => item.name.includes("real host"));
  assert.equal(mock?.env?.NATIVE_E2E_TEST_TIMEOUT_MS, "1800000");
  assert.equal(real?.env?.NATIVE_E2E_TEST_TIMEOUT_MS, "1800000");
  assert.ok(Number(mock.env.NATIVE_E2E_TEST_TIMEOUT_MS) < 60 * 60 * 1_000);
});

void test("native foundation rejects skipped production concurrency coverage", () => {
  const report = `<testsuites>
    <testsuite name="realHost.smoke.test.ts" tests="2" skipped="0" failures="0" errors="0">
      <testcase name="starts the built headless host and walks environment/pair/token/ticket/socket"/>
    </testsuite>
    <testsuite name="realHostObservableEffects.test.ts" tests="1" skipped="0" failures="0" errors="0"/>
    <testsuite name="sharedHostConcurrency.test.ts" tests="6" skipped="0" failures="0" errors="0">
      <testcase name="stalled receiver and offline replayer leave the healthy client untouched"/>
    </testsuite>
  </testsuites>`;
  requireHostEvidence(report);
  assert.throws(
    () => requireHostEvidence(report.replace('tests="6" skipped="0"', 'tests="6" skipped="6"')),
    /sharedHostConcurrency/u,
  );
  assert.throws(
    () => requireHostEvidence(report.replace("stalled receiver", "other")),
    /Missing host testcase/u,
  );
});

void test("native host load suites are isolated without serializing the whole foundation", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.native_e2e_foundation.steps;
  const foundation = steps.find(
    (item) => item.name === "Run native foundation and production-host smoke",
  );
  const load = steps.find((item) => item.name === "Run isolated native load qualifications");
  assert.ok(foundation && load);
  assert.equal(workflow.jobs.native_e2e_foundation.needs, "changes");
  assert.equal(workflow.jobs.native_e2e_foundation["timeout-minutes"], 35);
  assert.equal(foundation.run, "bun run verify:foundation");
  const pr = foundationOptions(false);
  const full = foundationOptions(true);
  assert.deepEqual(full.args, [
    "--exclude=**/gitBurstQualification.test.ts",
    "--exclude=**/sharedHostLoadProfile.test.ts",
  ]);
  assert.deepEqual(pr.args, [...full.args, "--exclude=**/largePayloadCompression.test.ts"]);
  assert.equal(pr.env.PORACODE_CONSTRAINED_FAST, "1");
  assert.equal(full.env.PORACODE_CONSTRAINED_FAST, "0");
  assert.equal(foundation.env.FULL_QUALIFICATION, "${{ needs.changes.outputs.full }}");
  assert.match(load.run, /gitBurstQualification\.test\.ts/u);
  assert.match(load.run, /sharedHostLoadProfile\.test\.ts/u);
  assert.match(load.run, /--no-file-parallelism/u);
  assert.equal(load.env.GIT_BURST_N64_TIMEOUT_MS, "600000");
  assert.equal(load.env.NATIVE_E2E_TEST_TIMEOUT_MS, undefined);
  const upload = steps.find((item) => item.name === "Upload native E2E evidence");
  assert.match(upload.with.path, /native-load-junit\.xml/u);
});

void test("physical Android script pins the serial, requires API >= 34, and hands off to the real-peer journey", async () => {
  const script = await readFile(new URL("./ci-android-device.sh", import.meta.url), "utf8");
  // No emulator machinery on the physical lane: strip comments and assert
  // no executable line touches an emulator, AVD, KVM, or the 10.0.2.2 alias.
  const executableLines = script
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line) && line.trim() !== "")
    .join("\n");
  assert.doesNotMatch(executableLines, /emulator|avdmanager|sdkmanager|kvm|10\.0\.2\.2/u);
  // The device pin is absolute: every adb call carries -s "$ANDROID_SERIAL".
  assert.doesNotMatch(executableLines, /\badb (?!-s)/u);
  assert.match(executableLines, /ANDROID_SERIAL/);
  assert.match(executableLines, /-lt 34/u, "the maintained floor is enforced numerically");
  assert.match(executableLines, /android-real/u, "hand-off to the real-peer journey");

  const temporaryRoot = fileURLToPath(new URL("../tmp/", import.meta.url));
  await mkdir(temporaryRoot, { recursive: true });
  const temporary = await mkdtemp(join(temporaryRoot, "android-device-"));
  try {
    const bin = join(temporary, "bin");
    const android = join(temporary, "android");
    await Promise.all([
      mkdir(bin),
      mkdir(android, { recursive: true }),
      mkdir(join(temporary, "scripts"), { recursive: true }),
    ]);
    // Copied under scripts/ so the script's own `cd .../../android` resolves
    // inside the fixture tree.
    await copyFile(
      new URL("./ci-android-device.sh", import.meta.url),
      join(temporary, "scripts", "ci-android-device.sh"),
    );
    const nodeShebang = `#!${process.execPath}\n`;
    await Promise.all([
      writeFile(
        join(bin, "adb"),
        `#!/bin/sh
if [ "$1" = "-s" ]; then shift 2; fi
case "$1" in
  get-state)
    if [ "$FAILURE_STAGE" = "offline" ]; then echo offline; else echo device; fi;;
  install) echo Success;;
  logcat) ;;
  shell)
    shift
    case "$*" in
      'getprop sys.boot_completed') echo 1;;
      'getprop ro.build.version.sdk') echo "\${FAKE_SDK:-34}";;
      'getprop ro.build.version.release') echo 14;;
      'pm path android') echo 'package:/data/app/android.apk';;
      'am get-current-user') echo 0;;
      'df -h /data') echo 'fixture-df';;
      'dumpsys package '*) echo 'minSdk=34 targetSdk=37';;
      'am force-stop '*) ;;
      'am start '*) echo 'Status: ok';;
      'pidof '*) echo 1234;;
      *) echo "UNHANDLED ADB: $*" >&2; exit 9;;
    esac;;
  *) echo "UNHANDLED ADB CMD: $*" >&2; exit 9;;
esac
`,
        { mode: 0o755 },
      ),
      writeFile(join(bin, "sleep"), nodeShebang + "setTimeout(() => {}, 20);\n", { mode: 0o755 }),
      writeFile(
        join(bin, "node"),
        nodeShebang +
          `import fs from 'node:fs';
const root = process.env.RUNNER_TEMP;
if (process.argv[2] !== 'scripts/native-e2e.mjs' || process.argv[3] !== 'android-real') {
  console.error('unexpected journey invocation:', process.argv.slice(2));
  process.exit(8);
}
fs.writeFileSync(root + '/journey.json', JSON.stringify({
  cwd: process.cwd(),
  args: process.argv.slice(2),
  serial: process.env.ANDROID_SERIAL,
}));
`,
        { mode: 0o755 },
      ),
    ]);

    const run = (env) =>
      spawnSync("bash", [join(temporary, "scripts", "ci-android-device.sh")], {
        cwd: temporary,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: join(temporary, "evidence"),
          GITHUB_STEP_SUMMARY: join(temporary, "evidence", "summary"),
          ANDROID_SERIAL: "PXE0FIXTURE",
          ...env,
        },
        encoding: "utf8",
        timeout: 30_000,
      });

    // Missing serial fails before touching any device.
    const missing = run({ ANDROID_SERIAL: "" });
    assert.equal(missing.status, 1, missing.stdout + missing.stderr);
    assert.match(missing.stderr, /ANDROID_SERIAL is required/);

    // An unresponsive serial fails at get-state.
    const offline = run({ FAILURE_STAGE: "offline" });
    assert.equal(offline.status, 1, offline.stdout + offline.stderr);
    assert.match(offline.stderr, /not an attached, responsive device/);

    // Below the maintained floor fails without installing anything.
    const old = run({ FAKE_SDK: "33" });
    assert.equal(old.status, 1, old.stdout + old.stderr);
    assert.match(old.stderr, /requires API >= 34/);
    await assert.rejects(readFile(join(temporary, "evidence", "journey.json")), { code: "ENOENT" });

    // A device at the floor passes the gates and hands off with the serial
    // still exported for adb and Gradle. The journey path is repo-root
    // relative: the script has `cd ..`-ed out of android/ at that point.
    await mkdir(join(temporary, "evidence"), { recursive: true });
    const good = run({});
    assert.equal(good.status, 0, good.stdout + good.stderr);
    const journey = JSON.parse(await readFile(join(temporary, "evidence", "journey.json"), "utf8"));
    assert.equal(journey.cwd, temporary);
    assert.deepEqual(journey.args, ["scripts/native-e2e.mjs", "android-real"]);
    assert.equal(journey.serial, "PXE0FIXTURE");
    assert.match(
      await readFile(join(temporary, "evidence", "summary"), "utf8"),
      /PXE0FIXTURE \(API 34\)/,
    );
    assert.match(
      await readFile(join(temporary, "evidence", "android-device-launch.txt"), "utf8"),
      /Status: ok/,
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

void test("release-mobile iOS TestFlight job archives unsigned, stamps entitlements, and uploads via cloud signing", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/release-mobile.yml", import.meta.url), "utf8"),
  );
  const steps = workflow.jobs.ios.steps;
  const keyStep = steps.find((step) => step.name === "Prepare App Store Connect key");
  const archiveStep = steps.find((step) =>
    step.name?.includes("Archive and upload the native iOS and iPadOS app to TestFlight"),
  );
  const pollStep = steps.find((step) =>
    step.name?.includes("Wait for App Store Connect processing and distribute to TestFlight"),
  );
  const cleanupStep = steps.find((step) => step.name === "Remove App Store Connect key");
  assert.ok(keyStep && archiveStep && pollStep && cleanupStep);
  assert.ok(
    steps.indexOf(archiveStep) < steps.indexOf(pollStep) &&
      steps.indexOf(pollStep) < steps.indexOf(cleanupStep),
    "App Store Connect polling must run after upload and before removing the .p8 key",
  );
  assert.equal(pollStep.run, "node scripts/ios-testflight-asc.mjs");

  assert.match(keyStep.run, /openssl pkey -in "\$key_path" -noout/u);
  const [archiveCommand, exportCommand] = archiveStep.run.split("xcodebuild -exportArchive");
  assert.ok(archiveCommand && exportCommand);
  assert.match(archiveCommand, /CODE_SIGNING_ALLOWED=NO/u);
  assert.match(archiveCommand, /CODE_SIGNING_REQUIRED=NO/u);
  assert.match(archiveCommand, /codesign --force -s - --entitlements App\/App\.entitlements/u);
  assert.match(archiveCommand, /aps-environment/u);
  assert.match(archiveCommand, /applinks:poracode\.com/u);
  assert.doesNotMatch(
    archiveCommand,
    /-allowProvisioningUpdates/u,
    "archive must not request Apple Development certificates on ephemeral CI runners",
  );
  assert.match(archiveCommand, /PrivacyInfo\.xcprivacy/u);
  assert.match(archiveCommand, /PoracodeActivities\.appex/u);
  assert.match(archiveCommand, /ITSAppUsesNonExemptEncryption/u);
  assert.match(exportCommand, /-allowProvisioningUpdates/u);
  assert.match(exportCommand, /-authenticationKeyPath "\$APP_STORE_CONNECT_KEY_PATH"/u);
  assert.match(cleanupStep.run, /poracode-app-store-connect\.p8/u);
  assert.match(cleanupStep.run, /exportOptions\.plist/u);
  assert.ok(
    !steps.some((step) => step.uses?.startsWith("apple-actions/upload-testflight-build@")),
    "destination=upload in exportOptions.plist uploads directly to TestFlight",
  );

  const exportOptions = await readFile(
    new URL("../ios/App/exportOptions.plist", import.meta.url),
    "utf8",
  );
  assert.match(exportOptions, /<key>destination<\/key>\s*<string>upload<\/string>/u);
  assert.match(exportOptions, /<key>manageAppVersionAndBuildNumber<\/key>\s*<false\/>/u);
  assert.match(exportOptions, /<key>method<\/key>\s*<string>app-store-connect<\/string>/u);
  assert.match(exportOptions, /<key>signingStyle<\/key>\s*<string>automatic<\/string>/u);
});

void test("promote-ios-appstore workflow pins checksum-verified asc CLI and promotes existing TestFlight builds", async () => {
  const workflow = parse(
    await readFile(
      new URL("../.github/workflows/promote-ios-appstore.yml", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.action.options, [
    "stage",
    "submit",
    "release",
  ]);
  assert.equal(workflow.on.workflow_dispatch.inputs.action.default, "stage");
  assert.equal(workflow.on.workflow_dispatch.inputs.release_type.default, "MANUAL");

  const job = workflow.jobs.promote_ios;
  assert.equal(job.environment, "mobile-ios");
  assert.equal(job["runs-on"], "ubuntu-latest");
  assert.equal(job.env.ASC_VERSION, "6.6.1");
  assert.match(job.env.ASC_LINUX_AMD64_SHA256, /^[0-9a-f]{64}$/u);
  assert.equal(job.env.ASC_TELEMETRY_DISABLED, "1");
  assert.equal(job.env.ASC_BYPASS_KEYCHAIN, "1");

  const installStep = job.steps.find((step) =>
    step.name?.includes("Install pinned App Store Connect CLI"),
  );
  const authStep = job.steps.find((step) => step.name === "Authenticate App Store Connect CLI");
  const promoteStep = job.steps.find((step) => step.name?.includes("execute promotion step"));
  const cleanupStep = job.steps.find(
    (step) => step.name === "Remove App Store Connect credentials",
  );
  assert.ok(installStep && authStep && promoteStep && cleanupStep);
  assert.match(installStep.run, /sha256sum -c -/u);
  assert.match(authStep.run, /openssl pkey -in "\$key_path" -noout/u);
  assert.match(authStep.run, /asc auth login[\s\S]*--local[\s\S]*--bypass-keychain/u);
  assert.match(promoteStep.run, /asc versions attach-build/u);
  assert.match(promoteStep.run, /asc validate/u);
  assert.match(promoteStep.run, /asc review submissions-submit[\s\S]*--confirm/u);
  assert.match(promoteStep.run, /asc versions release[\s\S]*--confirm/u);
  assert.equal(cleanupStep.if, "${{ always() }}");
  assert.match(cleanupStep.run, /poracode-app-store-connect\.p8/u);
  assert.match(cleanupStep.run, /\.asc/u);
});

void test("iOS UI mock journey is sharded across twenty-eight jobs with a single real-peer qualification", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  const job = workflow.jobs.ios_ui;
  const shardExpression = "${{ matrix.shard }}/${{ strategy.job-total }}";
  assert.equal(job.strategy["fail-fast"], false);
  assert.deepEqual(
    job.strategy.matrix.shard,
    Array.from({ length: 28 }, (_, index) => index + 1),
  );
  assert.ok(job.name.endsWith(`(shard ${shardExpression})`));
  assert.equal(job["timeout-minutes"], 60, "the job-level timeout stays unchanged");

  const steps = job.steps;
  const mock = steps.find((item) => item.name?.includes("mock peer"));
  const real = steps.find((item) => item.name?.includes("real host"));
  const installHardwareInput = steps.find(
    (item) => item.name === "Install iOS simulator hardware input",
  );
  const buildHost = steps.find((item) => item.name === "Build the production headless host");
  const upload = steps.find((item) => item.name === "Upload iOS journey evidence");
  assert.ok(mock && real && installHardwareInput && buildHost && upload);

  // Mock leg is sharded; the unchanged 30m XCTest budget stays.
  assert.equal(mock.env.NATIVE_E2E_IOS_SHARD, shardExpression);
  assert.equal(mock.env.NATIVE_E2E_IOS_HID, "1");
  assert.ok(steps.indexOf(installHardwareInput) < steps.indexOf(mock));
  assert.match(installHardwareInput.run, /shasum -a 256 -c/u);
  assert.equal(mock.env.NATIVE_E2E_TEST_TIMEOUT_MS, "1800000");
  assert.equal(mock.run, "node scripts/native-e2e.mjs ios-ui");

  // The production host build and the real-peer leg run only on shard 1 (real peer once).
  for (const step of [buildHost, real]) {
    assert.equal(step.if, "${{ matrix.shard == 1 }}", `${step.name} must be gated to shard 1`);
  }
  // Real-peer leg never sets a shard and keeps its two selectors + 30m budget.
  assert.equal(real.env.NATIVE_E2E_IOS_SHARD, undefined);
  assert.equal(real.env.NATIVE_E2E_IOS_HID, undefined);
  assert.equal(real.env.NATIVE_E2E_TEST_TIMEOUT_MS, "1800000");
  assert.match(real.env.NATIVE_E2E_IOS_ONLY_TESTING, /testTerminalKeystrokeFamilyWritesToPty/u);
  assert.match(real.env.NATIVE_E2E_IOS_ONLY_TESTING, /testGitFamilyReachesHostFromWorkspace/u);
  assert.equal(steps.filter((item) => item.name?.includes("real host")).length, 1);

  // Per-shard artifact names are unique.
  assert.match(
    upload.with.name,
    /ios-ui-journey-\$\{\{ matrix\.shard \}\}-\$\{\{ github\.run_attempt \}\}/u,
  );
  assert.deepEqual(upload.with.path.trim().split("\n"), [
    ".tmp/native-e2e/ios-ui-*/",
    "!.tmp/native-e2e/ios-ui-derived-data-*/",
  ]);
});

void test("native required gate keeps depending on the aggregate ios_ui matrix result", async () => {
  const workflow = parse(
    await readFile(new URL("../.github/workflows/native-ci.yml", import.meta.url), "utf8"),
  );
  assert.ok(workflow.jobs.native_gate.needs.includes("ios_ui"));
  const gate = workflow.jobs.native_gate.steps.at(-1);
  assert.match(gate.run, /ios_ui/u);
  assert.match(gate.run, /jobs\[name\]\?\.result/u);
});
