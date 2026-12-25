//! Stable handle-based identity checks for uploads and offline SQLite copies.
use std::{
    fs::{File, OpenOptions},
    io,
    mem::size_of,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree},
        Security::Authorization::{
            ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
        },
        Security::{GetTokenInformation, PSECURITY_DESCRIPTOR, TOKEN_QUERY, TOKEN_USER, TokenUser},
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
            GetFileInformationByHandle,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    },
    core::PCWSTR,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileIdentity(u32, u32, u32);

pub(crate) fn at_path(path: &Path) -> io::Result<FileIdentity> {
    let file = OpenOptions::new()
        .read(true)
        .access_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)?;
    from_file(&file)
}

pub(crate) fn from_file(file: &File) -> io::Result<FileIdentity> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the borrowed File keeps the handle live and info is writable for this call.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(io::Error::other)?;
    if info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Expected a regular, independently copied file.",
        ));
    }
    Ok(FileIdentity(
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}

fn current_user_sid_string() -> io::Result<String> {
    let mut token = HANDLE::default();
    // SAFETY: OpenProcessToken writes a new handle on success.
    unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }
        .map_err(io::Error::other)?;
    let token_guard = TokenGuard(token);
    let mut length = 0;
    // The first call obtains the required buffer size and is expected to fail
    // with ERROR_INSUFFICIENT_BUFFER.
    unsafe {
        let _ = GetTokenInformation(token_guard.0, TokenUser, None, 0, &mut length);
    }
    if length < size_of::<TOKEN_USER>() as u32 {
        return Err(io::Error::other(
            "Could not read the current Windows user SID.",
        ));
    }
    let mut buffer = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
    // SAFETY: the allocated buffer is at least `length` bytes and remains live
    // while the TOKEN_USER structure and SID are read below.
    unsafe {
        GetTokenInformation(
            token_guard.0,
            TokenUser,
            Some(buffer.as_mut_ptr().cast()),
            length,
            &mut length,
        )
        .map_err(io::Error::other)?;
    }
    // SAFETY: GetTokenInformation populated the buffer as TOKEN_USER.
    let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
    if user.User.Sid.0.is_null() {
        return Err(io::Error::other("Current Windows token has no user SID."));
    }
    sid_to_string(user.User.Sid)
}

fn owner_only_descriptor(inherit: bool) -> io::Result<PSECURITY_DESCRIPTOR> {
    let flags = if inherit { "OICI" } else { "" };
    let sddl: Vec<u16> = format!("D:P(A;{flags};FA;;;{})", current_user_sid_string()?)
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    // SAFETY: sddl is NUL terminated and descriptor points to writable output.
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .map_err(io::Error::other)?;
    }
    Ok(descriptor)
}

/// Create a directory with a protected, inheritable owner-only DACL.
pub(crate) fn create_owner_only_directory(path: &Path) -> io::Result<()> {
    use windows::Win32::{Security::SECURITY_ATTRIBUTES, Storage::FileSystem::CreateDirectoryW};
    let descriptor = owner_only_descriptor(true)?;
    let _guard = LocalDescriptor(descriptor);
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: false.into(),
    };
    let wide = windows_path_wide(path)?;
    unsafe { CreateDirectoryW(PCWSTR(wide.as_ptr()), Some(&attributes)) }.map_err(io::Error::other)
}

/// Create a new owner-only file without replacing an existing path.
pub(crate) fn create_owner_only_file(path: &Path) -> io::Result<()> {
    use windows::Win32::{
        Foundation::GENERIC_WRITE,
        Security::SECURITY_ATTRIBUTES,
        Storage::FileSystem::{CREATE_NEW, CreateFileW, FILE_ATTRIBUTE_NORMAL},
    };
    let descriptor = owner_only_descriptor(false)?;
    let _guard = LocalDescriptor(descriptor);
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: false.into(),
    };
    let wide = windows_path_wide(path)?;
    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            GENERIC_WRITE.0,
            Default::default(),
            Some(&attributes),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
    }
    .map_err(io::Error::other)?;
    unsafe { CloseHandle(handle) }.map_err(io::Error::other)
}

/// Create an owner-only file that is deleted when its last handle closes.
pub(crate) fn create_owner_only_delete_on_close_file(path: &Path) -> io::Result<File> {
    use std::os::windows::io::FromRawHandle;
    use windows::Win32::{
        Foundation::GENERIC_WRITE,
        Security::SECURITY_ATTRIBUTES,
        Storage::FileSystem::{
            CREATE_NEW, CreateFileW, DELETE, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_DELETE_ON_CLOSE,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        },
    };

    let descriptor = owner_only_descriptor(false)?;
    let _guard = LocalDescriptor(descriptor);
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: false.into(),
    };
    let wide = windows_path_wide(path)?;
    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            GENERIC_WRITE.0 | DELETE.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            Some(&attributes),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_DELETE_ON_CLOSE,
            None,
        )
    }
    .map_err(io::Error::other)?;
    Ok(unsafe { File::from_raw_handle(handle.0.cast()) })
}

/// Create a same-directory temporary file with a protected owner-only DACL
/// applied atomically at creation, before any caller can write private bytes.
pub(crate) fn create_owner_only_temp(parent: &Path) -> io::Result<PrivateTempFile> {
    use std::os::windows::io::FromRawHandle;
    use windows::Win32::{
        Foundation::{GENERIC_READ, GENERIC_WRITE},
        Security::SECURITY_ATTRIBUTES,
        Storage::FileSystem::{
            CREATE_NEW, CreateFileW, DELETE, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_READ,
            FILE_SHARE_WRITE,
        },
    };

    let descriptor = owner_only_descriptor(false)?;
    let _descriptor_guard = LocalDescriptor(descriptor);
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: false.into(),
    };
    for _ in 0..16 {
        let path = parent.join(format!(".poracode-private-{}.tmp", uuid::Uuid::new_v4()));
        let wide = windows_path_wide(&path)?;
        // The DACL is installed as part of CREATE_NEW, before content exists.
        let handle = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                GENERIC_READ.0 | GENERIC_WRITE.0 | DELETE.0,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                Some(&attributes),
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        };
        match handle {
            Ok(handle) => {
                let file = unsafe { File::from_raw_handle(handle.0.cast()) };
                return Ok(PrivateTempFile {
                    file,
                    path,
                    committed: false,
                });
            }
            Err(error)
                if error.code() == windows::Win32::Foundation::ERROR_FILE_EXISTS.to_hresult()
                    || error.code()
                        == windows::Win32::Foundation::ERROR_ALREADY_EXISTS.to_hresult() =>
            {
                continue;
            }
            Err(error) => return Err(io::Error::other(error)),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "Could not allocate a unique private temporary file.",
    ))
}

pub(crate) struct PrivateTempFile {
    file: File,
    path: PathBuf,
    committed: bool,
}

impl PrivateTempFile {
    pub(crate) fn file_mut(&mut self) -> &mut File {
        &mut self.file
    }

    /// Atomically replace the destination with this synced sibling file.
    pub(crate) fn replace(mut self, destination: &Path) -> io::Result<()> {
        crate::private_file::retry_locked(|| replace_private_temp(&self.file, destination))?;
        self.committed = true;
        Ok(())
    }

    /// Keep the protected empty file for a caller that will populate it later.
    pub(crate) fn into_path(mut self) -> PathBuf {
        self.committed = true;
        self.path.clone()
    }
}

impl Drop for PrivateTempFile {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        delete_on_close(&self.file);
    }
}

fn delete_on_close(file: &File) {
    use windows::Win32::Storage::FileSystem::{
        FILE_DISPOSITION_INFO, FileDispositionInfo, SetFileInformationByHandle,
    };
    let disposition = FILE_DISPOSITION_INFO { DeleteFile: 1 };
    // SAFETY: handle was opened with DELETE access and remains live here.
    unsafe {
        let _ = SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileDispositionInfo,
            (&disposition as *const FILE_DISPOSITION_INFO).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        );
    }
}

pub(crate) fn remove_snapshot_file(path: &Path, expected: FileIdentity) -> io::Result<()> {
    use windows::Win32::Storage::FileSystem::{
        DELETE, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES,
    };
    let file = OpenOptions::new()
        .access_mode(DELETE.0 | FILE_READ_ATTRIBUTES.0 | FILE_WRITE_ATTRIBUTES.0)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE).0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)?;
    if from_file(&file)? == expected {
        let mut permissions = file.metadata()?.permissions();
        if permissions.readonly() {
            #[expect(
                clippy::permissions_set_readonly_false,
                reason = "Windows only clears FILE_ATTRIBUTE_READONLY and retains the private ACL"
            )]
            permissions.set_readonly(false);
            file.set_permissions(permissions)?;
        }
        delete_on_close(&file);
    }
    Ok(())
}
/// Rename by the already-open handle so replacing an existing destination
/// never reopens a potentially swapped temporary path.
fn replace_private_temp(file: &File, destination: &Path) -> io::Result<()> {
    use std::mem::offset_of;
    use windows::Win32::Storage::FileSystem::{
        FILE_RENAME_INFO, FILE_RENAME_INFO_0, FileRenameInfo, SetFileInformationByHandle,
    };

    let name_with_nul = windows_path_wide(destination)?;
    let name_without_nul_len = name_with_nul.len().saturating_sub(1);
    let name_bytes = name_without_nul_len
        .checked_mul(size_of::<u16>())
        .and_then(|size| u32::try_from(size).ok())
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "destination path is too long")
        })?;
    let buffer_name_bytes = name_with_nul
        .len()
        .checked_mul(size_of::<u16>())
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "destination path is too long")
        })?;
    let length = offset_of!(FILE_RENAME_INFO, FileName)
        .checked_add(buffer_name_bytes)
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "destination path is too long")
        })?;
    let mut storage = vec![0_u64; length.div_ceil(size_of::<u64>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // SAFETY: storage is aligned and large enough for the fixed header and
    // variable NUL-terminated UTF-16 filename; the file handle remains live for this call.
    unsafe {
        info.write(FILE_RENAME_INFO {
            Anonymous: FILE_RENAME_INFO_0 { ReplaceIfExists: 1 },
            RootDirectory: HANDLE::default(),
            FileNameLength: name_bytes,
            FileName: [0],
        });
        std::ptr::copy_nonoverlapping(
            name_with_nul.as_ptr(),
            info.cast::<u8>()
                .add(offset_of!(FILE_RENAME_INFO, FileName))
                .cast::<u16>(),
            name_with_nul.len(),
        );
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileRenameInfo,
            info.cast(),
            u32::try_from(length).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "destination path is too long")
            })?,
        )
    }
    // Keep the system code, which tells a brief lock from a real refusal.
    .map_err(|error| io::Error::from_raw_os_error(error.code().0 & 0xFFFF))
}

fn windows_path_wide(path: &Path) -> io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;

    let raw: Vec<u16> = path.as_os_str().encode_wide().collect();
    let extended = raw.starts_with(&[b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16]);
    let mut absolute = if extended {
        raw
    } else {
        let full = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()?.join(path)
        };
        full.as_os_str().encode_wide().collect()
    };
    for unit in &mut absolute {
        if *unit == b'/' as u16 {
            *unit = b'\\' as u16;
        }
    }
    if !extended {
        if absolute.starts_with(&[b'\\' as u16, b'\\' as u16]) {
            absolute.splice(
                0..2,
                [
                    b'\\' as u16,
                    b'\\' as u16,
                    b'?' as u16,
                    b'\\' as u16,
                    b'U' as u16,
                    b'N' as u16,
                    b'C' as u16,
                    b'\\' as u16,
                ],
            );
        } else {
            absolute.splice(
                0..0,
                [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16],
            );
        }
    }
    absolute.push(0);
    Ok(absolute)
}

fn sid_to_string(sid: windows::Win32::Security::PSID) -> io::Result<String> {
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::core::PWSTR;

    let mut output = PWSTR::null();
    // SAFETY: output is writable and the SID belongs to the live token buffer.
    unsafe { ConvertSidToStringSidW(sid, &mut output) }.map_err(io::Error::other)?;
    // SAFETY: Windows returns a NUL-terminated system allocation.
    let result = unsafe { output.to_string() }.map_err(io::Error::other);
    // SAFETY: ConvertSidToStringSidW allocates this buffer with LocalAlloc.
    unsafe {
        let _ = LocalFree(Some(HLOCAL(output.0.cast())));
    }
    result
}

struct TokenGuard(HANDLE);

impl Drop for TokenGuard {
    fn drop(&mut self) {
        // SAFETY: this guard uniquely owns the token handle returned by OpenProcessToken.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

struct LocalDescriptor(PSECURITY_DESCRIPTOR);

impl Drop for LocalDescriptor {
    fn drop(&mut self) {
        // SAFETY: this descriptor was allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(self.0.0)));
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
pub(crate) mod tests {
    use super::*;
    use windows::Win32::{
        Foundation::ERROR_SUCCESS,
        Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT},
        Security::{
            ACL_SIZE_INFORMATION, AclSizeInformation, DACL_SECURITY_INFORMATION, GetAclInformation,
            GetSecurityDescriptorControl, SE_DACL_PROTECTED,
        },
        Storage::FileSystem::READ_CONTROL,
    };

    #[test]
    fn replacement_preserves_unicode_path_content_owner_acl_and_atomic_cleanup() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let destination = directory.path().join("配置-🦀.json");
        std::fs::write(&destination, "old-config")?;
        crate::private_file::replace(&destination, "new-secret")?;
        assert_eq!(std::fs::read_to_string(&destination)?, "new-secret");
        assert_eq!(std::fs::read_dir(directory.path())?.count(), 1);

        let file = OpenOptions::new()
            .read(true)
            .access_mode(READ_CONTROL.0)
            .open(&destination)?;
        assert_private_acl(&file)
    }

    #[test]
    fn replacement_waits_for_a_brief_lock_and_reports_a_lasting_one() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let destination = directory.path().join("sessions.json");
        let staged = directory.path().join("staged");
        std::fs::write(&destination, "old")?;
        // Shares reading and writing but not deletion, as a scanner may.
        let lock = || {
            OpenOptions::new()
                .read(true)
                .share_mode(3)
                .open(&destination)
        };
        let briefly = |held: File| {
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(40));
                drop(held);
            })
        };

        let held = briefly(lock()?);
        crate::private_file::replace(&destination, "first")?;
        assert_eq!(std::fs::read_to_string(&destination)?, "first");
        held.join().expect("release");

        std::fs::write(&staged, "second")?;
        let held = briefly(lock()?);
        crate::private_file::rename(&staged, &destination)?;
        assert_eq!(std::fs::read_to_string(&destination)?, "second");
        held.join().expect("release");

        let held = lock()?;
        let error = crate::private_file::replace(&destination, "third").expect_err("still locked");
        assert!(matches!(error.raw_os_error(), Some(5 | 32)), "{error:?}");
        drop(held);
        assert_eq!(std::fs::read_to_string(&destination)?, "second");
        assert_eq!(std::fs::read_dir(directory.path())?.count(), 1);
        Ok(())
    }

    pub(crate) fn assert_private_acl(file: &File) -> io::Result<()> {
        use windows::Win32::Security::{ACCESS_ALLOWED_ACE, GetAce};
        let mut dacl = std::ptr::null_mut();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        // SAFETY: the live file grants READ_CONTROL. The descriptor owns
        // the ACL and its entries throughout inspection.
        let result = unsafe {
            GetSecurityInfo(
                HANDLE(file.as_raw_handle()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(&mut dacl),
                None,
                Some(&mut descriptor),
            )
        };
        if result != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(result.0 as i32));
        }
        let _descriptor = LocalDescriptor(descriptor);
        assert!(!dacl.is_null());
        let mut size = ACL_SIZE_INFORMATION::default();
        unsafe {
            GetAclInformation(
                dacl,
                (&mut size as *mut ACL_SIZE_INFORMATION).cast(),
                size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        }
        .map_err(io::Error::other)?;
        assert_eq!(size.AceCount, 1);
        let mut control = 0;
        let mut revision = 0;
        unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) }
            .map_err(io::Error::other)?;
        assert_ne!(control & SE_DACL_PROTECTED.0, 0);
        let mut ace = std::ptr::null_mut();
        unsafe { GetAce(dacl, 0, &mut ace) }.map_err(io::Error::other)?;
        let ace = unsafe { &*ace.cast::<ACCESS_ALLOWED_ACE>() };
        let ace_sid =
            windows::Win32::Security::PSID(std::ptr::addr_of!(ace.SidStart).cast_mut().cast());
        assert_eq!(sid_to_string(ace_sid)?, current_user_sid_string()?);
        Ok(())
    }

    #[test]
    fn unpublished_private_file_has_owner_acl_and_is_removed_on_drop() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let mut temp = create_owner_only_temp(directory.path())?;
        assert_private_acl(temp.file_mut())?;
        drop(temp);
        assert_eq!(std::fs::read_dir(directory.path())?.count(), 0);
        Ok(())
    }

    #[test]
    fn replacement_handles_every_utf16_length_alignment() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        for width in 1..=12 {
            let destination = directory.path().join(format!("{}.json", "a".repeat(width)));
            crate::private_file::replace(&destination, "first")?;
            crate::private_file::replace(&destination, "second")?;
            assert_eq!(std::fs::read_to_string(&destination)?, "second");
        }
        Ok(())
    }
}
