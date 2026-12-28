use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use sha2::{Digest, Sha256};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE, GetFileInformationByHandle,
};

const MAX_RECORD: u64 = 64 * 1024;
const MAX_LAUNCHER: u64 = 8 * 1024 * 1024;

fn ordinary(path: &Path) -> PathBuf {
    let text = path.to_string_lossy().replace('/', "\\");
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{unc}"))
    } else {
        PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text))
    }
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    fs::canonicalize(path)
        .map(|path| ordinary(&path))
        .map_err(|error| format!("{}: {error}", path.display()))
}

fn check_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute()
        || path
            .to_str()
            .is_none_or(|value| value.chars().any(char::is_control))
        || !canonical(path)?
            .to_string_lossy()
            .eq_ignore_ascii_case(&ordinary(path).to_string_lossy())
    {
        return Err(format!(
            "Aliased or invalid service path: {}",
            path.display()
        ));
    }
    Ok(())
}

fn open_file(path: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("{}: {error}", path.display()))?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the file owns the live handle and info is writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    if info.nNumberOfLinks != 1
        || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || !file
            .metadata()
            .map_err(|error| error.to_string())?
            .is_file()
    {
        return Err(format!(
            "Expected a single regular file: {}",
            path.display()
        ));
    }
    check_path(path)?;
    Ok(file)
}

fn hold_directory(path: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("{}: {error}", path.display()))?;
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(format!("Expected an owned directory: {}", path.display()));
    }
    check_path(path)?;
    Ok(file)
}

fn hash_file(file: &mut File) -> Result<(String, u64), String> {
    file.seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut size = 0u64;
    loop {
        let count = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
        size += count as u64;
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    Ok((crate::backup::hex_digest(digest.finalize()), size))
}

pub(super) fn read_record(path: &Path) -> Result<Vec<u8>, String> {
    let file = open_file(path)?;
    if file.metadata().map_err(|error| error.to_string())?.len() > MAX_RECORD {
        return Err("Service record exceeds the size limit.".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_RECORD + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_RECORD {
        return Err("Service record exceeds the size limit.".into());
    }
    Ok(bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Manifest {
    format_version: u32,
    protocol_version: u32,
    helper_version: String,
    source_sha256: String,
    targets: BTreeMap<String, Artifact>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Artifact {
    relative_path: String,
    bytes: u64,
    sha256: String,
}

fn sha256_valid(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn gui_image(file: &mut File, size: u64, machine: u16) -> Result<(), String> {
    let invalid = || "Invalid native GUI service launcher.".to_owned();
    if !(64..=MAX_LAUNCHER).contains(&size) {
        return Err(invalid());
    }
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos)
        .map_err(|error| error.to_string())?;
    let pe = u32::from_le_bytes(dos[60..64].try_into().map_err(|_| invalid())?) as u64;
    if dos[..2] != *b"MZ" || pe < 64 || pe + 94 > size {
        return Err(invalid());
    }
    file.seek(SeekFrom::Start(pe))
        .map_err(|error| error.to_string())?;
    let mut header = [0u8; 94];
    file.read_exact(&mut header)
        .map_err(|error| error.to_string())?;
    let optional = u16::from_le_bytes([header[20], header[21]]) as u64;
    if header[..4] != *b"PE\0\0"
        || u16::from_le_bytes([header[4], header[5]]) != machine
        || optional < 70
        || pe + 24 + optional > size
        || u16::from_le_bytes([header[24], header[25]]) != 0x20b
        || u16::from_le_bytes([header[92], header[93]]) != 2
    {
        return Err(invalid());
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|error| error.to_string())?;
    Ok(())
}

struct Launcher {
    file: File,
    hash: String,
}

pub(super) struct Images {
    pub cli: PathBuf,
    pub hostd: PathBuf,
    pub hashes: [String; 5],
    pub launcher_hash: String,
    prefix: PathBuf,
    launcher: File,
    /// The Blood build of the launcher, when this release carries a valid one.
    blood_launcher: Option<Launcher>,
    _guards: Vec<File>,
}

pub(super) fn inspect(prefix: &Path) -> Result<Images, String> {
    let prefix = ordinary(prefix);
    let current = prefix.join("current");
    let metadata = fs::symlink_metadata(&current).map_err(|error| error.to_string())?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return Err("The current release is not a junction.".into());
    }
    let release = canonical(&current)?;
    let images = inspect_release(&prefix, &release)?;
    if canonical(&current)? != release {
        return Err("The current release changed during inspection.".into());
    }
    Ok(images)
}

pub(super) fn inspect_release(prefix: &Path, release: &Path) -> Result<Images, String> {
    let prefix = ordinary(prefix);
    let release = ordinary(release);
    let mut guards = vec![
        hold_directory(&prefix)?,
        hold_directory(&prefix.join("releases"))?,
    ];
    if release.parent() != Some(prefix.join("releases").as_path()) {
        return Err("The release is outside this prefix.".into());
    }
    let (arch, machine) = match std::env::consts::ARCH {
        "x86_64" => ("win32-x64", 0x8664),
        "aarch64" => ("win32-arm64", 0xaa64),
        _ => return Err("Unsupported Windows service architecture.".into()),
    };
    for directory in [
        release.clone(),
        release.join("bin"),
        release.join("resources"),
        release.join("resources/hostd"),
        release.join("resources/hostdb-writer"),
        release.join("resources/execd"),
        release.join("resources/wsl-helpers"),
        release.join("resources/wsl-helpers/mcp-relay"),
        release.join("resources/service-launcher"),
    ] {
        guards.push(hold_directory(&directory)?);
    }
    let resources = release.join("resources");
    for directory in [
        resources.join("hostd").join(arch),
        resources.join("hostdb-writer").join(arch),
        resources.join("execd").join(arch),
        resources.join("wsl-helpers/mcp-relay").join(arch),
        resources.join("service-launcher").join(arch),
    ] {
        guards.push(hold_directory(&directory)?);
    }
    let cli = ordinary(&release.join("bin/poracode.exe"));
    let hostd = ordinary(
        &resources
            .join("hostd")
            .join(arch)
            .join("poracode-hostd.exe"),
    );
    let paths = [
        cli.clone(),
        hostd.clone(),
        resources
            .join("hostdb-writer")
            .join(arch)
            .join("poracode-hostdb-writer.exe"),
        resources.join("execd").join(arch).join("execd-v1.exe"),
        resources
            .join("wsl-helpers/mcp-relay")
            .join(arch)
            .join("poracode-mcp-relay.exe"),
    ];
    let mut hashes = Vec::with_capacity(paths.len());
    for path in paths {
        let mut file = open_file(&path)?;
        hashes.push(hash_file(&mut file)?.0);
        guards.push(file);
    }
    let launcher = staged_launcher(&resources, arch, machine)?;
    // An experimental build next to the default one is optional. Whatever is
    // wrong with it leaves the default launcher in charge.
    let blood = resources.join("blood-helpers");
    let blood_launcher = (|| {
        let guards = [
            blood.clone(),
            blood.join("service-launcher"),
            blood.join("service-launcher").join(arch),
        ]
        .iter()
        .map(|directory| hold_directory(directory))
        .collect::<Result<Vec<_>, _>>()?;
        Ok::<_, String>((guards, staged_launcher(&blood, arch, machine)?))
    })()
    .ok()
    .map(|(held, launcher)| {
        guards.extend(held);
        launcher
    });
    let mut images = Images {
        cli,
        hostd,
        hashes: hashes.try_into().map_err(|_| "Invalid image count.")?,
        launcher_hash: launcher.hash,
        prefix,
        launcher: launcher.file,
        blood_launcher,
        _guards: guards,
    };
    // An installed launcher stays the one it was, whatever is preferred now.
    if images.blood_launcher.is_some()
        && let Ok(mut installed) = open_file(&images.prefix.join("service-launcher-v2.exe"))
    {
        let (hash, _) = hash_file(&mut installed)?;
        images.select_launcher(&hash);
    }
    Ok(images)
}

fn staged_launcher(resources: &Path, arch: &str, machine: u16) -> Result<Launcher, String> {
    let manifest: Manifest = serde_json::from_slice(&read_record(
        &resources.join("service-launcher/manifest.json"),
    )?)
    .map_err(|_| "Invalid service launcher manifest.")?;
    if manifest.format_version != 1
        || manifest.protocol_version != 1
        || manifest.helper_version != "1.0.0"
        || !sha256_valid(&manifest.source_sha256)
        || manifest.targets.is_empty()
    {
        return Err("Unsupported service launcher manifest.".into());
    }
    for (target, artifact) in &manifest.targets {
        if !matches!(target.as_str(), "win32-x64" | "win32-arm64")
            || artifact.relative_path != format!("{target}/service-launcher-v1.exe")
            || artifact.bytes == 0
            || artifact.bytes > MAX_LAUNCHER
            || !sha256_valid(&artifact.sha256)
        {
            return Err("Invalid service launcher artifact.".into());
        }
    }
    let artifact = manifest
        .targets
        .get(arch)
        .ok_or("Missing service launcher for this architecture.")?;
    let mut file = open_file(
        &resources
            .join("service-launcher")
            .join(&artifact.relative_path),
    )?;
    let (hash, size) = hash_file(&mut file)?;
    if size != artifact.bytes || hash != artifact.sha256 {
        return Err("Service launcher digest differs from its manifest.".into());
    }
    gui_image(&mut file, size, machine)?;
    Ok(Launcher { file, hash })
}

impl Images {
    /// Use the staged launcher with this hash. Any other hash keeps the
    /// current choice, and the usual checks then refuse the difference.
    pub(super) fn select_launcher(&mut self, hash: &str) {
        if let Some(other) = self
            .blood_launcher
            .take_if(|launcher| launcher.hash == hash)
        {
            self.launcher = other.file;
            self.launcher_hash = other.hash;
        }
    }

    /// For a new installation only. The images that the service pins stay the
    /// Rust ones: the launcher itself has no other choice of host.
    pub(super) fn prefer_blood_launcher(&mut self, root: &Path) {
        use poracode_hello::backend::{Selection, backend_override, saved_blood};
        if !backend_override().unwrap_or_else(|| saved_blood(root)) {
            return;
        }
        let Some(resources) = self.hostd.ancestors().nth(3).map(Path::to_path_buf) else {
            return;
        };
        if let Some(hash) = self
            .blood_launcher
            .as_ref()
            .map(|launcher| launcher.hash.clone())
            && Selection::resolve(Some(resources), true, None).active()
        {
            self.select_launcher(&hash);
        }
    }

    pub(super) fn install_launcher(&self, prefix: &Path) -> Result<(), String> {
        if ordinary(prefix) != self.prefix {
            return Err("Service prefix changed.".into());
        }
        let mut source = self
            .launcher
            .try_clone()
            .map_err(|error| error.to_string())?;
        source
            .seek(SeekFrom::Start(0))
            .map_err(|error| error.to_string())?;
        let installed = self.prefix.join("service-launcher-v2.exe");
        let temporary = super::temporary_path(&installed);
        let mut destination = OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&temporary)
            .map_err(|error| error.to_string())?;
        let result = io::copy(&mut source.take(MAX_LAUNCHER + 1), &mut destination)
            .and_then(|_| destination.flush())
            .and_then(|_| destination.sync_all())
            .map_err(|error| error.to_string());
        drop(destination);
        if let Err(error) = result {
            let _ = fs::remove_file(temporary);
            return Err(error);
        }
        super::publish_new(&temporary, &installed)?;
        self.verify_launcher(prefix)?;
        Ok(())
    }

    pub(super) fn verify_launcher(&self, prefix: &Path) -> Result<File, String> {
        if ordinary(prefix) != self.prefix {
            return Err("Service prefix changed.".into());
        }
        let mut file = open_file(&self.prefix.join("service-launcher-v2.exe"))?;
        if hash_file(&mut file)?.0 != self.launcher_hash {
            return Err("Installed service launcher differs from the staged image.".into());
        }
        Ok(file)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn target() -> (&'static str, u16) {
        if cfg!(target_arch = "aarch64") {
            ("win32-arm64", 0xaa64)
        } else {
            ("win32-x64", 0x8664)
        }
    }

    fn fixture(release: &Path) -> ([PathBuf; 5], String) {
        let (arch, machine) = target();
        let resources = release.join("resources");
        let paths = [
            release.join("bin/poracode.exe"),
            resources
                .join("hostd")
                .join(arch)
                .join("poracode-hostd.exe"),
            resources
                .join("hostdb-writer")
                .join(arch)
                .join("poracode-hostdb-writer.exe"),
            resources.join("execd").join(arch).join("execd-v1.exe"),
            resources
                .join("wsl-helpers/mcp-relay")
                .join(arch)
                .join("poracode-mcp-relay.exe"),
        ];
        for (index, path) in paths.iter().enumerate() {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, [index as u8; 8]).unwrap();
        }
        let launcher_dir = resources.join("service-launcher");
        fs::create_dir_all(launcher_dir.join(arch)).unwrap();
        let mut gui = [0u8; 512];
        gui[..2].copy_from_slice(b"MZ");
        gui[60..64].copy_from_slice(&64u32.to_le_bytes());
        gui[64..68].copy_from_slice(b"PE\0\0");
        gui[68..70].copy_from_slice(&machine.to_le_bytes());
        gui[84..86].copy_from_slice(&240u16.to_le_bytes());
        gui[88..90].copy_from_slice(&0x20bu16.to_le_bytes());
        gui[156..158].copy_from_slice(&2u16.to_le_bytes());
        let hash = crate::backup::hex_digest(Sha256::digest(gui));
        fs::write(launcher_dir.join(arch).join("service-launcher-v1.exe"), gui).unwrap();
        let manifest = serde_json::json!({
            "formatVersion": 1, "protocolVersion": 1, "helperVersion": "1.0.0",
            "sourceSha256": "a".repeat(64),
            "targets": { (arch): {
                "relativePath": format!("{arch}/service-launcher-v1.exe"),
                "bytes": gui.len(), "sha256": hash
            }}
        });
        fs::write(
            launcher_dir.join("manifest.json"),
            serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        (paths, hash)
    }

    #[test]
    fn staged_images_are_pinned_and_launcher_is_installed_once() {
        let temp = tempfile::tempdir().unwrap();
        let prefix = canonical(temp.path()).unwrap();
        let release = prefix.join("releases").join("candidate");
        let (paths, hash) = fixture(&release);
        let images = inspect_release(&prefix, &release).unwrap();
        assert_eq!(images.cli, paths[0]);
        assert_eq!(images.hostd, paths[1]);
        assert_eq!(images.launcher_hash, hash);
        for (index, path) in paths.iter().enumerate() {
            assert_eq!(
                images.hashes[index],
                crate::backup::hex_digest(Sha256::digest([index as u8; 8]))
            );
            assert!(fs::write(path, b"changed").is_err());
        }
        images.install_launcher(&prefix).unwrap();
        drop(images.verify_launcher(&prefix).unwrap());
        assert!(images.install_launcher(&prefix).is_err());
        drop(images);
        let installed = prefix.join("service-launcher-v2.exe");
        fs::write(installed, b"changed").unwrap();
        let images = inspect_release(&prefix, &release).unwrap();
        assert!(images.verify_launcher(&prefix).is_err());
        drop(images);
        fs::hard_link(&paths[2], prefix.join("alias")).unwrap();
        assert!(inspect_release(&prefix, &release).is_err());
    }

    #[test]
    fn an_installed_blood_launcher_stays_selected_and_a_damaged_one_never_is() {
        let temp = tempfile::tempdir().unwrap();
        let prefix = canonical(temp.path()).unwrap();
        let release = prefix.join("releases").join("candidate");
        let (_, rust) = fixture(&release);
        let staged = release.join("resources/service-launcher");
        let other = release.join("resources/blood-helpers/service-launcher");
        let (arch, _) = target();
        fs::create_dir_all(other.join(arch)).unwrap();
        let mut image = fs::read(staged.join(arch).join("service-launcher-v1.exe")).unwrap();
        image.push(1);
        let blood = crate::backup::hex_digest(Sha256::digest(&image));
        fs::write(other.join(arch).join("service-launcher-v1.exe"), &image).unwrap();
        let mut manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(staged.join("manifest.json")).unwrap()).unwrap();
        manifest["targets"][arch]["bytes"] = image.len().into();
        manifest["targets"][arch]["sha256"] = blood.clone().into();
        fs::write(other.join("manifest.json"), manifest.to_string()).unwrap();

        // Its presence alone changes nothing.
        let mut images = inspect_release(&prefix, &release).unwrap();
        assert_eq!(images.launcher_hash, rust);
        images.select_launcher("unknown");
        assert_eq!(images.launcher_hash, rust);
        images.select_launcher(&blood);
        images.install_launcher(&prefix).unwrap();
        drop(images);
        let images = inspect_release(&prefix, &release).unwrap();
        assert_eq!(images.launcher_hash, blood);
        drop(images.verify_launcher(&prefix).unwrap());
        drop(images);

        // A damaged build falls back to Rust, which then refuses the
        // installed file instead of trusting it.
        fs::write(other.join(arch).join("service-launcher-v1.exe"), b"damaged").unwrap();
        let images = inspect_release(&prefix, &release).unwrap();
        assert_eq!(images.launcher_hash, rust);
        assert!(images.verify_launcher(&prefix).is_err());
    }

    #[derive(Default)]
    struct SchedulerFixture {
        arguments: std::cell::RefCell<Option<String>>,
        replaced: std::cell::Cell<usize>,
        running: std::cell::Cell<bool>,
        failure: std::cell::Cell<Option<&'static str>>,
    }

    impl super::super::Scheduler for SchedulerFixture {
        fn run(
            &self,
            request: &super::super::Request<'_>,
        ) -> Result<super::super::Response, String> {
            use super::super::{Response, Task};
            assert_eq!(request.version, 2);
            let mut stored = self.arguments.borrow_mut();
            if let Some(definition) = request.definition {
                let previous = request.previous.unwrap_or(definition);
                if stored.as_ref().is_some_and(|s| s != &previous.arguments) {
                    return Err("foreign task".into());
                }
                match request.operation {
                    "register" | "replace" => {
                        if request.operation == "replace"
                            && self.failure.get() == Some("replace-before")
                        {
                            self.failure.set(None);
                            return Err("replacement refused".into());
                        }
                        assert!(!self.running.get());
                        if request.operation == "replace" {
                            assert!(request.previous.is_some());
                            self.replaced.set(self.replaced.get() + 1);
                        }
                        *stored = Some(definition.arguments.clone());
                        if request.operation == "replace"
                            && self.failure.get() == Some("replace-after")
                        {
                            self.failure.set(None);
                            return Err("replacement acknowledgment lost".into());
                        }
                    }
                    "start" => {
                        assert!(stored.is_some());
                        if self.failure.get() == Some("start-before") {
                            self.failure.set(None);
                            return Err("start refused".into());
                        }
                        self.running.set(true);
                        if self.failure.get() == Some("start-after") {
                            self.failure.set(None);
                            return Err("start acknowledgment lost".into());
                        }
                    }
                    "inspect" => {}
                    _ => return Err("unexpected scheduler request".into()),
                }
            }
            let active = u32::from(self.running.get());
            Ok(Response {
                account_sid: "S-1-5-21-1".into(),
                task: stored.as_ref().map(|_| Task {
                    enabled: true,
                    instances: active,
                    wrapper_pid: active * 11,
                    host_pid: active * 12,
                }),
            })
        }
    }

    #[test]
    fn interrupted_service_files_recover_only_with_matching_ownership() {
        use super::super::{
            LAUNCHER, MARKER, RECORD, complete_install, install, read_registration,
            remove_installation_files,
        };
        let temp = tempfile::tempdir().unwrap();
        let base = canonical(temp.path()).unwrap();
        let root = base.join("profile");
        fs::create_dir(&root).unwrap();
        let prefix = base.join("install");
        let release = prefix.join("releases").join("old");
        fixture(&release);
        let images = inspect_release(&prefix, &release).unwrap();
        let scheduler = SchedulerFixture::default();
        let record = install(&root, &prefix, &images, &scheduler).unwrap();

        // Interrupt after the ownership record and after each subsequent file write.
        fs::remove_file(prefix.join(MARKER)).unwrap();
        complete_install(&record, &images, &scheduler).unwrap();
        fs::remove_file(prefix.join(MARKER)).unwrap();
        fs::remove_file(prefix.join(LAUNCHER)).unwrap();
        complete_install(&record, &images, &scheduler).unwrap();
        assert_eq!(read_registration(&root, &prefix).unwrap(), record);

        *scheduler.arguments.borrow_mut() = Some("foreign".into());
        fs::remove_file(prefix.join(MARKER)).unwrap();
        assert!(complete_install(&record, &images, &scheduler).is_err());
        assert!(!prefix.join(MARKER).exists());
        scheduler.arguments.borrow_mut().take();
        fs::write(prefix.join(LAUNCHER), b"foreign").unwrap();
        assert!(complete_install(&record, &images, &scheduler).is_err());
        assert!(remove_installation_files(&record, &images).is_err());
        assert!(root.join(RECORD).exists());
        assert_eq!(fs::read(prefix.join(LAUNCHER)).unwrap(), b"foreign");
        fs::remove_file(prefix.join(LAUNCHER)).unwrap();
        complete_install(&record, &images, &scheduler).unwrap();

        // Removal can be retried after either file has already been removed.
        fs::remove_file(prefix.join(MARKER)).unwrap();
        fs::remove_file(prefix.join(LAUNCHER)).unwrap();
        remove_installation_files(&record, &images).unwrap();
        assert!(!root.join(RECORD).exists());
    }

    #[test]
    fn scheduled_upgrade_only_rebinds_the_exact_inactive_task_and_recovers_partial_replacement() {
        use super::super::{
            RECORD, Service, install, read_registration, registered_root, stage_upgrade,
        };
        use crate::standalone::{create_junction, upgrade_journal};
        let temp = tempfile::tempdir().unwrap();
        let base = canonical(temp.path()).unwrap();
        let root = base.join("custom profile");
        fs::create_dir(&root).unwrap();
        let prefix = base.join("install");
        let old = prefix.join("releases").join("old");
        let new = prefix.join("releases").join("new");
        fixture(&old);
        fixture(&new);
        fs::write(new.join("bin/poracode.exe"), b"new").unwrap();
        let link = prefix.join("current");
        create_junction(&link, &old).unwrap();
        let scheduler = SchedulerFixture::default();
        let images = inspect(&prefix).unwrap();
        *scheduler.arguments.borrow_mut() = Some("foreign".into());
        assert!(install(&root, &prefix, &images, &scheduler).is_err());
        assert!(!root.join(RECORD).exists());
        scheduler.arguments.borrow_mut().take();
        let record = install(&root, &prefix, &images, &scheduler).unwrap();
        drop(images);
        assert_eq!(registered_root(&prefix).unwrap(), root);
        super::super::controller::check_definition(&record).unwrap();
        assert!(
            record
                .definition()
                .unwrap()
                .arguments
                .ends_with(&format!("\"{}\"", root.display()))
        );
        record.call(&scheduler, "register", None).unwrap();
        record.start(&scheduler).unwrap();
        assert_eq!(record.running(&scheduler, 12).unwrap(), 11);
        assert!(record.running(&scheduler, 13).is_err());
        let mut wrong = record.clone();
        wrong.account_sid.push('2');
        assert!(wrong.task(&scheduler).is_err());
        let mut journal = upgrade_journal(&prefix, "new", &new, Some(&old));
        journal["nativeProfileRoot"] = serde_json::json!(root);
        journal["nativeWindowsService"] = stage_upgrade(&prefix, &root, &new).unwrap();
        journal["updatedAt"] = "now".into();
        journal["detail"] = serde_json::Value::Null;
        journal["phase"] = "swapped".into();
        let hashes = journal["nativeWindowsService"]["candidate"]["binding"]["hashes"].clone();
        journal["nativeHostSha256"] = hashes[1].clone();
        fs::remove_dir(&link).unwrap();
        create_junction(&link, &new).unwrap();
        let path = prefix.join("upgrade-journal.json");
        fs::write(&path, journal.to_string()).unwrap();
        assert!(Service::open(&root, &prefix, true).is_err());
        journal["expectedEntrypointSha256"] = hashes[0].clone();
        fs::write(&path, journal.to_string()).unwrap();
        assert!(Service::open(&root, &prefix, false).is_err());
        let service = Service::open(&root, &prefix, true).unwrap();
        assert!(service.activate(&scheduler).is_err());
        scheduler.running.set(false);
        let previous_args = scheduler.arguments.borrow().clone();
        *scheduler.arguments.borrow_mut() = Some("foreign".into());
        assert!(service.activate(&scheduler).is_err());
        assert_eq!(scheduler.replaced.get(), 0);
        assert_eq!(read_registration(&root, &prefix).unwrap(), record);
        assert_eq!(scheduler.arguments.borrow().as_deref(), Some("foreign"));
        *scheduler.arguments.borrow_mut() = previous_args;

        // Prevent atomic replacement of the record after the task is updated.
        use std::os::windows::fs::OpenOptionsExt;
        let record_lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(root.join(RECORD))
            .unwrap();
        assert!(service.activate(&scheduler).is_err());
        assert_eq!(scheduler.replaced.get(), 1);
        assert_eq!(read_registration(&root, &prefix).unwrap(), record);
        drop(record_lock);

        Service::open(&root, &prefix, true)
            .unwrap()
            .activate(&scheduler)
            .unwrap();
        assert_ne!(record, read_registration(&root, &prefix).unwrap());
        assert_eq!(scheduler.replaced.get(), 1);
        Service::open(&root, &prefix, false).unwrap();
    }

    #[test]
    fn scheduled_upgrade_retries_controller_failures_without_duplicate_replacement() {
        use super::super::{Service, install, read_registration, stage_upgrade};
        use crate::standalone::{create_junction, upgrade_journal};

        for failure in [
            "replace-before",
            "replace-after",
            "start-before",
            "start-after",
        ] {
            let temp = tempfile::tempdir().unwrap();
            let base = canonical(temp.path()).unwrap();
            let root = base.join("profile");
            fs::create_dir(&root).unwrap();
            let prefix = base.join("install");
            let old = prefix.join("releases").join("old");
            let new = prefix.join("releases").join("new");
            fixture(&old);
            fixture(&new);
            fs::write(new.join("bin/poracode.exe"), b"new").unwrap();
            let link = prefix.join("current");
            create_junction(&link, &old).unwrap();
            let scheduler = SchedulerFixture::default();
            let images = inspect(&prefix).unwrap();
            let previous = install(&root, &prefix, &images, &scheduler).unwrap();
            previous.call(&scheduler, "register", None).unwrap();
            drop(images);
            let mut journal = upgrade_journal(&prefix, "new", &new, Some(&old));
            journal["nativeProfileRoot"] = serde_json::json!(root);
            journal["nativeWindowsService"] = stage_upgrade(&prefix, &root, &new).unwrap();
            journal["updatedAt"] = "now".into();
            journal["detail"] = serde_json::Value::Null;
            journal["phase"] = "swapped".into();
            let hashes = journal["nativeWindowsService"]["candidate"]["binding"]["hashes"].clone();
            journal["nativeHostSha256"] = hashes[1].clone();
            journal["expectedEntrypointSha256"] = hashes[0].clone();
            fs::remove_dir(&link).unwrap();
            create_junction(&link, &new).unwrap();
            fs::write(prefix.join("upgrade-journal.json"), journal.to_string()).unwrap();

            scheduler.failure.set(Some(failure));
            assert!(
                Service::open(&root, &prefix, true)
                    .unwrap()
                    .activate(&scheduler)
                    .is_err()
            );
            assert_eq!(scheduler.failure.get(), None);
            if failure == "start-after" {
                assert!(scheduler.running.get());
                assert!(
                    Service::open(&root, &prefix, true)
                        .unwrap()
                        .activate(&scheduler)
                        .is_err()
                );
            } else {
                assert!(!scheduler.running.get());
                Service::open(&root, &prefix, true)
                    .unwrap()
                    .activate(&scheduler)
                    .unwrap();
                assert!(scheduler.running.get());
            }
            assert_ne!(read_registration(&root, &prefix).unwrap(), previous);
            assert_eq!(scheduler.replaced.get(), 1);
            Service::open(&root, &prefix, false).unwrap();
        }
    }

    #[test]
    fn records_are_bounded_and_reject_hardlinks() {
        let directory = tempfile::tempdir().unwrap();
        let directory_path = canonical(directory.path()).unwrap();
        let path = directory_path.join("record");
        fs::write(&path, b"record").unwrap();
        assert_eq!(read_record(&path).unwrap(), b"record");
        let alias = directory_path.join("alias");
        fs::hard_link(&path, &alias).unwrap();
        assert!(read_record(&path).is_err());
        assert!(read_record(&alias).is_err());
        fs::remove_file(alias).unwrap();
        fs::write(&path, vec![0; MAX_RECORD as usize + 1]).unwrap();
        assert!(read_record(&path).is_err());
    }
}
