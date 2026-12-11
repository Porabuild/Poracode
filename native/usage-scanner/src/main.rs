use poracode_usage_scanner::run_args;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(run_args(args));
}
