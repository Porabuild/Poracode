# Child exit status loses the full Windows code

- **Upstream** `anomalyco/blood@v0.0.30`
- **Platform** Windows
- **State** Reproduced by the guarded converter test on macOS with 0.0.25 and 0.0.30; confirmed on 0.0.28
- **Tracking** [#13199](https://github.com/anomalyco/blood/issues/13199) (filed under `SDSLeon`, confirmed on `0.0.28`). Upstream closed it as not planned on 2026-12-31 in a bulk triage pass, without a fix.
- **Tag** `UPSTREAM(blood/windows-child-exit)`

## Reproduction

In a standalone package pinned to Blood 0.0.30, run `blood test --guard`
on this test. The status converter is available on every host.

```blood
namespace status_repro

test "different Win32 exit values remain distinct" {
    assert std.sys.win_exit_code_to_exit(259) != std.sys.win_exit_code_to_exit(3)
}
```

Both values become `.Code(3)`. A 256 exit maps to 1 because Blood
special-cases a nonzero status with a zero low byte. The supervisor wire carries the signed
32-bit status. A real Windows child running `cmd /d /c exit 259` exercises
this boundary in `crates/supervisor/providers/router/process_tests.blood`.

`IoChild.try_wait` closes the process handle after reading this reduced
status and keeps the job alive until a consuming close. A descendant can
hold open a captured pipe after the leader exits.

## Workaround and removal

`crates/supervisor/child/job.c` holds the original process and job handles.
The Windows wait distinguishes a completed status of 259 from a running
process. Terminating descendants leaves the reader alive for the final
bytes. The same adapter handles [nonblocking input](025-windows-pipe-write.md).

- [ ] Expose the original Windows exit code and job termination without consuming the pipe reader.
- [ ] Remove the job adapter once both standard-library issues are resolved.
- [ ] Check the full status, a held pipe and cancellation on a Windows runner.
