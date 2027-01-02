# Windows rejects a layer using directory descriptors

- **Upstream** `anomalyco/blood@v0.0.30`
- **Platform** Windows x64, reproduced by cross-compilation on macOS
- **State** Reproduced on 0.0.25, 0.0.28 and 0.0.30 (also fails in `main` and `DirFd.list_dir` since 0.0.28)
- **Tracking** [#8822](https://github.com/anomalyco/blood/issues/8822) (open duplicate; `0.0.28` update: [comment](https://github.com/anomalyco/blood/issues/8822#issuecomment-8235226644))
- **Tag** `UPSTREAM(blood/dirfd-layer-windows)`

## Reproduction

Create a standalone `package.blood` outside the checkout.

```blood
Package {
    name: "layer_repro"
    toolchain: "0.0.30"
    entry: "layer_repro.main"
    caps: [.Fs]
    ffi: Ffi {}
}
```

Save this as `main.blood`.

```blood
namespace layer_repro

service Dirs { fn available(path: str) -> bool }

layer Local: Dirs needs { std.os.Libc } {
    fn available(path: str) -> bool {
        let dir = std.os.DirFd.open_dir(path) catch { std.os.Errno { .. } => return false }
        defer std.os.DirFd.close_quiet(move dir)
        (try dir.list_dir()).is_ok()
    }
}

pub fn main() -> u8 {
    provide { std.os.Libc, Local } { if Dirs.available(".") { 0 } else { 1 } }
}
```

Run `blood check` on macOS, then
`blood build layer_repro.main --release --target x86_64-pc-windows-msvc --emit ir -o win-ir`.
The host check passes. The export reports `service_wiring` at
`layer_repro.main`, says this is a non-entry function and recommends
providing `Local` at the entry point.

The real watcher uses directory descriptors only on POSIX. Guarding the
Windows branch and wiring the layer in a nested provide at the entry point
both reproduced the refusal. Calling the descriptor walk in either the
registration or enumeration method was enough to reproduce it.

## Workaround and removal

`crates/paths/pin.blood` reuses the path library's strict directory walk
and independent listing handles. `crates/watch/linux.blood` uses that pin
for registration and enumeration. Windows continues to use its recursive
watcher. The adapter needs no additional privileges.

- [ ] Re-run the reduced case on the next compiler and check the target-specific diagnostic.
- [ ] Keep one shared no-follow implementation and remove the workaround tags once a layer can use the standard API.
- [ ] Run the rename, invalid-name and live subscription guards, plus the paired trees driver on all three systems.
