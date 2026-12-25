//! Which files in a project folder look like its icon, best first: fixed
//! probes, then a bounded breadth-first walk.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_WALK_DEPTH: usize = 4;
const MAX_WALK_DIRS: usize = 400;
const MAX_WALK_ENTRIES: usize = 8000;
const MAX_DIR_ENTRIES: usize = 128;
const MAX_RASTER_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SVG_BYTES: u64 = 2 * 1024 * 1024;

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "out",
    "build",
    "DerivedData",
    "Pods",
    "vendor",
    "third_party",
    "artifacts",
    "examples",
    "fixtures",
    "test",
    "tests",
    "coverage",
    "tmp",
    "research",
    "tools",
];

const APP_ICON_DIRS: &[&str] = &[
    "src-tauri/icons",
    "resources",
    "icons",
    "extension/icons",
    "packaging",
];

const ASSET_PARENTS: &[&str] = &[
    "",
    "public",
    "static",
    "assets",
    "icons",
    "packaging",
    "resources",
    "art",
    "app",
    "site",
    "web",
    "website",
];

#[derive(Clone, Copy)]
enum Kind {
    AppIconSet,
    Icns,
    Windows,
    File,
}

/// Paths the walk skips, or that a busy tree should not hide.
const FIXED_PROBES: &[(&str, Kind, u8, u8)] = &[
    ("Assets.xcassets/AppIcon.appiconset", Kind::AppIconSet, 0, 0),
    (
        "ios/App/Assets.xcassets/AppIcon.appiconset",
        Kind::AppIconSet,
        0,
        0,
    ),
    (
        "ios/App/App/Assets.xcassets/AppIcon.appiconset",
        Kind::AppIconSet,
        0,
        0,
    ),
    ("build/icon.icns", Kind::Icns, 0, 2),
    ("build/icon.svg", Kind::File, 0, 3),
    ("build/icon.png", Kind::File, 0, 4),
    ("src-tauri/icons/128x128@2x.png", Kind::File, 0, 4),
    ("resources/windows", Kind::Windows, 0, 5),
    (".idea/icon.svg", Kind::File, 2, 2),
    (".idea/icon.png", Kind::File, 3, 3),
];

struct Candidate {
    /// Project-relative, with forward slashes.
    relative: String,
    kind: Kind,
    tier: u8,
    subtier: u8,
}

pub(super) struct Scan {
    root: PathBuf,
    candidates: Vec<Candidate>,
    /// False when a limit or an unreadable folder may have hidden an icon.
    pub(super) complete: bool,
}

impl Scan {
    /// The image files behind the candidates, best first.
    pub(super) fn files(&self) -> impl Iterator<Item = PathBuf> + '_ {
        self.candidates.iter().filter_map(|candidate| {
            let target = contained(&self.root, &self.root.join(&candidate.relative))?;
            match candidate.kind {
                Kind::AppIconSet => pick_from_directory(&self.root, &target, false),
                Kind::Windows => pick_from_directory(&self.root, &target, true),
                Kind::Icns | Kind::File => Some(target),
            }
        })
    }
}

/// `target` with symlinks resolved, if it stays strictly inside `container`.
pub(super) fn contained(container: &Path, target: &Path) -> Option<PathBuf> {
    let container = fs::canonicalize(container).ok()?;
    let target = fs::canonicalize(target).ok()?;
    (target != container && target.starts_with(&container)).then_some(target)
}

fn classify(name: &str, directory: &str) -> Option<(Kind, u8, u8)> {
    let file = |tier, subtier| Some((Kind::File, tier, subtier));
    if name.ends_with(".icns") {
        return Some((Kind::Icns, 0, 2));
    }
    match name {
        "app-icon.svg" => return file(0, 3),
        "app-icon.png" => return file(0, 4),
        "icon.svg" if APP_ICON_DIRS.contains(&directory) => return file(0, 3),
        "icon.png" if APP_ICON_DIRS.contains(&directory) => return file(0, 4),
        "apple-touch-icon.png" => return file(1, 0),
        "favicon.svg" => return file(2, 0),
        "favicon.png" => return file(3, 0),
        "favicon.ico" => return file(3, 2),
        _ => {}
    }
    let parent = directory.rsplit('/').next().unwrap_or_default();
    if !ASSET_PARENTS.contains(&parent) {
        return None;
    }
    match name {
        "icon.svg" => file(2, 1),
        "icon.png" => file(3, 1),
        "logo.svg" => file(4, 0),
        "logo.png" => file(4, 1),
        _ => None,
    }
}

/// Lower sorts first. Shallower beats tier among web icons, so a root favicon
/// wins over a nested site icon.
fn rank(candidate: &Candidate, repository: &str) -> (bool, usize, u8, bool, u8, String) {
    let relative = candidate.relative.to_lowercase();
    let named = repository.chars().count() >= 2
        && relative
            .rsplit('/')
            .take(3)
            .any(|segment| segment.contains(repository));
    (
        candidate.tier != 0,
        candidate.relative.split('/').count(),
        candidate.tier,
        !named,
        candidate.subtier,
        relative,
    )
}

fn add(found: &mut HashMap<String, (Kind, u8, u8)>, relative: String, value: (Kind, u8, u8)) {
    let entry = found.entry(relative).or_insert(value);
    if (value.1, value.2) < (entry.1, entry.2) {
        *entry = value;
    }
}

/// `None` when the folder cannot be read at all.
pub(super) fn scan(root: &Path) -> Option<Scan> {
    let root = fs::canonicalize(root).ok()?;
    let repository = root
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mut complete = true;
    let mut found = HashMap::new();
    for &(relative, kind, tier, subtier) in FIXED_PROBES {
        if root.join(relative).exists() {
            add(&mut found, relative.to_owned(), (kind, tier, subtier));
        }
    }

    let mut queue = VecDeque::from([(root.clone(), String::new(), 0_usize)]);
    let (mut directories, mut visited) = (0, 0);
    while let Some((directory, relative, depth)) = queue.pop_front() {
        if directories >= MAX_WALK_DIRS || visited >= MAX_WALK_ENTRIES {
            complete = false;
            break;
        }
        directories += 1;
        let Ok(listing) = fs::read_dir(&directory) else {
            if depth == 0 {
                return None;
            }
            complete = false;
            continue;
        };
        let mut entries: Vec<_> = listing.flatten().collect();
        entries.sort_by_cached_key(|entry| entry.file_name().to_string_lossy().to_lowercase());
        let lower_directory = relative.to_lowercase();
        for entry in entries {
            if visited >= MAX_WALK_ENTRIES {
                complete = false;
                break;
            }
            visited += 1;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let child = if relative.is_empty() {
                name.clone()
            } else {
                format!("{relative}/{name}")
            };
            let lower = name.to_lowercase();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                if lower.ends_with(".appiconset") {
                    add(&mut found, child, (Kind::AppIconSet, 0, 0));
                } else if depth + 1 < MAX_WALK_DEPTH && !SKIP_DIRS.contains(&name.as_str()) {
                    queue.push_back((entry.path(), child, depth + 1));
                }
                continue;
            }
            if let Some(value) = classify(&lower, &lower_directory) {
                add(&mut found, child, value);
            }
        }
    }

    let mut candidates: Vec<Candidate> = found
        .into_iter()
        .map(|(relative, (kind, tier, subtier))| Candidate {
            relative,
            kind,
            tier,
            subtier,
        })
        .collect();
    candidates.sort_by_cached_key(|candidate| rank(candidate, &repository));
    Some(Scan {
        root,
        candidates,
        complete,
    })
}

/// The best image of an `.appiconset` or `resources/windows` directory.
fn pick_from_directory(root: &Path, directory: &Path, windows: bool) -> Option<PathBuf> {
    let size = |name: &str| {
        name.to_ascii_lowercase()
            .strip_prefix("icon-")?
            .strip_suffix(".png")?
            .parse::<u32>()
            .ok()
    };
    let mut names: Vec<String> = fs::read_dir(directory)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| !kind.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| {
            if windows {
                size(name).is_some()
            } else {
                is_image(Path::new(name))
            }
        })
        .collect();
    names.sort_by_cached_key(|name| {
        let rank = if windows {
            size(name).map_or(u32::MAX, |size| size.abs_diff(128))
        } else if name.contains("128") || name.contains("256") {
            0
        } else if name.contains("512") || name.contains("64") {
            1
        } else {
            2
        };
        (rank, name.clone())
    });
    names
        .into_iter()
        .take(MAX_DIR_ENTRIES)
        .filter_map(|name| contained(root, &directory.join(name)))
        .find(|file| is_readable_image(file))
}

fn is_image(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        ["svg", "png", "ico", "jpg", "jpeg", "webp"]
            .iter()
            .any(|image| extension.eq_ignore_ascii_case(image))
    })
}

fn is_readable_image(file: &Path) -> bool {
    let limit = if file
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("svg"))
    {
        MAX_SVG_BYTES
    } else {
        MAX_RASTER_BYTES
    };
    is_image(file)
        && fs::metadata(file)
            .is_ok_and(|meta| meta.is_file() && meta.len() > 0 && meta.len() <= limit)
}
