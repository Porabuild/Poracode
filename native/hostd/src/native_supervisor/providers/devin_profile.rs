//! A Devin profile picks an account (the host's own, or an isolated root the
//! profile or another profile owns), a config file and an agent type. A choice
//! this host cannot honor refuses the launch: running it under the default
//! account or locally instead would not be what was asked.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::super::binary_exec::user_home_dir;
use super::account_support;
use super::profile_launch::{ProfileContext, ProfileProvider, ProfileSettings};
use super::skill_support::ProfileHome;

pub(super) const PROFILE: ProfileProvider = ProfileProvider {
    legacy_drivers: &[],
    launch,
};

const CONFIG_FORMAT: u64 = 2;
const ACCOUNT_ROOT_FORMAT: u64 = 1;
const ACCOUNT_ROOT_KIND: &str = "devin-account-root";
const MANIFEST: &str = "poracode-account.json";

fn check_format(config: &Value) -> Result<(), String> {
    if config
        .get("format")
        .is_some_and(|format| !matches!(format.as_u64(), Some(1..=CONFIG_FORMAT)))
    {
        return Err("This Devin profile was saved by a newer version of Poracode.".to_owned());
    }
    Ok(())
}

fn launch(context: &ProfileContext<'_>) -> Result<ProfileSettings, String> {
    let config = context.config;
    check_format(config)?;
    if config["runtimeTarget"] == "cloud" {
        return Err("Cloud Devin profiles are not supported yet.".to_owned());
    }
    if config.get("orgId").is_some_and(|org| !org.is_null()) {
        return Err("Devin profiles that select an organization are not supported yet.".to_owned());
    }
    let owner = account_owner(context.id, config, context.instances)?;
    check_environment(context.env, owner.is_some())?;

    let mut settings = ProfileSettings::default();
    if let Some(owner) = owner {
        if context.distro.is_some() {
            return Err("Isolated Devin accounts are not supported in WSL yet.".to_owned());
        }
        settings.env = account_env(&accounts_base()?, owner)?;
    }
    if let Some(path) = config["configPath"].as_str() {
        let path = if context.distro.is_none() && (path == "~" || path.starts_with("~/")) {
            user_home_dir()
                .ok_or("Cannot resolve the user home folder.")?
                .join(path.strip_prefix("~/").unwrap_or(""))
                .to_string_lossy()
                .into_owned()
        } else {
            path.to_owned()
        };
        let absolute = match context.distro {
            Some(_) => path.starts_with('/'),
            None => Path::new(&path).is_absolute(),
        };
        if !absolute {
            return Err("The Devin profile config path must be absolute.".to_owned());
        }
        settings.args = vec!["--config".to_owned(), path];
    }
    if let Some(agent_type) = config["agentType"].as_str() {
        settings.runtime_args = vec!["--agent-type".to_owned(), agent_type.to_owned()];
        settings.terminal_refusal = Some(format!(
            "This profile declares the root agent type \"{agent_type}\", which the Devin CLI supports only in Chat. Run it in Chat, or remove the agent type to use it in Terminal."
        ));
    }
    Ok(settings)
}

/// The environment `auth login` and `auth logout` act on a profile's account
/// with: the isolated root it names, or else the host's own sign-in.
pub(super) fn sign_in_env(
    profile: &account_support::ProfileContext<'_>,
    settings: &Value,
) -> Result<BTreeMap<String, String>, String> {
    sign_in_env_under(profile, settings, accounts_base)
}

fn sign_in_env_under(
    profile: &account_support::ProfileContext<'_>,
    settings: &Value,
    base: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<BTreeMap<String, String>, String> {
    let instances = &settings["agentInstances"];
    let id = profile.instance.id.as_str();
    // An unreadable profile must not sign the default account in or out.
    let config = instances
        .get(id)
        .map(|instance| &instance["config"])
        .ok_or("The selected devin profile is unavailable.")?;
    check_format(config)?;
    let owner = account_owner(id, config, instances)?;
    check_environment(&profile.instance.env, owner.is_some())?;
    let mut env = profile.instance.env.clone();
    if let Some(owner) = owner {
        if profile.wsl {
            return Err("Isolated Devin accounts are not supported in WSL yet.".to_owned());
        }
        env.extend(account_env(&base()?, owner)?);
    }
    Ok(env)
}

/// The profile whose isolated account this profile signs in with.
fn account_owner<'a>(
    id: &'a str,
    config: &'a Value,
    instances: &Value,
) -> Result<Option<&'a str>, String> {
    let auth = &config["auth"];
    match auth["kind"].as_str() {
        None if auth.is_null() => Ok(None),
        Some("native-default") => Ok(None),
        Some("isolated-owner") => Ok(Some(id)),
        Some("owner-reference") => {
            let owner = auth["ownerId"]
                .as_str()
                .filter(|owner| !owner.is_empty())
                .ok_or("The Devin profile names no account owner.")?;
            let instance = &instances[owner];
            if instance["driver"] != "devin"
                || instance["enabled"] == false
                || instance["config"]["auth"]["kind"] != "isolated-owner"
            {
                return Err(format!(
                    "The Devin account owned by '{owner}' is unavailable."
                ));
            }
            Ok(Some(owner))
        }
        _ => Err("The Devin profile has an unknown account source.".to_owned()),
    }
}

/// Variables that would move the account away from the one the profile names.
fn check_environment(env: &BTreeMap<String, String>, isolated: bool) -> Result<(), String> {
    let mut reserved = vec![
        "WINDSURF_API_KEY",
        "HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
    ];
    if !isolated {
        if cfg!(windows) {
            reserved.extend(["APPDATA", "LOCALAPPDATA"]);
        } else {
            reserved.extend(["XDG_CONFIG_HOME", "XDG_DATA_HOME"]);
        }
    }
    let conflict = env.keys().find(|key| {
        reserved.iter().any(|reserved| {
            if cfg!(windows) {
                key.eq_ignore_ascii_case(reserved)
            } else {
                *key == reserved
            }
        })
    });
    conflict.map_or(Ok(()), |key| {
        Err(format!("A Devin profile environment may not set {key}."))
    })
}

fn accounts_base() -> Result<PathBuf, String> {
    let (variable, fallback) = if cfg!(windows) {
        ("APPDATA", "AppData/Roaming")
    } else {
        ("XDG_DATA_HOME", ".local/share")
    };
    let base = std::env::var_os(variable)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|home| home.join(fallback)))
        .filter(|base| base.is_absolute())
        .ok_or("Cannot resolve where Devin accounts are kept.")?;
    Ok(base.join("Poracode").join("devin-accounts"))
}

/// An isolated account keeps its skills under its own config folder.
pub(super) fn skill_home(profile: &ProfileHome<'_>) -> Option<(&'static str, String)> {
    let auth = &profile.config["auth"];
    let owner = match auth["kind"].as_str()? {
        "isolated-owner" => profile.id,
        "owner-reference" => auth["ownerId"].as_str()?,
        _ => return None,
    };
    let root = account_root(&accounts_base().ok()?, owner);
    let config = if cfg!(windows) {
        root
    } else {
        root.join("config")
    };
    Some(("XDG_CONFIG_HOME", config.to_string_lossy().into_owned()))
}

fn account_root(base: &Path, owner: &str) -> PathBuf {
    let label: String = owner
        .encode_utf16()
        .take(48)
        .map(|unit| match u8::try_from(unit) {
            Ok(byte) if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-') => {
                char::from(byte)
            }
            _ => '_',
        })
        .collect();
    let label = if label.is_empty() { "_" } else { &label };
    base.join(format!("{label}-{}", crate::auth::sha256_hex(owner)))
}

/// The owner's account root, created on first use, as the launch sees it.
fn account_env(base: &Path, owner: &str) -> Result<BTreeMap<String, String>, String> {
    let root = account_root(base, owner);
    let (config, data) = if cfg!(windows) {
        (root.clone(), root.clone())
    } else {
        (root.join("config"), root.join("data"))
    };
    let failed = |error: std::io::Error| format!("Cannot prepare the Devin account: {error}");
    for directory in [&root, &config, &data] {
        refuse_link(directory)?;
        std::fs::create_dir_all(directory).map_err(failed)?;
    }
    claim(&root, owner)?;

    let text = |path: &Path| path.to_string_lossy().into_owned();
    let mut env = BTreeMap::from([("WINDSURF_API_KEY".to_owned(), String::new())]);
    if cfg!(windows) {
        let home = prepare_windows_home(&root)?;
        env.insert("APPDATA".to_owned(), text(&root));
        env.insert("USERPROFILE".to_owned(), text(&home));
    } else {
        env.insert("XDG_CONFIG_HOME".to_owned(), text(&config));
        env.insert("XDG_DATA_HOME".to_owned(), text(&data));
    }
    Ok(env)
}

fn refuse_link(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(format!(
            "The Devin account path {} is a link; refusing to use it.",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Cannot read the Devin account: {error}")),
    }
}

/// Mark the root as this owner's, or check that it already is. A manifest that
/// cannot be read or names someone else is never replaced.
fn claim(root: &Path, owner: &str) -> Result<(), String> {
    let failed = |error: std::io::Error| format!("Cannot prepare the Devin account: {error}");
    let manifest = root.join(MANIFEST);
    refuse_link(&manifest)?;
    if !manifest.exists() {
        let record = json!({
            "format": ACCOUNT_ROOT_FORMAT,
            "kind": ACCOUNT_ROOT_KIND,
            "ownerId": owner,
            "createdAt": crate::native_supervisor::generation::now_iso_utc(),
        });
        let mut staged = tempfile::NamedTempFile::new_in(root).map_err(failed)?;
        staged
            .write_all(record.to_string().as_bytes())
            .map_err(failed)?;
        // Losing the race to another launch leaves its manifest to be checked.
        if let Err(error) = staged.persist_noclobber(&manifest)
            && error.error.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(failed(error.error));
        }
    }
    let record: Value = std::fs::read(&manifest)
        .ok()
        .filter(|bytes| bytes.len() <= 64 * 1024)
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or("The Devin account record cannot be read.")?;
    if record["format"] != ACCOUNT_ROOT_FORMAT
        || record["kind"] != ACCOUNT_ROOT_KIND
        || record["ownerId"] != owner
    {
        return Err("The Devin account folder belongs to something else.".to_owned());
    }
    Ok(())
}

/// Devin on Windows also looks under the user home, so the isolated home links
/// its roaming folders back to the account root.
fn prepare_windows_home(root: &Path) -> Result<PathBuf, String> {
    let failed = |error: std::io::Error| format!("Cannot prepare the Devin account: {error}");
    let home = root.join(".poracode-devin-home");
    let app_data = home.join("AppData");
    let roaming = app_data.join("Roaming");
    for directory in [&home, &app_data, &roaming, &app_data.join("Local")] {
        refuse_link(directory)?;
        std::fs::create_dir_all(directory).map_err(failed)?;
    }
    for name in ["devin", "cognition"] {
        let source = root.join(name);
        if name == "devin" {
            refuse_link(&source)?;
        }
        std::fs::create_dir_all(&source).map_err(failed)?;
        let target = roaming.join(name);
        if std::fs::symlink_metadata(&target).is_err() {
            junction(&source, &target)?;
        }
        if std::fs::canonicalize(&target).map_err(failed)?
            != std::fs::canonicalize(&source).map_err(failed)?
        {
            return Err("The Devin account folder links somewhere else.".to_owned());
        }
    }
    Ok(home)
}

/// A junction needs no privilege, unlike a symbolic link, and only `cmd`
/// creates one without unsafe code.
fn junction(source: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let system = super::super::binary_exec::wsl_system_directory()?;
        let mut command = super::super::binary_exec::hidden_command(system.join("cmd.exe"));
        // Quoted by hand: `cmd` does not follow the usual escaping rules, and it
        // expands `%` even between quotes.
        if [source, target]
            .iter()
            .any(|path| path.to_string_lossy().contains(['%', '"']))
        {
            return Err("The Devin account path cannot be linked.".to_owned());
        }
        command.raw_arg(format!(
            "/d /c mklink /J \"{}\" \"{}\"",
            target.display(),
            source.display()
        ));
        let output = super::super::binary_exec::run_command_with_output_limit(
            command,
            std::time::Duration::from_secs(10),
            4096,
        )
        .map_err(|error| format!("Cannot link the Devin account folder: {error}"))?;
        if !output.status.success() {
            return Err("Cannot link the Devin account folder.".to_owned());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (source, target);
        Err("Junctions exist only on Windows.".to_owned())
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn signs_in(
        settings: &Value,
        id: &str,
        wsl: bool,
        base: &Path,
    ) -> Result<BTreeMap<String, String>, String> {
        let instance =
            crate::native_supervisor::detection::providers::parse_configured_agent_instances(
                settings,
            )
            .into_iter()
            .find(|instance| instance.id == id)
            .expect("instance");
        sign_in_env_under(
            &account_support::ProfileContext {
                data_root: base,
                instance: &instance,
                wsl,
            },
            settings,
            || Ok(base.to_path_buf()),
        )
    }

    #[test]
    fn a_profile_signs_in_to_the_account_it_launches_with() {
        let fixture = tempfile::tempdir().expect("fixture");
        let settings = json!({"agentInstances": {
            "own": {"id":"own", "driver":"devin", "config":{"auth":{"kind":"isolated-owner"}}},
            "shares": {"id":"shares", "driver":"devin",
                "config":{"auth":{"kind":"owner-reference", "ownerId":"own"}}},
            "same": {"id":"same", "driver":"devin", "config":{"auth":{"kind":"native-default"}},
                "environment":{"DEVIN_FIXTURE":{"value":"kept"}}},
        }});
        let own = signs_in(&settings, "own", false, fixture.path()).expect("isolated");
        let variable = if cfg!(windows) {
            "APPDATA"
        } else {
            "XDG_DATA_HOME"
        };
        assert!(Path::new(&own[variable]).starts_with(fixture.path()));
        assert_eq!(own["WINDSURF_API_KEY"], "");
        assert_eq!(
            signs_in(&settings, "shares", false, fixture.path()).expect("reference"),
            own
        );
        assert_eq!(
            signs_in(&settings, "same", false, fixture.path()).expect("default"),
            BTreeMap::from([("DEVIN_FIXTURE".to_owned(), "kept".to_owned())])
        );
        assert!(signs_in(&settings, "own", true, fixture.path()).is_err());
        assert!(signs_in(&settings, "same", true, fixture.path()).is_ok());
    }

    #[test]
    fn an_isolated_account_lives_in_a_root_only_its_owner_can_use() {
        let fixture = tempfile::tempdir().expect("fixture");
        let env = account_env(fixture.path(), "work").expect("new account");
        assert_eq!(env["WINDSURF_API_KEY"], "");
        let variable = if cfg!(windows) {
            "APPDATA"
        } else {
            "XDG_DATA_HOME"
        };
        let data = PathBuf::from(&env[variable]);
        assert!(data.starts_with(fixture.path()));
        assert_eq!(account_env(fixture.path(), "work").expect("again"), env);

        let root = if cfg!(windows) {
            data
        } else {
            data.parent().expect("root").to_path_buf()
        };
        std::fs::write(
            root.join(MANIFEST),
            r#"{"format":1,"kind":"devin-account-root","ownerId":"other"}"#,
        )
        .expect("manifest");
        assert!(account_env(fixture.path(), "work").is_err());
    }
}
