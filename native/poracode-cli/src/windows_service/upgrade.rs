use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::{Binding, Registration, images, read_registration};

fn release_for(binding: &Binding) -> Result<PathBuf, String> {
    binding
        .cli
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or_else(|| "Invalid Windows service CLI path.".into())
}

fn check_images(registration: &Registration, images: &images::Images) -> Result<(), String> {
    if registration.binding != Binding::from(images)
        || registration.launcher_hash != images.launcher_hash
    {
        return Err("The Windows service image binding differs from the release.".into());
    }
    images.verify_launcher(&registration.prefix)?;
    Ok(())
}

pub(crate) fn stage_upgrade(prefix: &Path, root: &Path, release: &Path) -> Result<Value, String> {
    let previous = read_registration(root, prefix)?;
    let installed = images::inspect(prefix)?;
    check_images(&previous, &installed)?;
    let candidate_images = images::inspect_release(prefix, release)?;
    if candidate_images.cli == previous.binding.cli {
        return Err("The staged Windows service release is already current.".into());
    }
    if candidate_images.launcher_hash != previous.launcher_hash {
        return Err("The staged service launcher differs from the installed launcher. Uninstall and reinstall the service explicitly before upgrading.".into());
    }
    let mut candidate = previous.clone();
    candidate.binding = Binding::from(&candidate_images);
    Ok(json!({ "previous": previous, "candidate": candidate }))
}

pub(super) fn previous(current: &Registration) -> Result<Registration, String> {
    let invalid = "The upgrade journal does not authorize this Windows service binding.";
    let journal = crate::standalone::read_upgrade_journal(&current.prefix)?
        .ok_or("No Windows service upgrade journal exists.")?;
    if journal["prefix"] != json!(current.prefix)
        || journal["nativeProfileRoot"] != json!(current.root)
        || !matches!(
            journal["phase"].as_str(),
            Some("drained" | "backup-captured" | "swapped" | "candidate-started" | "qualified")
        )
    {
        return Err(invalid.into());
    }
    let value = journal.get("nativeWindowsService").ok_or(invalid)?;
    let old: Registration =
        serde_json::from_value(value["previous"].clone()).map_err(|_| invalid)?;
    let candidate: Registration =
        serde_json::from_value(value["candidate"].clone()).map_err(|_| invalid)?;
    if *value != json!({ "previous": old, "candidate": candidate })
        || candidate != *current
        || old.prefix != current.prefix
        || old.root != current.root
        || old.launcher_hash != current.launcher_hash
    {
        return Err(invalid.into());
    }
    let mut expected = old.clone();
    expected.binding = candidate.binding.clone();
    if expected != candidate {
        return Err(invalid.into());
    }
    let old_release = release_for(&old.binding)?;
    let new_release = release_for(&candidate.binding)?;
    if old_release == new_release
        || journal["previousTarget"] != json!(old_release)
        || journal["releaseDir"] != json!(new_release)
        || journal["releaseId"]
            != json!(
                new_release
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or(invalid)?
            )
        || journal["expectedEntrypointSha256"] != candidate.binding.hashes[0]
        || journal["nativeHostSha256"] != candidate.binding.hashes[1]
    {
        return Err(invalid.into());
    }
    let active = images::inspect(&current.prefix)?;
    check_images(&candidate, &active)?;
    let old_images = images::inspect_release(&current.prefix, &old_release)?;
    check_images(&old, &old_images)?;
    let registered = read_registration(&current.root, &current.prefix)?;
    if registered != old && registered != candidate {
        return Err("The Windows service registration changed during upgrade recovery.".into());
    }
    Ok(old)
}
