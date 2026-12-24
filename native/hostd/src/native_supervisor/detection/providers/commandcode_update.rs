//! Command Code's self-updater asks `npm prefix -g`, which can name another
//! Node installation than the one the detected launcher links into.

/// The npm command that updates the install at `install_path`, where the path
/// shows the prefix it lives under.
pub(super) fn from_install_path(
    env_kind: &str,
    install_path: &str,
) -> Option<(&'static str, Vec<String>)> {
    if env_kind != "posix" || !install_path.starts_with('/') {
        return None;
    }
    let (prefix, _) = install_path.rsplit_once("/lib/node_modules/command-code/")?;
    let prefix = if prefix.is_empty() { "/" } else { prefix };
    let args = ["install", "-g", "command-code@latest", "--prefix", prefix];
    Some(("npm", args.map(str::to_owned).into()))
}
