package com.poracode.app.ui.richchat

import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichRequestOption
import com.poracode.app.chat.RichRequestPayload
import com.poracode.app.chat.RichRequestType
import com.poracode.app.chat.RichThreadKey
import com.poracode.app.chat.RichWireRequestId
import com.poracode.app.model.ClientConnectionId
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RichRequestFormModelTest {
    private val key = RichThreadKey(ClientConnectionId("00000000-0000-0000-0000-000000000001"), "thread-1")

    @Test
    fun parsesPermissionDetailsIntoStructuredFieldsInsteadOfRawJson() {
        val details = buildJsonObject {
            put("toolName", "Bash")
            put(
                "input",
                buildJsonObject {
                    put("command", "git status --short")
                    put("cwd", "/repo")
                },
            )
            put("reason", "Inspect modified files")
        }
        val fields = PermissionDetailsSummary.parse(details)
        assertEquals(listOf("Command", "Tool", "Working directory", "Reason"), fields.map { it.label })
        assertEquals("git status --short", fields.first().value)
        assertTrue(fields.first().monospace)
    }

    @Test
    fun parsesMcpElicitationSchemaAndBuildsAcceptResolution() {
        val request = RichOpenRequest(
            id = RichWireRequestId.Text("req-1"),
            threadKey = key,
            type = RichRequestType.TOOL_USER_INPUT,
            payload = RichRequestPayload(
                summary = "Configure deployment",
                details = buildJsonObject {
                    put(
                        "mcpElicitation",
                        buildJsonObject {
                            put("mode", "form")
                            put("message", "Choose environment")
                            put("serverName", "deploy-mcp")
                            put(
                                "requestedSchema",
                                buildJsonObject {
                                    put("type", "object")
                                    put("required", buildJsonArray { add(kotlinx.serialization.json.JsonPrimitive("env")) })
                                    put(
                                        "properties",
                                        buildJsonObject {
                                            put(
                                                "env",
                                                buildJsonObject {
                                                    put("title", "Environment")
                                                    put(
                                                        "enum",
                                                        buildJsonArray {
                                                            add(kotlinx.serialization.json.JsonPrimitive("staging"))
                                                            add(kotlinx.serialization.json.JsonPrimitive("prod"))
                                                        },
                                                    )
                                                },
                                            )
                                            put(
                                                "dryRun",
                                                buildJsonObject {
                                                    put("type", "boolean")
                                                    put("title", "Dry run")
                                                    put("default", true)
                                                },
                                            )
                                        },
                                    )
                                },
                            )
                        },
                    )
                },
            ),
            receivedAtEpochMs = 1L,
        )

        val model = RichRequestFormModel.parse(request)
        assertNotNull(model)
        assertEquals(RichRequestFormResponseKind.Elicitation, model!!.kind)
        assertEquals("deploy-mcp", model.source)
        assertEquals(2, model.fields.size)

        val resolution = model.buildSubmitResolution(
            request = request,
            textValues = emptyMap(),
            choiceValues = mapOf("env" to setOf("staging")),
            toggleValues = mapOf("dryRun" to false),
        )
        assertEquals("requestPermission", resolution.method)
        val responseObj = resolution.response.jsonObject
        assertEquals("accept", responseObj["action"]?.jsonPrimitive?.content)
        val content = responseObj["content"]?.jsonObject
        assertEquals("staging", content?.get("env")?.jsonPrimitive?.content)
        assertEquals("false", content?.get("dryRun")?.jsonPrimitive?.content)
    }

    @Test
    fun extractsPlanApprovalDetailsFromExitPlanModeRequest() {
        val request = RichOpenRequest(
            id = RichWireRequestId.Text("plan-1"),
            threadKey = key,
            type = RichRequestType.TOOL_CALL_APPROVAL,
            payload = RichRequestPayload(
                summary = "Approve plan",
                details = buildJsonObject {
                    put("toolName", "ExitPlanMode")
                    put(
                        "input",
                        buildJsonObject {
                            put("plan", "# Plan\n- Step 1\n- Step 2")
                            put("planFilePath", "docs/plan.md")
                        },
                    )
                },
            ),
            receivedAtEpochMs = 2L,
        )
        val options = listOf(
            RichRequestOption("approve", "Approve"),
            RichRequestOption("revise", "Keep planning"),
        )
        val plan = RichPlanApprovalDetails.extract(request, options)
        assertNotNull(plan)
        assertEquals("# Plan\n- Step 1\n- Step 2", plan!!.planMarkdown)
        assertEquals("docs/plan.md", plan.planFilePath)
        assertEquals("approve", plan.approveOptionId)
        assertEquals("revise", plan.revisionOptionId)
    }
}
