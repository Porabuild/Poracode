"""Check that Blood and the pinned Rust toolchain know the same letters and numbers. Search terms and memory notes are split at all others."""
import subprocess
import tempfile

from lab import NATIVE, disposable, require

RUST = """fn main() {
    let known = |c: u32| char::from_u32(c).is_some_and(char::is_alphanumeric);
    for c in 0..0x110000 { if known(c) != known(c.wrapping_sub(1)) { println!("{c}"); } }
}
"""
BLOOD = """namespace letters
fn known(c: u32) -> bool { if std.text.Char.check(c) is .Some(one) { std.text.is_alphanumeric(one) } else { false } }
pub fn main() fails { std.sys.IoError } {
    provide { std.sys.Host } {
        let out = ""
        let before = false
        for c in 0..0x110000u32 { if known(c) != before { before = !before; out.push("$c\\n") } }
        std.sys.Stdio.write_out(out)?
    }
}
"""


def edges(command):
    """Every scalar where a run of letters and numbers starts or has just ended."""
    return [int(n) for n in subprocess.run(command, capture_output=True, text=True, check=True).stdout.split()]


def check():
    from build import blood, compiler_env
    # Keep read-only compiler stores under TemporaryDirectory. The executable
    # directory needs the shared Windows image-release cleanup as well.
    with tempfile.TemporaryDirectory(prefix="hostdb-letters-") as folder, disposable(folder, "stage-") as stage:
        stage = stage.resolve()
        (stage / "letters.rs").write_text(RUST, encoding="utf-8")
        (stage / "letters.blood").write_text(BLOOD, encoding="utf-8")
        (stage / "package.blood").write_text('Package { name: "letters" }\n', encoding="utf-8")
        rust, ours = stage / "rust.exe", stage / "blood.exe"
        # rust-toolchain.toml picks the compiler, and with it the Unicode version.
        subprocess.run(["rustc", "-O", "-o", rust, stage / "letters.rs"], cwd=NATIVE, check=True)
        blood(compiler_env(stage.parent / "stores"), "build", "letters.main", "--release", "-o", ours, cwd=stage)
        known, found = edges([rust]), edges([ours])
    require(len(known) > 1000 and known == found, f"letters differ between the toolchains: {sorted(set(known) ^ set(found))[:12]}")


if __name__ == "__main__":
    check()
