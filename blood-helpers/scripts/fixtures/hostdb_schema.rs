//! Leave a database at the schema version of an older app: <path> <version>.
//! Or list what the reference knows about characters: --characters.
use poracode_hostdb_writer::base_schema::BASE_SCHEMA_DDL;
use poracode_hostdb_writer::migrations::{REGISTRY_MIGRATIONS, configure_connection, sql, transforms};
use unicode_normalization::{UnicodeNormalization, char::canonical_combining_class};

/// 2 makes a capital sigma before it medial, 1 is skipped, and 0 ends the word.
fn sigma(c: char) -> u32 {
    let medial = |tail: &str| format!("A\u{3a3}{c}{tail}").to_lowercase().chars().nth(1) == Some('\u{3c3}');
    if medial("") { 2 } else { u32::from(medial("A")) }
}

/// One line for each character that is not plain: scalar, combining class, sigma, what it
/// decomposes to, and the pair that composes to it.
fn characters() {
    for c in '\0'..=char::MAX {
        let (class, context) = (canonical_combining_class(c), sigma(c));
        let list = |chars: &mut dyn Iterator<Item = char>| chars.map(|c| u32::from(c).to_string()).collect::<Vec<_>>().join(",");
        let once = || std::iter::once(c);
        let (mut full, mut pair) = (String::new(), String::new());
        if !('\u{ac00}'..='\u{d7a3}').contains(&c) {
            if !once().nfkd().eq(once()) {
                full = list(&mut once().nfkd());
            }
            let mut start: String = once().nfd().collect();
            if once().nfc().eq(once()) && !once().nfd().eq(once()) {
                let last = start.pop();
                pair = list(&mut start.nfc().chain(last));
            }
        }
        if class != 0 || context != 0 || !full.is_empty() || !pair.is_empty() {
            println!("{} {class} {context} {full};{pair}", u32::from(c));
        }
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args[0] == "--characters" {
        characters();
        return Ok(());
    }
    let db = rusqlite::Connection::open(&args[0])?;
    let wanted: i64 = args[1].parse()?;
    configure_connection(&db, false)?;
    // Each step is a transaction. Nobody needs this file after a power cut.
    db.execute_batch("PRAGMA synchronous=OFF")?;
    db.execute_batch(BASE_SCHEMA_DDL)?;
    for (version, _, _) in REGISTRY_MIGRATIONS.iter().filter(|m| m.0 <= wanted) {
        let _ = transforms::apply_transform(&db, *version)? || sql::apply_pure_sql(&db, *version)?;
        db.execute(
            "INSERT INTO app_state (key, value) VALUES ('schema_version', ?) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [version.to_string()],
        )?;
    }
    Ok(())
}
