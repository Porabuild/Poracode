//! Windows handle-relative containment backend.
//!
//! The walk resolves one component at a time through `NtCreateFile` with
//! `RootDirectory` set to the parent directory handle. Components are always
//! opened with `FILE_OPEN_REPARSE_POINT` so links materialize as themselves
//! and are detected post-open via `FileAttributeTagInformation`; they are
//! never silently followed by the kernel. No handle in a chain shares delete
//! access, so no already-traversed directory can be renamed or deleted from
//! underneath an in-progress resolution. Containment is proven by the walk
//! itself: every object reached descends from the pinned root handle.
//!
//! Under the follow-contained policy a link target is read through
//! `FSCTL_GET_REPARSE_POINT`, normalized to a root-relative component list,
//! and resolution restarts from the root handle. The lexical prefix check on
//! absolute targets only selects what to re-walk; the handle-relative
//! re-walk is the containment proof, so racing renames can shift which
//! in-root object resolution lands on but can never escape the root.

use std::collections::VecDeque;
use std::io;
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::sync::Arc;

use windows::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows::Wdk::Storage::FileSystem::{
    FILE_DIRECTORY_FILE, FILE_FULL_DIR_INFORMATION, FILE_NON_DIRECTORY_FILE, FILE_OPEN,
    FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT, FileAttributeTagInformation,
    FileFullDirectoryInformation, NTCREATEFILE_CREATE_OPTIONS, NtCreateFile, NtQueryDirectoryFile,
    NtQueryInformationFile,
};
use windows::Win32::Foundation::{
    CloseHandle, NTSTATUS, OBJ_CASE_INSENSITIVE, STATUS_ACCESS_DENIED, STATUS_NO_MORE_FILES,
    STATUS_NO_SUCH_FILE, STATUS_OBJECT_NAME_NOT_FOUND, STATUS_OBJECT_PATH_NOT_FOUND,
    STATUS_REPARSE_POINT_ENCOUNTERED, UNICODE_STRING,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ACCESS_RIGHTS, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAGS_AND_ATTRIBUTES,
    FILE_GENERIC_READ, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_READ,
    FILE_SHARE_WRITE, FILE_TRAVERSE, GetFinalPathNameByHandleW, SYNCHRONIZE,
};
use windows::Win32::System::IO::{DeviceIoControl, IO_STATUS_BLOCK};
use windows::Win32::System::Ioctl::FSCTL_GET_REPARSE_POINT;

use crate::{ContainedEntry, ContainmentError, EntryKind, LinkPolicy, Refusal};

const MAX_LINK_DEPTH: u32 = 63;
const REPARSE_BUFFER_SIZE: usize = 16 * 1024;
const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;
const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
const SYMLINK_FLAG_RELATIVE: u32 = 1;
const FILE_ATTRIBUTE_DIRECTORY_BITS: u32 = 16;
const FILE_ATTRIBUTE_REPARSE_POINT_BITS: u32 = 1024;

const DIR_ACCESS: u32 =
    FILE_LIST_DIRECTORY.0 | FILE_TRAVERSE.0 | FILE_READ_ATTRIBUTES.0 | SYNCHRONIZE.0;
const FILE_READ_ACCESS: u32 = FILE_READ_DATA.0 | FILE_READ_ATTRIBUTES.0 | SYNCHRONIZE.0;

/// Owned NT object handle closed on drop.
struct NtHandle(windows::Win32::Foundation::HANDLE);

// Safety: NT object handles are process-wide kernel references safe to
// move across threads; concurrent operations on the same handle are
// synchronized by the kernel. Scan-state isolation is handled structurally
// by reopening directories rather than sharing enumeration positions.
unsafe impl Send for NtHandle {}
unsafe impl Sync for NtHandle {}

impl NtHandle {
    fn raw(&self) -> windows::Win32::Foundation::HANDLE {
        self.0
    }

    /// Consume the wrapper without closing, transferring ownership.
    fn into_raw(self) -> windows::Win32::Foundation::HANDLE {
        let raw = self.0;
        std::mem::forget(self);
        raw
    }
}

impl Drop for NtHandle {
    fn drop(&mut self) {
        // Safety: the handle is owned by this wrapper and closed exactly once.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn unicode_string(buffer: &[u16]) -> UNICODE_STRING {
    let length = u16::try_from(buffer.len() * 2).unwrap_or(u16::MAX - 1);
    UNICODE_STRING {
        Length: length,
        MaximumLength: length,
        Buffer: windows::core::PWSTR(buffer.as_ptr() as *mut u16),
    }
}

fn nt_error(status: NTSTATUS, what: &str) -> io::Error {
    let kind = match status {
        STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND | STATUS_NO_SUCH_FILE => {
            io::ErrorKind::NotFound
        }
        STATUS_ACCESS_DENIED => io::ErrorKind::PermissionDenied,
        _ => io::ErrorKind::Other,
    };
    io::Error::new(kind, format!("{what}: NTSTATUS {:#010x}", status.0))
}

fn refused(refusal: Refusal) -> ContainmentError {
    ContainmentError::Refused(refusal)
}

/// `FILE_ATTRIBUTE_TAG_INFORMATION` вЂ” not exposed by the windows crate.
#[repr(C)]
struct AttributeTagInfo {
    file_attributes: u32,
    reparse_tag: u32,
}

struct OpenedObject {
    handle: NtHandle,
    is_reparse: bool,
    is_directory: bool,
}

/// Open one component relative to `parent`. Never follows reparse points:
/// links open as themselves and are reported through the outcome.
fn open_component(
    parent: windows::Win32::Foundation::HANDLE,
    name_wide: &[u16],
    access: u32,
    directory_options: NTCREATEFILE_CREATE_OPTIONS,
) -> Result<OpenedObject, ContainmentError> {
    let name = unicode_string(name_wide);
    let attributes = OBJECT_ATTRIBUTES {
        Length: std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent,
        ObjectName: &name,
        Attributes: OBJ_CASE_INSENSITIVE,
        SecurityDescriptor: std::ptr::null(),
        SecurityQualityOfService: std::ptr::null(),
    };
    let mut handle = windows::Win32::Foundation::HANDLE::default();
    let mut iosb: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
    let options = FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT | directory_options;
    // Safety: all pointers reference live stack storage that outlives the
    // synchronous call; the object name buffer outlives the call as well.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            FILE_ACCESS_RIGHTS(access),
            &attributes,
            &mut iosb,
            None,
            FILE_FLAGS_AND_ATTRIBUTES(0),
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            FILE_OPEN,
            options,
            None,
            0,
        )
    };
    if status == STATUS_REPARSE_POINT_ENCOUNTERED {
        return Err(refused(Refusal::ReparsePoint));
    }
    if status.0 < 0 {
        return Err(ContainmentError::Io(nt_error(status, "NtCreateFile")));
    }
    let owned = NtHandle(handle);

    let mut tag_info = AttributeTagInfo {
        file_attributes: 0,
        reparse_tag: 0,
    };
    let mut query_iosb: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
    // Safety: the info buffer is live stack storage sized to the struct.
    let query_status = unsafe {
        NtQueryInformationFile(
            owned.raw(),
            &mut query_iosb,
            &mut tag_info as *mut AttributeTagInfo as *mut core::ffi::c_void,
            std::mem::size_of::<AttributeTagInfo>() as u32,
            FileAttributeTagInformation,
        )
    };
    if query_status.0 < 0 {
        return Err(ContainmentError::Io(nt_error(
            query_status,
            "NtQueryInformationFile",
        )));
    }
    let is_reparse = tag_info.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT_BITS != 0;
    let is_directory = tag_info.file_attributes & FILE_ATTRIBUTE_DIRECTORY_BITS != 0;
    Ok(OpenedObject {
        handle: owned,
        is_reparse,
        is_directory,
    })
}

fn parse_wide_slice(units: &[u16]) -> String {
    let end = units
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(units.len());
    String::from_utf16_lossy(&units[..end])
}

fn split_components(text: &str) -> Vec<String> {
    text.split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect()
}

/// Read and parse the reparse target of an opened link handle.
fn read_link_target(
    handle: windows::Win32::Foundation::HANDLE,
    root: &RootInner,
    containing_lexical: &[String],
) -> Result<Vec<String>, ContainmentError> {
    let mut buffer = vec![0u8; REPARSE_BUFFER_SIZE];
    let mut returned: u32 = 0;
    // Safety: the output buffer is live, writable, and sized as passed.
    unsafe {
        DeviceIoControl(
            handle,
            FSCTL_GET_REPARSE_POINT,
            None,
            0,
            Some(buffer.as_mut_ptr() as *mut core::ffi::c_void),
            buffer.len() as u32,
            Some(&mut returned),
            None,
        )
    }
    .map_err(|error| ContainmentError::Io(io::Error::other(error)))?;

    if returned < 8 {
        return Err(refused(Refusal::ReparsePoint));
    }
    let tag = u32::from_le_bytes([buffer[0], buffer[1], buffer[2], buffer[3]]);
    let read_u16 =
        |offset: usize| -> u16 { u16::from_le_bytes([buffer[offset], buffer[offset + 1]]) };
    let read_u32 = |offset: usize| -> u32 {
        u32::from_le_bytes([
            buffer[offset],
            buffer[offset + 1],
            buffer[offset + 2],
            buffer[offset + 3],
        ])
    };

    let (print_name, substitute_name, relative) = match tag {
        IO_REPARSE_TAG_SYMLINK => {
            let sub_offset = read_u16(8) as usize;
            let sub_length = read_u16(10) as usize;
            let print_offset = read_u16(12) as usize;
            let print_length = read_u16(14) as usize;
            let flags = read_u32(16);
            let base = 20usize;
            let wide_at = |offset: usize, byte_len: usize| -> Vec<u16> {
                let start = base + offset;
                let count = byte_len / 2;
                (0..count)
                    .map(|index| read_u16(start + index * 2))
                    .collect()
            };
            (
                parse_wide_slice(&wide_at(print_offset, print_length)),
                parse_wide_slice(&wide_at(sub_offset, sub_length)),
                flags & SYMLINK_FLAG_RELATIVE != 0,
            )
        }
        IO_REPARSE_TAG_MOUNT_POINT => {
            let sub_offset = read_u16(8) as usize;
            let sub_length = read_u16(10) as usize;
            let print_offset = read_u16(12) as usize;
            let print_length = read_u16(14) as usize;
            let base = 16usize;
            let wide_at = |offset: usize, byte_len: usize| -> Vec<u16> {
                let start = base + offset;
                let count = byte_len / 2;
                (0..count)
                    .map(|index| read_u16(start + index * 2))
                    .collect()
            };
            (
                parse_wide_slice(&wide_at(print_offset, print_length)),
                parse_wide_slice(&wide_at(sub_offset, sub_length)),
                false,
            )
        }
        // Unknown reparse kinds are refused rather than followed.
        _ => return Err(refused(Refusal::ReparsePoint)),
    };

    if relative {
        // Relative targets resolve against the containing directory's
        // root-relative position, then re-walk from the root.
        let mut resolved: Vec<String> = containing_lexical.to_vec();
        for component in split_components(&print_name) {
            match component.as_str() {
                "." => {}
                ".." => {
                    if resolved.pop().is_none() {
                        return Err(refused(Refusal::EscapesRoot));
                    }
                }
                other => {
                    crate::validate_component(other)?;
                    resolved.push(other.to_string());
                }
            }
        }
        return Ok(resolved);
    }

    // Absolute targets: prefer the print name; strip the NT-native prefix
    // from the substitute name when the print name is empty.
    let target_text = if print_name.is_empty() {
        substitute_name
            .strip_prefix("\\??\\")
            .unwrap_or(&substitute_name)
            .to_string()
    } else {
        print_name
    };
    let normalized = target_text.replace('/', "\\").to_lowercase();
    for prefix in &root.prefixes {
        if normalized == *prefix {
            return Ok(Vec::new());
        }
        if let Some(suffix) = normalized.strip_prefix(prefix.as_str())
            && let Some(rest) = suffix.strip_prefix('\\')
        {
            let mut components = Vec::new();
            for component in split_components(rest) {
                crate::validate_component(&component)?;
                components.push(component);
            }
            return Ok(components);
        }
    }
    Err(refused(Refusal::EscapesRoot))
}

struct RootInner {
    handle: NtHandle,
    /// Lowercase normalized root path prefixes for the link prefilter:
    /// the canonical handle-derived form and the caller-given absolute form.
    prefixes: Vec<String>,
}

fn normalize_prefix(text: &str) -> String {
    let mut normalized = text.replace('/', "\\").to_lowercase();
    while normalized.ends_with('\\') {
        normalized.pop();
    }
    normalized
}

fn canonical_prefix(handle: windows::Win32::Foundation::HANDLE) -> Option<String> {
    let mut buffer = vec![0u16; 32768];
    // Safety: the buffer is live and sized as passed.
    let length = unsafe {
        GetFinalPathNameByHandleW(
            handle,
            &mut buffer,
            windows::Win32::Storage::FileSystem::VOLUME_NAME_DOS,
        )
    };
    if length == 0 || length as usize >= buffer.len() {
        return None;
    }
    let text = parse_wide_slice(&buffer[..length as usize]);
    let stripped = text.strip_prefix("\\\\?\\").unwrap_or(&text).to_string();
    Some(normalize_prefix(&stripped))
}

/// Open `child` relative to `handle` as a directory вЂ” used for the `.`
/// self-reference that yields a fresh independent scan state.
fn reopen_self(handle: windows::Win32::Foundation::HANDLE) -> Result<NtHandle, ContainmentError> {
    // NT rejects "." as an object name (STATUS_OBJECT_NAME_INVALID); a
    // zero-length name with RootDirectory reopens the object itself.
    let empty: [u16; 0] = [];
    let opened = open_component(handle, &empty, DIR_ACCESS, FILE_DIRECTORY_FILE)?;
    if opened.is_reparse {
        return Err(refused(Refusal::ReparsePoint));
    }
    Ok(opened.handle)
}

pub(crate) struct RootHandle {
    inner: Arc<RootInner>,
}

pub(crate) struct DirHandle {
    handle: NtHandle,
    root: Arc<RootInner>,
    lexical: Vec<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum FinalKind {
    File,
    Dir,
}

/// The resolution engine: walk components handle-by-handle, resolving links
/// per policy by restarting from the root with the normalized target. Returns
/// the final object's handle and its resolution-frame root-relative path.
fn resolve(
    root: &Arc<RootInner>,
    start: &NtHandle,
    start_lexical: &[String],
    components: &[&str],
    policy: LinkPolicy,
    final_kind: FinalKind,
) -> Result<(NtHandle, Vec<String>), ContainmentError> {
    let mut todo: VecDeque<String> = components
        .iter()
        .map(|component| component.to_string())
        .collect();
    let mut depth: u32 = 0;
    let mut chain: Vec<NtHandle> = vec![reopen_self(start.raw())?];
    let mut lexical: Vec<String> = start_lexical.to_vec();

    loop {
        let Some(component) = todo.pop_front() else {
            // Resolution converged on the starting position itself (a link
            // targeting the root or the start directory).
            let handle = chain.pop().ok_or_else(|| refused(Refusal::NotRelative))?;
            return Ok((handle, lexical));
        };
        let is_final = todo.is_empty();
        let want_dir = !is_final || final_kind == FinalKind::Dir;
        let access = if want_dir {
            DIR_ACCESS
        } else {
            FILE_READ_ACCESS
        };
        let options = if want_dir {
            FILE_DIRECTORY_FILE
        } else {
            FILE_NON_DIRECTORY_FILE
        };
        let parent = chain
            .last()
            .ok_or_else(|| refused(Refusal::NotRelative))?
            .raw();
        let name_wide = wide(&component);
        let opened = open_component(parent, &name_wide, access, options)?;

        if opened.is_reparse {
            if policy == LinkPolicy::Reject {
                return Err(refused(Refusal::ReparsePoint));
            }
            depth += 1;
            if depth > MAX_LINK_DEPTH {
                return Err(refused(Refusal::DepthLimit));
            }
            let target = read_link_target(opened.handle.raw(), root, &lexical)?;
            let mut rebuilt: VecDeque<String> = target.into();
            rebuilt.extend(todo);
            todo = rebuilt;
            lexical = Vec::new();
            chain = vec![reopen_self(root.handle.raw())?];
            continue;
        }

        if is_final {
            lexical.push(component);
            return Ok((opened.handle, lexical));
        }
        if !opened.is_directory {
            return Err(refused(Refusal::WrongKind));
        }
        lexical.push(component);
        chain.push(opened.handle);
    }
}

impl RootHandle {
    pub(crate) fn open(path: &Path) -> io::Result<RootHandle> {
        let text = path.to_string_lossy().to_string();
        let mut wide_path: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        // Safety: the path buffer is null-terminated and outlives the call.
        let raw = unsafe {
            CreateFileW(
                windows::core::PCWSTR::from_raw(wide_path.as_mut_ptr()),
                FILE_GENERIC_READ.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                None,
                windows::Win32::Storage::FileSystem::OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                None,
            )
        }
        .map_err(io::Error::other)?;
        if raw.is_invalid() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "root directory open failed",
            ));
        }
        let handle = NtHandle(raw);
        let mut prefixes = Vec::new();
        if let Some(canonical) = canonical_prefix(handle.raw()) {
            prefixes.push(canonical);
        }
        if path.is_absolute() {
            let given = normalize_prefix(&text);
            if !prefixes.contains(&given) {
                prefixes.push(given);
            }
        }
        Ok(RootHandle {
            inner: Arc::new(RootInner { handle, prefixes }),
        })
    }

    pub(crate) fn open_file(&self, components: &[&str]) -> Result<std::fs::File, ContainmentError> {
        let (handle, _) = resolve(
            &self.inner,
            &self.inner.handle,
            &[],
            components,
            LinkPolicy::Reject,
            FinalKind::File,
        )?;
        // Safety: the handle is owned, open, and transferred exactly once.
        Ok(unsafe { std::fs::File::from_raw_handle(handle.into_raw().0) })
    }

    pub(crate) fn open_dir(
        &self,
        components: &[&str],
        policy: LinkPolicy,
    ) -> Result<DirHandle, ContainmentError> {
        let (handle, lexical) = resolve(
            &self.inner,
            &self.inner.handle,
            &[],
            components,
            policy,
            FinalKind::Dir,
        )?;
        Ok(DirHandle {
            handle,
            root: Arc::clone(&self.inner),
            lexical,
        })
    }

    pub(crate) fn open_root_dir(&self) -> Result<DirHandle, ContainmentError> {
        let handle = reopen_self(self.inner.handle.raw())?;
        Ok(DirHandle {
            handle,
            root: Arc::clone(&self.inner),
            lexical: Vec::new(),
        })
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
        let mut results = Vec::new();
        let mut buffer = vec![0u8; 64 * 1024];
        let mut restart = true;
        loop {
            let mut iosb: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
            // Safety: the buffer is live and sized as passed; the handle is
            // a synchronous directory handle.
            let status = unsafe {
                NtQueryDirectoryFile(
                    self.handle.raw(),
                    None,
                    None,
                    None,
                    &mut iosb,
                    buffer.as_mut_ptr() as *mut core::ffi::c_void,
                    buffer.len() as u32,
                    FileFullDirectoryInformation,
                    0,
                    None,
                    u8::from(restart),
                )
            };
            restart = false;
            if status == STATUS_NO_MORE_FILES {
                break;
            }
            if status.0 < 0 {
                if results.is_empty() {
                    return Err(nt_error(status, "NtQueryDirectoryFile"));
                }
                break;
            }
            let mut offset = 0usize;
            loop {
                // Safety: entries inside the returned buffer are walked by
                // their own offsets, which the kernel guarantees in-bounds.
                let entry = unsafe {
                    buffer
                        .as_ptr()
                        .add(offset)
                        .cast::<FILE_FULL_DIR_INFORMATION>()
                        .read_unaligned()
                };
                let name_start = offset + std::mem::offset_of!(FILE_FULL_DIR_INFORMATION, FileName);
                let name_units = entry.FileNameLength as usize / 2;
                let name_wide: Vec<u16> = (0..name_units)
                    .map(|index| {
                        u16::from_le_bytes([
                            buffer[name_start + index * 2],
                            buffer[name_start + index * 2 + 1],
                        ])
                    })
                    .collect();
                let name = parse_wide_slice(&name_wide);
                if name != "." && name != ".." && crate::validate_component(&name).is_ok() {
                    let kind = if entry.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT_BITS != 0 {
                        EntryKind::Symlink
                    } else if entry.FileAttributes & FILE_ATTRIBUTE_DIRECTORY_BITS != 0 {
                        EntryKind::Directory
                    } else {
                        EntryKind::File
                    };
                    results.push(ContainedEntry { name, kind });
                }
                if entry.NextEntryOffset == 0 {
                    break;
                }
                offset += entry.NextEntryOffset as usize;
            }
        }
        Ok(results)
    }

    pub(crate) fn open_child_dir(
        &self,
        name: &str,
        policy: LinkPolicy,
    ) -> Result<DirHandle, ContainmentError> {
        let (handle, lexical) = resolve(
            &self.root,
            &self.handle,
            &self.lexical,
            &[name],
            policy,
            FinalKind::Dir,
        )?;
        Ok(DirHandle {
            handle,
            root: Arc::clone(&self.root),
            lexical,
        })
    }

    pub(crate) fn open_child_file(&self, name: &str) -> Result<std::fs::File, ContainmentError> {
        let (handle, _) = resolve(
            &self.root,
            &self.handle,
            &self.lexical,
            &[name],
            LinkPolicy::Reject,
            FinalKind::File,
        )?;
        // Safety: the handle is owned, open, and transferred exactly once.
        Ok(unsafe { std::fs::File::from_raw_handle(handle.into_raw().0) })
    }
}

impl RootHandle {
    // Mutation operations are not yet implemented for the Windows backend:
    // their first consumer is the workspace mutation slice, and until that
    // slice lands them with its own adversarial verification the operations
    // refuse explicitly rather than degrade to string-based filesystem APIs.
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

pub(crate) fn validate_platform_component(text: &str) -> Result<(), ContainmentError> {
    if text.ends_with(' ') || text.ends_with('.') {
        return Err(refused(Refusal::InvalidComponent));
    }
    // Device stems are refused case-insensitively, including the superscript
    // digit variants Windows 11 recognizes. The stem runs to the first dot.
    let stem_end = text.find('.').unwrap_or(text.len());
    let stem: String = text[..stem_end]
        .chars()
        .map(|character| match character {
            '\u{00B9}' => '1',
            '\u{00B2}' => '2',
            '\u{00B3}' => '3',
            other => other.to_ascii_uppercase(),
        })
        .collect();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem[3..].chars().all(|digit| digit.is_ascii_digit());
    if device {
        return Err(refused(Refusal::InvalidComponent));
    }
    Ok(())
}
