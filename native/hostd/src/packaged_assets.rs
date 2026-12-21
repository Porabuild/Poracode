use std::path::{Path, PathBuf};

/// Resolve only the installed host layout, without searching arbitrary parents.
pub(crate) fn resources_dir(exe: &Path) -> Option<&Path> {
    if !exe.is_absolute() {
        return None;
    }
    let target = exe.parent()?;
    let hostd = target.parent()?;
    let resources = hostd.parent()?;
    if hostd.file_name()? != "hostd" {
        return None;
    }
    let name = resources.file_name()?;
    if name == "resources"
        || (cfg!(target_os = "macos")
            && name == "Resources"
            && resources.parent()?.file_name()? == "Contents")
    {
        Some(resources)
    } else {
        None
    }
}

pub(crate) fn helpers_dir(exe: Option<&Path>, configured: Option<&Path>) -> Option<PathBuf> {
    match configured {
        Some(path) => path.is_absolute().then(|| path.to_owned()),
        None => Some(resources_dir(exe?)?.join("wsl-helpers")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_installed_layouts_and_rejects_untrusted_paths() {
        let root = std::env::temp_dir();
        for relative in ["resources", "Poracode.app/Contents/Resources"] {
            let resources = root.join(relative);
            let exe = resources.join("hostd").join("target").join("hostd");
            let supported = relative == "resources" || cfg!(target_os = "macos");
            assert_eq!(
                resources_dir(&exe),
                supported.then_some(resources.as_path())
            );
            assert_eq!(
                helpers_dir(Some(&exe), None),
                supported.then(|| resources.join("wsl-helpers"))
            );
        }
        let exe = root.join("Resources/hostd/target/hostd");
        assert!(resources_dir(&exe).is_none());
        assert!(helpers_dir(Some(&exe), Some(Path::new("relative"))).is_none());
        assert!(resources_dir(Path::new("resources/hostd/target/hostd")).is_none());
        assert_eq!(helpers_dir(None, Some(&root)), Some(root));
    }
}
