// Audited static OpenSSL 3 cryptographic adapter for Wave 4 poracode-hostd.
// Covers primitives not already in blood-helpers/crypto (oscrypto):
//   - AES-128-GCM / AES-256-GCM (both 12-byte and 16-byte IVs)
//   - HKDF-SHA256
//   - ECDH P-256 key agreement
//   - ECDSA P-256 keygen, DER sign, and DER verify
// UPSTREAM(blood/static-msvc-crt): Blood passes -fms-runtime-lib=dll for C objects.
#ifdef _WIN32
#undef _DLL
#endif
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include <openssl/core_names.h>
#include <openssl/ec.h>
#include <openssl/evp.h>
#include <openssl/kdf.h>
#include <openssl/param_build.h>

static const EVP_CIPHER *aes_gcm_cipher(size_t key_len) {
    if (key_len == 16) return EVP_aes_128_gcm();
    if (key_len == 32) return EVP_aes_256_gcm();
    return NULL;
}

int32_t pc_hd_aes_gcm_seal(
    const uint8_t *key, size_t key_len,
    const uint8_t *iv, size_t iv_len,
    const uint8_t *aad, size_t aad_len,
    const uint8_t *pt, size_t pt_len,
    uint8_t *ct_out, size_t ct_cap,
    uint8_t *tag_out, size_t tag_cap
) {
    const EVP_CIPHER *cipher = aes_gcm_cipher(key_len);
    if (!cipher || !key || !iv || !tag_out || (iv_len != 12 && iv_len != 16) || ct_cap < pt_len || tag_cap < 16) return -1;
    if ((aad_len > 0 && !aad) || (pt_len > 0 && (!pt || !ct_out))) return -1;
    if (pt_len > (size_t)INT32_MAX || aad_len > (size_t)INT32_MAX) return -1;
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) return -1;
    int ok = 0;
    int aad_out = 0, out_len = 0, fin_len = 0;
    if (EVP_EncryptInit_ex(ctx, cipher, NULL, NULL, NULL) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, (int)iv_len, NULL) == 1 &&
        EVP_EncryptInit_ex(ctx, NULL, NULL, key, iv) == 1) {
        if (aad_len == 0 || EVP_EncryptUpdate(ctx, NULL, &aad_out, aad, (int)aad_len) == 1) {
            if (pt_len == 0 || EVP_EncryptUpdate(ctx, ct_out, &out_len, pt, (int)pt_len) == 1) {
                uint8_t dummy_buf[1];
                uint8_t *fin_dst = ct_out ? (ct_out + out_len) : dummy_buf;
                if (EVP_EncryptFinal_ex(ctx, fin_dst, &fin_len) == 1 &&
                    (size_t)(out_len + fin_len) == pt_len &&
                    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, tag_out) == 1) {
                    ok = 1;
                }
            }
        }
    }
    EVP_CIPHER_CTX_free(ctx);
    return ok ? (int32_t)(out_len + fin_len) : -1;
}

int32_t pc_hd_aes_gcm_open(
    const uint8_t *key, size_t key_len,
    const uint8_t *iv, size_t iv_len,
    const uint8_t *aad, size_t aad_len,
    const uint8_t *ct, size_t ct_len,
    const uint8_t *tag, size_t tag_len,
    uint8_t *pt_out, size_t pt_cap
) {
    const EVP_CIPHER *cipher = aes_gcm_cipher(key_len);
    if (!cipher || !key || !iv || !tag || (iv_len != 12 && iv_len != 16) || tag_len != 16 || pt_cap < ct_len) return -1;
    if ((aad_len > 0 && !aad) || (ct_len > 0 && (!ct || !pt_out))) return -1;
    if (ct_len > (size_t)INT32_MAX || aad_len > (size_t)INT32_MAX) return -1;
    EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
    if (!ctx) return -1;
    int ok = 0;
    int aad_out = 0, out_len = 0, fin_len = 0;
    if (EVP_DecryptInit_ex(ctx, cipher, NULL, NULL, NULL) == 1 &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, (int)iv_len, NULL) == 1 &&
        EVP_DecryptInit_ex(ctx, NULL, NULL, key, iv) == 1) {
        if (aad_len == 0 || EVP_DecryptUpdate(ctx, NULL, &aad_out, aad, (int)aad_len) == 1) {
            if (ct_len == 0 || EVP_DecryptUpdate(ctx, pt_out, &out_len, ct, (int)ct_len) == 1) {
                uint8_t tag_copy[16];
                uint8_t dummy_buf[1];
                uint8_t *fin_dst = pt_out ? (pt_out + out_len) : dummy_buf;
                memcpy(tag_copy, tag, 16);
                if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, tag_copy) == 1 &&
                    EVP_DecryptFinal_ex(ctx, fin_dst, &fin_len) > 0 &&
                    (size_t)(out_len + fin_len) == ct_len) {
                    ok = 1;
                }
            }
        }
    }
    EVP_CIPHER_CTX_free(ctx);
    if (!ok && pt_out && ct_len > 0) OPENSSL_cleanse(pt_out, ct_len);
    return ok ? (int32_t)(out_len + fin_len) : -1;
}

int32_t pc_hd_hkdf_sha256(
    const uint8_t *salt, size_t salt_len,
    const uint8_t *ikm, size_t ikm_len,
    const uint8_t *info, size_t info_len,
    uint8_t *out, size_t out_len
) {
    if (!out || out_len == 0 || out_len > 255 * 32) return -1;
    EVP_KDF *kdf = EVP_KDF_fetch(NULL, "HKDF", NULL);
    if (!kdf) return -1;
    EVP_KDF_CTX *kctx = EVP_KDF_CTX_new(kdf);
    EVP_KDF_free(kdf);
    if (!kctx) return -1;
    OSSL_PARAM params[5];
    size_t idx = 0;
    params[idx++] = OSSL_PARAM_construct_utf8_string(OSSL_KDF_PARAM_DIGEST, (char *)"SHA256", 0);
    if (salt && salt_len > 0) {
        params[idx++] = OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_SALT, (void *)salt, salt_len);
    }
    params[idx++] = OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_KEY, (void *)(ikm ? ikm : (const uint8_t *)""), ikm_len);
    if (info && info_len > 0) {
        params[idx++] = OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_INFO, (void *)info, info_len);
    }
    params[idx] = OSSL_PARAM_construct_end();
    int rc = EVP_KDF_derive(kctx, out, out_len, params);
    EVP_KDF_CTX_free(kctx);
    return rc == 1 ? 1 : -1;
}

static EVP_PKEY *load_p256_keypair(const uint8_t *key, size_t key_len) {
    if (key_len != 97 || key[0] != 4) return NULL;
    BIGNUM *priv = BN_secure_new();
    OSSL_PARAM_BLD *bld = OSSL_PARAM_BLD_new();
    OSSL_PARAM *params = NULL;
    EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
    EVP_PKEY *pkey = NULL;
    if (priv && bld && ctx && BN_bin2bn(key + 65, 32, priv) &&
        OSSL_PARAM_BLD_push_utf8_string(bld, OSSL_PKEY_PARAM_GROUP_NAME, "P-256", 0) == 1 &&
        OSSL_PARAM_BLD_push_octet_string(bld, OSSL_PKEY_PARAM_PUB_KEY, key, 65) == 1 &&
        OSSL_PARAM_BLD_push_BN(bld, OSSL_PKEY_PARAM_PRIV_KEY, priv) == 1 &&
        (params = OSSL_PARAM_BLD_to_param(bld)) != NULL &&
        EVP_PKEY_fromdata_init(ctx) == 1) {
        EVP_PKEY_fromdata(ctx, &pkey, EVP_PKEY_KEYPAIR, params);
    }
    EVP_PKEY_CTX_free(ctx);
    OSSL_PARAM_free(params);
    OSSL_PARAM_BLD_free(bld);
    BN_clear_free(priv);
    return pkey;
}

static EVP_PKEY *load_p256_pub(const uint8_t *pub, size_t pub_len) {
    if (pub_len != 65 || pub[0] != 4) return NULL;
    OSSL_PARAM_BLD *bld = OSSL_PARAM_BLD_new();
    OSSL_PARAM *params = NULL;
    EVP_PKEY_CTX *ctx = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
    EVP_PKEY *pkey = NULL;
    if (bld && ctx &&
        OSSL_PARAM_BLD_push_utf8_string(bld, OSSL_PKEY_PARAM_GROUP_NAME, "P-256", 0) == 1 &&
        OSSL_PARAM_BLD_push_octet_string(bld, OSSL_PKEY_PARAM_PUB_KEY, pub, 65) == 1 &&
        (params = OSSL_PARAM_BLD_to_param(bld)) != NULL &&
        EVP_PKEY_fromdata_init(ctx) == 1) {
        EVP_PKEY_fromdata(ctx, &pkey, EVP_PKEY_PUBLIC_KEY, params);
    }
    EVP_PKEY_CTX_free(ctx);
    OSSL_PARAM_free(params);
    OSSL_PARAM_BLD_free(bld);
    return pkey;
}

int32_t pc_hd_ecdh_p256(
    const uint8_t *priv97, size_t priv_len,
    const uint8_t *peer65, size_t peer_len,
    uint8_t *out, size_t out_cap
) {
    if (!out || !priv97 || !peer65 || out_cap < 32) return -1;
    EVP_PKEY *self_key = load_p256_keypair(priv97, priv_len);
    EVP_PKEY *peer_key = load_p256_pub(peer65, peer_len);
    EVP_PKEY_CTX *ctx = (self_key && peer_key) ? EVP_PKEY_CTX_new(self_key, NULL) : NULL;
    size_t secret_len = 32;
    int ok = ctx && EVP_PKEY_derive_init(ctx) == 1 &&
        EVP_PKEY_derive_set_peer(ctx, peer_key) == 1 &&
        EVP_PKEY_derive(ctx, out, &secret_len) == 1 && secret_len == 32;
    EVP_PKEY_CTX_free(ctx);
    EVP_PKEY_free(peer_key);
    EVP_PKEY_free(self_key);
    return ok ? 32 : -1;
}

int32_t pc_hd_ecdsa_p256_gen(uint8_t *out, size_t out_cap) {
    if (!out || out_cap < 97) return -1;
    EVP_PKEY *key = EVP_EC_gen("P-256");
    BIGNUM *priv = NULL;
    size_t pub_len = 0;
    int ok = key &&
        EVP_PKEY_get_octet_string_param(key, OSSL_PKEY_PARAM_PUB_KEY, out, 65, &pub_len) == 1 &&
        pub_len == 65 && out[0] == 4 &&
        EVP_PKEY_get_bn_param(key, OSSL_PKEY_PARAM_PRIV_KEY, &priv) == 1 &&
        BN_bn2binpad(priv, out + 65, 32) == 32;
    BN_clear_free(priv);
    EVP_PKEY_free(key);
    return ok ? 97 : -1;
}

int32_t pc_hd_ecdsa_p256_sign(
    const uint8_t *key97, size_t key_len,
    const uint8_t *msg, size_t msg_len,
    uint8_t *sig_out, size_t sig_cap
) {
    if (!key97 || !sig_out || (msg_len > 0 && !msg)) return -1;
    EVP_PKEY *key = load_p256_keypair(key97, key_len);
    EVP_MD_CTX *ctx = key ? EVP_MD_CTX_new() : NULL;
    size_t written = sig_cap;
    int ok = ctx && EVP_DigestSignInit(ctx, NULL, EVP_sha256(), NULL, key) == 1 &&
        EVP_DigestSign(ctx, sig_out, &written, msg, msg_len) == 1;
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(key);
    return ok ? (int32_t)written : -1;
}

int32_t pc_hd_ecdsa_p256_verify(
    const uint8_t *pub65, size_t pub_len,
    const uint8_t *msg, size_t msg_len,
    const uint8_t *sig, size_t sig_len
) {
    if (!pub65 || (msg_len > 0 && !msg) || (sig_len > 0 && !sig)) return 0;
    EVP_PKEY *pub = load_p256_pub(pub65, pub_len);
    EVP_MD_CTX *ctx = pub ? EVP_MD_CTX_new() : NULL;
    int ok = ctx && EVP_DigestVerifyInit(ctx, NULL, EVP_sha256(), NULL, pub) == 1 &&
        EVP_DigestVerify(ctx, sig, sig_len, msg, msg_len) == 1;
    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(pub);
    return ok ? 1 : 0;
}
