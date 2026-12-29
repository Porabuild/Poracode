# A release entry with capabilities must be named `main`

- **Upstream** `anomalyco/blood@v0.0.25`
- **Platforms** All. The compiler refuses the build before code generation.
- **State** Reproduced on 0.0.25 on macOS.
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
`blood build demo.other --release` fails with
`[solve] unsupported generics (demo:demo.other)`, even though the package
registers `demo.other` as its entry. Without `needs`, both entries build.

## Workaround and removal

`crates/contracts/delivery` is a package of its own whose `main` calls
`bench.delivery`. Once the reproduction builds, build `bench.delivery`
directly and remove that package.
