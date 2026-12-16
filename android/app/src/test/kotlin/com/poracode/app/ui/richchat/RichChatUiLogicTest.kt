package com.poracode.app.ui.richchat

import com.poracode.app.chat.RichContentDecoder
import com.poracode.app.chat.RichItemState
import com.poracode.app.chat.RichItemTypes
import com.poracode.app.chat.RichOpenRequest
import com.poracode.app.chat.RichRequestPayload
import com.poracode.app.chat.RichRequestType
import com.poracode.app.chat.RichRuntimeItem
import com.poracode.app.chat.RichWireRequestId
import com.poracode.app.chat.readRichFixture
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.RemoteThread
import com.poracode.app.model.ThreadConfig
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RichChatUiLogicTest {
    @Test
    fun generationRemainsInterruptibleAfterSendRequestCompletesWhileTurnIsOpen() {
        assertTrue(RichChatUiLogic.generationActive(setOf("send"), hasOpenTurn = false))
        assertTrue(RichChatUiLogic.generationActive(emptySet(), hasOpenTurn = true))
        assertEquals(false, RichChatUiLogic.generationActive(emptySet(), hasOpenTurn = false))
    }

    @Test
    fun goalSelectsLatestUsablePayloadAndDeclaredActions() {
        val old = goal("old", "active", listOf("pause"))
        val latest = goal("  Ship   native chat  ", "paused", listOf("resume", "clear", "future"))
        val result = RichChatUiLogic.latestGoal(listOf(old, latest))!!
        assertEquals("Ship native chat", result.objective)
        assertEquals("paused", result.status)
        assertEquals(setOf("resume", "clear"), result.availableActions)
    }

    @Test
    fun attachmentAndRequestPayloadsUseCanonicalWireShapes() {
        val attachments = listOf(UploadedAttachment("shot.png", "image/png", "/remote/a"))
        val segments = RichChatUiLogic.attachmentSegments(attachments)!!
        assertEquals("attachment", (segments[0] as JsonObject)["kind"]?.let(::text))
        assertEquals("/remote/a", (segments[0] as JsonObject)["path"]?.let(::text))

        val id = RichWireRequestId.Text("request-a")
        val resolution = RichChatUiLogic.requestResolution(id.jsonValue, "allow")
        assertEquals("requestPermission", resolution.method)
        assertEquals("allow", (resolution.response as JsonObject)["optionId"]?.let(::text))

        val multiple = RichChatUiLogic.requestResolution(
            id.jsonValue,
            listOf("read", "write", "read"),
        )
        assertEquals("read", (multiple.response as JsonObject)["optionId"]?.let(::text))
        assertEquals(
            listOf("read", "write"),
            (multiple.response as JsonObject)["optionIds"]
                ?.let { it as JsonArray }
                ?.map(::text),
        )
    }

    @Test
    fun checkpointAndRollbackPayloadsPreserveProjectLocationAndConfig() {
        val location = PosixProjectLocation("/srv/project")
        val list = RichChatUiLogic.checkpointListPayload("thread-a", location)
        val encodedLocation = list["projectLocation"] as JsonObject
        assertEquals("posix", encodedLocation["kind"]?.let(::text))
        assertEquals("/srv/project", encodedLocation["path"]?.let(::text))

        val rollback = RichChatUiLogic.rollbackPayload(
            "thread-a",
            1,
            ThreadConfig(model = "gpt-5"),
        )
        assertEquals("1", rollback["numTurns"].toString())
        assertEquals("gpt-5", (rollback["config"] as JsonObject)["model"]?.let(::text))
    }

    @Test
    fun nestedRuntimeImageReferencesAreFoundWithoutRenderingRemoteUrls() {
        val payload = buildJsonObject {
            put(
                "result",
                buildJsonObject {
                    put(
                        "__poracodeImageRef",
                        buildJsonObject {
                            put("threadId", "thread-a")
                            put("itemId", "item-a")
                            putJsonArray("path") { add(JsonPrimitive("result")) }
                            put("mime", "image/png")
                            put("bytes", 12)
                        },
                    )
                },
            )
        }
        val images = RichChatUiLogic.images(
            RichRuntimeItem("item-a", "image_view", RichItemState.COMPLETED, payload),
        )
        assertEquals(1, images.size)
        assertTrue(images.single() is RichImageSource.Runtime)
        assertNotNull((images.single() as RichImageSource.Runtime).ref)
    }

    @Test
    fun composerDenyResolutionDeclinesApprovalBeforeFollowUp() {
        val request = RichOpenRequest(
            id = RichWireRequestId.Text("request-a"),
            threadKey = com.poracode.app.chat.RichThreadKey(
                com.poracode.app.model.ClientConnectionId("30000000-0000-4000-8000-000000000003"),
                "thread-a",
            ),
            type = RichRequestType.TOOL_CALL_APPROVAL,
            payload = RichRequestPayload(
                summary = "Run command?",
                options = listOf(
                    com.poracode.app.chat.RichRequestOption("allow", "Allow"),
                    com.poracode.app.chat.RichRequestOption("reject", "Reject"),
                ),
            ),
            receivedAtEpochMs = 0L,
        )

        val resolution = RichChatUiLogic.composerDenyResolution(request)!!
        assertEquals("reject", (resolution.response as JsonObject)["optionId"]?.let(::text))
        assertEquals("follow up", RichChatUiLogic.composerPrompt(" follow up ", emptyList()))
    }

    @Test
    fun composerPromptAllowsAnAttachmentOnlySubmission() {
        assertEquals("", RichChatUiLogic.composerPrompt("", emptyList(), hasAttachments = true))
        assertEquals(null, RichChatUiLogic.composerPrompt("  ", emptyList()))
        assertEquals("hi", RichChatUiLogic.composerPrompt(" hi ", emptyList(), hasAttachments = true))
    }

    @Test
    fun sessionActionOwnerKeyCoversEverySessionIdentityAxis() {
        val ref = com.poracode.app.model.RemoteSessionRef(
            providerSessionId = "sess-1",
            discoveredAt = "2026-10-07T00:00:00Z",
            executionIdentity = "acct-9",
        )
        val base = RemoteThread(
            id = "thread-a",
            projectId = "p",
            title = "t",
            agentKind = "devin",
            status = "working",
            attention = "idle",
            createdAt = "2026-10-07T00:00:00Z",
            updatedAt = "2026-10-07T00:00:00Z",
            agentInstanceId = "inst-1",
            presentationMode = "gui",
            sessionRef = ref,
        )

        // working→idle is the same session: the key is deliberately status-free.
        val idle = base.copy(status = "idle")
        assertEquals(
            RichChatUiLogic.sessionActionOwnerKey(base),
            RichChatUiLogic.sessionActionOwnerKey(idle),
        )

        // Every identity axis changes the owner.
        assertEquals(
            RichChatUiLogic.sessionActionOwnerKey(base),
            RichChatUiLogic.sessionActionOwnerKey(base.copy(title = "renamed")),
        )
        org.junit.Assert.assertNotEquals(
            RichChatUiLogic.sessionActionOwnerKey(base),
            RichChatUiLogic.sessionActionOwnerKey(base.copy(agentInstanceId = "inst-2")),
        )
        org.junit.Assert.assertNotEquals(
            RichChatUiLogic.sessionActionOwnerKey(base),
            RichChatUiLogic.sessionActionOwnerKey(base.copy(presentationMode = "terminal")),
        )
        org.junit.Assert.assertNotEquals(
            RichChatUiLogic.sessionActionOwnerKey(base),
            RichChatUiLogic.sessionActionOwnerKey(
                base.copy(
                    sessionRef = ref.copy(providerSessionId = "sess-2"),
                ),
            ),
        )
        org.junit.Assert.assertNotEquals(
            RichChatUiLogic.sessionActionOwnerKey(base),
            RichChatUiLogic.sessionActionOwnerKey(
                base.copy(
                    sessionRef = ref.copy(executionIdentity = "acct-10"),
                ),
            ),
        )
        org.junit.Assert.assertNotEquals(
            RichChatUiLogic.sessionActionOwnerKey(base),
            RichChatUiLogic.sessionActionOwnerKey(base.copy(agentKind = "devin:second")),
        )
        org.junit.Assert.assertNotEquals(
            RichChatUiLogic.sessionActionOwnerKey(base),
            RichChatUiLogic.sessionActionOwnerKey(null),
        )
    }

    @Test
    fun missingBackgroundTaskReportIsDetectedDespiteTheTitle() {
        val item = toolItem(
            status = "error",
            result = buildJsonObject {
                put("error", "The task ended without a completion report.")
            },
        )
        // The generic row text prefers the title, which would hide the error.
        assertEquals("Agent", RichChatUiLogic.itemText(item))
        assertTrue(RichChatUiLogic.backgroundTaskReportMissing(item))
    }

    @Test
    fun unrelatedToolErrorStaysNormal() {
        val item = toolItem(
            status = "error",
            result = buildJsonObject { put("error", "Provider-specific failure") },
        )
        assertFalse(RichChatUiLogic.backgroundTaskReportMissing(item))
        assertEquals("Agent", RichChatUiLogic.itemText(item))
    }

    @Test
    fun lateCompletionAndNullResultKeepTheNormalRowText() {
        assertFalse(
            RichChatUiLogic.backgroundTaskReportMissing(
                toolItem(status = "success", result = JsonPrimitive("done")),
            ),
        )
        assertFalse(
            RichChatUiLogic.backgroundTaskReportMissing(
                toolItem(status = "success", result = JsonNull),
            ),
        )
        assertFalse(
            RichChatUiLogic.backgroundTaskReportMissing(
                toolItem(status = "error", result = JsonNull),
            ),
        )
    }

    @Test
    fun partialOutputKeepsTheRawResultBehavior() {
        val item = toolItem(
            status = "error",
            result = buildJsonObject {
                put("error", "The task ended without a completion report.")
                put("output", "Partial work")
            },
        )
        assertFalse("an actual output result is never replaced", RichChatUiLogic.backgroundTaskReportMissing(item))
        assertEquals("Agent", RichChatUiLogic.itemText(item))
    }

    private fun toolItem(
        status: String,
        result: kotlinx.serialization.json.JsonElement = JsonNull,
    ) = RichRuntimeItem(
        id = "tool-report-missing",
        type = RichItemTypes.TOOL_CALL,
        state = RichItemState.COMPLETED,
        payload = buildJsonObject {
            put("title", "Agent")
            put("name", "Agent")
            put("status", status)
            put("result", result)
        },
    )

    private fun goal(objective: String, status: String, actions: List<String>) = RichRuntimeItem(
        id = "goal-$objective",
        type = "goal",
        state = RichItemState.COMPLETED,
        payload = buildJsonObject {
            put("objective", objective)
            put("status", status)
            putJsonArray("availableActions") { actions.forEach { action -> add(JsonPrimitive(action)) } }
        },
    )

    private fun text(value: kotlinx.serialization.json.JsonElement): String =
        (value as JsonPrimitive).content

    private fun messageItem(
        type: String,
        content: kotlinx.serialization.json.JsonArray,
        assistantText: String = "",
    ) = RichRuntimeItem(
        id = "msg-$type",
        type = type,
        state = RichItemState.COMPLETED,
        payload = buildJsonObject { put("content", content) },
        streams = if (assistantText.isEmpty()) emptyMap()
        else mapOf("assistant_text" to assistantText),
    )

    @Test
    fun fileOnlyAssistantItemProducesCardAndNoProse() {
        val item = messageItem(
            RichItemTypes.ASSISTANT_MESSAGE,
            buildJsonArray {
                add(buildJsonObject {
                    put("kind", "file")
                    put("path", "/repo/out/release.zip")
                    put("name", "release.zip")
                })
            },
        )
        assertEquals(1, RichChatUiLogic.chatFiles(item).size)
        assertEquals(
            "/repo/out/release.zip",
            RichChatUiLogic.chatFiles(item).first().path,
        )
        // File-only typed output must not duplicate prose in the body.
        assertEquals("", RichChatUiLogic.messageBody(item).trim())
    }

    @Test
    fun mixedTextAndFileKeepsProseAndCard() {
        val item = messageItem(
            RichItemTypes.ASSISTANT_MESSAGE,
            buildJsonArray {
                add(buildJsonObject {
                    put("kind", "text")
                    put("text", "Saved the archive")
                })
                add(buildJsonObject {
                    put("kind", "file")
                    put("path", "/repo/out/release.zip")
                    put("name", "release.zip")
                })
            },
        )
        assertEquals(1, RichChatUiLogic.chatFiles(item).size)
        assertTrue(RichChatUiLogic.messageBody(item).contains("Saved the archive"))
    }

    @Test
    fun unsafeHttpFileStaysTextAndNeverDownloads() {
        // A typed http(s) file link keeps ordinary text treatment; it must
        // not become a host filesystem read or a card.
        val item = messageItem(
            RichItemTypes.ASSISTANT_MESSAGE,
            buildJsonArray {
                add(buildJsonObject {
                    put("kind", "file")
                    put("path", "https://example.com/out.zip")
                    put("name", "out.zip")
                })
            },
        )
        assertTrue(RichChatUiLogic.chatFiles(item).isEmpty())
        assertTrue(RichChatUiLogic.messageBody(item).isNotEmpty())
    }

    @Test
    fun imageMimeTypedFileIsNotACard() {
        val item = messageItem(
            RichItemTypes.ASSISTANT_MESSAGE,
            buildJsonArray {
                add(buildJsonObject {
                    put("kind", "file")
                    put("path", "/repo/out/shot.PNG")
                    put("name", "shot.PNG")
                    put("mimeType", "Image/PNG")
                })
            },
        )
        assertTrue(RichChatUiLogic.chatFiles(item).isEmpty())
    }

    @Test
    fun userFileSupplementIsNotPromotedToCard() {
        val item = messageItem(
            RichItemTypes.USER_MESSAGE,
            buildJsonArray {
                add(buildJsonObject {
                    put("kind", "file")
                    put("path", "/repo/out/release.zip")
                    put("name", "release.zip")
                })
            },
        )
        assertTrue(RichChatUiLogic.chatFiles(item).isEmpty())
    }

    @Test
    fun completedTurnDurationHidesSubSecondTurns() {
        assertNull(RichChatUiLogic.completedTurnDurationParts(0))
        assertNull(RichChatUiLogic.completedTurnDurationParts(999))
        assertEquals(
            listOf(1 to RichChatUiLogic.RichDurationUnit.Second),
            RichChatUiLogic.completedTurnDurationParts(1_000),
        )
    }

    @Test
    fun completedTurnDurationUnderHourUsesMinutesAndSeconds() {
        assertEquals(
            listOf(
                59 to RichChatUiLogic.RichDurationUnit.Minute,
                59 to RichChatUiLogic.RichDurationUnit.Second,
            ),
            RichChatUiLogic.completedTurnDurationParts(3_599_000),
        )
        assertEquals(
            listOf(1 to RichChatUiLogic.RichDurationUnit.Minute),
            RichChatUiLogic.completedTurnDurationParts(60_000),
        )
        assertEquals(
            listOf(
                1 to RichChatUiLogic.RichDurationUnit.Minute,
                5 to RichChatUiLogic.RichDurationUnit.Second,
            ),
            RichChatUiLogic.completedTurnDurationParts(65_000),
        )
    }

    @Test
    fun completedTurnDurationAtHourUsesHoursAndMinutes() {
        assertEquals(
            listOf(1 to RichChatUiLogic.RichDurationUnit.Hour),
            RichChatUiLogic.completedTurnDurationParts(3_600_000),
        )
        assertEquals(
            listOf(
                2 to RichChatUiLogic.RichDurationUnit.Hour,
                5 to RichChatUiLogic.RichDurationUnit.Minute,
            ),
            RichChatUiLogic.completedTurnDurationParts(7_500_000),
        )
    }

    @Test
    fun canTruncateRejectsBlankAndLastVisibleItem() {
        assertFalse(RichChatUiLogic.canTruncate("", "item-1"))
        assertFalse(RichChatUiLogic.canTruncate("   ", "item-1"))
        assertFalse(RichChatUiLogic.canTruncate("item-1", "item-1"))
        assertFalse(RichChatUiLogic.canTruncate(" item-1 ", "item-1"))
        assertTrue(RichChatUiLogic.canTruncate("item-1", "item-2"))
        assertTrue(RichChatUiLogic.canTruncate("item-1", null))
    }

    @Test
    fun planToolMarkdownAndIconExtractCanonicalPlanCalls() {
        val handoff = RichRuntimeItem(
            id = "p-1",
            type = RichItemTypes.TOOL_CALL,
            state = RichItemState.COMPLETED,
            payload = buildJsonObject {
                put("name", "plan_handoff")
                put("title", "Plan handoff")
                put("kind", "other")
                put("args", buildJsonObject { put("plan", "## Plan\n- Step 1") })
            },
        )
        val review = RichRuntimeItem(
            id = "p-2",
            type = RichItemTypes.TOOL_CALL,
            state = RichItemState.COMPLETED,
            payload = buildJsonObject {
                put("name", "plan_review")
                put("title", "Plan review")
                put("kind", "other")
                put("args", buildJsonObject { put("reason", "Status:\n- **Done**"); put("checkpoint", 2) })
                put("result", "Plan mode is on.")
            },
        )
        val mcpPlan = RichRuntimeItem(
            id = "p-3",
            type = RichItemTypes.TOOL_CALL,
            state = RichItemState.COMPLETED,
            payload = buildJsonObject {
                put("name", "plan_review")
                put("serverId", "fixture")
                put("args", buildJsonObject { put("reason", "MCP") })
            },
        )
        val blankPlan = RichRuntimeItem(
            id = "p-4",
            type = RichItemTypes.TOOL_CALL,
            state = RichItemState.COMPLETED,
            payload = buildJsonObject {
                put("name", "plan_handoff")
                put("args", buildJsonObject { put("plan", "   ") })
            },
        )

        assertEquals("## Plan\n- Step 1", RichChatUiLogic.planToolMarkdown(handoff))
        val reviewBody = RichChatUiLogic.planToolBody(review)
        assertEquals("Status:\n- **Done**", reviewBody?.markdown)
        assertNotNull(reviewBody?.extraArgsJson)
        assertEquals(buildJsonObject { put("checkpoint", 2) }, RemoteJson.parseToJsonElement(reviewBody!!.extraArgsJson!!))
        assertEquals("Plan mode is on.", reviewBody.resultText)
        assertNull(RichChatUiLogic.planToolMarkdown(mcpPlan))
        assertNull(RichChatUiLogic.planToolMarkdown(blankPlan))
        assertEquals(RichItemTypes.PLAN, activityIconKey(handoff))
        assertEquals(RichItemTypes.PLAN, activityIconKey(review))
        assertEquals(RichItemTypes.MCP_TOOL_CALL, activityIconKey(mcpPlan))

        val fixture = readRichFixture("rich-plan-tool-body.json")
        assertEquals("1", fixture.getValue("version").jsonPrimitive.content)
        for (value in fixture.getValue("cases").jsonArray) {
            val row = value.jsonObject
            val caseName = row.getValue("name").jsonPrimitive.content
            val item = RichContentDecoder.decodePersistedItems(JsonArray(listOf(row.getValue("item"))))!!.single()
            val body = RichChatUiLogic.planToolBody(item)
            val expectedMarkdown = (row["markdown"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            if (expectedMarkdown == null) {
                assertNull(caseName, body)
            } else {
                assertEquals(caseName, expectedMarkdown, body?.markdown)
                val expectedExtra = row["extraArgs"] as? JsonObject
                if (expectedExtra == null) {
                    assertNull(caseName, body?.extraArgsJson)
                } else {
                    assertNotNull(caseName, body?.extraArgsJson)
                    assertEquals(caseName, expectedExtra, RemoteJson.parseToJsonElement(body!!.extraArgsJson!!))
                }
            }
        }

        val segments = activitySummarySegments(
            listOf(
                com.poracode.app.chat.RichVisibleTimelineNode(handoff, emptyList()),
                com.poracode.app.chat.RichVisibleTimelineNode(review, emptyList()),
            ),
        )
        assertEquals(1, segments.size)
        assertEquals(RichItemTypes.PLAN, segments.single().iconKey)
        assertEquals(2, segments.single().count)
    }
}
