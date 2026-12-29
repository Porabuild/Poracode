# Upstream workarounds

Workarounds for `anomalyco/blood@v0.0.25`. Find every site from the repository root:

```sh
git grep -n "UPSTREAM(blood/"
```

| Note                                           | Slug                         | Problem                                                      | Platforms     | State                                                                 |
| ---------------------------------------------- | ---------------------------- | ------------------------------------------------------------ | ------------- | --------------------------------------------------------------------- |
| [001](blood/001-view-escapes-indexed-store.md) | `view-escapes-indexed-store` | Storing a view over a `Vec` element is reported as an escape | All           | Reproduced on 0.0.25. 0.0.23 accepts it.                              |
| [002](blood/002-tape-needs-vm.md)              | `tape-needs-vm`              | `std.Tape` tests do not run under `--guard`                  | All           | Reproduced on 0.0.23 and 0.0.25.                                      |
| [003](blood/003-clang-search-env.md)           | `clang-search-env`           | The search environment of Clang is removed                   | Linux (musl)  | Seen with 0.0.23. Not retested without the wrapper on 0.0.25.         |
| [004](blood/004-static-msvc-crt.md)            | `static-msvc-crt`            | The static MSVC runtime cannot be selected                   | Windows       | Reproduced on 0.0.25.                                                 |
| [005](blood/005-workspace-symlinks.md)         | `workspace-symlinks`         | A load refuses symlinks                                      | All           | Reproduced on 0.0.25.                                                 |
| [006](blood/006-gui-subsystem.md)              | `gui-subsystem`              | A GUI program needs EDITBIN                                  | Windows       | Not retested on 0.0.25. A documented link flag may replace it.        |
| [007](blood/007-packed-relocations-linker.md)  | `packed-relocations-linker`  | The default linker ignores packed relocations                | Linux (glibc) | Seen with 0.0.23 on Ubuntu 24.04. Not retested without LLD on 0.0.25. |
| [008](blood/008-macos-deployment-floor.md)     | `macos-deployment-floor`     | The macOS deployment target is fixed                         | macOS         | Reproduced on 0.0.25.                                                 |
| [009](blood/009-conditional-clone-borrows.md)  | `conditional-clone-borrows`  | A clone returned from one branch counts as a borrow          | All           | Reproduced on 0.0.25.                                                 |
| [010](blood/010-recursive-closure-callback.md) | `recursive-closure-callback` | A closure that calls its own function does not link          | All           | Reproduced on 0.0.25.                                                 |
| [011](blood/011-box-view-escapes.md)           | `box-view-escapes`           | A view of a boxed value in an enum is reported as an escape  | All           | Reproduced on 0.0.25.                                                 |
| [012](blood/012-macos-sync-imports.md)         | `macos-sync-imports`         | The runtime needs functions of macOS 14.4                    | macOS         | Reproduced on 0.0.25.                                                 |
| [203](blood/203-mutex-block-expand.md)         | `mutex-block-expand`         | Sharing the host from a fallible mutex callback fails        | macOS arm64   | Reproduced on 0.0.25.                                                 |

## Supervisor and runtime libraries

| Note                                        | Slug                      | Problem                                                | Platforms | State                             |
| ------------------------------------------- | ------------------------- | ------------------------------------------------------ | --------- | --------------------------------- |
| [021](blood/021-str-clear-vm.md)            | `str-clear-vm`            | The VM refuses pure string clearing                    | VM        | Reproduced on 0.0.25.             |
| [022](blood/022-inotify-errno.md)           | `inotify-errno`           | Watch registration and reads lose errno                | Linux     | Confirmed in the 0.0.25 source.   |
| [023](blood/023-windows-resource-export.md) | `windows-resource-export` | IR exports carry bootstrap resources                   | Windows   | Reproduced for x64 MSVC on macOS. |
| [024](blood/024-windows-child-exit.md)      | `windows-child-exit`      | Windows exit codes are narrowed to a byte              | Windows   | Reproduced on 0.0.25.             |
| [025](blood/025-windows-pipe-write.md)      | `windows-pipe-write`      | Child stdin writes can wait indefinitely               | Windows   | Confirmed in the 0.0.25 source.   |
| [026](blood/026-dirfd-layer-windows.md)     | `dirfd-layer-windows`     | Windows rejects a layer using directory descriptors    | Windows   | Reproduced on 0.0.25.             |
| [027](blood/027-io-child-readiness.md)      | `io-child-readiness`      | Child pipes cannot join a host wait set                | All       | Confirmed on 0.0.25.              |
| [028](blood/028-entry-capabilities.md)      | `entry-capabilities`      | A release entry with capabilities must be named `main` | All       | Reproduced on 0.0.25.             |

## Removed

| Slug              | Problem                                                                                                           | Removed with |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- | ------------ |
| `intel-macos-lto` | Intel macOS builds failed with `unsupported relocation with subtraction expression` unless they used `--lto full` | 0.0.25       |
