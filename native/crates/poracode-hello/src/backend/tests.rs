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
    assert_eq!(plan.verified().len(), SPECS.len());
    Ok(())
}

#[test]
fn verifies_every_slot_including_config_version_and_inventory_capability() {
    for spec in SPECS {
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
    for spec in SPECS {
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
        let target = spec.target();
        if spec.slot == "execd" {
            manifest["formatVersion"] = json!(1);
            artifact["relativePath"] = json!(format!("{target}/{}", spec.filename()));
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
    assert_eq!(plan.verified().len(), 6);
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
    ] {
        install(&blood, Some((slot, program)))?;
        let ready = resolve();
        assert_eq!(ready.status()["failedHelper"], slot);
        assert_eq!(ready.status()["fallbackReason"], "invalid");
        assert!(!ready.status().to_string().contains("sensitive-payload"));
        assert!(ready.paths().values().all(|p| !p.starts_with(&blood)));
    }
    let execd = SPECS[5];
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
