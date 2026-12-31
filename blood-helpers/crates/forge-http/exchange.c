// Forge uses methods, a credentialed CONNECT proxy, arbitrary binary bodies
// and duplicate response fields that the MCP transfer interface does not have.
// The caller holds transport.Native.open() until after this call. That code
// initializes curl and checks the linked TLS backend before a request can run.
#ifdef _WIN32
// UPSTREAM(blood/static-msvc-crt): use the same static runtime as the TLS adapter.
#undef _DLL
#define CURL_STATICLIB
#endif
#include <curl/curl.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    uint8_t *bytes;
    size_t size, capacity, limit;
} chunk;
typedef struct {
    chunk headers, body;
    long status;
    int ended;
} reply;

// A system curl built with both codecs decodes into the bounded write
// callback. Static builds without libz use the bounded Blood gzip decoder.
int32_t pc_forge_native_decoding(void) {
    const curl_version_info_data *version = curl_version_info(CURLVERSION_NOW);
    const int both = CURL_VERSION_BROTLI | CURL_VERSION_LIBZ;
    return version && (version->features & both) == both;
}

#ifdef __APPLE__
int pc_forge_apple_brotli(uint8_t **bytes, size_t *length, size_t maximum);
#endif

int32_t pc_forge_brotli(reply *result) {
    if (!result) return 0;
    if (pc_forge_native_decoding()) return 1;
#ifdef __APPLE__
    return pc_forge_apple_brotli(&result->body.bytes, &result->body.size, result->body.limit);
#else
    return 0;
#endif
}

static size_t append(chunk *out, const char *data, size_t count) {
    if (count > out->limit - out->size) return 0;
    size_t need = out->size + count;
    if (need > out->capacity) {
        size_t cap = out->capacity ? out->capacity : 4096;
        while (cap < need) cap *= 2;
        if (cap > out->limit) cap = out->limit;
        void *next = realloc(out->bytes, cap);
        if (!next) return 0;
        out->bytes = next;
        out->capacity = cap;
    }
    if (count) memcpy(out->bytes + out->size, data, count);
    out->size = need;
    return count;
}

static size_t receive_body(char *data, size_t width, size_t count, void *owner) {
    reply *result = owner;
    return append(&result->body, data, width * count);
}

static size_t receive_header(char *data, size_t width, size_t count, void *owner) {
    reply *result = owner;
    size_t n = width * count;
    // Keep only the final response fields, excluding CONNECT, 1xx and trailers.
    if (n >= 5 && !memcmp(data, "HTTP/", 5)) {
        result->headers.size = 0;
        result->ended = 0;
    }
    if (n && (*data == '\n' || *data == '\r')) result->ended = 1;
    return result->ended ? n : append(&result->headers, data, n);
}

static int add(struct curl_slist **list, const char *s) {
    struct curl_slist *next = curl_slist_append(*list, s);
    if (!next) return 0;
    *list = next;
    return 1;
}

void pc_forge_release(reply *result) {
    if (!result) return;
    free(result->headers.bytes);
    free(result->body.bytes);
    free(result);
}

int64_t pc_forge_fetch(const char *url, const char *method, const char *proxy,
                       const uint8_t *headers, size_t len, const uint8_t *body,
                       size_t size, uint8_t has_body, const uint8_t *pem,
                       size_t pem_len, uint64_t timeout_ms, uint64_t max_body) {
    if (!url || !method || !proxy || !timeout_ms || timeout_ms > 30000 ||
        max_body > 50u * 1024u * 1024u || size > 8u * 1024u * 1024u) return 0;
    CURL *easy = curl_easy_init();
    if (!easy) return 0;
    struct curl_slist *fields = NULL;
    reply *result = calloc(1, sizeof(*result));
    if (!result) goto fail;
    result->body.limit = (size_t)max_body;
    // Includes punctuation and the status line. Blood also bounds the sum
    // of field name and value bytes to the contract's tighter 64 KiB.
    result->headers.limit = 128u * 1024u;
    for (size_t at = 0; at < len;) {
        const char *s = (const char *)headers + at;
        const char *end = memchr(s, 0, len - at);
        if (!end || end == s || strpbrk(s, "\r\n") || !add(&fields, s)) goto fail;
        at += (size_t)(end - s) + 1;
    }
#define SET(key, value) do { if (curl_easy_setopt(easy, key, value) != CURLE_OK) goto fail; } while (0)
    SET(CURLOPT_URL, url);
    SET(CURLOPT_PROTOCOLS_STR, "https");
    SET(CURLOPT_DISALLOW_USERNAME_IN_URL, 1L);
    SET(CURLOPT_NETRC, (long)CURL_NETRC_IGNORED);
    SET(CURLOPT_NOSIGNAL, 1L);
    SET(CURLOPT_FOLLOWLOCATION, 0L);
    SET(CURLOPT_MAXREDIRS, 0L);
    SET(CURLOPT_FORBID_REUSE, 1L);
    SET(CURLOPT_FRESH_CONNECT, 1L);
    SET(CURLOPT_SSL_SESSIONID_CACHE, 0L);
    SET(CURLOPT_SSL_VERIFYPEER, 1L);
    SET(CURLOPT_SSL_VERIFYHOST, 2L);
    SET(CURLOPT_SSLVERSION, (long)CURL_SSLVERSION_TLSv1_2);
    // Always override ambient proxy variables. The proxy must see only its
    // own credentials, never the API Authorization or Private-Token fields.
    SET(CURLOPT_PROXY, proxy);
    SET(CURLOPT_NOPROXY, "");
    SET(CURLOPT_HEADEROPT, (long)CURLHEADER_SEPARATE);
    SET(CURLOPT_SUPPRESS_CONNECT_HEADERS, 1L);
    int secure_proxy = !strncmp(proxy, "https://", 8);
    if (secure_proxy) {
        SET(CURLOPT_PROXY_SSL_VERIFYPEER, 1L);
        SET(CURLOPT_PROXY_SSL_VERIFYHOST, 2L);
        SET(CURLOPT_PROXY_SSLVERSION, (long)CURL_SSLVERSION_TLSv1_2);
    }
    struct curl_blob roots = { (void *)pem, pem_len, CURL_BLOB_NOCOPY };
    if (pem_len) {
        SET(CURLOPT_CAINFO_BLOB, &roots);
        if (secure_proxy) SET(CURLOPT_PROXY_CAINFO_BLOB, &roots);
    }
    SET(CURLOPT_HTTP_VERSION, (long)CURL_HTTP_VERSION_1_1);
    if (pc_forge_native_decoding()) SET(CURLOPT_ACCEPT_ENCODING, "gzip, br");
    SET(CURLOPT_HTTPHEADER, fields);
    SET(CURLOPT_CUSTOMREQUEST, method);
    if (!strcmp(method, "HEAD")) SET(CURLOPT_NOBODY, 1L);
    if (has_body) {
        SET(CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)size);
        SET(CURLOPT_POSTFIELDS, size ? (const char *)body : "");
    }
    SET(CURLOPT_CONNECTTIMEOUT_MS, (long)timeout_ms);
    SET(CURLOPT_TIMEOUT_MS, (long)timeout_ms);
    SET(CURLOPT_WRITEFUNCTION, receive_body);
    SET(CURLOPT_WRITEDATA, result);
    SET(CURLOPT_HEADERFUNCTION, receive_header);
    SET(CURLOPT_HEADERDATA, result);
#undef SET
    if (curl_easy_perform(easy) != CURLE_OK ||
        curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, &result->status) != CURLE_OK ||
        result->status < 100 || result->status > 999) goto fail;
    curl_easy_cleanup(easy);
    curl_slist_free_all(fields);
    return (int64_t)(intptr_t)result;
fail:
    curl_easy_cleanup(easy);
    curl_slist_free_all(fields);
    pc_forge_release(result);
    return 0;
}

uint16_t pc_forge_status(const reply *result) {
    return (uint16_t)result->status;
}

uint64_t pc_forge_size(const reply *result, uint8_t head) {
    return (head ? result->headers : result->body).size;
}

int32_t pc_forge_copy(reply *result, uint8_t head, uint8_t *dest, size_t n) {
    chunk *src = head ? &result->headers : &result->body;
    if (n != src->size) return 0;
    if (n) memcpy(dest, src->bytes, n);
    free(src->bytes);
    *src = (chunk){0};
    return 1;
}
