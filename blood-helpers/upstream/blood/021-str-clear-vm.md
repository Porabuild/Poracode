# Clearing a string prevents VM fuzzing

- **Upstream** `anomalyco/blood@v0.0.30`
- **Platform** Blood VM on macOS arm64
- **State** Reproduced on 0.0.25, 0.0.28 and 0.0.30
- **Tracking** [#9142](https://github.com/anomalyco/blood/issues/9142) (open duplicate; reproduced on `0.0.28`)
- **Tag** `UPSTREAM(blood/str-clear-vm)`

## Reproduction

In a standalone package pinned to 0.0.30, put the following in
`clear_tests.blood` and run `blood test --fuzz 5` with private compiler
stores. The VM refuses the test with `host effects require native execution`.

```blood
namespace clear_repro

test "fuzz clear" (seed: u64, mut tape: std.Tape) {
    let source = tape.utf8(20 + seed % 2)
    source.clear()
    assert source.is_empty()
}
```

## Workaround and removal

The ANSI parser in `crates/terminal/ansi.blood` assigns an empty string
when finishing an OSC record. This releases the previous body and keeps
the same parser usable in both the guarded and tape runs.

- [ ] Support clearing a string in a pure VM test.
- [ ] Run this repro and the terminal tape tests, then restore buffer reuse.
- [ ] Recheck OSC memory bounds and throughput.
