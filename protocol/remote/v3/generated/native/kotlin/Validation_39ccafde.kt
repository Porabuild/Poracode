// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*
internal val schema_2b4ffb830b606cf1: RemoteSchema by lazy {
    RemoteSchema(unionKind = "anyOf", options = listOf(schema_feeb8bb50144d96d, schema_bf0b727f7b1c6d07), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2b6a5e7f6fb2fbaa: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("title"), properties = mapOf("detail" to schema_dfc3f3726c991dbe, "title" to schema_3cdb2ff0de916278), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2b7595c3da8bc0e9: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("kind", "name", "parentPath"), properties = mapOf("kind" to schema_1f4518886240126e, "name" to schema_36fea325bf1aca70, "parentPath" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2b7b34c95b23bb0d: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("type"), properties = mapOf("type" to schema_3f5bcd72f92b6f9f), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2b8805d864582a03: RemoteSchema by lazy {
    RemoteSchema(type = "object", properties = mapOf("projectIds" to schema_324df5fa323e1096, "threadIds" to schema_324df5fa323e1096), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2b88aa8e662682aa: RemoteSchema by lazy {
    RemoteSchema(type = "string", minLength = 1, maxLength = 128, pattern = "^[^\\p{Cc}]+\$", unknownPolicy = RemoteUnknownFieldPolicy.STRIP, semanticIds = listOf("model-provider.id-safe"))
}

internal val schema_2bbb36b09a956713: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("value"), properties = mapOf("sensitive" to schema_feeb8bb50144d96d, "value" to schema_bf0b727f7b1c6d07), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2bdd29b4a5d769c3: RemoteSchema by lazy {
    RemoteSchema(type = "array", defaultValue = JsonArray(listOf()), items = schema_184c2610e0085532, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2bdfd167e0edc4fb: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("ref", "refreshedAt"), properties = mapOf("pullRequestKey" to schema_2d0b6ec9f2b2decf, "ref" to schema_725be166aa92607b, "refreshedAt" to schema_bf0b727f7b1c6d07, "sourceInfo" to schema_4864c5f65afc8a79, "status" to schema_36928746a04d7d2a), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2beb1d8864ef54e7: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("relay"), JsonPrimitive("managed")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c04349b1d081165: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("modifiedAtMs", "path", "status"), properties = mapOf("content" to schema_bf0b727f7b1c6d07, "contentBase64" to schema_bf0b727f7b1c6d07, "hasBom" to schema_feeb8bb50144d96d, "lineEnding" to schema_6d6f1fde7308a250, "modifiedAtMs" to schema_f696f11685898ba7, "path" to schema_bf0b727f7b1c6d07, "sizeBytes" to schema_56aa0e45cbdce0d0, "status" to schema_620971ca171eff87), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c0b30d69cd8870d: RemoteSchema by lazy {
    RemoteSchema(unionKind = "oneOf", options = listOf(schema_75aa7b06238db739, schema_41ffeb2050e1e71c, schema_8906d017ba691d6f, schema_9e169df36e4e41f6), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c0f74a209084782: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("prNumber", "projectLocation"), properties = mapOf("admin" to schema_f8b6dd8128e8bfe0, "forgeAccount" to schema_c2bb40b82b330cd4, "forgeRepository" to schema_36fea325bf1aca70, "method" to schema_72373308389f2027, "prNumber" to schema_f58a8b771657d037, "projectLocation" to schema_080f9cc154af9e27), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c10059100ccb9e8: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("background_tasks.changed")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c13d2fc1c3e2e03: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("disconnected"), JsonPrimitive("connecting"), JsonPrimitive("connected"), JsonPrimitive("error"), JsonPrimitive("credential-missing"), JsonPrimitive("owner-unverified"), JsonPrimitive("identity-changed"), JsonPrimitive("hostkey-mismatch"), JsonPrimitive("needs-repair"), JsonPrimitive("trust-required")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c408ffbeeec8e92: RemoteSchema by lazy {
    RemoteSchema(unionKind = "anyOf", options = listOf(schema_e0094ef1791ff646, schema_b7c373d0981a5441), unknownPolicy = RemoteUnknownFieldPolicy.STRIP, semanticIds = listOf("pr-watch.agent-required-when-enabled"))
}

internal val schema_2c4b8c74e6940159: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_9ec272a8244847ff, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c6061a21fb7aee6: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("durationMs", "endX", "endY", "frameId", "kind", "x", "y"), properties = mapOf("durationMs" to schema_c5c5a6d768bddd81, "endX" to schema_5d4b39004bf5c532, "endY" to schema_5d4b39004bf5c532, "frameId" to schema_d855999aed5e6438, "kind" to schema_0cdfc047b0a2e1bb, "x" to schema_5d4b39004bf5c532, "y" to schema_5d4b39004bf5c532), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_2c6490416fcef343: RemoteSchema by lazy {
    RemoteSchema(type = "string", minLength = 1, maxLength = 8192, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c671d62fd5c98a8: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("boolean")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c7dbc9982714589: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("baseCheckpointItemId", "baseRef", "capturedAt", "changedFiles", "checkpointItemId", "commit", "ref", "threadId"), properties = mapOf("baseCheckpointItemId" to schema_36fea325bf1aca70, "baseRef" to schema_36fea325bf1aca70, "baseRepositoryIds" to schema_0f732b9fceb2c6ac, "capturedAt" to schema_36fea325bf1aca70, "changedFiles" to schema_9fd3354d8e1456e1, "checkpointItemId" to schema_36fea325bf1aca70, "commit" to schema_36fea325bf1aca70, "ref" to schema_36fea325bf1aca70, "threadId" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2c93150c89b253f9: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_247ec4acb49e6522, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2cc17d220c2ecf6d: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("last30d", "last7d", "prev30d", "prev7d", "today", "yesterday"), properties = mapOf("last30d" to schema_745f2435a66ae299, "last7d" to schema_745f2435a66ae299, "prev30d" to schema_745f2435a66ae299, "prev7d" to schema_745f2435a66ae299, "today" to schema_745f2435a66ae299, "yesterday" to schema_745f2435a66ae299), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d0b6ec9f2b2decf: RemoteSchema by lazy {
    RemoteSchema(unionKind = "anyOf", options = listOf(schema_bf0b727f7b1c6d07, schema_b7c373d0981a5441), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d20bc896a08a92b: RemoteSchema by lazy {
    RemoteSchema(type = "string", minLength = 1, maxLength = 160, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d29c7255e1cf1b1: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("project")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d2a48957e54670a: RemoteSchema by lazy {
    RemoteSchema(unionKind = "anyOf", options = listOf(schema_55ee222c096690dc, schema_b7c373d0981a5441), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d4addb19c77f86e: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_2ffaeb5a5cd8913c, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d52ff1140653b18: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("oauth"), JsonPrimitive("bearer"), JsonPrimitive("other"), JsonPrimitive("unknown")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d5990edf9620d35: RemoteSchema by lazy {
    RemoteSchema(type = "array", minItems = 1, maxItems = 32, items = schema_bd85a52dd25effae, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d5efa5a796cb8bd: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("info"), JsonPrimitive("warning"), JsonPrimitive("error")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d677fb04187d46b: RemoteSchema by lazy {
    RemoteSchema(type = "object", defaultValue = JsonObject(mapOf("crossagents" to JsonPrimitive(true))), additionalSchema = schema_feeb8bb50144d96d, propertyNames = schema_bf0b727f7b1c6d07, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d8274eae552cc51: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("wsl")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2d862d697d08c085: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("pause"), JsonPrimitive("resume"), JsonPrimitive("clear")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2e20b523bd887c4e: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("name"), properties = mapOf("color" to schema_5fbc9d1e0e62e0cb, "description" to schema_bf0b727f7b1c6d07, "name" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2e2d4ffd280798f7: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("branches", "ghAvailable", "status", "worktrees"), properties = mapOf("branches" to schema_86a79adde4b9578a, "ghAvailable" to schema_78c0e367e5120eb3, "status" to schema_cd80dffa452ad8c0, "worktrees" to schema_694e88722e472029), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2e2f445a742056c6: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("id"), properties = mapOf("id" to schema_bf0b727f7b1c6d07, "name" to schema_bf0b727f7b1c6d07), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2e344365c844d4fa: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("catalogId", "catalogName", "catalogSource", "digest", "entryName", "formatVersion", "installedAt", "packageSource", "pluginName", "revision"), properties = mapOf("catalogId" to schema_d855999aed5e6438, "catalogName" to schema_bf0b727f7b1c6d07, "catalogSource" to schema_52056f3d09c28e34, "digest" to schema_bf0b727f7b1c6d07, "entryName" to schema_84c77ee2ad6c219b, "formatVersion" to schema_7f9f5a0d72de0d9a, "installedAt" to schema_80c415b6e27c6ebd, "packageSource" to schema_c9da5a75bfff1852, "pluginName" to schema_84c77ee2ad6c219b, "revision" to schema_bf0b727f7b1c6d07, "sourceLicense" to schema_1e148960bea02e34), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_2e4d2aaed030369e: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("kind", "title"), properties = mapOf("kind" to schema_356ae1fc455ec4c8, "title" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2e59da965e611892: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("id"), properties = mapOf("id" to schema_f355c9e66a3091a2), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2e6d7dedeb6dc9a6: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("branch", "projectLocation"), properties = mapOf("branch" to schema_36fea325bf1aca70, "createNew" to schema_f8b6dd8128e8bfe0, "projectLocation" to schema_080f9cc154af9e27), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2ea26986b7ccb5c4: RemoteSchema by lazy {
    RemoteSchema(type = "string", maxLength = 32768, pattern = "^data:image\\/png;base64,[A-Za-z0-9+/]+={0,2}\$", unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2eb2bd4b48793b85: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("0"), JsonPrimitive("1")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2ebee6ffa37983f2: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("body", "line", "path", "side"), properties = mapOf("body" to schema_1be16061d2974772, "line" to schema_23e05d248383ea40, "path" to schema_bd85a52dd25effae, "side" to schema_598c25a2e687258b, "startLine" to schema_23e05d248383ea40), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2f0b42b84f3f48a0: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_4dea101cb65656f3, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2f3c74eaed971b9f: RemoteSchema by lazy {
    RemoteSchema(type = "object", additionalSchema = schema_1be5ac91cc4357cb, propertyNames = schema_bf0b727f7b1c6d07, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2f4c1755c2d3a402: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("posix", "windows", "wsl"), properties = mapOf("posix" to schema_4348fdb13264571d, "windows" to schema_4348fdb13264571d, "wsl" to schema_4348fdb13264571d), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2f9c33522d9c7c95: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("plugin")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2fa52c0104324623: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_c7c7d91a873a6024, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2fb9be13c54e7688: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("auth-required"), JsonPrimitive("timeout"), JsonPrimitive("command-not-found"), JsonPrimitive("connection-failed"), JsonPrimitive("protocol-error"), JsonPrimitive("invalid-config"), JsonPrimitive("probe-unavailable")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2fbfd962f52fe805: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("environment/not-found"), JsonPrimitive("environment/revision-conflict"), JsonPrimitive("environment/store-busy"), JsonPrimitive("environment/store-limit"), JsonPrimitive("environment/store-unavailable"), JsonPrimitive("environment/invalid-input"), JsonPrimitive("environment/not-connected"), JsonPrimitive("environment/trust-required"), JsonPrimitive("environment/trust-changed"), JsonPrimitive("environment/trust-mismatch"), JsonPrimitive("environment/hostkey-mismatch"), JsonPrimitive("environment/identity-changed"), JsonPrimitive("environment/credential-missing"), JsonPrimitive("environment/owner-unverified"), JsonPrimitive("environment/owner-unresponsive"), JsonPrimitive("environment/owner-incompatible"), JsonPrimitive("environment/owner-busy"), JsonPrimitive("environment/owner-conflict"), JsonPrimitive("environment/launch-failed"), JsonPrimitive("environment/upgrade-unavailable"), JsonPrimitive("environment/upgrade-refused"), JsonPrimitive("environment/transport-error"), JsonPrimitive("environment/cancelled"), JsonPrimitive("environment/internal-error"), JsonPrimitive("environment/not-authorized")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2fc59eb755b48806: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("createdAt", "rationale", "source", "threadId"), properties = mapOf("assessments" to schema_0dc750244bb89d0c, "comparisonMode" to schema_1124eb24dd0748ff, "createdAt" to schema_36fea325bf1aca70, "modelLabel" to schema_36fea325bf1aca70, "rationale" to schema_36fea325bf1aca70, "snapshotHash" to schema_36fea325bf1aca70, "source" to schema_d4e60a4c33cd4bbd, "threadId" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_2ffaeb5a5cd8913c: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("entries", "id", "name", "refreshedAt", "revision", "source"), properties = mapOf("entries" to schema_40deb443901075c6, "id" to schema_d855999aed5e6438, "name" to schema_bf0b727f7b1c6d07, "refreshedAt" to schema_80c415b6e27c6ebd, "revision" to schema_bf0b727f7b1c6d07, "source" to schema_52056f3d09c28e34), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_30057dd734d040ce: RemoteSchema by lazy {
    RemoteSchema(type = "array", maxItems = 32, items = schema_7d62681c6488867d, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3008927746cc013b: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_1b3dc298a6f3cf15, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_302783bd5327b877: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_f2bb61aa3bb8d258, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_303343fe11e1bb4f: RemoteSchema by lazy {
    RemoteSchema(type = "integer", minimum = 0.0, maximum = 64.0, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_30397dadf4fa88f8: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("local")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_304430ceb5560696: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_d4a49a3cee60b0ec, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_30649f0aa1eab11a: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_5908bf4f6da10b34, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_30a537a9343bcdf7: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("file_change")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_30ad8803c938c252: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("failed", "tool"), properties = mapOf("failed" to schema_feeb8bb50144d96d, "tool" to schema_cc277bf688b969d1), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_30b422e470a61b28: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("projectLocation", "workflowId"), properties = mapOf("ghAccount" to schema_5646cf57ff3aebe0, "projectLocation" to schema_080f9cc154af9e27, "ref" to schema_36fea325bf1aca70, "workflowId" to schema_f58a8b771657d037), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_30cc89214bd9dffb: RemoteSchema by lazy {
    RemoteSchema(type = "string", minLength = 1, maxLength = 50000, unknownPolicy = RemoteUnknownFieldPolicy.STRIP, semanticIds = listOf("string.trim"), transformIds = listOf("string.trim"))
}

internal val schema_3120d80990432c9a: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("sse")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_312483d60c5a264f: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("actions", "bootId", "version"), properties = mapOf("actions" to schema_d3b15874962f1fae, "bootId" to schema_d855999aed5e6438, "version" to schema_7f9f5a0d72de0d9a), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_313744588ce712ec: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("action", "id"), properties = mapOf("action" to schema_79cc8fd8772975d2, "id" to schema_d855999aed5e6438), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3155b0e8649e47af: RemoteSchema by lazy {
    RemoteSchema(unionKind = "anyOf", options = listOf(schema_cd124b21d98c4aa2, schema_b7c373d0981a5441), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_31b0b811efe3ac2b: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_d176b9b70004b79a, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3224b2661089874d: RemoteSchema by lazy {
    RemoteSchema(unionKind = "oneOf", options = listOf(schema_e105701b122113cd, schema_c3a4dfd6503d3858, schema_f252df24b49da178), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_324df5fa323e1096: RemoteSchema by lazy {
    RemoteSchema(type = "array", maxItems = 200, items = schema_85c1db78d5c7dc29, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_32519102603d95d6: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("label")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3264c4f1e6231fa5: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("prompts", "truncated"), properties = mapOf("prompts" to schema_8103b4e6f4958c4c, "truncated" to schema_feeb8bb50144d96d), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_32773ce5899289ad: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("authorized")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_32b2db2eaac8458c: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("command"), JsonPrimitive("other")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_32c3720f649f40a1: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("model"), properties = mapOf("contextSize" to schema_bf0b727f7b1c6d07, "effort" to schema_bf0b727f7b1c6d07, "fast" to schema_feeb8bb50144d96d, "model" to schema_bf0b727f7b1c6d07, "selectionBinding" to schema_a11ab76af3bce730, "thinking" to schema_feeb8bb50144d96d), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_32dc4013a1e62ab2: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("chunkBytes", "uploadId"), properties = mapOf("chunkBytes" to schema_f58a8b771657d037, "uploadId" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_32e268a4ad7c1c3d: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("forwardId"), properties = mapOf("forwardId" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_32e823c3d8c4b6d8: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("import-session")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_33250cfe650a4571: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("id", "name"), properties = mapOf("id" to schema_36fea325bf1aca70, "name" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3328521e00056564: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("kind"), properties = mapOf("kind" to schema_0138c350a16e9103, "url" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_336de6f9a14e1623: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("list"), JsonPrimitive("remove")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_338293a42e7115a2: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("server"), properties = mapOf("projectLocation" to schema_080f9cc154af9e27, "server" to schema_c04b1452d18edb3f), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_339dd50c84bc91c2: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("action", "app", "requestId", "threadId"), properties = mapOf("action" to schema_8c2d417de56bf72a, "app" to schema_b313ad72a5d78585, "requestId" to schema_d855999aed5e6438, "threadId" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_33c56fa54b24233a: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("prNumber", "projectLocation"), properties = mapOf("forgeAccount" to schema_c2bb40b82b330cd4, "forgeRepository" to schema_36fea325bf1aca70, "prNumber" to schema_f58a8b771657d037, "projectLocation" to schema_080f9cc154af9e27, "rebase" to schema_f8b6dd8128e8bfe0), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_340c8f8b68b6e2b5: RemoteSchema by lazy {
    RemoteSchema(type = "array", maxItems = 50, items = schema_9bc1c08248602f5c, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_34136f63df3d4c70: RemoteSchema by lazy {
    RemoteSchema(type = "object", properties = mapOf("description" to schema_36fea325bf1aca70, "name" to schema_36fea325bf1aca70, "nativePluginName" to schema_36fea325bf1aca70, "nativeSkill" to schema_36fea325bf1aca70), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_343472a6ca61672a: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("disabledMcpServerNames", "disabledSkillIds", "enabled", "version"), properties = mapOf("disabledMcpServerNames" to schema_242a5ef77d1f8924, "disabledSkillIds" to schema_242a5ef77d1f8924, "enabled" to schema_a6ba34cd39bf30c5, "version" to schema_362e75234d94c7e4), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3466b9b69cc5e0cc: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("ok"), JsonPrimitive("auth-missing"), JsonPrimitive("app-not-running"), JsonPrimitive("rate-limited"), JsonPrimitive("quota-hit"), JsonPrimitive("unsupported"), JsonPrimitive("error")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3471186f1398f1d2: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("importedAt", "path"), properties = mapOf("importedAt" to schema_36fea325bf1aca70, "path" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_348882537c48186f: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("body", "prNumber", "projectLocation"), properties = mapOf("body" to schema_36fea325bf1aca70, "forgeAccount" to schema_c2bb40b82b330cd4, "forgeRepository" to schema_36fea325bf1aca70, "prNumber" to schema_f58a8b771657d037, "projectLocation" to schema_080f9cc154af9e27), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_34c6abe4c0f0f18b: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("id", "label", "selection"), properties = mapOf("brief" to schema_ba7dfbe6c754d186, "fallbacks" to schema_1a1739a8f993b2cd, "id" to schema_020cad6f356d7c67, "label" to schema_6350bebbf3d13115, "noEdits" to schema_d2dd3595e1b5e5dc, "parallel" to schema_26b4e18f34e4cea0, "selection" to schema_f6d58afb72e70c14), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_34cd5347cde0dfdc: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("operationKey", "projectId", "selections"), properties = mapOf("branch" to schema_00876431431924e0, "keepChangesInSource" to schema_feeb8bb50144d96d, "operationKey" to schema_76ba6b1ee1436f68, "projectId" to schema_36fea325bf1aca70, "selections" to schema_5f45dcab91cdaa88, "transferUncommitted" to schema_feeb8bb50144d96d), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3512bd687eb85e90: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("before"), JsonPrimitive("after")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_353203909a7d0420: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("items", "messageCount", "threadId"), properties = mapOf("items" to schema_92a6994c889049fd, "messageCount" to schema_56aa0e45cbdce0d0, "nextCursor" to schema_56aa0e45cbdce0d0, "threadId" to schema_36fea325bf1aca70), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_35421c706b792d4c: RemoteSchema by lazy {
    RemoteSchema(unionKind = "oneOf", options = listOf(schema_4093b2937e4bbe14, schema_bc854d61f3c8dc6e, schema_145d8a7cbac565e1, schema_7bae770a0efbe60b), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3544a81094481639: RemoteSchema by lazy {
    RemoteSchema(type = "object", properties = mapOf("boundedCatalogChanges" to schema_a9266ff57466f267, "browserForward" to schema_a9266ff57466f267, "bulkThreadRemoval" to schema_a9266ff57466f267, "catalogMutations" to schema_a9266ff57466f267, "chunkedAttachmentUpload" to schema_690edd43e063b547, "conversationSearch" to schema_a9266ff57466f267, "conversationSnapshots" to schema_a9266ff57466f267, "crossHostReadRelay" to schema_a9266ff57466f267, "crossHostThreadReads" to schema_a9266ff57466f267, "deviceWorkspace" to schema_c288e6607451a3b8, "experiments" to schema_a9266ff57466f267, "flatThreadReorder" to schema_a9266ff57466f267, "historyDetails" to schema_a9266ff57466f267, "memoryCatalog" to schema_a9266ff57466f267, "projectCommandResults" to schema_a9266ff57466f267, "pushRouting" to schema_a9266ff57466f267, "runtimeHistoryNotices" to schema_a9266ff57466f267, "sessionImport" to schema_a9266ff57466f267, "sshEnvironments" to schema_a9266ff57466f267, "terminalCursorSync" to schema_a9266ff57466f267, "terminalInput" to schema_a9266ff57466f267, "threadConversationReads" to schema_a9266ff57466f267, "threadForks" to schema_a9266ff57466f267, "threadHistoryResume" to schema_a9266ff57466f267, "threadLaunchMetadata" to schema_a9266ff57466f267, "threadRuntimeSelection" to schema_a9266ff57466f267, "threadTransfer" to schema_f28a72c68f9441ae), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_356ae1fc455ec4c8: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("rename")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_35962a43ae5cecce: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("pending"), JsonPrimitive("completed"), JsonPrimitive("noop")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_35c107fafb96bccf: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("home"), JsonPrimitive("back"), JsonPrimitive("enter"), JsonPrimitive("backspace")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3612d3af910be70f: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_9a86c086ebd15591, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3615f9310cd4ee9d: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_378174642bf763b3, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_362e75234d94c7e4: RemoteSchema by lazy {
    RemoteSchema(type = "string", defaultValue = JsonPrimitive("0.0.0"), minLength = 1, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_3640040845244d7d: RemoteSchema by lazy {
    RemoteSchema(type = "array", minItems = 2, maxItems = 8, items = schema_4466f7826cf86178, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_36928746a04d7d2a: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("ahead", "behind", "branch", "hasRemote", "isRepo", "remoteInfo", "staged", "totalDeletions", "totalInsertions", "tracking", "unstaged"), properties = mapOf("ahead" to schema_3d06117798bf5171, "behind" to schema_3d06117798bf5171, "branch" to schema_bf0b727f7b1c6d07, "conflictFiles" to schema_1399799a226dcc71, "detail" to schema_15cae388d0cdd5b6, "hasRemote" to schema_feeb8bb50144d96d, "headSha" to schema_bf0b727f7b1c6d07, "isRepo" to schema_feeb8bb50144d96d, "mergeInProgress" to schema_feeb8bb50144d96d, "mergeMessage" to schema_bf0b727f7b1c6d07, "remoteFetchProblem" to schema_b08369cd3fc15e4b, "remoteInfo" to schema_9d9cbc9ed0e89822, "staged" to schema_1399799a226dcc71, "totalDeletions" to schema_3d06117798bf5171, "totalInsertions" to schema_3d06117798bf5171, "tracking" to schema_bf0b727f7b1c6d07, "unstaged" to schema_1399799a226dcc71), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_369773f70316d070: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("effort", "fast"), properties = mapOf("effort" to schema_b6a98d4e6efc4f4c, "fast" to schema_b6a98d4e6efc4f4c), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_36a14ea6cf3d0316: RemoteSchema by lazy {
    RemoteSchema(type = "object", properties = mapOf("cacheRead" to schema_f696f11685898ba7, "cacheWrite" to schema_f696f11685898ba7, "input" to schema_f696f11685898ba7, "output" to schema_f696f11685898ba7, "period" to schema_776626d20373881d, "total" to schema_f696f11685898ba7), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_36b9fe91ec45bcd5: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("select")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}
