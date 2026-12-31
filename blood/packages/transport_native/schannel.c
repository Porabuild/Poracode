// Win32 sockets with Schannel's stream API. Pin verification happens before
// returning a connected handle. No HTTP or WS buffer is visible to handshake.
#define SECURITY_WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <winternl.h>
#include <security.h>
// The Windows SDK gates SCH_CREDENTIALS and TLS_PARAMETERS behind this switch.
#define SCHANNEL_USE_BLACKLISTS
#include <schannel.h>
#include <wincrypt.h>
#include <bcrypt.h>
#include <stdint.h>
#include <stddef.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CAP 65536
typedef struct {
    SOCKET socket;
    CredHandle credentials;
    CtxtHandle context;
    SecPkgContext_StreamSizes sizes;
    wchar_t host[254];
    unsigned char leaf[32], pin[32];
    int pinned, version;
    size_t unread, decrypted, at;
    unsigned char in[CAP], out[CAP], clear[CAP];
} PcStream;

void pc_stream_close(uint64_t id) {
    PcStream *s = (PcStream *)(uintptr_t)id;
    if (!s) return;
    if (SecIsValidHandle(&s->context)) DeleteSecurityContext(&s->context);
    if (SecIsValidHandle(&s->credentials)) FreeCredentialsHandle(&s->credentials);
    if (s->socket != INVALID_SOCKET) closesocket(s->socket);
    SecureZeroMemory(s, sizeof *s);
    free(s);
    WSACleanup();
}

intptr_t pc_stream_descriptor(uint64_t h) { return (intptr_t)((PcStream *)(uintptr_t)h)->socket; }
int pc_stream_pending(uint64_t h) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    return s->unread != 0 || s->decrypted > s->at;
}

static int32_t digest(LPCWSTR algorithm, const uint8_t *input, size_t n, uint8_t *out, size_t size) {
    if (n > ULONG_MAX || size > ULONG_MAX) return 0;
    BCRYPT_ALG_HANDLE alg = NULL;
    if (BCryptOpenAlgorithmProvider(&alg, algorithm, NULL, 0) < 0) return 0;
    NTSTATUS status = BCryptHash(alg, NULL, 0, (PUCHAR)input, (ULONG)n, out, (ULONG)size);
    BCryptCloseAlgorithmProvider(alg, 0);
    return status >= 0;
}

int32_t pc_stream_ws_digest(const uint8_t *data, size_t n, uint8_t *out, size_t size) {
    return size == 20 && digest(BCRYPT_SHA1_ALGORITHM, data, n, out, size);
}

int32_t pc_stream_digest(const uint8_t *data, size_t n, uint8_t *out, size_t size) {
    return size == 32 && digest(BCRYPT_SHA256_ALGORITHM, data, n, out, size);
}

int32_t pc_stream_random(uint8_t *out, size_t n) {
    return n && n <= ULONG_MAX && BCryptGenRandom(NULL, out, (ULONG)n, BCRYPT_USE_SYSTEM_PREFERRED_RNG) >= 0;
}

static SOCKET dial(const char *host, uint32_t port, ULONGLONG deadline) {
    char service[6];
    struct addrinfo hints = {0}, *all = NULL;
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = AI_NUMERICSERV;
    snprintf(service, sizeof service, "%u", port);
    if (getaddrinfo(host, service, &hints, &all)) return INVALID_SOCKET;
    SOCKET connected = INVALID_SOCKET;
    for (struct addrinfo *a = all; a; a = a->ai_next) {
        ULONGLONG now = GetTickCount64();
        if (now >= deadline) break;
        SOCKET fd = WSASocketW(a->ai_family, a->ai_socktype, a->ai_protocol, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
        if (fd == INVALID_SOCKET) continue;
        u_long mode = 1;
        if (ioctlsocket(fd, FIONBIO, &mode)) { closesocket(fd); continue; }
        int success = connect(fd, a->ai_addr, (int)a->ai_addrlen) == 0;
        if (!success && WSAGetLastError() == WSAEWOULDBLOCK) {
            WSAPOLLFD pollfd = {fd, POLLWRNORM, 0};
            int error = 0, len = sizeof error;
            success = WSAPoll(&pollfd, 1, (int)(deadline - now)) > 0 &&
                      (pollfd.revents & POLLWRNORM) &&
                      !getsockopt(fd, SOL_SOCKET, SO_ERROR, (char *)&error, &len) && !error;
        }
        mode = 0;
        if (success && !ioctlsocket(fd, FIONBIO, &mode)) {
            int one = 1;
            setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, (const char *)&one, sizeof one);
            connected = fd;
            break;
        }
        closesocket(fd);
    }
    freeaddrinfo(all);
    return connected;
}

static int raw_write(PcStream *s, const uint8_t *data, size_t n, ULONGLONG deadline) {
    while (n > 0) {
        ULONGLONG now = GetTickCount64();
        if (now >= deadline) return 0;
        DWORD timeout = (DWORD)(deadline - now);
        if (setsockopt(s->socket, SOL_SOCKET, SO_SNDTIMEO, (const char *)&timeout, sizeof timeout)) return 0;
        int sent = send(s->socket, (const char *)data, (int)n, 0);
        if (sent <= 0) return 0;
        data += sent;
        n -= (size_t)sent;
    }
    return 1;
}

static int raw_read(PcStream *s, uint8_t *out, size_t n, ULONGLONG deadline) {
    ULONGLONG now = GetTickCount64();
    if (deadline && now >= deadline) return -2;
    DWORD timeout = deadline ? (DWORD)(deadline - now) : 0;
    if (setsockopt(s->socket, SOL_SOCKET, SO_RCVTIMEO, (const char *)&timeout, sizeof timeout)) return -1;
    int count = recv(s->socket, (char *)out, (int)n, 0);
    return count < 0 && WSAGetLastError() == WSAETIMEDOUT ? -2 : count;
}

static int more(PcStream *s, ULONGLONG deadline) {
    if (s->unread >= CAP) return -1;
    int count = raw_read(s, s->in + s->unread, CAP - s->unread, deadline);
    if (count > 0) s->unread += count;
    return count;
}

static int keep_extra(PcStream *s, const SecBuffer *buf, int n) {
    size_t extra = 0;
    for (int i = 0; i < n; ++i) {
        if (buf[i].BufferType == SECBUFFER_EXTRA) extra = buf[i].cbBuffer;
    }
    if (extra > s->unread) return 0;
    if (extra) memmove(s->in, s->in + s->unread - extra, extra);
    s->unread = extra;
    return 1;
}

static int validate(PcStream *s) {
    SecPkgContext_ConnectionInfo info;
    if (QueryContextAttributesW(&s->context, SECPKG_ATTR_CONNECTION_INFO, &info) != SEC_E_OK) return 0;
    if (info.dwProtocol == SP_PROT_TLS1_3_CLIENT) s->version = 13;
    else if (info.dwProtocol == SP_PROT_TLS1_2_CLIENT) s->version = 12;
    else return 0;
    PCCERT_CONTEXT leaf = NULL;
    if (QueryContextAttributesW(&s->context, SECPKG_ATTR_REMOTE_CERT_CONTEXT, &leaf) != SEC_E_OK || !leaf) return 0;
    int valid = CertVerifyTimeValidity(NULL, leaf->pCertInfo) == 0 &&
                pc_stream_digest(leaf->pbCertEncoded, leaf->cbCertEncoded, s->leaf, sizeof s->leaf);
    CertFreeCertificateContext(leaf);
    if (!valid) return 0;
    if (s->pinned) {
        unsigned int mismatch = 0;
        for (size_t i = 0; i < 32; ++i) mismatch |= s->pin[i] ^ s->leaf[i];
        if (mismatch) return -1;
    }
    if (QueryContextAttributesW(&s->context, SECPKG_ATTR_STREAM_SIZES, &s->sizes) != SEC_E_OK) return 0;
    return s->sizes.cbMaximumMessage > 0 &&
           (uint64_t)s->sizes.cbHeader + s->sizes.cbMaximumMessage + s->sizes.cbTrailer <= CAP;
}

// Only QR-pinned sessions opt into manual verification. Ordinary TLS sessions
// require Schannel's chain, server identity and expiration checks.
static int negotiate(PcStream *s, int initial, ULONGLONG deadline) {
    DWORD flags = ISC_REQ_ALLOCATE_MEMORY | ISC_REQ_CONFIDENTIALITY | ISC_REQ_REPLAY_DETECT |
                  ISC_REQ_SEQUENCE_DETECT | ISC_REQ_STREAM | ISC_REQ_EXTENDED_ERROR;
    if (s->pinned) flags |= ISC_REQ_MANUAL_CRED_VALIDATION;
    int read_more = 0;
    for (int count = 0; count < 128; ++count) {
        if (read_more && more(s, deadline) <= 0) return 0;
        SecBuffer in[2] = {{(ULONG)s->unread, SECBUFFER_TOKEN, s->in}, {0, SECBUFFER_EMPTY, NULL}};
        SecBuffer out = {0, SECBUFFER_TOKEN, NULL};
        SecBufferDesc input = {SECBUFFER_VERSION, 2, in};
        SecBufferDesc output = {SECBUFFER_VERSION, 1, &out};
        ULONG attrs = 0;
        TimeStamp expiry;
        SECURITY_STATUS status = InitializeSecurityContextW(
            &s->credentials, initial ? NULL : &s->context, s->host, flags, 0,
            SECURITY_NATIVE_DREP, initial ? NULL : &input, 0, &s->context, &output, &attrs, &expiry);
        initial = 0;
        int sent = !out.pvBuffer || !out.cbBuffer || raw_write(s, out.pvBuffer, out.cbBuffer, deadline);
        if (out.pvBuffer) FreeContextBuffer(out.pvBuffer);
        if (!sent) return 0;
        if (status == SEC_E_INCOMPLETE_MESSAGE) { read_more = 1; continue; }
        if (status != SEC_E_OK && status != SEC_I_CONTINUE_NEEDED) return 0;
        if (!keep_extra(s, in, 2)) return 0;
        if (status == SEC_E_OK) return validate(s);
        read_more = s->unread == 0;
    }
    return 0;
}

static int handshake(PcStream *s, ULONGLONG deadline) {
    TLS_PARAMETERS protocols = {0};
    protocols.grbitDisabledProtocols = SP_PROT_SSL2_CLIENT | SP_PROT_SSL3_CLIENT |
                                      SP_PROT_TLS1_0_CLIENT | SP_PROT_TLS1_1_CLIENT;
    SCH_CREDENTIALS policy = {0};
    policy.dwVersion = SCH_CREDENTIALS_VERSION;
    policy.dwFlags = SCH_CRED_NO_DEFAULT_CREDS | SCH_USE_STRONG_CRYPTO |
                     (s->pinned ? SCH_CRED_MANUAL_CRED_VALIDATION : SCH_CRED_AUTO_CRED_VALIDATION);
    policy.cTlsParameters = 1;
    policy.pTlsParameters = &protocols;
    TimeStamp expiry;
    if (AcquireCredentialsHandleW(NULL, UNISP_NAME_W, SECPKG_CRED_OUTBOUND, NULL, &policy,
                                  NULL, NULL, &s->credentials, &expiry) != SEC_E_OK) return 0;
    return negotiate(s, 1, deadline);
}

uint64_t pc_stream_connect(const uint8_t *name, size_t len, uint32_t port, uint32_t tls,
                           const uint8_t *pin, size_t count, uint32_t *status, size_t nstatus) {
    if (!nstatus) return 0;
    *status = 1;
    if (!len || len > 253 || memchr(name, 0, len) || !port || port > 65535 ||
        (count && (!tls || count != 32))) return 0;
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa)) return 0;
    PcStream *s = calloc(1, sizeof *s);
    if (!s) { WSACleanup(); return 0; }
    SecInvalidateHandle(&s->credentials);
    SecInvalidateHandle(&s->context);
    char host[254];
    memcpy(host, name, len);
    host[len] = 0;
    ULONGLONG deadline = GetTickCount64() + 10000;
    s->socket = dial(host, port, deadline);
    if (s->socket == INVALID_SOCKET) goto fail;
    if (tls) {
        if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, host, -1, s->host, 254)) goto fail;
        if (count) { s->pinned = 1; memcpy(s->pin, pin, 32); }
        int valid = handshake(s, deadline);
        if (valid != 1) {
            *status = valid < 0 ? 3 : 2;
            goto fail;
        }
    }
    *status = 0;
    return (uint64_t)(uintptr_t)s;
fail:
    pc_stream_close((uint64_t)(uintptr_t)s);
    return 0;
}

uint32_t pc_stream_version(uint64_t h) { return ((PcStream *)(uintptr_t)h)->version; }

int32_t pc_stream_leaf(uint64_t h, uint8_t *out, size_t n) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    if (!s->version || n != 32) return 0;
    memcpy(out, s->leaf, n);
    return 1;
}

int32_t pc_stream_read(uint64_t h, uint8_t *out, size_t n, uint32_t timeout) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    if (!n || n > INT_MAX || timeout > INT_MAX) return -1;
    ULONGLONG deadline = timeout ? GetTickCount64() + timeout : 0;
    if (!s->version) return raw_read(s, out, n, deadline);
    while (s->at == s->decrypted) {
        if (!s->unread) {
            int result = more(s, deadline);
            if (result <= 0) return result == 0 ? -1 : result;
        }
        SecBuffer buffers[4] = {{(ULONG)s->unread, SECBUFFER_DATA, s->in}};
        SecBufferDesc message = {SECBUFFER_VERSION, 4, buffers};
        SECURITY_STATUS status = DecryptMessage(&s->context, &message, 0, NULL);
        if (status == SEC_I_CONTEXT_EXPIRED) return 0;
        if (status == SEC_E_INCOMPLETE_MESSAGE) {
            int result = more(s, deadline);
            if (result <= 0) return result == 0 ? -1 : result;
            continue;
        }
        if (status != SEC_E_OK && status != SEC_I_RENEGOTIATE) return -1;
        s->at = s->decrypted = 0;
        for (int i = 0; i < 4; ++i) {
            if (buffers[i].BufferType != SECBUFFER_DATA) continue;
            if (buffers[i].cbBuffer > CAP - s->decrypted) return -1;
            memcpy(s->clear + s->decrypted, buffers[i].pvBuffer, buffers[i].cbBuffer);
            s->decrypted += buffers[i].cbBuffer;
        }
        if (!keep_extra(s, buffers, 4)) return -1;
        if (status == SEC_I_RENEGOTIATE) {
            if (s->version != 13 || negotiate(s, 0, deadline ? deadline : GetTickCount64() + 10000) != 1) return -1;
        }
    }
    size_t count = s->decrypted - s->at;
    if (count > n) count = n;
    memcpy(out, s->clear + s->at, count);
    SecureZeroMemory(s->clear + s->at, count);
    s->at += count;
    return (int32_t)count;
}

int32_t pc_stream_write(uint64_t h, const uint8_t *data, size_t n) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    if (n > INT_MAX) return 0;
    ULONGLONG deadline = GetTickCount64() + 15000;
    if (!s->version) return raw_write(s, data, n, deadline);
    while (n) {
        ULONG count = n > s->sizes.cbMaximumMessage ? s->sizes.cbMaximumMessage : (ULONG)n;
        ULONG header = s->sizes.cbHeader;
        memcpy(s->out + header, data, count);
        SecBuffer buffers[4] = {{header, SECBUFFER_STREAM_HEADER, s->out},
                                {count, SECBUFFER_DATA, s->out + header},
                                {s->sizes.cbTrailer, SECBUFFER_STREAM_TRAILER, s->out + header + count},
                                {0, SECBUFFER_EMPTY, NULL}};
        SecBufferDesc message = {SECBUFFER_VERSION, 4, buffers};
        if (EncryptMessage(&s->context, 0, &message, 0) != SEC_E_OK) return 0;
        size_t bytes = buffers[0].cbBuffer + buffers[1].cbBuffer + buffers[2].cbBuffer;
        if (!raw_write(s, s->out, bytes, deadline)) return 0;
        data += count;
        n -= count;
    }
    return 1;
}
