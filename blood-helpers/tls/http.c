// An easy handle owns its request bytes, header list and received chunks.
// The Blood event loop owns the multi handle, scheduling, and MCP sessions.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): match the static CRT that windows_release.py selects.
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#define CURL_STATICLIB
#endif
#include <curl/curl.h>

typedef struct {
    uint8_t *bytes;
    size_t used, capacity, offset;
    int overflow;
} buffer;

typedef struct {
    CURL *easy;
    struct curl_slist *fields;
    buffer head, body;
    int state, attached;
    CURLM *owner;
} transfer;

#define BODY_LIMIT (64u * 1024u * 1024u)
#define HEADER_LIMIT (128u * 1024u)

static size_t append(buffer *b, const void *input, size_t count, size_t max) {
    if (!count) return 0;
    if (count > max - (b->used - b->offset)) { b->overflow = 1; return 0; }
    if (b->offset && b->used + count > b->capacity) {
        memmove(b->bytes, b->bytes + b->offset, b->used - b->offset);
        b->used -= b->offset;
        b->offset = 0;
    }
    if (b->used + count > b->capacity) {
        size_t size = b->capacity ? b->capacity : 4096;
        while (size < b->used + count) size *= 2;
        uint8_t *p = realloc(b->bytes, size);
        if (!p) return 0;
        b->capacity = size;
        b->bytes = p;
    }
    memcpy(b->bytes + b->used, input, count);
    b->used += count;
    return count;
}

static size_t receive_body(char *ptr, size_t size, size_t count, void *ctx) {
    transfer *req = ctx;
    return append(&req->body, ptr, size * count, BODY_LIMIT);
}

static size_t receive_header(char *ptr, size_t size, size_t count, void *ctx) {
    transfer *req = ctx;
    return append(&req->head, ptr, size * count, HEADER_LIMIT);
}

int64_t pc_http_open(void) {
    if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return 0;
    curl_version_info_data *version = curl_version_info(CURLVERSION_NOW);
    if (!version || !(version->features & CURL_VERSION_SSL) || !version->ssl_version) goto error;
#ifdef _WIN32
    if (version->version_num != LIBCURL_VERSION_NUM || !strstr(version->ssl_version, "Schannel")) goto error;
#elif defined(__linux__)
    if (!strstr(version->ssl_version, "OpenSSL/3.")) goto error;
#elif defined(__APPLE__)
    if (!strstr(version->ssl_version, "SecureTransport") && !strstr(version->ssl_version, "OpenSSL/3.")) goto error;
#endif
    CURLM *multi = curl_multi_init();
    if (multi) return (int64_t)(intptr_t)multi;
error:
    curl_global_cleanup();
    return 0;
}

void pc_http_close(CURLM *multi) {
    curl_multi_cleanup(multi);
    curl_global_cleanup();
}

void pc_http_release(transfer *req) {
    if (!req) return;
    if (req->attached) curl_multi_remove_handle(req->owner, req->easy);
    if (req->easy) curl_easy_cleanup(req->easy);
    curl_slist_free_all(req->fields);
    free(req->head.bytes);
    free(req->body.bytes);
    free(req);
}

static int header(transfer *req, const char *line) {
    struct curl_slist *new_list = curl_slist_append(req->fields, line);
    if (!new_list) return 0;
    req->fields = new_list;
    return 1;
}

// Reject any option error, including an unsupported TLS verification policy.
// The only accepted schemes are HTTP and HTTPS. Never follow a redirect with
// a server's authorization or MCP session headers.
int64_t pc_http_start(CURLM *multi, uint8_t method, const char *url,
                      const uint8_t *headers, size_t hn, const uint8_t *body,
                      size_t n, uint64_t timeout, const char *roots) {
    transfer *req = calloc(1, sizeof(*req));
    if (!req) return 0;
    req->owner = multi;
    req->easy = curl_easy_init();
    if (!req->easy) goto fail;
    for (size_t pos = 0; pos < hn;) {
        const char *field = (const char *)headers + pos;
        const char *end = memchr(field, 0, hn - pos);
        if (!end || end == field || strpbrk(field, "\r\n") || !header(req, field)) goto fail;
        pos += (size_t)(end - field) + 1;
    }
    if (!header(req, "Expect:")) goto fail;
#define SET(option, value) do { if (curl_easy_setopt(req->easy, option, value) != CURLE_OK) goto fail; } while (0)
    SET(CURLOPT_PRIVATE, req);
    SET(CURLOPT_URL, url);
    SET(CURLOPT_PROTOCOLS_STR, "http,https");
    SET(CURLOPT_DISALLOW_USERNAME_IN_URL, 1L);
    SET(CURLOPT_NOSIGNAL, 1L);
    SET(CURLOPT_PROXY, "");
    SET(CURLOPT_FOLLOWLOCATION, 0L);
    SET(CURLOPT_MAXREDIRS, 0L);
    SET(CURLOPT_NETRC, (long)CURL_NETRC_IGNORED);
    // The Rust MCP agent disables pooling, even within a probe. Never
    // reuse an authenticated connection for a subsequent exchange.
    SET(CURLOPT_FORBID_REUSE, 1L);
    SET(CURLOPT_FRESH_CONNECT, 1L);
    // A fresh TCP connection can still resume TLS without receiving the
    // current peer certificate. Require a new handshake on each exchange.
    SET(CURLOPT_SSL_SESSIONID_CACHE, 0L);
    SET(CURLOPT_SSL_VERIFYPEER, 1L);
    SET(CURLOPT_SSL_VERIFYHOST, 2L);
    SET(CURLOPT_SSLVERSION, (long)CURL_SSLVERSION_TLSv1_2);
    if (roots && *roots) SET(CURLOPT_CAINFO, roots);
    SET(CURLOPT_HTTP_VERSION, (long)CURL_HTTP_VERSION_1_1);
    SET(CURLOPT_HTTPHEADER, req->fields);
    long budget = (long)(timeout > INT_MAX ? INT_MAX : timeout);
    // POST as well as GET can outlive curl's default connect timeout.
    // Only a persistent SSE reader has no overall request deadline.
    if (budget || method == 0) SET(CURLOPT_CONNECTTIMEOUT_MS, budget ? budget : 10000L);
    SET(CURLOPT_TIMEOUT_MS, budget);
    SET(CURLOPT_WRITEFUNCTION, receive_body);
    SET(CURLOPT_WRITEDATA, req);
    SET(CURLOPT_HEADERFUNCTION, receive_header);
    SET(CURLOPT_HEADERDATA, req);
    if (method == 1) {
        SET(CURLOPT_POST, 1L);
        SET(CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)n);
        SET(CURLOPT_COPYPOSTFIELDS, body ? (const char *)body : "");
    } else if (method == 2) {
        SET(CURLOPT_CUSTOMREQUEST, "DELETE");
    } else if (method != 0) goto fail;
#undef SET
    if (curl_multi_add_handle(multi, req->easy) != CURLM_OK) goto fail;
    req->attached = 1;
    return (int64_t)(intptr_t)req;
fail:
    pc_http_release(req);
    return 0;
}

int32_t pc_http_step(CURLM *multi, int32_t timeout, int32_t watch_stdin) {
    int running = 0;
    if (timeout > 0) {
        struct curl_waitfd input = { 0, CURL_WAIT_POLLIN, 0 };
#ifdef _WIN32
        watch_stdin = 0;
#endif
        if (curl_multi_poll(multi, &input, watch_stdin ? 1 : 0, timeout, NULL) != CURLM_OK) return -1;
    }
    CURLMcode rc;
    do { rc = curl_multi_perform(multi, &running); } while (rc == CURLM_CALL_MULTI_PERFORM);
    if (rc != CURLM_OK) return -1;
    int remaining;
    CURLMsg *message;
    while ((message = curl_multi_info_read(multi, &remaining)) != NULL) {
        if (message->msg != CURLMSG_DONE) continue;
        transfer *req = NULL;
        if (curl_easy_getinfo(message->easy_handle, CURLINFO_PRIVATE, &req) != CURLE_OK || !req) return -1;
        CURLcode code = message->data.result;
        req->state = (req->body.overflow || req->head.overflow) ? -3 :
                     code == CURLE_OPERATION_TIMEDOUT ? -2 :
                     code == CURLE_OK ? 1 : -(100 + (int)code);
    }
    return running;
}

int32_t pc_http_state(const transfer *req) { return req->state; }

int32_t pc_http_status(const transfer *req) {
    long status = 0;
    if (curl_easy_getinfo(req->easy, CURLINFO_RESPONSE_CODE, &status) != CURLE_OK) return 0;
    return (int32_t)status;
}

uint64_t pc_http_read(transfer *req, uint8_t headers, uint8_t *out, size_t cap) {
    buffer *b = headers ? &req->head : &req->body;
    size_t n = b->used - b->offset;
    if (cap < n) n = cap;
    if (n) {
        memcpy(out, b->bytes + b->offset, n);
        b->offset += n;
        if (b->offset == b->used) b->offset = b->used = 0;
    }
    return n;
}

uint64_t pc_http_available(const transfer *req, uint8_t headers) {
    const buffer *b = headers ? &req->head : &req->body;
    return b->used - b->offset;
}
