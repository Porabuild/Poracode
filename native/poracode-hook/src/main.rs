#![cfg_attr(windows, windows_subsystem = "windows")]

use std::io::{self, Write};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let code = poracode_hook::run(&args, &mut stdin, &mut stdout, &poracode_hook::ProcessEnv);
    let _ = stdout.flush();
    std::process::exit(code);
}
