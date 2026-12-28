use super::*;
#[cfg(unix)]
use std::error::Error;

#[test]
fn old_unknown_and_invalid_settings_never_request_blood() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("settings.json");
    assert!(!saved_blood(dir.path()));
    for text in [
        r#"{"themeMode":"dark"}"#,
        r#"{"bloodHelpersBackend":true}"#,
        r#"{"bloodHelpersBackend":"future"}"#,
        "{",
    ] {
        fs::write(&file, text)?;
        assert!(!saved_blood(dir.path()));
    }
    fs::write(&file, r#"{"bloodHelpersBackend":"blood"}"#)?;
    assert!(saved_blood(dir.path()));
    Ok(())
}

#[test]
fn absent_installation_is_a_reversible_rust_fallback() {
    let disabled = Selection::resolve(None, false, None);
    assert!(!disabled.active());
    assert!(disabled.status().get("fallbackReason").is_none());
    let requested = Selection::resolve(None, true, None);
    assert!(!requested.active());
    assert_eq!(requested.status()["requestedBackend"], "blood");
    assert_eq!(requested.status()["fallbackReason"], "unavailable");
}

fn frame(spec: Spec, inventory: bool) -> Value {
    let mut reply = json!({
        "helper":format!("poracode-{}",spec.slot),"helperVersion":spec.version,
        "platform":platform(),"arch":arch(),
    });
    reply[spec.protocol_key()] = json!(if inventory { 6 } else { spec.protocol });
    match spec.slot {
        "execd" => {
            let mut capabilities = vec![
                "executor-inventory-v2",
                "epoch-barrier-v1",
                "pipe-custody-v1",
                "mutual-hmac-v1",
                "lease-renewal-v1",
                "execution-readoption-v1",
                "stream-writeback-v1",
                "pipe-stderr-merge-v1",
                "pipe-stderr-tail-v1",
            ];
            if cfg!(windows) {
                capabilities.extend([
                    "windows-conpty-v2",
                    "named-job-custody-v1",
                    "named-pipe-custody-v1",
                ]);
            } else {
                capabilities.extend([
                    "posix-pty-v1",
                    "process-group-custody-v1",
                    "unix-socket-custody-v1",
                ]);
            }
            if inventory {
                capabilities.push("executor-inventory-pages-v1");
            }
            reply["capabilities"] = json!(capabilities);
        }
        "credstore" => {
            reply["backend"] = json!(match platform() {
                "darwin" => "macos-keychain",
                "win32" => "windows-dpapi",
                _ => "linux-secret-service",
            });
            if cfg!(target_os = "macos") {
                reply["capabilities"] = json!(["macos-keychain-write-v1"]);
            }
        }
        "mcp-relay" => {
            for key in ["probe", "scopedLaunch", "httpRelay"] {
                reply[key] = json!(true);
            }
        }
        _ => {}
    }
    reply
}

// Run in every packaging job against the actual staged and, on releases,
// signed files. This catches layout and version drift across JS and Rust.
#[test]
#[ignore = "requires a complete resources/blood-helpers tree for the current host"]
fn staged_bundle_matches_host_contract() -> io::Result<()> {
    let resources = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../resources")
        .canonicalize()?;
    let plan = Selection::resolve(Some(resources), true, None);
    assert!(plan.active(), "staged Blood preflight: {}", plan.status());
    assert!(plan.verified().len() >= specs().count());
    Ok(())
}

#[test]
fn verifies_every_slot_including_config_version_and_inventory_capability() {
    for spec in SPECS.into_iter().filter(|s| s.probe == Probe::Hello) {
        let valid = frame(spec, false);
        assert!(spec.validate(&valid, false));
        for key in [
            "helper",
            "helperVersion",
            "platform",
            "arch",
            spec.protocol_key(),
        ] {
            let mut wrong = valid.clone();
            wrong[key] = json!("wrong");
            assert!(!spec.validate(&wrong, false));
        }
        if spec.slot == "execd" {
            let inventory = frame(spec, true);
            assert!(spec.validate(&inventory, true));
            let mut missing = valid.clone();
            missing["protocolVersion"] = json!(6);
            assert!(!spec.validate(&missing, true));
        }
        if spec.slot == "mcp-relay" {
            for key in ["probe", "scopedLaunch", "httpRelay"] {
                let mut missing = valid.clone();
                missing[key] = json!(false);
                assert!(!spec.validate(&missing, false));
            }
        }
    }
}

#[cfg(unix)]
fn install(root: &Path, fail: Option<(&str, &str)>) -> Result<(), Box<dyn Error>> {
    use std::os::unix::fs::PermissionsExt;
    for spec in specs() {
        let program = spec.path(root);
        fs::create_dir_all(program.parent().ok_or("missing parent")?)?;
        let body = if let Some((_, body)) = fail.filter(|(slot, _)| *slot == spec.slot) {
            body.to_owned()
        } else {
            format!(
                "case \"$1\" in --hello) echo '{}' ;; --hello-v6) echo '{}' ;; *) exit 2 ;; esac",
                frame(spec, false),
                frame(spec, true)
            )
        };
        let script = format!("#!/bin/sh\n{body}\n");
        fs::write(&program, &script)?;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o700))?;
        let mut manifest = frame(spec, false);
        let mut artifact = json!({"sha256":Sha256::digest(script.as_bytes()).iter().map(|b|format!("{b:02x}")).collect::<String>(),"bytes":script.len()});
        let target = spec.host().target();
        if spec.slot == "execd" {
            manifest["formatVersion"] = json!(1);
            artifact["relativePath"] = json!(format!("{target}/{}", spec.host().filename()));
            manifest["targets"] = json!({target:artifact});
        } else {
            manifest["targets"] = json!([target]);
            manifest["artifacts"] = json!({target:artifact});
        }
        fs::write(spec.manifest(root), manifest.to_string())?;
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn all_or_nothing_preflight_has_no_sibling_or_raw_error_leaks() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let resources = temp.path();
    let blood = resources.join("blood-helpers");
    let resolve = || Selection::resolve(Some(resources.to_owned()), true, None);
    install(&blood, None)?;
    let plan = resolve();
    if !supported() {
        assert_eq!(plan.status()["fallbackReason"], "unavailable");
        return Ok(());
    }
    assert!(plan.active(), "{:?}", plan.status());
    assert_eq!(plan.verified().len(), specs().count());
    assert_eq!(plan.verified()["execd"]["inventoryProtocolVersion"], 6);
    assert!(plan.paths().values().all(|p| p.starts_with(&blood)));
    assert!(
        !plan
            .status()
            .to_string()
            .contains(&resources.to_string_lossy()[..])
    );
    for (slot, program) in [
        ("relay", "echo sensitive-payload; exit 1"),
        ("mcp-relay", "echo '{\"helper\":\"poracode-git-helper\"}'"),
        ("git-helper", "echo not-json"),
        ("usage-scanner", "head -c 100000 /dev/zero"),
        ("hook", "exit 0"),
        ("chrome-native-host", "echo '{}'"),
    ] {
        install(&blood, Some((slot, program)))?;
        let ready = resolve();
        assert_eq!(ready.status()["failedHelper"], slot);
        assert_eq!(ready.status()["fallbackReason"], "invalid");
        assert!(!ready.status().to_string().contains("sensitive-payload"));
        assert!(ready.paths().values().all(|p| !p.starts_with(&blood)));
    }
    let execd = specs().find(|s| s.slot == "execd").ok_or("no execd")?;
    let wrong_inventory = format!("echo '{}'", frame(execd, false));
    install(&blood, Some(("execd", &wrong_inventory)))?;
    assert_eq!(resolve().status()["failedHelper"], "execd");
    install(&blood, None)?;
    fs::write(execd.path(&blood), "broken")?;
    assert_eq!(resolve().status()["fallbackReason"], "invalid");
    fs::remove_file(execd.path(&blood))?;
    assert_eq!(resolve().status()["fallbackReason"], "missing");
    std::os::unix::fs::symlink("/bin/sh", execd.path(&blood))?;
    assert!(!resolve().active());
    Ok(())
}

#[test]
fn each_platform_requires_its_own_programs() {
    let on = |platform: &str| -> Vec<&str> {
        SPECS
            .iter()
            .filter(|s| s.platforms.contains(&platform))
            .map(|s| s.slot)
            .collect()
    };
    let common = &on("darwin")[..];
    assert_eq!(common.len(), 8);
    assert_eq!(on("linux"), [common, &["wslfs", "wslexec"]].concat());
    assert_eq!(
        on("win32"),
        [common, &["service-launcher", "pty-job-owner"]].concat()
    );
}

/// What a Windows installation does with Linux programs, checked on any host.
#[test]
fn wsl_programs_are_optional_together_and_never_run_unverified() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let foreign = || -> Vec<Image> {
        images(root, true)
            .into_iter()
            .filter(|image| image.foreign.is_some())
            .collect()
    };
    let deadline = Instant::now() + TIMEOUT;
    assert!(foreign().is_empty());

    let spec = SPECS
        .into_iter()
        .find(|s| s.slot == "wslexec")
        .ok_or_else(|| io::Error::other("no wslexec"))?;
    let image = Image {
        spec,
        foreign: Some("linux-arm64"),
    };
    let program = image.path(root);
    fs::create_dir_all(program.parent().unwrap_or(root))?;
    fs::write(&program, b"a Linux program")?;
    // A file that no manifest vouches for is an error, not an absent option.
    assert_eq!(foreign().len(), 1);
    assert!(!foreign()[0].complete(root));

    let digest: String = Sha256::digest(b"a Linux program")
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let mut manifest = spec.identity("linux", "arm64");
    manifest["targets"] = json!(["linux-arm64"]);
    manifest["artifacts"] = json!({"linux-arm64": {"sha256": digest, "bytes": 15}});
    fs::write(spec.manifest(root), manifest.to_string())?;
    assert!(foreign()[0].complete(root));
    let identity = foreign()[0].check(root, deadline, true);
    assert_eq!(identity, Ok(spec.identity("linux", "arm64")));

    let mut plan = Selection::resolve(None, true, None);
    plan.resources = Some(root.join("resources"));
    assert!(plan.wsl_path("wslexec", "linux-arm64").is_none());
    plan.failure = None;
    assert!(plan.wsl_path("wslexec", "linux-arm64").is_none());
    plan.verified.insert(image.key(), json!({}));
    assert_eq!(
        plan.wsl_path("wslexec", "linux-arm64"),
        Some(image.path(&root.join("resources/blood-helpers")))
    );
    assert!(plan.wsl_path("wslexec", "linux-x64").is_none());

    fs::write(&program, b"another program")?;
    assert_eq!(foreign()[0].check(root, deadline, true), Err("invalid"));
    fs::remove_file(&program)?;
    assert!(!foreign()[0].complete(root));
    Ok(())
}

#[cfg(unix)]
#[test]
fn the_rust_inventory_starts_only_what_the_host_starts_itself() -> Result<(), Box<dyn Error>> {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir()?;
    let started = temp.path().join("started");
    fs::create_dir(&started)?;
    for spec in specs() {
        let program = spec.path(temp.path());
        fs::create_dir_all(program.parent().unwrap_or(temp.path()))?;
        let script = format!("#!/bin/sh\n: > '{}/{}'\n", started.display(), spec.slot);
        fs::write(&program, script)?;
        fs::set_permissions(&program, fs::Permissions::from_mode(0o755))?;
    }
    let mut plan = Selection::resolve(Some(temp.path().to_owned()), false, None);
    plan.available = true;
    plan.record_rust_identities();
    let mut seen = Vec::new();
    for entry in fs::read_dir(&started)? {
        seen.push(entry?.file_name());
    }
    seen.sort();
    let expected = [
        "credstore",
        "execd",
        "git-helper",
        "mcp-relay",
        "relay",
        "usage-scanner",
    ];
    assert_eq!(seen, expected);
    Ok(())
}

#[cfg(unix)]
#[test]
fn preflight_uses_one_deadline_and_rust_does_not_run_blood() -> Result<(), Box<dyn Error>> {
    let temp = tempfile::tempdir()?;
    let resources = temp.path();
    let blood = resources.join("blood-helpers");
    let sentinel = resources.join("launched");
    install(
        &blood,
        Some((
            "git-helper",
            &format!("touch '{}'; exec sleep 15", sentinel.display()),
        )),
    )?;
    let rust = Selection::resolve(Some(resources.to_owned()), false, None);
    assert!(!rust.active());
    assert!(!sentinel.exists());
    let preflight = Selection::resolve(Some(resources.to_owned()), true, None);
    if supported() {
        assert!(sentinel.exists());
        assert_eq!(preflight.status()["fallbackReason"], "timeout");
        assert_eq!(preflight.status()["failedHelper"], "git-helper");
    }
    Ok(())
}
