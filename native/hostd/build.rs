fn main() -> std::io::Result<()> {
    generate_ssh_scripts()?;
    poracode_winres::embed_bin(Some("poracode-hostd"), "Poracode Backend")?;
    if cfg!(feature = "windows-desktop") {
        poracode_winres::embed_bin(Some("poracode-profile-owner"), "Poracode Profile Lock")?;
        poracode_winres::embed_bin(
            Some("poracode-shell-listener"),
            "Poracode Desktop Connections",
        )?;
    }
    Ok(())
}

fn generate_ssh_scripts() -> std::io::Result<()> {
    use std::{collections::HashMap, env, fs, path::PathBuf};

    let invalid = |message: String| std::io::Error::new(std::io::ErrorKind::InvalidData, message);
    let shared = PathBuf::from(
        env::var_os("CARGO_MANIFEST_DIR")
            .ok_or_else(|| invalid("Missing CARGO_MANIFEST_DIR".into()))?,
    )
    .join("../../src/shared");
    let read = |name: &str| {
        let path = shared.join(name);
        println!("cargo:rerun-if-changed={}", path.display());
        fs::read_to_string(path).map(|s| s.replace("\r\n", "\n"))
    };
    let shell = read("sshRemoteShell.ts")?;
    let scripts = read("sshRemoteScripts.ts")?;
    let protocol = read("remote/protocol/core.ts")?;
    let mut values = HashMap::new();
    for (source, name) in [
        (&shell, "SSH_OWNER_IDENTITY_VERSION"),
        (&shell, "SSH_LAUNCH_PROTOCOL_VERSION"),
        (&protocol, "PORACODE_REMOTE_PROTOCOL_VERSION"),
    ] {
        let prefix = format!("export const {name} = ");
        let value = source
            .split_once(&prefix)
            .ok_or_else(|| invalid(format!("Missing {name}")))?
            .1
            .split_once(';')
            .ok_or_else(|| invalid(format!("Invalid {name}")))?
            .0;
        if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid(format!("Invalid {name}")));
        }
        values.insert(name.to_owned(), value.to_owned());
    }
    let mut generated = String::new();
    for (source, name) in [
        (&shell, "REMOTE_NODE_ENV_SCRIPT"),
        (&shell, "REMOTE_OWNER_SHELL_LIBRARY"),
        (&scripts, "REMOTE_HOSTD_ENV_SCRIPT"),
        (&scripts, "PROBE_REMOTE_RUNTIME_SCRIPT"),
        (&scripts, "PREPARE_REMOTE_UPLOAD_SCRIPT"),
        (&scripts, "RELEASE_REMOTE_RUNTIME_SCRIPT"),
        (&scripts, "INSTALL_REMOTE_RUNTIME_SCRIPT"),
        (&scripts, "LAUNCH_REMOTE_SERVER_SCRIPT"),
        (&scripts, "PAIR_REMOTE_SERVER_SCRIPT"),
    ] {
        let prefix = format!("const {name} = String.raw`");
        let template = source
            .split_once(&prefix)
            .ok_or_else(|| invalid(format!("Missing {name}")))?
            .1
            .split_once("\n`;")
            .ok_or_else(|| invalid(format!("Invalid {name}")))?
            .0;
        let template = format!("{template}\n").replace("${\"$\"}", "\0");
        let mut rest = template.as_str();
        let mut expanded = String::new();
        while let Some((before, after)) = rest.split_once("${") {
            expanded.push_str(before);
            let (key, tail) = after
                .split_once('}')
                .ok_or_else(|| invalid(format!("Invalid interpolation in {name}")))?;
            // Literal shell expansions are emitted by the TypeScript dollar interpolation.
            expanded.push_str(
                values
                    .get(key)
                    .ok_or_else(|| invalid(format!("Unknown SSH interpolation {key} in {name}")))?,
            );
            rest = tail;
        }
        expanded.push_str(rest);
        let expanded = expanded.replace('\0', "$");
        if name.ends_with("_SCRIPT")
            && name != "REMOTE_NODE_ENV_SCRIPT"
            && name != "REMOTE_HOSTD_ENV_SCRIPT"
        {
            generated.push_str(&format!("pub const {name}: &str = {expanded:?};\n"));
        }
        values.insert(name.to_owned(), expanded);
    }
    let out =
        PathBuf::from(env::var_os("OUT_DIR").ok_or_else(|| invalid("Missing OUT_DIR".into()))?);
    fs::write(out.join("ssh_remote_scripts.rs"), generated)
}
