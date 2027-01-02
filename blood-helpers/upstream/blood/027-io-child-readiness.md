# Child pipes cannot join a host wait set

- **Upstream** `anomalyco/blood@v0.0.30`
- **Platforms** macOS, Linux and Windows
- **State** Confirmed in the 0.0.25, 0.0.28 and 0.0.30 public API. The example fails with `sealed_field_read` on macOS.
- **Tracking** [#7676](https://github.com/anomalyco/blood/issues/7676), [#2295](https://github.com/anomalyco/blood/issues/2295) (open duplicates; confirmed on `0.0.28`)
- **Tag** `UPSTREAM(blood/io-child-readiness)`

## Reproduction

Run `blood show std.sys.IoChild std.sys.spawn_io` and inspect the public
methods in `std.sig`. A bounded read can wait for one stream. There is no
public API for adding the child's pipes and exit event to a caller's poller.
The following minimal library illustrates the visibility boundary.

```blood
namespace example

pub fn try_stdout_fd(child: std.sys.IoChild) -> Option<i32> {
    if child.child.out.read is .Open { raw } { return .Some(raw) }
    .None
}
```

With the original framed driver, let a child send a notification after a
quiet interval while host stdin remains open. The host can spend the entire
16 ms backoff in the stdin wait. A second command from the host wakes it.
`crates/bench/transport.py` measures this interval without host traffic.

## Workaround and removal

The framed owner uses a linear native handle. POSIX creates nonblocking
parent pipes under the standard watched-spawn lock and waits on the pipes,
host and process descriptor together. Windows waits on completion events
for bounded reads and on the job leader. Both preserve process-group or job
ownership, ordered writes and the deadline for final output.

Once Blood exposes a waitable child API, replace the stream handle and
native wait code in `crates/supervisor/child`. Retest input without output,
output without input, leader exit with both pipes closed, broken pipes,
blocked writers, teardown and latency. Keep the Windows status and writer
workarounds until their own checks pass.
