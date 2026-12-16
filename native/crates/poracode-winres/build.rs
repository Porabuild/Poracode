// Links the resource into this crate's own test executables, so
// tests/windows_resource.rs can check that Windows reads what lib.rs writes.
#[path = "src/lib.rs"]
mod winres;

fn main() -> std::io::Result<()> {
    winres::embed("Poracode Resource Test")
}
