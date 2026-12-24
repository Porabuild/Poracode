//! A snapshot's `updatedAt` says when its content last changed, not when it was
//! asked for, so an unchanged snapshot keeps its ETag.

use std::sync::Mutex;

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

const MAX_TRACKED_KEYS: usize = 128;

struct Seen {
    key: String,
    hash: [u8; 32],
    updated_at: String,
}

/// Least recently asked first.
static SEEN: Mutex<Vec<Seen>> = Mutex::new(Vec::new());

/// Adds `updatedAt` to `content`. `key` names one snapshot, such as a thread's.
pub(super) fn stamp(key: String, content: &mut Map<String, Value>, now: impl FnOnce() -> String) {
    content.remove("updatedAt");
    let hash: [u8; 32] = Sha256::digest(serde_json::to_vec(content).unwrap_or_default()).into();
    let mut seen = SEEN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let previous = seen
        .iter()
        .position(|entry| entry.key == key)
        .map(|index| seen.remove(index));
    let updated_at = match previous {
        Some(entry) if entry.hash == hash => entry.updated_at,
        _ => now(),
    };
    content.insert("updatedAt".to_owned(), Value::from(updated_at.clone()));
    if seen.len() >= MAX_TRACKED_KEYS {
        seen.remove(0);
    }
    seen.push(Seen {
        key,
        hash,
        updated_at,
    });
}

#[test]
fn updated_at_moves_only_with_the_content() {
    let stamped = |count: u64, now: &str| {
        let mut content = Map::from_iter([("count".to_owned(), Value::from(count))]);
        stamp("test:moves".to_owned(), &mut content, || now.to_owned());
        content["updatedAt"].clone()
    };
    assert_eq!(stamped(1, "first"), "first");
    assert_eq!(stamped(1, "second"), "first");
    assert_eq!(stamped(2, "third"), "third");
}
