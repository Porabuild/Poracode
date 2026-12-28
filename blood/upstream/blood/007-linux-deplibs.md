# Legacy ELF dependency injection may be redundant

[anomalyco/blood](https://github.com/anomalyco/blood/tree/427981f4d5a53da52eaa1f70b75170bd23c2de46) · `UPSTREAM(blood/linux-deplibs)`

Version `0.0.25` · Platforms Linux with Clang · Status Retest removal

[`pkg/ui/linux/ui_linux.h`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/linux/ui_linux.h#L70) · [`pkg/ui/linux/shell_linux.c`](https://github.com/anomalyco/blood/blob/427981f4d5a53da52eaa1f70b75170bd23c2de46/pkg/ui/linux/shell_linux.c#L12)

## Root cause

Earlier external packages could not emit dependency records with inline assembly disabled. The pinned header now emits aligned strings into `.blood.deplibs`. The existing wrapper still injects an external header and can fail on a clean machine where that header was never installed.

## Minimal repro

In a disposable Linux image, build the UI with Clang's GNU inline assembly disabled. Compare the ELF dependency records from a clean build with those produced by the shim. Exercise both a full window SDK and a build without optional headers.

## Proposed fix

The pinned source already replaces assembly with data records. Verify that every supported linker path consumes them. Retain the manifest allowlist and add a clean external-package regression for ELF builds.

## Poracode workarounds

<!-- sites -->

- [`scripts/blood-cc`](../../scripts/blood-cc) — The Linux compiler wrapper injects a dependency declaration header.
- [`scripts/ui_linux_deps.h`](../../scripts/ui_linux_deps.h) — UI_LINUX_DEP_LIB emits dependency records through the Clang pragma.

<!-- /sites -->

## Cleanup and verification

Remove the forced include and header together after a clean clone builds without them. Keep the SDK and static TLS paths. Run [VM qualification](../../scripts/qa_vm.py), launch a Vulkan window and verify that no additional shared library is required.
