# A release entry with capabilities must be named `main`

- **Upstream** `anomalyco/blood@v0.0.30`
- **Platforms** All. The compiler refuses the build before code generation.
- **State** Reproduced on 0.0.25, 0.0.28 and 0.0.30 on macOS.
- **Tracking** [#2735](https://github.com/anomalyco/blood/issues/2735) (open duplicate; diagnostic improved via [#5546](https://github.com/anomalyco/blood/issues/5546) in `0.0.28`)
- **Tag** `UPSTREAM(blood/entry-capabilities)`

## Reproduction

```blood
// demo/package.blood
Package { name: "demo", entry: "demo.other", deps: [], caps: [.Stdio] }

// demo/main.blood
namespace demo
pub fn main() -> u8 needs { std.sys.Stdio } { std.sys.Stdio.eprintln("hi"); 0 }
pub fn other() -> u8 needs { std.sys.Stdio } { std.sys.Stdio.eprintln("hi"); 0 }
```

`blood check` passes. `blood build demo.main --release` also succeeds, but
`blood build demo.other --release` is refused,
even though the package registers `demo.other` as its entry. 0.0.30 says
``a binary entry with `needs` must be `main` (or `<ns>.main` ...)``.
Without `needs`, both entries build.

## Workaround and removal

`crates/contracts/delivery` is a package of its own whose `main` calls
`bench.delivery`. Because `bench_delivery` depends on `bench`, Blood 0.0.30
also treats `bench` as a non-root package and refuses `needs` on `bench.main`,
so `crates/contracts/bench_runner` owns the `bench.run` release entry. Once the
reproduction builds, build `bench.delivery` and `bench.main` directly and remove
both wrapper packages.
