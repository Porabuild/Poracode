// A new P-256 key and a signature with it, from the library of the system.
// A key is 97 bytes: 4, X, Y and the secret number, each of 32 bytes.
#ifdef __APPLE__
#include <Security/Security.h>
#include <dlfcn.h>
#include <string.h>
#elif defined(_WIN32)
#include "win32.h"
#include <bcrypt.h>
#include <aclapi.h>
#else
#include <openssl/core_names.h>
#include <openssl/ec.h>
#include <openssl/evp.h>
#include <openssl/param_build.h>
#include <string.h>
#endif
#include "system.h"

enum { KEY_SIZE = 97, NUMBER = 32 };

#ifndef _WIN32
int64_t pc_cli_restrict(const uint8_t *path, size_t len, uint8_t folder) { return pc_cli_set_mode(path, len, folder ? 0700 : 0600); }
#endif

#ifdef __APPLE__
// Only a new certificate needs these libraries. Loading them takes a third of
// the time in which this program starts, so nothing else waits for them.
#define FUNCTIONS(use) \
    use(CFDictionaryCreateMutable) use(CFDictionarySetValue) use(CFNumberCreate) use(CFRelease) use(CFDataCreate) use(CFDataGetLength) \
    use(CFDataGetBytePtr) use(SecKeyCreateRandomKey) use(SecKeyCreateWithData) use(SecKeyCopyExternalRepresentation) use(SecKeyCreateSignature)
#define VALUES(use) \
    use(kCFTypeDictionaryKeyCallBacks) use(kCFTypeDictionaryValueCallBacks) use(kSecAttrKeyType) use(kSecAttrKeyTypeECSECPrimeRandom) \
    use(kSecAttrKeySizeInBits) use(kSecAttrKeyClass) use(kSecAttrKeyClassPrivate) use(kSecKeyAlgorithmECDSASignatureMessageX962SHA256)
#define PLACE(name) static __typeof__(&name) at_##name;
FUNCTIONS(PLACE)
VALUES(PLACE)

static int loaded(void) {
    static int state;
    if (state) return state > 0;
    void *library = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY | RTLD_LOCAL);
    state = library ? 1 : -1;
#define FIND(name) if (library && !(at_##name = (__typeof__(&name))dlsym(library, #name))) state = -1;
    FUNCTIONS(FIND)
    VALUES(FIND)
    return state > 0;
}

static CFMutableDictionaryRef traits(int secret) {
    int bits = 256;
    CFMutableDictionaryRef out = at_CFDictionaryCreateMutable(NULL, 0, at_kCFTypeDictionaryKeyCallBacks, at_kCFTypeDictionaryValueCallBacks);
    CFNumberRef size = at_CFNumberCreate(NULL, kCFNumberIntType, &bits);
    if (out && size) {
        at_CFDictionarySetValue(out, *at_kSecAttrKeyType, *at_kSecAttrKeyTypeECSECPrimeRandom);
        at_CFDictionarySetValue(out, *at_kSecAttrKeySizeInBits, size);
        if (secret) at_CFDictionarySetValue(out, *at_kSecAttrKeyClass, *at_kSecAttrKeyClassPrivate);
    }
    if (size) at_CFRelease(size);
    return out;
}

// The bytes of the data when they fit, which is released.
static int64_t give(CFDataRef data, uint8_t *out, size_t size) {
    if (!data) return -1;
    CFIndex count = at_CFDataGetLength(data);
    int64_t result = -1;
    if (count > 0 && (size_t)count <= size) { memcpy(out, at_CFDataGetBytePtr(data), (size_t)count); result = count; }
    at_CFRelease(data);
    return result;
}

int64_t pc_cli_key_new(uint8_t *out, size_t size) {
    if (!loaded()) return -1;
    CFMutableDictionaryRef wanted = traits(0);
    // Without a place in the keychain the key exists only here.
    SecKeyRef key = wanted ? at_SecKeyCreateRandomKey(wanted, NULL) : NULL;
    int64_t result = key ? give(at_SecKeyCopyExternalRepresentation(key, NULL), out, size) : -1;
    if (key) at_CFRelease(key);
    if (wanted) at_CFRelease(wanted);
    return result == KEY_SIZE ? result : -1;
}

int64_t pc_cli_key_sign(const uint8_t *key, size_t key_size, const uint8_t *data, size_t count, uint8_t *out, size_t size) {
    if (!loaded()) return -1;
    CFMutableDictionaryRef wanted = traits(1);
    CFDataRef raw = at_CFDataCreate(NULL, key, (CFIndex)key_size), text = at_CFDataCreate(NULL, data, (CFIndex)count);
    SecKeyRef secret = wanted && raw ? at_SecKeyCreateWithData(raw, wanted, NULL) : NULL;
    int64_t result = secret && text ? give(at_SecKeyCreateSignature(secret, *at_kSecKeyAlgorithmECDSASignatureMessageX962SHA256, text, NULL), out, size) : -1;
    if (secret) at_CFRelease(secret);
    if (text) at_CFRelease(text);
    if (raw) at_CFRelease(raw);
    if (wanted) at_CFRelease(wanted);
    return result;
}
#elif defined(_WIN32)
// Only this account can open the file or folder, whatever its parent allows.
int64_t pc_cli_restrict(const uint8_t *path, size_t len, uint8_t folder) {
    wchar_t *name = path_of(path, len);
    HANDLE token = NULL;
    union { TOKEN_USER user; uint8_t room[256]; } owner;
    DWORD count = 0;
    ACL *list = NULL;
    int64_t result = 0;
    if (!name) return failed();
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) || !GetTokenInformation(token, TokenUser, &owner, sizeof owner, &count)) result = failed();
    if (!result) {
        EXPLICIT_ACCESSW entry = {.grfAccessPermissions = FILE_ALL_ACCESS, .grfAccessMode = SET_ACCESS, .grfInheritance = folder ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE};
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_USER;
        entry.Trustee.ptstrName = (LPWSTR)owner.user.User.Sid;
        DWORD code = SetEntriesInAclW(1, &entry, NULL, &list);
        if (!code) code = SetNamedSecurityInfoW(name, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, NULL, NULL, list, NULL);
        result = -(int64_t)code;
    }
    if (list) LocalFree(list);
    if (token) CloseHandle(token);
    free(name);
    return result;
}

int64_t pc_cli_key_new(uint8_t *out, size_t size) {
    BCRYPT_ALG_HANDLE alg = NULL;
    BCRYPT_KEY_HANDLE key = NULL;
    uint8_t blob[sizeof(BCRYPT_ECCKEY_BLOB) + 3 * NUMBER];
    ULONG count = 0;
    int64_t result = -1;
    if (size < KEY_SIZE || BCryptOpenAlgorithmProvider(&alg, BCRYPT_ECDSA_P256_ALGORITHM, NULL, 0) < 0) return -1;
    if (BCryptGenerateKeyPair(alg, &key, 256, 0) >= 0 && BCryptFinalizeKeyPair(key, 0) >= 0 &&
        BCryptExportKey(key, NULL, BCRYPT_ECCPRIVATE_BLOB, blob, sizeof blob, &count, 0) >= 0 && count == sizeof blob) {
        out[0] = 4;
        memcpy(out + 1, blob + sizeof(BCRYPT_ECCKEY_BLOB), 3 * NUMBER);
        result = KEY_SIZE;
    }
    SecureZeroMemory(blob, sizeof blob);
    if (key) BCryptDestroyKey(key);
    BCryptCloseAlgorithmProvider(alg, 0);
    return result;
}

// A positive number of a signature: no needless zeros, and one where the first bit is set.
static size_t number_of(const uint8_t *raw, uint8_t *out) {
    size_t skip = 0;
    while (skip < NUMBER - 1 && !raw[skip]) skip++;
    size_t sign = raw[skip] >> 7, count = NUMBER - skip;
    out[0] = 2;
    out[1] = (uint8_t)(count + sign);
    out[2] = 0;
    memcpy(out + 2 + sign, raw + skip, count);
    return 2 + sign + count;
}

int64_t pc_cli_key_sign(const uint8_t *key, size_t key_size, const uint8_t *data, size_t count, uint8_t *out, size_t size) {
    BCRYPT_ALG_HANDLE alg = NULL, digest = NULL;
    BCRYPT_KEY_HANDLE secret = NULL;
    uint8_t blob[sizeof(BCRYPT_ECCKEY_BLOB) + 3 * NUMBER], hash[32], raw[2 * NUMBER];
    ULONG written = 0;
    int64_t result = -1;
    if (key_size != KEY_SIZE || size < 72 || count > INT32_MAX) return -1;
    ((BCRYPT_ECCKEY_BLOB *)blob)->dwMagic = BCRYPT_ECDSA_PRIVATE_P256_MAGIC;
    ((BCRYPT_ECCKEY_BLOB *)blob)->cbKey = NUMBER;
    memcpy(blob + sizeof(BCRYPT_ECCKEY_BLOB), key + 1, 3 * NUMBER);
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_ECDSA_P256_ALGORITHM, NULL, 0) >= 0 &&
        BCryptOpenAlgorithmProvider(&digest, BCRYPT_SHA256_ALGORITHM, NULL, 0) >= 0 &&
        BCryptImportKeyPair(alg, NULL, BCRYPT_ECCPRIVATE_BLOB, &secret, blob, sizeof blob, 0) >= 0 &&
        BCryptHash(digest, NULL, 0, (PUCHAR)data, (ULONG)count, hash, sizeof hash) >= 0 &&
        BCryptSignHash(secret, NULL, hash, sizeof hash, raw, sizeof raw, &written, 0) >= 0 && written == sizeof raw) {
        size_t used = 2 + number_of(raw, out + 2);
        used += number_of(raw + NUMBER, out + used);
        out[0] = 0x30;
        out[1] = (uint8_t)(used - 2);
        result = (int64_t)used;
    }
    SecureZeroMemory(blob, sizeof blob);
    if (secret) BCryptDestroyKey(secret);
    if (digest) BCryptCloseAlgorithmProvider(digest, 0);
    if (alg) BCryptCloseAlgorithmProvider(alg, 0);
    return result;
}
#else
int64_t pc_cli_key_new(uint8_t *out, size_t size) {
    EVP_PKEY *key = EVP_EC_gen("P-256");
    BIGNUM *secret = NULL;
    size_t count = 0;
    int ok = key && size >= KEY_SIZE &&
        EVP_PKEY_get_octet_string_param(key, OSSL_PKEY_PARAM_PUB_KEY, out, 1 + 2 * NUMBER, &count) == 1 && count == 1 + 2 * NUMBER && out[0] == 4 &&
        EVP_PKEY_get_bn_param(key, OSSL_PKEY_PARAM_PRIV_KEY, &secret) == 1 && BN_bn2binpad(secret, out + 1 + 2 * NUMBER, NUMBER) == NUMBER;
    BN_clear_free(secret);
    EVP_PKEY_free(key);
    return ok ? KEY_SIZE : -1;
}

int64_t pc_cli_key_sign(const uint8_t *key, size_t key_size, const uint8_t *data, size_t count, uint8_t *out, size_t size) {
    if (key_size != KEY_SIZE) return -1;
    BIGNUM *number = BN_secure_new();
    OSSL_PARAM_BLD *build = OSSL_PARAM_BLD_new();
    OSSL_PARAM *params = NULL;
    EVP_PKEY_CTX *from = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
    EVP_PKEY *secret = NULL;
    EVP_MD_CTX *run = EVP_MD_CTX_new();
    size_t written = size;
    int ok = number && build && from && run && BN_bin2bn(key + 1 + 2 * NUMBER, NUMBER, number) &&
        OSSL_PARAM_BLD_push_utf8_string(build, OSSL_PKEY_PARAM_GROUP_NAME, "P-256", 0) == 1 &&
        OSSL_PARAM_BLD_push_octet_string(build, OSSL_PKEY_PARAM_PUB_KEY, key, 1 + 2 * NUMBER) == 1 &&
        OSSL_PARAM_BLD_push_BN(build, OSSL_PKEY_PARAM_PRIV_KEY, number) == 1 && (params = OSSL_PARAM_BLD_to_param(build)) &&
        EVP_PKEY_fromdata_init(from) == 1 && EVP_PKEY_fromdata(from, &secret, EVP_PKEY_KEYPAIR, params) == 1 &&
        EVP_DigestSignInit(run, NULL, EVP_sha256(), NULL, secret) == 1 && EVP_DigestSign(run, out, &written, data, count) == 1;
    EVP_MD_CTX_free(run);
    EVP_PKEY_free(secret);
    EVP_PKEY_CTX_free(from);
    OSSL_PARAM_free(params);
    OSSL_PARAM_BLD_free(build);
    BN_clear_free(number);
    return ok ? (int64_t)written : -1;
}
#endif
