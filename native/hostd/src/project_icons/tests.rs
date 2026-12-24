use super::*;

fn project(db: &EmbeddedDb, id: &str, path: &Path, icon: Option<&str>) {
    let mut project = json!({"id": id, "name": id,
        "location": {"kind": if cfg!(windows) { "windows" } else { "posix" }, "path": path},
        "createdAt": "2026-01-01T00:00:00.000Z"});
    if let Some(icon) = icon {
        project["icon"] = json!(icon);
    }
    db.upsert_project(&project, 0, &EventBus::new())
        .expect("save project");
}

fn icon_of(db: &EmbeddedDb, id: &str) -> Value {
    db.execute_op("read_project", &json!({ "id": id }))
        .expect("read project")["iconDataUrl"]
        .clone()
}

fn write(root: &Path, file: &str, bytes: &[u8]) {
    let path = root.join(file);
    fs::create_dir_all(path.parent().expect("parent")).expect("create directory");
    fs::write(path, bytes).expect("write icon");
}

#[test]
fn a_projects_icon_reaches_its_record_and_follows_the_choice() {
    let dir = tempfile::tempdir().expect("tempdir");
    let db = EmbeddedDb::open(&dir.path().join("host.db")).expect("database");
    let root = dir.path().join("app");
    write(&root, "site/public/favicon.svg", b"<svg>nested</svg>");
    write(&root, "favicon.svg", b"<svg>root</svg>");
    write(&root, "node_modules/favicon.svg", b"<svg>dependency</svg>");
    write(&root, "art/mine.png", b"chosen");
    project(&db, "p", &root, None);

    assert!(refresh(&db, &|| false).expect("refresh"));
    let url = |mime: &str, bytes: &[u8]| json!(data_url(mime, bytes));
    assert_eq!(icon_of(&db, "p"), url("image/svg+xml", b"<svg>root</svg>"));
    assert!(!refresh(&db, &|| false).expect("unchanged"));

    project(&db, "p", &root, Some("file:art/mine.png"));
    assert!(refresh(&db, &|| false).expect("refresh"));
    assert_eq!(icon_of(&db, "p"), url("image/png", b"chosen"));

    project(&db, "p", &root, Some("file:../outside.svg"));
    project(&db, "gone", &dir.path().join("missing"), None);
    refresh(&db, &|| false).expect("refresh");
    assert_eq!(icon_of(&db, "p"), url("image/svg+xml", b"<svg>root</svg>"));
    assert_eq!(icon_of(&db, "gone"), Value::Null);

    // Finding nothing is remembered, not announced.
    let bare = dir.path().join("bare");
    fs::create_dir_all(&bare).expect("dir");
    project(&db, "bare", &bare, None);
    assert!(!refresh(&db, &|| false).expect("nothing found"));
}

#[test]
fn a_large_image_is_shrunk_to_fit_a_record() {
    // Noise does not compress, so the source is far over the limit.
    let noise = image::RgbImage::from_fn(600, 600, |x, y| {
        let value = (x.wrapping_mul(2_654_435_761) ^ y.wrapping_mul(40_503)).to_le_bytes();
        image::Rgb([value[0], value[1], value[2]])
    });
    let mut png = Cursor::new(Vec::new());
    noise
        .write_to(&mut png, image::ImageFormat::Png)
        .expect("encode source");
    assert!(png.get_ref().len() > MAX_DATA_URL_BYTES);

    let url = fit("image/png", png.get_ref()).expect("fitted");

    assert!(url.starts_with("data:image/png;base64,") && url.len() <= MAX_DATA_URL_BYTES);
}
