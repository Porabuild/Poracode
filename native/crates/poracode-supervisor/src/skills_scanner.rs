//! Bounded filesystem `SKILL.md` discovery (performance-plan Phase 6.2).
//!
//! The scanner walks an ordered list of skill roots looking for `SKILL.md`
//! files. Traversal is bounded to [`MAX_SKILL_SCAN_DEPTH`] directory levels
//! below each root, every file read stops at [`MAX_SKILL_FILE_BYTES`], and
//! symlinks plus hidden or `node_modules` directories are skipped. Unreadable
//! directories and files are ignored rather than aborting the scan.
//!
//! A skill's `name` and `description` come from its YAML-style `---`
//! frontmatter. A missing frontmatter name falls back to the containing
//! directory name and a missing description to an empty string. Skills are
//! deduplicated by name with the first root (and first path within a root)
//! winning, and the result is sorted by name then path.

use serde::Serialize;
use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

/// File name of a skill definition.
pub const SKILL_FILE_NAME: &str = "SKILL.md";
/// Maximum bytes read from one `SKILL.md` file (64 KiB).
pub const MAX_SKILL_FILE_BYTES: u64 = 64 * 1024;
/// Maximum directory depth below a root that is scanned; the root is depth 0.
pub const MAX_SKILL_SCAN_DEPTH: usize = 4;

/// One `SKILL.md` discovered under a skill root.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DiscoveredSkill {
    /// Skill name from frontmatter, or the containing directory name.
    pub name: String,
    /// One-line skill description from frontmatter, empty when absent.
    pub description: String,
    /// Absolute or root-relative path of the `SKILL.md` file.
    pub path: PathBuf,
}

/// One immediate child considered by the supervisor's provider-root scan.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct SkillRootEntry {
    /// Immediate child directory or symlink name.
    pub name: String,
    /// Whether the entry is an ordinary directory.
    pub directory: bool,
    /// Whether the entry is a symlink; never followed by the native scanner.
    pub symlink: bool,
}

/// Bounded direct-child page. `next_offset` is absent when the root is done.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct SkillRootPage {
    /// Entries in this page, in filesystem enumeration order.
    pub entries: Vec<SkillRootEntry>,
    /// Offset for the next page, absent when this page is final.
    pub next_offset: Option<usize>,
}

/// Enumerate immediate directory entries only; the supervisor applies its
/// provider, projection and link policies before asking native code to read a
/// skill file. Pages bound IPC output independently of root size.
pub fn scan_skill_root_page(
    root: &Path,
    offset: usize,
    limit: usize,
) -> std::io::Result<SkillRootPage> {
    let limit = limit.clamp(1, 64);
    let mut entries = Vec::with_capacity(limit);
    let mut eligible_index = 0usize;
    let mut has_more = false;
    for entry in fs::read_dir(root)? {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(_) => continue,
        };
        let symlink = file_type.is_symlink();
        if !symlink && !file_type.is_dir() {
            continue;
        }
        if eligible_index < offset {
            eligible_index += 1;
            continue;
        }
        if entries.len() == limit {
            has_more = true;
            break;
        }
        entries.push(SkillRootEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            directory: file_type.is_dir(),
            symlink,
        });
        eligible_index += 1;
    }
    Ok(SkillRootPage {
        next_offset: has_more.then_some(offset.saturating_add(entries.len())),
        entries,
    })
}

/// Scan `roots` for skills, honoring the module's bounds and deduplication.
///
/// Roots are visited in order, so when two roots define the same skill name
/// the first root's definition is returned. Unreadable entries are skipped.
#[must_use]
pub fn scan_skills<P: AsRef<Path>>(roots: &[P]) -> Vec<DiscoveredSkill> {
    let mut seen_names = HashSet::new();
    let mut skills = Vec::new();

    for root in roots {
        scan_directory(root.as_ref(), 0, &mut seen_names, &mut skills);
    }

    skills.sort_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.path.cmp(&right.path))
    });
    skills
}

fn scan_directory(
    directory: &Path,
    depth: usize,
    seen_names: &mut HashSet<String>,
    skills: &mut Vec<DiscoveredSkill>,
) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    // `read_dir` order is unspecified; sort so duplicates within one root
    // resolve deterministically.
    let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        // Never follow symlinks: they can escape a root or form cycles.
        if file_type.is_symlink() {
            continue;
        }

        let file_name = entry.file_name();
        let path = entry.path();
        if file_type.is_dir() {
            if depth < MAX_SKILL_SCAN_DEPTH && !should_skip_directory(&file_name) {
                scan_directory(&path, depth + 1, seen_names, skills);
            }
        } else if file_type.is_file() && file_name.as_os_str() == OsStr::new(SKILL_FILE_NAME) {
            let Some(skill) = read_skill(&path) else {
                continue;
            };
            if seen_names.insert(skill.name.clone()) {
                skills.push(skill);
            }
        }
    }
}

fn should_skip_directory(file_name: &OsStr) -> bool {
    let name = file_name.to_string_lossy();
    name.starts_with('.') || name == "node_modules"
}

fn read_skill(path: &Path) -> Option<DiscoveredSkill> {
    let file = fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_SKILL_FILE_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;

    let content = String::from_utf8_lossy(&bytes);
    let (name, description) = parse_frontmatter(&content);
    let name = name
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| fallback_skill_name(path));
    let description = description.unwrap_or_default().trim().to_owned();

    Some(DiscoveredSkill {
        name,
        description,
        path: path.to_path_buf(),
    })
}

/// Parse the leading YAML-style frontmatter block.
///
/// Returns `(None, None)` when the file has no complete `---` block, which
/// makes the caller use its fallback name.
fn parse_frontmatter(content: &str) -> (Option<String>, Option<String>) {
    let body = content.strip_prefix('\u{feff}').unwrap_or(content);
    if !body.lines().skip(1).any(|line| line.trim() == "---") {
        return (None, None);
    }

    let mut name = None;
    let mut description = None;
    for (key, value) in frontmatter_fields(content) {
        match key {
            "name" => name = Some(value),
            "description" => description = Some(value),
            _ => {}
        }
    }
    (name, description)
}

/// The top-level `key: value` lines of an opened frontmatter block, unquoted,
/// with `>` and `|` block scalars joined. Indented keys belong to their parent.
pub fn frontmatter_fields(content: &str) -> Vec<(&str, String)> {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut lines = content.lines().peekable();
    let mut fields = Vec::new();
    if lines.next().is_none_or(|line| line.trim_end() != "---") {
        return fields;
    }
    while let Some(line) = lines.next() {
        if matches!(line.trim_end(), "---" | "...") {
            break;
        }
        if line.starts_with(char::is_whitespace) {
            continue;
        }
        let Some((key, raw)) = line.split_once(':') else {
            continue;
        };
        let raw = raw.trim();
        let value = if matches!(raw.strip_prefix(['>', '|']), Some("" | "-" | "+")) {
            let mut block = Vec::new();
            while let Some(next) =
                lines.next_if(|next| next.is_empty() || next.starts_with(char::is_whitespace))
            {
                if !next.trim().is_empty() {
                    block.push(next.trim());
                }
            }
            block.join(if raw.starts_with('|') { "\n" } else { " " })
        } else {
            parse_scalar(raw)
        };
        fields.push((key.trim_end(), value));
    }
    fields
}

/// Decode one single-line YAML scalar, stripping matching quotes.
fn parse_scalar(raw: &str) -> String {
    let value = raw.trim();
    let bytes = value.as_bytes();
    if bytes.len() >= 2 {
        let (first, last) = (bytes[0], bytes[bytes.len() - 1]);
        if first == b'"' && last == b'"' {
            return unescape_double_quoted(&value[1..value.len() - 1]);
        }
        if first == b'\'' && last == b'\'' {
            return value[1..value.len() - 1].replace("''", "'");
        }
    }
    value.to_owned()
}

fn unescape_double_quoted(inner: &str) -> String {
    let mut decoded = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(character) = chars.next() {
        if character != '\\' {
            decoded.push(character);
            continue;
        }
        match chars.next() {
            Some('n') => decoded.push('\n'),
            Some('t') => decoded.push('\t'),
            Some('"') => decoded.push('"'),
            Some('\\') => decoded.push('\\'),
            Some(other) => {
                decoded.push('\\');
                decoded.push(other);
            }
            None => decoded.push('\\'),
        }
    }
    decoded
}

fn fallback_skill_name(path: &Path) -> String {
    path.parent()
        .and_then(Path::file_name)
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_TEMP_TREE: AtomicU64 = AtomicU64::new(0);

    struct TempTree {
        root: PathBuf,
    }

    impl TempTree {
        fn new() -> Self {
            let sequence = NEXT_TEMP_TREE.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock after Unix epoch")
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "poracode-skills-{}-{nanos}-{sequence}",
                std::process::id()
            ));
            fs::create_dir_all(&root).expect("create temp tree");
            Self { root }
        }

        fn root(&self) -> &Path {
            &self.root
        }

        fn write(&self, relative: &str, content: &str) -> PathBuf {
            let path = self.root.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("create parent directory");
            }
            fs::write(&path, content).expect("write temp file");
            path
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn skill(name: &str, description: &str) -> String {
        format!("---\nname: {name}\ndescription: {description}\n---\n\n# {name}\n")
    }

    #[test]
    fn scans_valid_skill_file() {
        let tree = TempTree::new();
        let path = tree.write(
            "research/SKILL.md",
            &skill("deep-research", "Research a topic across sources."),
        );

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "deep-research");
        assert_eq!(skills[0].description, "Research a topic across sources.");
        assert_eq!(skills[0].path, path);
    }

    #[test]
    fn pages_immediate_skill_root_entries() {
        let tree = TempTree::new();
        tree.write("first/SKILL.md", &skill("first", "first"));
        tree.write("second/SKILL.md", &skill("second", "second"));
        tree.write("nested/child/SKILL.md", &skill("nested", "nested"));
        tree.write("not-a-directory", "ignored");

        let first = scan_skill_root_page(tree.root(), 0, 1).expect("first page");
        assert_eq!(first.entries.len(), 1);
        assert_eq!(first.next_offset, Some(1));
        let second = scan_skill_root_page(tree.root(), 1, 64).expect("second page");
        assert_eq!(second.entries.len(), 2);
        assert_eq!(second.next_offset, None);
    }

    #[test]
    fn scans_skill_file_at_the_root() {
        let tree = TempTree::new();
        tree.write(SKILL_FILE_NAME, &skill("root-skill", "Lives at the root."));

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "root-skill");
    }

    #[test]
    fn parses_quoted_descriptions_and_names() {
        let tree = TempTree::new();
        tree.write(
            "quoted/SKILL.md",
            "---\nname: \"quoted-skill\"\ndescription: \"Runs: a quoted check\"\n---\n",
        );
        tree.write(
            "single/SKILL.md",
            "---\nname: 'single-skill'\ndescription: 'It''s quoted'\n---\n",
        );

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0].name, "quoted-skill");
        assert_eq!(skills[0].description, "Runs: a quoted check");
        assert_eq!(skills[1].name, "single-skill");
        assert_eq!(skills[1].description, "It's quoted");
    }

    #[test]
    fn reads_block_scalar_descriptions_and_ignores_nested_keys() {
        let tree = TempTree::new();
        tree.write(
            "folded/SKILL.md",
            "---\r\nname: folded\r\ndescription: >-\r\n  Reads the file,\r\n\r\n  then reports.\r\nmetadata:\r\n  name: nested\r\n---\r\n",
        );
        tree.write(
            "literal/SKILL.md",
            "---\nname: literal\ndescription: |\n  One\n  Two\n---\n",
        );

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills[0].name, "folded");
        assert_eq!(skills[0].description, "Reads the file, then reports.");
        assert_eq!(skills[1].description, "One\nTwo");
    }

    #[test]
    fn missing_frontmatter_falls_back_to_directory_name() {
        let tree = TempTree::new();
        tree.write(
            "plain-directory/SKILL.md",
            "# Just markdown, no frontmatter\n",
        );

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "plain-directory");
        assert_eq!(skills[0].description, "");
    }

    #[test]
    fn unclosed_frontmatter_falls_back_to_directory_name() {
        let tree = TempTree::new();
        tree.write(
            "unclosed/SKILL.md",
            "---\nname: ignored\ndescription: also ignored\n",
        );

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "unclosed");
        assert_eq!(skills[0].description, "");
    }

    #[test]
    fn missing_description_is_empty() {
        let tree = TempTree::new();
        tree.write("no-description/SKILL.md", "---\nname: minimal\n---\n");

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "minimal");
        assert_eq!(skills[0].description, "");
    }

    #[test]
    fn depth_limit_includes_four_levels_and_excludes_five() {
        let tree = TempTree::new();
        tree.write(
            "a/b/c/d/SKILL.md",
            &skill("depth-four", "At the depth limit."),
        );
        tree.write(
            "a/b/c/d/e/SKILL.md",
            &skill("depth-five", "Past the depth limit."),
        );

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "depth-four");
    }

    #[test]
    fn first_root_wins_for_duplicate_names() {
        let first = TempTree::new();
        let second = TempTree::new();
        first.write("one/SKILL.md", &skill("shared", "from the first root"));
        second.write("two/SKILL.md", &skill("shared", "from the second root"));
        second.write("three/SKILL.md", &skill("only-second", "second only"));

        let skills = scan_skills(&[first.root(), second.root()]);
        assert_eq!(skills.len(), 2);
        assert_eq!(skills[0].name, "only-second");
        assert_eq!(skills[1].name, "shared");
        assert_eq!(skills[1].description, "from the first root");
    }

    #[test]
    fn results_are_sorted_by_name_then_path() {
        let tree = TempTree::new();
        tree.write("zeta/SKILL.md", &skill("zeta", "z"));
        tree.write("alpha/SKILL.md", &skill("alpha", "a"));
        tree.write("middle/SKILL.md", &skill("middle", "m"));

        let skills = scan_skills(&[tree.root()]);
        let names: Vec<&str> = skills.iter().map(|skill| skill.name.as_str()).collect();
        assert_eq!(names, ["alpha", "middle", "zeta"]);
    }

    #[test]
    fn skips_hidden_and_node_modules_directories() {
        let tree = TempTree::new();
        tree.write(".git/SKILL.md", &skill("git-skill", "hidden"));
        tree.write(".hidden/SKILL.md", &skill("hidden-skill", "hidden"));
        tree.write(
            "node_modules/pkg/SKILL.md",
            &skill("package-skill", "vendored"),
        );
        tree.write("visible/SKILL.md", &skill("visible", "visible"));

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "visible");
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinked_directories_and_files() {
        use std::os::unix::fs::symlink;

        let tree = TempTree::new();
        let outside = TempTree::new();
        let target = outside.write("real/SKILL.md", &skill("outside", "outside the root"));

        symlink(
            outside.root().join("real"),
            tree.root().join("linked-directory"),
        )
        .expect("symlink directory");
        fs::create_dir_all(tree.root().join("linked-file")).expect("create parent");
        symlink(&target, tree.root().join("linked-file/SKILL.md")).expect("symlink file");

        let skills = scan_skills(&[tree.root()]);
        assert!(skills.is_empty());
    }

    #[test]
    fn file_reads_are_bounded_to_the_maximum_size() {
        let tree = TempTree::new();
        let padding = "x".repeat(MAX_SKILL_FILE_BYTES as usize + 1024);
        tree.write(
            "oversized/SKILL.md",
            &format!("---\nname: oversized\ndescription: {padding}\n---\n"),
        );

        let skills = scan_skills(&[tree.root()]);
        assert_eq!(skills.len(), 1);
        // The closing delimiter is past the read bound, so the frontmatter is
        // incomplete and the directory name is used instead.
        assert_eq!(skills[0].name, "oversized");
        assert_eq!(skills[0].description, "");
    }

    #[test]
    fn empty_root_list_yields_no_skills() {
        let skills = scan_skills::<&Path>(&[]);
        assert!(skills.is_empty());
    }

    #[test]
    fn missing_root_is_ignored() {
        let tree = TempTree::new();
        let missing = tree.root().join("does-not-exist");

        let skills = scan_skills(&[missing]);
        assert!(skills.is_empty());
    }
}
