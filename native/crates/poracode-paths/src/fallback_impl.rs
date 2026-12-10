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

fn refused(refusal: Refusal) -> ContainmentError {
    ContainmentError::Refused(refusal)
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
    pub(crate) fn dir_metadata(&self) -> io::Result<std::fs::Metadata> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "unsupported platform",
        ))
    }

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

impl RootHandle {
    pub(crate) fn open_file_write(
        &self,
        _components: &[&str],
    ) -> Result<std::fs::File, ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }

    pub(crate) fn create_file_new(
        &self,
        _components: &[&str],
    ) -> Result<std::fs::File, ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }

    pub(crate) fn create_dir(
        &self,
        _components: &[&str],
        _recursive: bool,
    ) -> Result<(), ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }

    pub(crate) fn remove_file(&self, _components: &[&str]) -> Result<(), ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }

    pub(crate) fn remove_dir(&self, _components: &[&str]) -> Result<(), ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }

    pub(crate) fn remove_dir_all(&self, _components: &[&str]) -> Result<(), ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }

    pub(crate) fn rename(
        &self,
        _from_components: &[&str],
        _to_components: &[&str],
    ) -> Result<(), ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }
}

impl RootHandle {
    pub(crate) fn open_file_follow_contained(
        &self,
        _components: &[&str],
    ) -> Result<std::fs::File, ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }

    pub(crate) fn stat_no_follow(
        &self,
        _components: &[&str],
    ) -> Result<std::fs::Metadata, ContainmentError> {
        Err(refused(Refusal::UnsupportedPlatform))
    }
}

pub(crate) fn validate_platform_component(_text: &str) -> Result<(), ContainmentError> {
    Ok(())
}
