use super::{execute, execute_in_generation};
use serde_json::{Value, json};
use std::io;

const ID: &str = "5d3f728e-a0f3-4e6c-a9ec-c92457af3240";
const KIND: &str = "supervisor-native-host-request";

fn request(operation: &str, payload: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "kind": KIND,
        "version": 1,
        "id": ID,
        "operation": operation,
        "payload": payload,
    }))
    .unwrap_or_default()
}

fn absolute_root() -> String {
    std::env::temp_dir()
        .join("skills")
        .to_string_lossy()
        .into_owned()
}

fn invalid_data(bytes: &[u8]) -> bool {
    execute(bytes)
        .err()
        .is_some_and(|error| error.kind() == io::ErrorKind::InvalidData)
}

#[test]
fn duplicate_top_level_and_payload_fields_are_invalid() {
    let top_level = format!(
        r#"{{"kind":"{KIND}","kind":"{KIND}","version":1,"id":"{ID}","operation":"wsl.listDistros","payload":{{}}}}"#
    );
    let nested = format!(
        r#"{{"kind":"{KIND}","version":1,"id":"{ID}","operation":"wsl.probeHostAccess","payload":{{"distro":"Ubuntu","distro":"Debian"}}}}"#
    );
    assert!(invalid_data(top_level.as_bytes()));
    assert!(invalid_data(nested.as_bytes()));
}

#[test]
fn malformed_uuid_operation_and_wire_fields_are_invalid() {
    let bad_uuid = format!(
        r#"{{"kind":"{KIND}","version":1,"id":"00000000-0000-0000-0000-000000000000","operation":"wsl.listDistros","payload":{{}}}}"#
    );
    let bad_operation = request("host.auth.revokeSession", json!({}));
    let unknown_field = request("wsl.listDistros", json!({"unexpected":true}));
    let missing_field = request("wsl.probeHostAccess", json!({}));
    let wrong_type = request("wsl.probeHostAccess", json!({"distro":false}));
    assert!(invalid_data(bad_uuid.as_bytes()));
    assert!(invalid_data(&bad_operation));
    assert!(invalid_data(&unknown_field));
    assert!(invalid_data(&missing_field));
    assert!(invalid_data(&wrong_type));
}

#[test]
fn string_and_collection_bounds_are_enforced() {
    let oversized_distro = request("wsl.probeHostAccess", json!({"distro":"x".repeat(257)}));
    let oversized_folder = request(
        "skills.readSkillFile",
        json!({"root":absolute_root(),"folderName":"x".repeat(256)}),
    );
    let oversized_offset = request(
        "skills.scanRootPage",
        json!({"root":absolute_root(),"offset":1_000_001}),
    );
    let too_many_stages = request(
        "workflow.validate",
        json!({"stages":vec![json!({"id":"x","depends_on":[],"write_scope":[]});129],"retryModes":[]}),
    );
    let too_many_dependencies = request(
        "workflow.validate",
        json!({
            "stages":[{"id":"x","depends_on":vec!["d";129],"write_scope":[]}],
            "retryModes":["startup"]
        }),
    );
    assert!(invalid_data(&oversized_distro));
    assert!(invalid_data(&oversized_folder));
    assert!(invalid_data(&oversized_offset));
    assert!(invalid_data(&too_many_stages));
    assert!(invalid_data(&too_many_dependencies));
}

#[test]
fn workflow_tuple_stage_is_invalid_wire_but_invalid_dag_is_an_error_reply() -> io::Result<()> {
    let tuple_stage = request(
        "workflow.validate",
        json!({"stages":[["a",[],[]]],"retryModes":["startup"]}),
    );
    assert!(invalid_data(&tuple_stage));

    let invalid_dag = request(
        "workflow.validate",
        json!({
            "stages":[{"id":"a","depends_on":["missing"],"write_scope":[]}],
            "retryModes":["startup"]
        }),
    );
    let reply = execute(&invalid_dag)?;
    assert_eq!(reply["kind"], "supervisor-native-host-reply");
    assert_eq!(reply["version"], 1);
    assert_eq!(reply["id"], ID);
    assert_eq!(reply["ok"], false);
    assert!(reply["error"].as_str().is_some());
    assert!(reply.get("data").is_none());
    Ok(())
}

#[test]
fn relative_skill_root_is_a_domain_error_reply() -> io::Result<()> {
    let reply = execute(&request(
        "skills.scanRootPage",
        json!({"root":"relative/skills","offset":0}),
    ))?;
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["id"], ID);
    assert!(reply["error"].as_str().is_some());
    assert!(reply.get("data").is_none());
    Ok(())
}

#[test]
fn successful_operation_has_only_the_success_reply_fields() -> io::Result<()> {
    let reply = execute(&request("wsl.listDistros", json!({})))?;
    let object = reply
        .as_object()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "reply is not an object"))?;
    assert_eq!(object.len(), 5);
    for key in ["data", "id", "kind", "ok", "version"] {
        assert!(object.contains_key(key));
    }
    assert_eq!(reply["ok"], true);
    assert!(reply["data"].is_array());
    assert!(reply.get("error").is_none());
    Ok(())
}

#[test]
fn closed_generation_rejects_private_request_before_dispatch() -> io::Result<()> {
    let (owner, receiver) = tokio::sync::watch::channel(());
    drop(owner);
    let reply = execute_in_generation(
        &request("unsupported.after-close", json!({})),
        receiver,
    )?;
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["id"], ID);
    assert_eq!(reply["error"], "supervisor generation is no longer active");
    assert!(reply.get("data").is_none());
    Ok(())
}
