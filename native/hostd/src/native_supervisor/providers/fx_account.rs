//! fx accounts: the `fx` CLI lists its signed-in backends and signs them out.

use std::collections::BTreeMap;
use std::time::Duration;

use serde_json::Value;

use crate::native_supervisor::agent_cli::AgentTarget;
use crate::native_supervisor::detection::providers::cli_providers::{
    FX_BACKENDS, parse_fx_connected_providers,
};

type Run<'a> = dyn Fn(&[&str], &BTreeMap<String, String>, Duration) -> Result<String, String> + 'a;

pub(super) fn manage_credentials(
    target: &AgentTarget,
    remove: Option<&str>,
) -> Result<Vec<Value>, String> {
    manage(
        &|args, env, timeout| target.run("fx", args, env, timeout),
        remove,
    )
}

fn manage(run: &Run<'_>, remove: Option<&str>) -> Result<Vec<Value>, String> {
    let mut env = BTreeMap::from([("FX_AUTO_UPGRADE".to_owned(), "0".to_owned())]);
    if let Some(id) = remove {
        if !FX_BACKENDS.iter().any(|&(_, slug, _)| slug == id) {
            return Err(format!("Unknown fx sign-in backend: {id}"));
        }
        run(&["logout", id], &env, Duration::from_secs(30))?;
    }
    // fx lists `connected_providers` only while a non-Gateway backend is
    // selected. The placeholder model keeps it from requiring a saved one.
    env.insert("FX_PROVIDER".to_owned(), "codex".to_owned());
    env.insert("FX_MODEL".to_owned(), "poracode-status-probe".to_owned());
    let status = run(&["status", "--json"], &env, Duration::from_secs(15))?;
    parse_fx_connected_providers(&status)
        .ok_or_else(|| "fx did not report its signed-in backends.".to_owned())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

    use std::cell::RefCell;

    use serde_json::json;

    use super::*;

    const STATUS: &str = r#"{"kind":"status","connected_providers":["codex","grok","other"]}"#;

    #[test]
    fn lists_the_backends_fx_reports() {
        let providers = manage(
            &|args, env, _| {
                assert_eq!(args, ["status", "--json"]);
                assert_eq!(env["FX_PROVIDER"], "codex");
                Ok(STATUS.to_owned())
            },
            None,
        )
        .unwrap();
        assert_eq!(
            providers,
            [
                json!({ "id": "codex", "label": "Codex" }),
                json!({ "id": "grok", "label": "Grok" }),
            ]
        );
    }

    #[test]
    fn signs_out_through_fx_and_reports_its_failure() {
        let calls = RefCell::new(Vec::new());
        let error = manage(
            &|args, _, _| {
                calls.borrow_mut().push(args.join(" "));
                Err("not signed in".to_owned())
            },
            Some("grok"),
        )
        .unwrap_err();
        assert_eq!(error, "not signed in");
        assert_eq!(*calls.borrow(), ["logout grok"]);

        let error = manage(&|_, _, _| panic!("fx must not run"), Some("--all")).unwrap_err();
        assert_eq!(error, "Unknown fx sign-in backend: --all");
    }

    #[test]
    fn an_unreadable_status_is_an_error_not_an_empty_list() {
        assert!(manage(&|_, _, _| Ok("fx 1.0".to_owned()), None).is_err());
    }
}
