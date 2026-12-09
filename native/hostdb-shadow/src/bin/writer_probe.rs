use poracode_hostdb_shadow::probe::{
    LATEST_SCHEMA_VERSION, PROBE_FORMAT_VERSION, ProbeOptions, ProbeReport,
    REGISTRY_FORMAT_VERSION, registry_digest, registry_text, run_probe,
};
use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "\
usage: poracode-hostdb-writer-probe --database <path> --fence <path> \\
       --schema-version <n> --registry-digest <hex>

Validate a database COPY without writing to it. The probe acquires the data
fence named by --fence, validates the SQLite header, opens the database
read-only with immutable=1, checks the schema version, registry digest,
required objects and quick_check, then exits 0 with a JSON result.

Refusals exit 1 with a typed JSON result on stdout. Usage errors exit 2.";

struct Arguments {
    database: PathBuf,
    fence: PathBuf,
    schema_version: i64,
    registry_digest: String,
}

fn take(arguments: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
    arguments
        .next()
        .ok_or_else(|| format!("{flag} requires a value"))
}

fn parse(arguments: &mut impl Iterator<Item = String>) -> Result<Arguments, String> {
    let mut database = None;
    let mut fence = None;
    let mut schema_version = None;
    let mut registry_digest = None;
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--database" => database = Some(PathBuf::from(take(arguments, &argument)?)),
            "--fence" => fence = Some(PathBuf::from(take(arguments, &argument)?)),
            "--schema-version" => {
                schema_version = Some(
                    take(arguments, &argument)?
                        .parse::<i64>()
                        .map_err(|_| "--schema-version must be an integer".to_owned())?,
                )
            }
            "--registry-digest" => registry_digest = Some(take(arguments, &argument)?),
            "--help" | "-h" => return Err(String::new()),
            other => return Err(format!("unknown option {other}")),
        }
    }
    Ok(Arguments {
        database: database.ok_or_else(|| "missing --database".to_owned())?,
        fence: fence.ok_or_else(|| "missing --fence".to_owned())?,
        schema_version: schema_version.ok_or_else(|| "missing --schema-version".to_owned())?,
        registry_digest: registry_digest.ok_or_else(|| "missing --registry-digest".to_owned())?,
    })
}

fn main() -> ExitCode {
    let mut arguments = std::env::args().skip(1).collect::<Vec<_>>().into_iter();
    if let Some(first) = arguments.clone().next() {
        if first == "--version" {
            println!(
                "poracode-hostdb-writer-probe {} (probe format {}, registry format {})",
                env!("CARGO_PKG_VERSION"),
                PROBE_FORMAT_VERSION,
                REGISTRY_FORMAT_VERSION
            );
            return ExitCode::SUCCESS;
        }
        if first == "--print-registry" {
            println!(
                "{}",
                serde_json::json!({
                    "registryFormatVersion": REGISTRY_FORMAT_VERSION,
                    "latestSchemaVersion": LATEST_SCHEMA_VERSION,
                    "registryDigest": registry_digest(),
                    "canonicalText": registry_text(),
                })
            );
            return ExitCode::SUCCESS;
        }
    }
    let parsed = match parse(&mut arguments) {
        Ok(parsed) => parsed,
        Err(detail) => {
            if !detail.is_empty() {
                eprintln!("error: {detail}\n\n{USAGE}");
            } else {
                println!("{USAGE}");
                return ExitCode::SUCCESS;
            }
            return ExitCode::from(2);
        }
    };
    let options = ProbeOptions {
        database: parsed.database,
        fence: parsed.fence,
        expected_schema_version: parsed.schema_version,
        expected_registry_digest: parsed.registry_digest,
    };
    match run_probe(&options) {
        Ok(report) => {
            println!("{}", ProbeReport::to_json(&report));
            ExitCode::SUCCESS
        }
        Err(error) => {
            println!("{}", error.to_json());
            ExitCode::from(1)
        }
    }
}
