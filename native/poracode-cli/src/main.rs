//! CLI entry point for the unified `poracode-cli` binary.

fn main() {
    std::process::exit(poracode_cli::run(
        std::env::args().skip(1).collect::<Vec<String>>(),
    ));
}
