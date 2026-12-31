// GENERATED FILE. Do not edit by hand.
package com.poracode.remote.v3.generated

import kotlinx.serialization.*
import kotlinx.serialization.descriptors.*
import kotlinx.serialization.encoding.*
import kotlinx.serialization.json.*
internal val schema_01dc96def3d874de: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("conflict")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_01e21946e943d3eb: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("agent"), JsonPrimitive("plan"), JsonPrimitive("autopilot")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_01f71c4e26e7ecde: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("stdio")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_0200f968d21b338b: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("ready")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_020cad6f356d7c67: RemoteSchema by lazy {
    RemoteSchema(type = "string", pattern = "^[a-z0-9][a-z0-9-]{0,31}\$", unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_02179e6a4b6545d5: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("defaultBranch", "dispatchable", "inputs", "ref", "triggers", "workflowId"), properties = mapOf("defaultBranch" to schema_bf0b727f7b1c6d07, "dispatchable" to schema_feeb8bb50144d96d, "inputs" to schema_c44733d5a3f1db00, "ref" to schema_bf0b727f7b1c6d07, "triggers" to schema_0f732b9fceb2c6ac, "workflowId" to schema_3d06117798bf5171), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_0225c590baa30ada: RemoteSchema by lazy {
    RemoteSchema(unionKind = "anyOf", options = listOf(schema_a6a17316b7dfd173, schema_b7c373d0981a5441), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_024bd48f0f66abbd: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("projectLocation", "remote", "url"), properties = mapOf("projectLocation" to schema_080f9cc154af9e27, "remote" to schema_36fea325bf1aca70, "url" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_0288aefad61e0244: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("branch", "commit", "isMain", "path"), properties = mapOf("branch" to schema_bf0b727f7b1c6d07, "commit" to schema_bf0b727f7b1c6d07, "isMain" to schema_feeb8bb50144d96d, "path" to schema_bf0b727f7b1c6d07), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_02f5d10d12c9f077: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("projectLocation", "sourceScope"), properties = mapOf("projectLocation" to schema_080f9cc154af9e27, "sourceScope" to schema_b160fc20dd335dc3), additionalAllowed = false, unknownPolicy = RemoteUnknownFieldPolicy.REJECT)
}

internal val schema_02f62ff4e29426df: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_8103808258c2d166, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_030ab3973aced8b3: RemoteSchema by lazy {
    RemoteSchema(type = "array", items = schema_60a0e6f594cb3154, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_030b737c4bdc6ca9: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("missing"), JsonPrimitive("invalid"), JsonPrimitive("timeout"), JsonPrimitive("unavailable"), JsonPrimitive("handshake"), JsonPrimitive("crashed")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_031c66420206d0f9: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("prs"), properties = mapOf("prs" to schema_8bc2611b35e1c84f), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_034741cb26a53fe4: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("remove")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_039b848cf1c1ad6c: RemoteSchema by lazy {
    RemoteSchema(type = "integer", defaultValue = JsonPrimitive(50), minimum = 1.0, maximum = 200.0, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_039f0a59e6701876: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("events"), properties = mapOf("events" to schema_d61b8c82caefd0af, "itemPresentations" to schema_ef4fe17bb351986a), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_03d8a6f1380a7b2a: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("branches", "projectLocation"), properties = mapOf("branches" to schema_515482d2104d1efa, "projectLocation" to schema_080f9cc154af9e27), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_03fdf2ff7afe440b: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("clear-group")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_040cb03c5c73150c: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("checkpoint"), properties = mapOf("checkpoint" to schema_e509a55f7abcd520), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_04569d9eea76ae2b: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("oauth-wait")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_046177e27a9f845b: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("kind", "prNumber", "projectId", "repository"), properties = mapOf("kind" to schema_90c6f83aba5be781, "prNumber" to schema_23e05d248383ea40, "projectId" to schema_36fea325bf1aca70, "repository" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_0463d43632698ad7: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("refresh_token")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_0465e7aaae9c70d7: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("value"), properties = mapOf("group" to schema_bf0b727f7b1c6d07, "name" to schema_bf0b727f7b1c6d07, "value" to schema_bf0b727f7b1c6d07), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_046f6b1ae10fa4ef: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("new-thread")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_0488c0e7c6c7a315: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("active"), JsonPrimitive("failed"), JsonPrimitive("configured")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_04de8f3da1a2ece8: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("connectTicket", "forward"), properties = mapOf("connectTicket" to schema_36fea325bf1aca70, "enterPath" to schema_36fea325bf1aca70, "forward" to schema_247ec4acb49e6522), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_04f9bb8683eeda9e: RemoteSchema by lazy {
    RemoteSchema(type = "integer", minimum = 1.0, maximum = 60000.0, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_0534fb6201293569: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("sound", "statuses"), properties = mapOf("sound" to schema_feeb8bb50144d96d, "statuses" to schema_72130deafac7a5ba), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_053ca1a8a132e83a: RemoteSchema by lazy {
    RemoteSchema(type = "array", maxItems = 500, items = schema_b83973a63f086da7, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_054db9731372b70d: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("result"), properties = mapOf("result" to schema_e6958017dac6cd3b), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_055b1746436c13e6: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("maxActiveAgentSessions", "maxActiveGenerationHelpers", "maxActiveTerminalShells"), properties = mapOf("maxActiveAgentSessions" to schema_493a9d7e2b512b64, "maxActiveGenerationHelpers" to schema_493a9d7e2b512b64, "maxActiveTerminalShells" to schema_493a9d7e2b512b64), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_056d0e3360eda9ce: RemoteSchema by lazy {
    RemoteSchema(type = "integer", minimum = 1.0, maximum = 3600000.0, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_056e1da676eab3d9: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("description", "distribution", "id", "name", "version"), properties = mapOf("authors" to schema_0f732b9fceb2c6ac, "description" to schema_36fea325bf1aca70, "distribution" to schema_97a8dc6944322187, "icon" to schema_bf0b727f7b1c6d07, "id" to schema_36fea325bf1aca70, "license" to schema_bf0b727f7b1c6d07, "name" to schema_36fea325bf1aca70, "repository" to schema_6bb6e13415c8cbba, "version" to schema_36fea325bf1aca70, "website" to schema_6bb6e13415c8cbba), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_0579a31094a2b8a7: RemoteSchema by lazy {
    RemoteSchema(type = "integer", defaultValue = JsonPrimitive(2000), minimum = 200.0, maximum = 8000.0, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_05812a27bb4846c1: RemoteSchema by lazy {
    RemoteSchema(type = "object", required = setOf("projectId"), properties = mapOf("projectId" to schema_36fea325bf1aca70), additionalAllowed = true, unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}

internal val schema_05ab37f667d37cfc: RemoteSchema by lazy {
    RemoteSchema(type = "string", literals = listOf(JsonPrimitive("MERGEABLE"), JsonPrimitive("CONFLICTING"), JsonPrimitive("UNKNOWN")), unknownPolicy = RemoteUnknownFieldPolicy.STRIP)
}
