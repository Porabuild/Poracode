//! Distinct identities for a future fenced execution lease.
//!
//! These values do not authenticate a grant or implement a custody fence.

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct HostRootId(pub [u8; 32]);

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct FencingEpoch(pub u64);

impl FencingEpoch {
    pub const fn checked_next(self) -> Option<Self> {
        match self.0.checked_add(1) {
            Some(value) => Some(Self(value)),
            None => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct ExecutionGeneration(pub [u8; 16]);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct ExecutorId(pub [u8; 16]);

/// The authority supplies an unforgeable value when it grants or re-adopts a lease.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct LeaseId(pub [u8; 32]);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct LeaseIdentity {
    pub root: HostRootId,
    pub epoch: FencingEpoch,
    pub execution: ExecutionGeneration,
    pub executor: ExecutorId,
    pub lease: LeaseId,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_fence_and_grant_component_is_part_of_identity() {
        let id = LeaseIdentity {
            root: HostRootId([1; 32]),
            epoch: FencingEpoch(2),
            execution: ExecutionGeneration([3; 16]),
            executor: ExecutorId([4; 16]),
            lease: LeaseId([5; 32]),
        };
        assert_ne!(
            id,
            LeaseIdentity {
                root: HostRootId([0; 32]),
                ..id
            }
        );
        assert_ne!(
            id,
            LeaseIdentity {
                epoch: FencingEpoch(3),
                ..id
            }
        );
        assert_ne!(
            id,
            LeaseIdentity {
                execution: ExecutionGeneration([0; 16]),
                ..id
            }
        );
        assert_ne!(
            id,
            LeaseIdentity {
                executor: ExecutorId([0; 16]),
                ..id
            }
        );
        assert_ne!(
            id,
            LeaseIdentity {
                lease: LeaseId([0; 32]),
                ..id
            }
        );
    }

    #[test]
    fn epochs_advance_without_wrapping() {
        assert_eq!(FencingEpoch(0).checked_next(), Some(FencingEpoch(1)));
        assert_eq!(FencingEpoch(u64::MAX).checked_next(), None);
    }
}
