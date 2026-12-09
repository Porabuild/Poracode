//! Windows pipe custody and handshake cryptography.
use super::pty::Owned;
use crate::protocol::v3::{Connect, Provisioning};
use std::collections::HashSet;
use std::mem::size_of;
use windows::Win32::Foundation::{
    ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, LocalFree,
};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows::Win32::Security::Cryptography::{
    BCRYPT_ALG_HANDLE, BCRYPT_ALG_HANDLE_HMAC_FLAG, BCRYPT_HASH_HANDLE, BCRYPT_SHA256_ALGORITHM,
    BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptCloseAlgorithmProvider, BCryptCreateHash,
    BCryptDestroyHash, BCryptFinishHash, BCryptGenRandom, BCryptHashData,
    BCryptOpenAlgorithmProvider,
};
use windows::Win32::Security::{
    EqualSid, GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER, TokenUser,
};
use windows::Win32::Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_NOWAIT,
    PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::{
    GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::core::{PCWSTR, PWSTR};

fn token_user(process: HANDLE) -> Result<Vec<usize>, ()> {
    let mut raw = HANDLE::default();
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut raw).map_err(|_| ())? };
    let token = Owned(raw);
    let mut length = 0;
    unsafe {
        let _ = GetTokenInformation(token.0, TokenUser, None, 0, &mut length);
    }
    if length < size_of::<TOKEN_USER>() as u32 {
        return Err(());
    }
    let mut buffer = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
    unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(buffer.as_mut_ptr().cast()),
            length,
            &mut length,
        )
        .map_err(|_| ())?;
    }
    Ok(buffer)
}

pub(super) struct PipeSecurity {
    descriptor: PSECURITY_DESCRIPTOR,
    user: Vec<usize>,
    session: u32,
}

// The descriptor and token buffer are immutable and remain allocated while moved.
unsafe impl Send for PipeSecurity {}

impl Drop for PipeSecurity {
    fn drop(&mut self) {
        unsafe {
            let _ = LocalFree(Some(HLOCAL(self.descriptor.0)));
        }
    }
}

impl PipeSecurity {
    pub(super) fn new() -> Result<Self, ()> {
        let user = token_user(unsafe { GetCurrentProcess() })?;
        let user_sid = unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        let mut string_sid = PWSTR::null();
        unsafe {
            ConvertSidToStringSidW(user_sid, &mut string_sid).map_err(|_| ())?;
        }
        let sid = unsafe { string_sid.to_string() }.map_err(|_| ());
        unsafe {
            let _ = LocalFree(Some(HLOCAL(string_sid.0.cast())));
        }
        let sid = sid?;
        let sddl: Vec<u16> = format!("O:{sid}D:P(A;;GA;;;{sid})")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl.as_ptr()),
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
            .map_err(|_| ())?;
        }
        let mut session = 0;
        if unsafe { ProcessIdToSessionId(std::process::id(), &mut session) }.is_err() {
            unsafe {
                let _ = LocalFree(Some(HLOCAL(descriptor.0)));
            }
            return Err(());
        }
        Ok(Self {
            descriptor,
            user,
            session,
        })
    }

    pub(super) fn create(&self, endpoint: &str, first: bool) -> Result<Owned, ()> {
        let wide: Vec<u16> = endpoint.encode_utf16().chain(Some(0)).collect();
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.descriptor.0,
            bInheritHandle: false.into(),
        };
        let flags = if first {
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            PIPE_ACCESS_DUPLEX
        };
        let handle = unsafe {
            CreateNamedPipeW(
                PCWSTR(wide.as_ptr()),
                flags,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_REJECT_REMOTE_CLIENTS | PIPE_NOWAIT,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                Some(&attributes),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(());
        }
        Ok(Owned(handle))
    }

    pub(super) fn accept(
        &self,
        pipe: &Owned,
        stopping: &std::sync::atomic::AtomicBool,
    ) -> Result<bool, ()> {
        loop {
            if stopping.load(std::sync::atomic::Ordering::Acquire) {
                return Err(());
            }
            match unsafe { ConnectNamedPipe(pipe.0, None) } {
                Ok(()) => break,
                Err(error) if error.code() == ERROR_PIPE_CONNECTED.to_hresult() => break,
                Err(error) if error.code() == ERROR_PIPE_LISTENING.to_hresult() => {
                    std::thread::sleep(super::POLL)
                }
                Err(_) => return Err(()),
            }
        }
        Ok(self.verify_client(pipe).is_ok())
    }

    fn verify_client(&self, pipe: &Owned) -> Result<(), ()> {
        let mut pid = 0;
        unsafe {
            GetNamedPipeClientProcessId(pipe.0, &mut pid).map_err(|_| ())?;
        }
        if pid == 0 {
            return Err(());
        }
        let mut session = 0;
        unsafe {
            ProcessIdToSessionId(pid, &mut session).map_err(|_| ())?;
        }
        if session != self.session {
            return Err(());
        }
        let process = Owned(unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).map_err(|_| ())?
        });
        let peer = token_user(process.0)?;
        let our_sid = unsafe { (*self.user.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        let peer_sid = unsafe { (*peer.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        unsafe {
            EqualSid(our_sid, peer_sid).map_err(|_| ())?;
        }
        Ok(())
    }
}

pub(super) fn random_nonce() -> Result<[u8; 24], ()> {
    let mut bytes = [0; 24];
    unsafe {
        BCryptGenRandom(None, &mut bytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG)
            .ok()
            .map_err(|_| ())?;
    }
    Ok(bytes)
}

pub(super) fn hmac(key: &[u8; 32], data: &[u8]) -> Result<[u8; 32], ()> {
    let mut algorithm = BCRYPT_ALG_HANDLE::default();
    unsafe {
        BCryptOpenAlgorithmProvider(
            &mut algorithm,
            BCRYPT_SHA256_ALGORITHM,
            PCWSTR::null(),
            BCRYPT_ALG_HANDLE_HMAC_FLAG,
        )
        .ok()
        .map_err(|_| ())?;
    }
    let mut hash = BCRYPT_HASH_HANDLE::default();
    let result = (|| unsafe {
        BCryptCreateHash(algorithm, &mut hash, None, Some(key), 0)
            .ok()
            .map_err(|_| ())?;
        BCryptHashData(hash, data, 0).ok().map_err(|_| ())?;
        let mut proof = [0; 32];
        BCryptFinishHash(hash, &mut proof, 0).ok().map_err(|_| ())?;
        Ok(proof)
    })();
    if !hash.0.is_null() {
        unsafe {
            let _ = BCryptDestroyHash(hash);
        }
    }
    unsafe {
        let _ = BCryptCloseAlgorithmProvider(algorithm, 0);
    }
    result
}

pub(super) fn proof_matches(expected: &[u8; 32], actual: &[u8; 32]) -> bool {
    expected
        .iter()
        .zip(actual)
        .fold(0u8, |different, (a, b)| different | (a ^ b))
        == 0
}

#[derive(Default)]
pub(super) struct Handshakes {
    used_nonces: HashSet<String>,
    highest: Option<(u64, u64)>,
}

impl Handshakes {
    pub(super) fn nonce(&mut self) -> Result<String, ()> {
        let value: String = random_nonce()?
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        if !self.used_nonces.insert(value.clone()) {
            return Err(());
        }
        Ok(value)
    }

    pub(super) fn authenticate(
        &mut self,
        provisioning: &Provisioning,
        connect: &Connect,
        challenge: &[u8],
        accepted_epoch: u64,
        accepted_authority: Option<&str>,
        accepted_incarnation: u64,
    ) -> Result<[u8; 32], &'static str> {
        if connect.root_id != provisioning.root_id
            || connect.executor_instance_id != provisioning.executor_instance_id
        {
            return Err("authentication");
        }
        if !self.used_nonces.insert(connect.client_nonce.clone()) {
            return Err("authentication");
        }
        let mut transcript = connect.transcript(challenge, &provisioning.endpoint);
        let expected =
            hmac(&provisioning.control_key, &transcript).map_err(|_| "authentication")?;
        if !proof_matches(&expected, &connect.client_proof) {
            return Err("authentication");
        }
        if connect.authority.epoch < accepted_epoch
            || (connect.authority.epoch == accepted_epoch
                && accepted_authority != Some(connect.authority.instance.as_str()))
            || self
                .highest
                .is_some_and(|highest| connect.authority.epoch < highest.0)
        {
            return Err("stale-epoch");
        }
        let durable = (accepted_epoch, accepted_incarnation);
        let candidate = (connect.authority.epoch, connect.incarnation);
        if candidate <= durable || self.highest.is_some_and(|highest| candidate <= highest) {
            return Err("stale-incarnation");
        }
        self.highest = Some(candidate);
        transcript.push(1);
        hmac(&provisioning.control_key, &transcript).map_err(|_| "authentication")
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::protocol::Authority;

    fn fixture() -> Provisioning {
        let root_id = "3b241101-e2bb-4255-8caf-4136c566a962".to_owned();
        let executor_instance_id = "3b241101-e2bb-4255-8caf-4136c566a963".to_owned();
        Provisioning {
            endpoint: format!(r"\\.\pipe\poracode-execd-{root_id}-{executor_instance_id}"),
            root_id,
            executor_instance_id,
            control_key: [0x42; 32],
            create: true,
        }
    }

    fn connect(
        provisioning: &Provisioning,
        challenge: &[u8],
        incarnation: u64,
        nonce: &str,
    ) -> Connect {
        let mut request = Connect {
            root_id: provisioning.root_id.clone(),
            executor_instance_id: provisioning.executor_instance_id.clone(),
            authority: Authority {
                epoch: 1,
                instance: provisioning.executor_instance_id.clone(),
            },
            incarnation,
            client_nonce: nonce.repeat(24),
            client_proof: [0; 32],
        };
        request.client_proof = hmac(
            &provisioning.control_key,
            &request.transcript(challenge, &provisioning.endpoint),
        )
        .unwrap();
        request
    }

    #[test]
    fn hmac_matches_an_independent_sha256_vector() {
        let result = hmac(&[0x0b; 32], b"Hi There").unwrap();
        let result: String = result.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(
            result,
            "198a607eb44bfbc69903a0f1cf2bbdc5ba0aa3f3d9ae3c1c7a3b1696a0b68cf7"
        );
    }

    #[test]
    fn proofs_fence_incarnations_and_refuse_nonce_reuse() {
        let provisioning = fixture();
        let challenge = br#"{ "type":"server-challenge" }"#;
        let mut handshakes = Handshakes::default();
        let first = connect(&provisioning, challenge, 2, "01");
        let accepted = handshakes
            .authenticate(&provisioning, &first, challenge, 0, None, 0)
            .unwrap();
        let mut transcript = first.transcript(challenge, &provisioning.endpoint);
        transcript.push(1);
        assert_eq!(
            accepted,
            hmac(&provisioning.control_key, &transcript).unwrap()
        );
        let reused = connect(&provisioning, challenge, 3, "01");
        assert_eq!(
            handshakes.authenticate(&provisioning, &reused, challenge, 0, None, 0),
            Err("authentication")
        );
        let lower = connect(&provisioning, challenge, 1, "02");
        assert_eq!(
            handshakes.authenticate(&provisioning, &lower, challenge, 0, None, 0),
            Err("stale-incarnation")
        );
        let mut wrong = connect(&provisioning, challenge, 3, "03");
        wrong.client_proof[0] ^= 1;
        assert_eq!(
            handshakes.authenticate(&provisioning, &wrong, challenge, 0, None, 0),
            Err("authentication")
        );
        let changed_challenge = connect(&provisioning, challenge, 3, "04");
        assert_eq!(
            handshakes.authenticate(&provisioning, &changed_challenge, b"{}", 0, None, 0),
            Err("authentication")
        );
        let next = connect(&provisioning, challenge, 3, "05");
        assert!(
            handshakes
                .authenticate(&provisioning, &next, challenge, 0, None, 0)
                .is_ok()
        );
    }
}
