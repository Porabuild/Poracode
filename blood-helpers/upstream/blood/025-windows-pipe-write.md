# A Windows pipe write can stall the supervisor

- **Upstream** `anomalyco/blood@v0.0.30`
- **Platform** Windows
- **State** Confirmed in the 0.0.25, 0.0.28 and 0.0.30 implementation. The reproduction type-checks on macOS and requires a Windows runner to execute.
- **Tracking** [#13176](https://github.com/anomalyco/blood/issues/13176) (filed under `SDSLeon`, confirmed on `0.0.28`). Labelled `needs-retest` upstream.
- **Tag** `UPSTREAM(blood/windows-pipe-write)`

## Reproduction

Set `TEST_PYTHON` to an absolute path to Python 3 on Windows. Use a package
named `pipe_repro` with `test_caps: [.Process, .Env, .Clock]` and run
`blood test --guard` on this fixture.

```blood
namespace pipe_repro

test "a pending write yields to the owner" {
    provide { std.sys.SystemProcess, std.sys.SystemEnv, std.sys.Clock.Live } {
        let cmd = std.sys.command(std.sys.Env.var_non_empty("TEST_PYTHON") ?? "python.exe")
        cmd.args = ["-I", "-S", "-c", "import time; time.sleep(2)"]
        let child = std.sys.spawn_io(cmd, std.sys.SpawnOptions.piped())?
        defer std.sys.IoChild.abort(move child)
        let data = Vec.filled<u8>(65536, 1)
        let start = std.sys.Clock.now()
        let yielded = false
        for _ in 0..128 {
            let n = child.write_some(data) catch {
                std.sys.IoError { kind: .WouldBlock, .. } => 0,
                std.sys.IoError { .. } => break
            }
            if n == 0 { yielded = true; break }
        }
        assert yielded && std.sys.Clock.now() - start < 1000000000
    }
}
```

`win_pipe_write_some` limits the size but then calls `win_pipe_write_all`.
With a full pipe it can wait until the child exits. A timer or a second
child on the same thread cannot be serviced during that wait.

## Workaround and removal

`crates/supervisor/child/job.c` sets the write end of the anonymous byte
pipe to nonblocking mode. The service uses synchronous writes, keeps the
unwritten suffix in Blood and acknowledges only bytes the kernel accepted.
See Microsoft's [pipe handle state](https://learn.microsoft.com/en-us/windows/win32/api/namedpipeapi/nf-namedpipeapi-setnamedpipehandlestate)
and [short writes in nonblocking mode](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-type-read-and-wait-modes).

- [ ] Verify the fixture yields with a full pipe and a child that never reads.
- [ ] Verify Windows child status and job control as described in [024](024-windows-child-exit.md).
- [ ] Switch the Windows implementation back to `IoChild` and remove the native launch shim.
- [ ] Run the 1 MiB stalled and rejected writes, graceful EOF and recorded responses on Windows.
