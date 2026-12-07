//! Lexical path checks for the current platform.

use std::path::{Component, Path};

/// Check relative path components without accessing the filesystem.
///
/// This does not resolve symbolic links or prove filesystem containment.
pub fn is_normal_relative_path(path: &Path) -> bool {
    let mut components = path.components().peekable();
    components.peek().is_some() && components.all(|part| matches!(part, Component::Normal(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_nonempty_relative_paths_without_parent_components() {
        assert!(is_normal_relative_path(Path::new("folder/file")));
        assert!(!is_normal_relative_path(Path::new("")));
        assert!(!is_normal_relative_path(Path::new("../file")));
        assert!(!is_normal_relative_path(Path::new("folder/../file")));
        assert!(!is_normal_relative_path(Path::new("/file")));
    }
}
