//! Fallback backend for platforms without a containment implementation.
//!
//! The contract's honest-refusal rule: a platform that cannot establish the
//! containment guarantee gets no filesystem access through this crate, never
//! a degraded canonicalize-and-prefix imitation.

use std::io;
use std::path::Path;

use crate::{ContainedEntry, ContainmentError, LinkPolicy, Refusal};

fn unsupported<T>() -> Result<T, ContainmentError> {
    Err(ContainmentError::Refused(Refusal::UnsupportedPlatform))
}

pub(crate) struct RootHandle;

pub(crate) struct DirHandle;

impl RootHandle {
    pub(crate) fn open(_path: &Path) -> io::Result<RootHandle> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "containment is unsupported on this platform",
        ))
    }

    pub(crate) fn open_file(
        &self,
        _components: &[&str],
    ) -> Result<std::fs::File, ContainmentError> {
        unsupported()
    }

    pub(crate) fn open_dir(
        &self,
        _components: &[&str],
        _policy: LinkPolicy,
    ) -> Result<DirHandle, ContainmentError> {
        unsupported()
    }

    pub(crate) fn open_root_dir(&self) -> Result<DirHandle, ContainmentError> {
        unsupported()
    }
}

impl DirHandle {
    pub(crate) fn entries(&self) -> io::Result<Vec<ContainedEntry>> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "containment is unsupported on this platform",
        ))
    }

    pub(crate) fn open_child_dir(
        &self,
        _name: &str,
        _policy: LinkPolicy,
    ) -> Result<DirHandle, ContainmentError> {
        unsupported()
    }

    pub(crate) fn open_child_file(&self, _name: &str) -> Result<std::fs::File, ContainmentError> {
        unsupported()
    }
}

pub(crate) fn validate_platform_component(_text: &str) -> Result<(), ContainmentError> {
    Ok(())
}
