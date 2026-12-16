//! Socket admission counters scoped to one live listener.
use std::collections::HashMap;

use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Limits {
    pub max_sockets_per_principal: usize,
    pub max_total_sockets: usize,
}

impl Limits {
    pub(super) fn validate(self) -> Result<Self, String> {
        if self.max_sockets_per_principal == 0 || self.max_total_sockets == 0 {
            return Err("Socket limits must be positive integers".into());
        }
        Ok(self)
    }
}

#[derive(Default)]
pub(super) struct Budget {
    limits: Option<Limits>,
    leases: HashMap<Uuid, String>,
    per_principal: HashMap<String, usize>,
}

impl Budget {
    pub(super) fn new(limits: Option<Limits>) -> Self {
        Self {
            limits,
            leases: HashMap::new(),
            per_principal: HashMap::new(),
        }
    }

    pub(super) fn reserve(&mut self, principal: &str, lease: Uuid) -> Result<Value, String> {
        let limits = self
            .limits
            .ok_or("Socket admission limits are not configured")?;
        if principal.is_empty()
            || principal.trim() != principal
            || principal.encode_utf16().count() > 256
            || principal.chars().any(char::is_control)
        {
            return Err("Invalid socket principal".into());
        }
        if self.leases.contains_key(&lease) {
            return Err("Socket lease already reserved".into());
        }
        let principal_count = self.per_principal.get(principal).copied().unwrap_or(0);
        if principal_count >= limits.max_sockets_per_principal {
            return Ok(json!({"accepted":false,"reason":"principal"}));
        }
        if self.leases.len() >= limits.max_total_sockets {
            return Ok(json!({"accepted":false,"reason":"total"}));
        }
        self.leases.insert(lease, principal.to_owned());
        self.per_principal
            .insert(principal.to_owned(), principal_count + 1);
        Ok(json!({"accepted":true}))
    }

    pub(super) fn release(&mut self, lease: Uuid) {
        let Some(principal) = self.leases.remove(&lease) else {
            return;
        };
        if let Some(count) = self.per_principal.get_mut(&principal) {
            *count -= 1;
            if *count == 0 {
                self.per_principal.remove(&principal);
            }
        }
    }

    pub(super) fn verifies(&self, lease: Uuid, principal: &str) -> bool {
        self.leases
            .get(&lease)
            .is_some_and(|owner| owner == principal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lease(value: u128) -> Uuid {
        Uuid::from_u128(value)
    }

    #[test]
    fn enforces_per_principal_and_total_budgets_independently() -> Result<(), String> {
        let mut budget = Budget::new(Some(Limits {
            max_sockets_per_principal: 2,
            max_total_sockets: 3,
        }));
        assert_eq!(
            budget.reserve("principal-a", lease(1))?,
            json!({"accepted":true})
        );
        assert_eq!(
            budget.reserve("principal-a", lease(2))?,
            json!({"accepted":true})
        );
        assert_eq!(
            budget.reserve("principal-a", lease(3))?,
            json!({"accepted":false,"reason":"principal"})
        );
        assert_eq!(
            budget.reserve("principal-b", lease(4))?,
            json!({"accepted":true})
        );
        assert_eq!(
            budget.reserve("principal-c", lease(5))?,
            json!({"accepted":false,"reason":"total"})
        );
        Ok(())
    }

    #[test]
    fn double_release_is_idempotent_and_releases_capacity_for_retry() -> Result<(), String> {
        let mut budget = Budget::new(Some(Limits {
            max_sockets_per_principal: 1,
            max_total_sockets: 1,
        }));
        assert_eq!(
            budget.reserve("principal-a", lease(1))?,
            json!({"accepted":true})
        );
        budget.release(lease(1));
        budget.release(lease(1));
        assert_eq!(
            budget.reserve("principal-a", lease(2))?,
            json!({"accepted":true})
        );
        Ok(())
    }

    #[test]
    fn refuses_missing_limits_invalid_principal_and_duplicate_lease() {
        let mut no_limits = Budget::default();
        assert!(no_limits.reserve("principal", lease(1)).is_err());
        let mut budget = Budget::new(Some(Limits {
            max_sockets_per_principal: 2,
            max_total_sockets: 2,
        }));
        assert!(budget.reserve(" ", lease(1)).is_err());
        assert_eq!(
            budget.reserve("principal", lease(1)),
            Ok(json!({"accepted":true}))
        );
        assert!(budget.reserve("principal", lease(1)).is_err());
    }

    #[test]
    fn release_in_another_listener_budget_cannot_free_this_listener() -> Result<(), String> {
        let limits = Some(Limits {
            max_sockets_per_principal: 1,
            max_total_sockets: 1,
        });
        let mut first = Budget::new(limits);
        let mut second = Budget::new(limits);
        assert_eq!(
            first.reserve("principal", lease(1))?,
            json!({"accepted":true})
        );
        second.release(lease(1));
        assert_eq!(
            first.reserve("principal", lease(2))?,
            json!({"accepted":false,"reason":"principal"})
        );
        Ok(())
    }
}
