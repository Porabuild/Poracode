// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*
internal val schema_6f5cce5ce127f97f: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("observedFingerprint", "state"), properties = mapOf("observedFingerprint" to schema_d3359b6d5db5b90d, "state" to schema_f6c555fb5f1777c9), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_6f5fd1f7837ee8fe: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("read")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_6fad2fc28fc6e3d6: RemoteSchema by lazy {
    RemoteSchema(type = "array", maxItems = 2049, items = schema_fc33becf88189b03, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_6fc62da359394b16: RemoteSchema by lazy {
    RemoteSchema(unionKind = "anyOf", options = listOf(schema_57bd680f6e04d0bc, schema_b7c373d0981a5441), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_6fcb1a55c059e655: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("steer"), JsonPrimitive("queue")), defaultValue = JsonPrimitive("steer"), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_6fefd760083e3b74: RemoteSchema by lazy {
    RemoteSchema(type = "array", maxItems = 32, items = schema_a2b4a35ec5df29a7, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_700ee4302bb616f0: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("environments"), properties = mapOf("environments" to schema_e4ed0fc98f59d7f1), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_7018237b66762feb: RemoteSchema by lazy {
    RemoteSchema(unionKind = "anyOf", options = listOf(schema_6e7ffbcd75576dec, schema_b7c373d0981a5441), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_701d7d6274e152f6: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("reorder")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_70a34e3daf92f518: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("text"), JsonPrimitive("code")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_70ab564010eb05b0: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("remove-threads")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_70b9b4868567cce6: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("kind", "task"), properties = mapOf("kind" to schema_1f4518886240126e, "task" to schema_bebd5e5ed4fd9186), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_70c198324af8bd9f: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("received"), properties = mapOf("received" to schema_56aa0e45cbdce0d0), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_70e5b904af7932c1: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("worktrees"), properties = mapOf("worktrees" to schema_cd357f47aa772b6a), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_710a44b8c6fbd24e: RemoteSchema by lazy {
    RemoteSchema(type = "object", properties = mapOf("gui" to schema_e390d8acb4024d39, "terminal" to schema_e390d8acb4024d39), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_711e84b2a6817609: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("reviewers", "truncated"), properties = mapOf("reviewers" to schema_1d261f6c634ca0b3, "truncated" to schema_feeb8bb50144d96d), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_71365ae672754230: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("grantId", "outcome", "reference", "requestId", "targetThreadId", "type"), properties = mapOf("grantId" to schema_18698f782071df61, "outcome" to schema_5e11fe064b62c3aa, "reference" to schema_4bd70f73299d251a, "requestId" to schema_18698f782071df61, "targetThreadId" to schema_85c1db78d5c7dc29, "type" to schema_b812cdcb3db6c2ce), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_714864208ed5dad7: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("id", "label", "usedPercent"), properties = mapOf("breakdown" to schema_8b53a94d53ef37f5, "currency" to schema_bf0b727f7b1c6d07, "id" to schema_29b52750e42441f8, "label" to schema_bf0b727f7b1c6d07, "limit" to schema_f696f11685898ba7, "resetsAt" to schema_56aa0e45cbdce0d0, "unit" to schema_c263982707afed92, "used" to schema_f696f11685898ba7, "usedPercent" to schema_a581e67cd137ad59), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}
