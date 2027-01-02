# Linux watcher calls discard errno

- **Upstream** `anomalyco/blood@v0.0.30`
- **Platform** Linux
- **State** Confirmed in the 0.0.25, 0.0.28 and 0.0.30 standard library source. The live Linux reproduction awaits CI.
- **Tracking** [#13198](https://github.com/anomalyco/blood/issues/13198) (filed under `SDSLeon`, confirmed on `0.0.28`). Upstream closed it as not planned on 2026-12-31 in a bulk triage pass, without a fix.
- **Tag** `UPSTREAM(blood/inotify-errno)`

## Cause

`std.sys.pal_watch_linux_add_watch` and `std.sys.pal_watch_linux_read` catch every `std.os.Errno` and return -1. A vanished directory can be ignored, while ENOSPC means no new watches can be registered. A nonblocking read needs to distinguish EAGAIN and EINTR from an invalid descriptor.

## Repro

On Linux, use a workspace pinned to Blood 0.0.30 and a package with `test_caps: [.Fs]` and `ffi: Ffi {}`. Save the following as `errno_tests.blood` and run `blood test --guard`. The current PAL returns the same sentinel in both pairs, so each assertion fails. The add case uses EBADF and ENOENT to show the lost distinction without exhausting the machine's inotify quota.

```blood
namespace watch_repro

test "an empty queue differs from a bad descriptor" {
    provide { std.sys.SystemFs, std.os.Libc } {
        let h = std.sys.pal_watch_linux_open()?
        defer std.sys.pal_watch_linux_close(h.ifd, h.ep)
        let bytes = [0u8; 4096]
        let empty = std.sys.pal_watch_linux_read(h.ifd, mut bytes)
        let invalid = std.sys.pal_watch_linux_read(-1, mut bytes)
        assert empty != invalid
    }
}

test "a missing directory differs from a bad descriptor" {
    provide { std.sys.SystemFs, std.os.Libc } {
        let h = std.sys.pal_watch_linux_open()?
        defer std.sys.pal_watch_linux_close(h.ifd, h.ep)
        let absent = std.sys.pal_watch_linux_add_watch(h.ifd, "/proc/self/no-such-folder", 0x01000100)
        let invalid = std.sys.pal_watch_linux_add_watch(-1, "/proc/self", 0x01000100)
        assert absent != invalid
    }
}
```

## Proposed fix

Expose fallible add and read variants that preserve `std.os.Errno`. Existing callers of the sentinel-returning methods can continue using them.

## Workaround

`crates/watch/linux.blood` calls the two libc entry points through a counted, fallible extern service. Opening, waiting, deregistration and close still use the standard PAL.

## Removal

- [ ] Verify distinct failures with the new API on Linux.
- [ ] Use the fallible PAL calls and remove the two FFI imports and their grants.
- [ ] Run the guarded watcher tests, including the live kernel descriptor count and root replacement case, and the paired trees driver.
