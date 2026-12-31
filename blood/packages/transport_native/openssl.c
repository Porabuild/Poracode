// One exclusively owned descriptor per Blood Stream. No process-global TLS
// options, shared sessions, proxy credentials, application callbacks or 0-RTT.
#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netdb.h>
#include <netinet/tcp.h>
#include <openssl/crypto.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

#if OPENSSL_VERSION_MAJOR != 3
#error "Poracode requires the OpenSSL 3 SDK"
#endif

typedef struct {
    int fd;
    SSL_CTX *context;
    SSL *tls;
    unsigned char leaf[32];
} PcStream;

void pc_stream_close(uint64_t handle) {
    PcStream *s = (PcStream *)(uintptr_t)handle;
    if (!s) return;
    if (s->tls) {
        SSL_set_quiet_shutdown(s->tls, 1);
        SSL_free(s->tls);
    }
    SSL_CTX_free(s->context);
    if (s->fd >= 0) close(s->fd);
    OPENSSL_clear_free(s, sizeof *s);
}

static int64_t monotonic_ms(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int wait_fd(int fd, short events, int64_t deadline) {
    struct pollfd watch = {.fd = fd, .events = events};
    for (;;) {
        int64_t wait = deadline < 0 ? -1 : deadline - monotonic_ms();
        if (deadline >= 0 && wait <= 0) return 0;
        int n = poll(&watch, 1, (int)wait);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return n;
        if (watch.revents & events) return 1;
        return -1;
    }
}

static int dial(const char *host, uint32_t port, int64_t deadline) {
    char service[6];
    struct addrinfo hints = {.ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM, .ai_flags = AI_NUMERICSERV};
    struct addrinfo *all = NULL;
    snprintf(service, sizeof service, "%u", port);
    if (getaddrinfo(host, service, &hints, &all)) return -1;
    int connected = -1;
    for (struct addrinfo *a = all; a && monotonic_ms() < deadline; a = a->ai_next) {
        int fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
        if (fd < 0) continue;
        int one = 1;
        if (fcntl(fd, F_SETFD, FD_CLOEXEC) == -1 ||
            fcntl(fd, F_SETFL, O_NONBLOCK) == -1) {
            close(fd);
            continue;
        }
#ifdef SO_NOSIGPIPE
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof one);
#endif
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
        int result = connect(fd, a->ai_addr, a->ai_addrlen);
        if (result == 0) {
            connected = fd;
            break;
        }
        if (errno == EINPROGRESS && wait_fd(fd, POLLOUT, deadline) == 1) {
            int error = 0;
            socklen_t len = sizeof error;
            if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &len) == 0 && !error) {
                connected = fd;
                break;
            }
        }
        close(fd);
    }
    freeaddrinfo(all);
    return connected;
}

static int tls_retry(PcStream *s, int result, int64_t deadline) {
    int error = SSL_get_error(s->tls, result);
    if (error == SSL_ERROR_WANT_READ) return wait_fd(s->fd, POLLIN, deadline);
    if (error == SSL_ERROR_WANT_WRITE) return wait_fd(s->fd, POLLOUT, deadline);
    if (error == SSL_ERROR_ZERO_RETURN) return -2;
    return -1;
}

// A pairing link can carry the exact leaf of a self-signed host. It is the
// trust anchor in that case. With no pin require system roots AND name checks.
static int handshake(PcStream *s, const char *host, const uint8_t *pin, size_t count, int64_t deadline) {
    s->context = SSL_CTX_new(TLS_client_method());
    if (!s->context || !SSL_CTX_set_min_proto_version(s->context, TLS1_2_VERSION) ||
        !SSL_CTX_set_max_proto_version(s->context, TLS1_3_VERSION)) return 0;
    SSL_CTX_set_options(s->context, SSL_OP_NO_RENEGOTIATION | SSL_OP_NO_COMPRESSION);
    if (!count) {
        if (!SSL_CTX_set_default_verify_paths(s->context)) return 0;
        SSL_CTX_set_verify(s->context, SSL_VERIFY_PEER, NULL);
    }
    s->tls = SSL_new(s->context);
    if (!s->tls || SSL_set_fd(s->tls, s->fd) != 1) return 0;
    uint8_t address[16];
    int ip = inet_pton(AF_INET, host, address) == 1 || inet_pton(AF_INET6, host, address) == 1;
    if (!ip && !SSL_set_tlsext_host_name(s->tls, host)) return 0;
    if (!count) {
        SSL_set_hostflags(s->tls, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
        if (ip ? !X509_VERIFY_PARAM_set1_ip_asc(SSL_get0_param(s->tls), host)
               : !SSL_set1_host(s->tls, host)) return 0;
    }
    for (;;) {
        ERR_clear_error();
        int n = SSL_connect(s->tls);
        if (n == 1) break;
        if (tls_retry(s, n, deadline) != 1) return 0;
    }
    X509 *leaf = SSL_get0_peer_certificate(s->tls);
    unsigned int length = 0;
    if (!leaf || !X509_digest(leaf, EVP_sha256(), s->leaf, &length) || length != 32 ||
        X509_cmp_current_time(X509_get0_notBefore(leaf)) >= 0 ||
        X509_cmp_current_time(X509_get0_notAfter(leaf)) <= 0) return 0;
    if (count) return CRYPTO_memcmp(s->leaf, pin, 32) == 0 ? 1 : -1;
    return SSL_get_verify_result(s->tls) == X509_V_OK;
}

uint64_t pc_stream_connect(const uint8_t *name, size_t len, uint32_t port, uint32_t tls,
                           const uint8_t *pin, size_t count, uint32_t *status, size_t nstatus) {
    if (!nstatus) return 0;
    *status = 1;
    if (!len || len > 253 || memchr(name, 0, len) || !port || port > 65535 ||
        (count && (!tls || count != 32))) return 0;
    char host[254];
    memcpy(host, name, len);
    host[len] = 0;
    PcStream *s = OPENSSL_zalloc(sizeof *s);
    if (!s) return 0;
    const int64_t deadline = monotonic_ms() + 10000;
    s->fd = dial(host, port, deadline);
    if (s->fd < 0) goto fail;
    if (tls) {
        int valid = handshake(s, host, pin, count, deadline);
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

uint32_t pc_stream_version(uint64_t h) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    if (!s->tls) return 0;
    return SSL_version(s->tls) == TLS1_3_VERSION ? 13 : 12;
}

int32_t pc_stream_leaf(uint64_t h, uint8_t *out, size_t n) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    if (!s->tls || n != 32) return 0;
    memcpy(out, s->leaf, 32);
    return 1;
}

int32_t pc_stream_read(uint64_t h, uint8_t *out, size_t n, uint32_t timeout) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    if (!n || n > INT_MAX || timeout > INT_MAX) return -1;
    int64_t deadline = timeout ? monotonic_ms() + timeout : -1;
    for (;;) {
        int r;
        if (s->tls) {
            ERR_clear_error();
            r = SSL_read(s->tls, out, (int)n);
            if (r > 0) return r;
            r = tls_retry(s, r, deadline);
            if (r == -2) return 0;
        } else {
            r = (int)recv(s->fd, out, n, 0);
            if (r >= 0) return r;
            if (errno == EINTR) continue;
            if (errno != EAGAIN && errno != EWOULDBLOCK) return -1;
            r = wait_fd(s->fd, POLLIN, deadline);
        }
        if (r != 1) return r == 0 ? -2 : -1;
    }
}

int32_t pc_stream_write(uint64_t h, const uint8_t *in, size_t n) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    if (n > INT_MAX) return 0;
    int64_t deadline = monotonic_ms() + 15000;
    while (n > 0 && monotonic_ms() < deadline) {
        int r;
        if (s->tls) {
            ERR_clear_error();
            r = SSL_write(s->tls, in, (int)n);
            if (r <= 0) {
                if (tls_retry(s, r, deadline) != 1) return 0;
                continue;
            }
        } else {
#ifdef MSG_NOSIGNAL
            r = (int)send(s->fd, in, n, MSG_NOSIGNAL);
#else
            r = (int)send(s->fd, in, n, 0);
#endif
            if (r < 0 && errno == EINTR) continue;
            if (r < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
                if (wait_fd(s->fd, POLLOUT, deadline) != 1) return 0;
                continue;
            }
            if (r <= 0) return 0;
        }
        n -= (size_t)r;
        in += r;
    }
    return n == 0;
}

int32_t pc_stream_random(uint8_t *out, size_t n) {
    return n && n <= INT_MAX && RAND_bytes(out, (int)n) == 1;
}

// Only the RFC 6455 handshake nonce uses SHA-1.
int32_t pc_stream_ws_digest(const uint8_t *data, size_t n, uint8_t *out, size_t size) {
    unsigned int len = 0;
    return size == 20 && EVP_Digest(data, n, out, &len, EVP_sha1(), NULL) && len == size;
}

int32_t pc_stream_digest(const uint8_t *data, size_t n, uint8_t *out, size_t size) {
    unsigned int len = 0;
    return size == 32 && EVP_Digest(data, n, out, &len, EVP_sha256(), NULL) && len == size;
}

intptr_t pc_stream_descriptor(uint64_t h) { return ((PcStream *)(uintptr_t)h)->fd; }
int pc_stream_pending(uint64_t h) {
    PcStream *s = (PcStream *)(uintptr_t)h;
    return s->tls && SSL_pending(s->tls) > 0;
}
