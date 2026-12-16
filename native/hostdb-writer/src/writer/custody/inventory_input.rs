//! Validation and normalization of authenticated executor inventory inputs.

use serde_json::{Map, Value, json};

use super::super::OpError;
use super::{MAX_SAFE_INTEGER, OpResult, failed, normalized_uuid};

pub(super) fn validate(input: &Value) -> OpResult<Value> {
    let input_object = input
        .as_object()
        .ok_or_else(|| failed("Inventory does not match the current closed-barrier authority"))?;
    let authority = input
        .get("authority")
        .filter(|value| value.is_object())
        .ok_or_else(|| failed("Inventory does not match the current closed-barrier authority"))?;
    let authority_root = uuid_field(authority, "rootId")?;
    let authority_epoch = epoch_field(authority, "rootEpoch")?;
    let authority_instance = uuid_field(authority, "authorityInstanceId")?;
    let current_executor = input
        .get("currentExecutorInstanceId")
        .and_then(Value::as_str)
        .map(normalized_uuid)
        .transpose()?;

    let root_id = uuid_field(input, "rootId")?;
    let authority_instance_id = uuid_field(input, "authorityInstanceId")?;
    let executor_instance_id = uuid_field(input, "executorInstanceId")?;
    let executor_store_id = uuid_field(input, "executorStoreId")?;
    let root_epoch = epoch_field(input, "rootEpoch")?;
    let highest_accepted_epoch = epoch_field(input, "highestAcceptedEpoch")?;
    let highest_admitted_operation_seq = epoch_field(input, "highestAdmittedOperationSeq")?;
    if root_id != authority_root
        || root_epoch != authority_epoch
        || authority_instance_id != authority_instance
        || current_executor.as_deref() != Some(executor_instance_id.as_str())
        || highest_accepted_epoch > root_epoch
    {
        return Err(failed(
            "Inventory does not match the current closed-barrier authority",
        ));
    }
    let items = input
        .get("items")
        .and_then(Value::as_array)
        .filter(|items| items.len() <= 4096)
        .ok_or_else(|| failed("Invalid executor inventory size"))?;
    let mut normalized_items = Vec::with_capacity(items.len());
    for item in items {
        normalized_items.push(normalize_item(item, highest_admitted_operation_seq)?);
    }

    let mut normalized = input_object.clone();
    normalized.insert("rootId".into(), json!(root_id));
    normalized.insert("authorityInstanceId".into(), json!(authority_instance_id));
    normalized.insert("executorInstanceId".into(), json!(executor_instance_id));
    normalized.insert("executorStoreId".into(), json!(executor_store_id));
    normalized.insert("rootEpoch".into(), json!(root_epoch));
    normalized.insert("highestAcceptedEpoch".into(), json!(highest_accepted_epoch));
    normalized.insert(
        "highestAdmittedOperationSeq".into(),
        json!(highest_admitted_operation_seq),
    );
    normalized.insert("items".into(), Value::Array(normalized_items));
    Ok(Value::Object(normalized))
}

pub(super) fn normalize_item(item: &Value, witness: i64) -> OpResult<Value> {
    let invalid = || failed("Invalid executor inventory item");
    let item = item.as_object().ok_or_else(invalid)?;
    let execution_generation_id = uuid_field_map(item, "executionGenerationId")?;
    let operation_id = uuid_field_map(item, "operationId")?;
    let lease_id = uuid_field_map(item, "leaseId")?;
    let operation_seq = item
        .get("operationSeq")
        .and_then(Value::as_i64)
        .filter(|value| *value > 0 && *value <= witness && *value <= MAX_SAFE_INTEGER)
        .ok_or_else(invalid)?;
    let scope_key = item
        .get("scopeKey")
        .and_then(Value::as_str)
        .filter(|value| {
            !value.is_empty() && value.encode_utf16().count() <= 200 && !value.contains('\0')
        })
        .ok_or_else(invalid)?;
    let state = item
        .get("state")
        .and_then(Value::as_str)
        .filter(|value| {
            matches!(
                *value,
                "starting"
                    | "running"
                    | "orphaned"
                    | "exited"
                    | "retiring"
                    | "retired"
                    | "unresolved"
                    | "not-admitted"
            )
        })
        .ok_or_else(invalid)?;
    let pid = nullable_u32(item.get("pid").ok_or_else(invalid)?, invalid)?;
    let creation_ticks =
        nullable_decimal_string(item.get("creationTicks").ok_or_else(invalid)?, invalid)?;
    let job_name = nullable_text(item.get("jobName").ok_or_else(invalid)?, 512, invalid)?;
    let remaining_lease_ms = match item.get("remainingLeaseMs") {
        None => None,
        Some(Value::Null) => Some(Value::Null),
        Some(value) => {
            let number = value
                .as_i64()
                .filter(|number| (0..=MAX_SAFE_INTEGER).contains(number))
                .ok_or_else(invalid)?;
            Some(json!(number))
        }
    };
    let proof = item.get("proof").ok_or_else(invalid)?;
    let normalized_proof = match proof {
        Value::Null => Value::Null,
        Value::Object(proof) => {
            for key in [
                "executorConfirmed",
                "kernelEmpty",
                "resourcesJoined",
                "launchEffectsFenced",
            ] {
                if !proof.get(key).is_some_and(Value::is_boolean) {
                    return Err(invalid());
                }
            }
            json!({
                "executorConfirmed":proof["executorConfirmed"],
                "kernelEmpty":proof["kernelEmpty"],
                "resourcesJoined":proof["resourcesJoined"],
                "launchEffectsFenced":proof["launchEffectsFenced"]
            })
        }
        _ => return Err(invalid()),
    };
    if state == "orphaned"
        && (pid.is_none()
            || creation_ticks.is_none()
            || remaining_lease_ms.as_ref().is_none_or(Value::is_null))
    {
        return Err(invalid());
    }

    let mut normalized = Map::new();
    normalized.insert(
        "executionGenerationId".into(),
        json!(execution_generation_id),
    );
    normalized.insert("operationId".into(), json!(operation_id));
    normalized.insert("operationSeq".into(), json!(operation_seq));
    normalized.insert("scopeKey".into(), json!(scope_key));
    normalized.insert("leaseId".into(), json!(lease_id));
    normalized.insert("state".into(), json!(state));
    normalized.insert("pid".into(), pid.map_or(Value::Null, |value| json!(value)));
    normalized.insert(
        "creationTicks".into(),
        creation_ticks.map_or(Value::Null, |value| json!(value)),
    );
    normalized.insert(
        "jobName".into(),
        job_name.map_or(Value::Null, |value| json!(value)),
    );
    if let Some(remaining) = remaining_lease_ms {
        normalized.insert("remainingLeaseMs".into(), remaining);
    }
    normalized.insert("proof".into(), normalized_proof);
    Ok(Value::Object(normalized))
}

fn nullable_u32(value: &Value, invalid: impl Fn() -> OpError) -> OpResult<Option<i64>> {
    match value {
        Value::Null => Ok(None),
        _ => value
            .as_i64()
            .filter(|pid| (1..=i64::from(u32::MAX)).contains(pid))
            .map(Some)
            .ok_or_else(invalid),
    }
}

fn nullable_decimal_string(value: &Value, invalid: impl Fn() -> OpError) -> OpResult<Option<&str>> {
    match value {
        Value::Null => Ok(None),
        Value::String(text)
            if (1..=20).contains(&text.len())
                && text
                    .as_bytes()
                    .first()
                    .is_some_and(|byte| *byte != b'0' && byte.is_ascii_digit())
                && text.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            Ok(Some(text))
        }
        _ => Err(invalid()),
    }
}

fn nullable_text(
    value: &Value,
    max_len: usize,
    invalid: impl Fn() -> OpError,
) -> OpResult<Option<&str>> {
    match value {
        Value::Null => Ok(None),
        Value::String(text)
            if !text.is_empty()
                && text.encode_utf16().count() <= max_len
                && !text.contains('\0') =>
        {
            Ok(Some(text))
        }
        _ => Err(invalid()),
    }
}

fn uuid_field(value: &Value, key: &str) -> OpResult<String> {
    normalized_uuid(
        value.get(key).and_then(Value::as_str).ok_or_else(|| {
            failed("Inventory does not match the current closed-barrier authority")
        })?,
    )
}

fn uuid_field_map(value: &Map<String, Value>, key: &str) -> OpResult<String> {
    normalized_uuid(
        value
            .get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| failed("Invalid executor inventory item"))?,
    )
}

fn epoch_field(value: &Value, key: &str) -> OpResult<i64> {
    value
        .get(key)
        .and_then(Value::as_i64)
        .filter(|number| (0..=MAX_SAFE_INTEGER).contains(number))
        .ok_or_else(|| failed("Invalid executor epoch"))
}
