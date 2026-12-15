package com.poracode.app.ui.components

import com.poracode.app.model.GitStateJsonAdapter
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.ui.home.HomeQuickComposeCatalog
import com.poracode.app.ui.richchat.RichChatComposerControlCatalog
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Mirrors `src/shared/agents/permissionModes.test.ts` and the desktop composer
 * shaping in `permissionModeControls.test.ts`: Auto/Trusted classification,
 * visible options, the Trusted toggle, and default resolution are all driven
 * by the advertised capabilities.
 */
class PermissionModesTest {
    // A provider with restricted modes, an Auto mode, and a full bypass.
    private val withAuto = caps(
        """{"approvalPolicies":[{"id":"default","label":"Default"},{"id":"auto","label":"Auto mode"},
          {"id":"acceptEdits","label":"Accept Edits"},{"id":"dontAsk","label":"Don't Ask"},
          {"id":"bypassPermissions","label":"Bypass Permissions"}],
          "defaultApprovalPolicy":"default",
          "bypassPermissions":{"approvalPolicy":"bypassPermissions"},
          "autoApproval":{"approvalPolicy":"auto"}}""",
    )

    // A provider whose only non-restricted mode is the full bypass.
    private val trustedOnly = caps(
        """{"approvalPolicies":[{"id":"default","label":"Default"},{"id":"acceptEdits","label":"Accept Edits"},
          {"id":"bypassPermissions","label":"Bypass Permissions"}],
          "defaultApprovalPolicy":"acceptEdits",
          "bypassPermissions":{"approvalPolicy":"bypassPermissions"}}""",
    )

    private val codexLike = caps(
        """{"approvalPolicies":[{"id":"on-request","label":"On Request"},{"id":"never","label":"Never Ask"}],
          "sandboxModes":[{"id":"workspace-write","label":"Workspace Write"},{"id":"read-only","label":"Read Only"},
            {"id":"danger-full-access","label":"Full Access"}],
          "defaultApprovalsReviewer":"auto_review",
          "bypassPermissions":{"approvalPolicy":"never","sandboxMode":"danger-full-access"},
          "autoApproval":{"approvalPolicy":"on-request","approvalsReviewer":"auto_review","sandboxMode":"workspace-write"}}""",
    )

    @Test
    fun classifiesAutoTrustedAndRestrictedPolicies() {
        assertEquals(PermissionModeKind.AUTO, PermissionModes.classify(withAuto, "auto"))
        assertEquals(PermissionModeKind.TRUSTED, PermissionModes.classify(withAuto, "bypassPermissions"))
        // Don't Ask is in the shared bypass vocabulary but is not the provider's bypass.
        assertEquals(PermissionModeKind.RESTRICTED, PermissionModes.classify(withAuto, "dontAsk"))
        assertEquals(PermissionModeKind.RESTRICTED, PermissionModes.classify(withAuto, "default"))
        assertEquals(PermissionModeKind.RESTRICTED, PermissionModes.classify(withAuto, null))
    }

    @Test
    fun honorsADeclaredBypassWhoseIdLooksLikeAnotherProvidersAuto() {
        val declared = caps(
            """{"approvalPolicies":[{"id":"default","label":"Default"},{"id":"never","label":"Ask When Needed"},
              {"id":"auto","label":"Trusted"}],
              "bypassPermissions":{"approvalPolicy":"auto","preferDeclaredApprovalPolicy":true},
              "autoApproval":{"approvalPolicy":"never"}}""",
        )
        assertEquals("auto", PermissionModes.trustedApprovalPolicy(declared))
        assertEquals(PermissionModeKind.AUTO, PermissionModes.classify(declared, "never"))
        assertEquals(PermissionModeKind.TRUSTED, PermissionModes.classify(declared, "auto"))
    }

    @Test
    fun ignoresAnAutoDeclarationTheSurfaceDoesNotAdvertise() {
        val missing = JsonObject(trustedOnly + ("autoApproval" to caps("""{"approvalPolicy":"auto"}""")))
        assertNull(PermissionModes.autoApproval(missing))
        assertEquals(PermissionModeKind.RESTRICTED, PermissionModes.classify(missing, "auto"))
    }

    @Test
    fun classifiesCompleteConfigsAgainstDeclaredReviewerAndSandboxLayers() {
        fun kind(policy: String, reviewer: String? = null, sandbox: String?) =
            PermissionModes.classify(codexLike, policy, reviewer, sandbox)
        assertEquals(PermissionModeKind.AUTO, kind("on-request", "auto_review", "workspace-write"))
        // An absent reviewer is the provider's default reviewer.
        assertEquals(PermissionModeKind.AUTO, kind("on-request", sandbox = "workspace-write"))
        assertEquals(PermissionModeKind.RESTRICTED, kind("on-request", "user", "workspace-write"))
        assertEquals(PermissionModeKind.RESTRICTED, kind("on-request", sandbox = "read-only"))
        assertEquals(PermissionModeKind.TRUSTED, kind("never", sandbox = "danger-full-access"))
        assertEquals(PermissionModeKind.RESTRICTED, kind("never", sandbox = "read-only"))
        // An omitted sandboxModes list accepts any declared sandbox, so declared
        // Auto/Trusted sandboxes still have to match.
        val withoutSandboxList = JsonObject(codexLike - "sandboxModes")
        assertEquals(
            PermissionModeKind.TRUSTED,
            PermissionModes.classify(withoutSandboxList, "never", null, "danger-full-access"),
        )
        assertEquals(
            PermissionModeKind.RESTRICTED,
            PermissionModes.classify(withoutSandboxList, "never", null, "read-only"),
        )
        assertEquals(
            PermissionModeKind.RESTRICTED,
            PermissionModes.classify(withoutSandboxList, "on-request", "auto_review", "read-only"),
        )
    }

    @Test
    fun showsOnlyAutoAndTrustedByDefaultKeepingAdvertisedOrder() {
        assertEquals(listOf("auto", "bypassPermissions"), visible(withAuto, "auto", showAll = false))
    }

    @Test
    fun keepsTheThreadsCurrentRestrictedPolicySoItsPostureStaysVisible() {
        assertEquals(
            listOf("auto", "acceptEdits", "bypassPermissions"),
            visible(withAuto, "acceptEdits", showAll = false),
        )
    }

    @Test
    fun showsEveryModeWhenTheSettingIsOn() {
        assertEquals(
            listOf("default", "auto", "acceptEdits", "dontAsk", "bypassPermissions"),
            visible(withAuto, "auto", showAll = true),
        )
    }

    @Test
    fun neverEmptiesAPickerForAProviderWithoutAutoOrTrusted() {
        val neither = caps(
            """{"approvalPolicies":[{"id":"default","label":"Default"},{"id":"acceptEdits","label":"Accept Edits"}]}""",
        )
        assertEquals(listOf("default", "acceptEdits"), visible(neither, "default", showAll = false))
    }

    @Test
    fun movesAHiddenDefaultToTrustedWhenDeclaredElseAuto() {
        assertEquals("bypassPermissions", PermissionModes.composerDefaultApprovalPolicy(withAuto, showAll = false))
        assertEquals("bypassPermissions", PermissionModes.composerDefaultApprovalPolicy(trustedOnly, showAll = false))
        val autoOnly = JsonObject(
            withAuto - "bypassPermissions" + (
                "approvalPolicies" to RemoteJson.parseToJsonElement(
                    """[{"id":"default","label":"Default"},{"id":"auto","label":"Auto mode"}]""",
                )
            ),
        )
        assertEquals("auto", PermissionModes.composerDefaultApprovalPolicy(autoOnly, showAll = false))
    }

    @Test
    fun keepsTheProviderDefaultWhenVisibleOrTheSettingIsOn() {
        assertEquals("default", PermissionModes.composerDefaultApprovalPolicy(withAuto, showAll = true))
        val autoDefault = JsonObject(withAuto + ("defaultApprovalPolicy" to RemoteJson.parseToJsonElement("\"auto\"")))
        assertEquals("auto", PermissionModes.composerDefaultApprovalPolicy(autoDefault, showAll = false))
        val trustedDefault = JsonObject(
            withAuto + ("defaultApprovalPolicy" to RemoteJson.parseToJsonElement("\"bypassPermissions\"")),
        )
        assertEquals("bypassPermissions", PermissionModes.composerDefaultApprovalPolicy(trustedDefault, showAll = false))
        assertNull(PermissionModes.composerDefault(withAuto, showAll = true))
    }

    @Test
    fun appliesTrustedElseAutoPostureAndFallbackCompanions() {
        val layered = JsonObject(
            codexLike + caps(
                """{"defaultApprovalPolicy":"untrusted","defaultApprovalsReviewer":"user","defaultSandboxMode":"read-only"}""",
            ),
        )
        assertEquals(
            PermissionPosture("never", sandboxMode = "danger-full-access", approvalsReviewer = null),
            PermissionModes.composerDefault(layered, showAll = false),
        )
        val enterprise = JsonObject(
            layered + caps(
                """{"sandboxModes":[{"id":"workspace-write","label":"Workspace Write"},{"id":"read-only","label":"Read Only"}]}""",
            ),
        )
        assertNull(PermissionModes.trustedApprovalPolicy(enterprise))
        assertEquals(
            PermissionPosture("on-request", sandboxMode = "workspace-write", approvalsReviewer = "auto_review"),
            PermissionModes.composerDefault(enterprise, showAll = false),
        )
    }

    @Test
    fun newDraftsStartOnTrustedElseAutoUnlessAllModesAreShown() {
        assertEquals("bypassPermissions", homeCatalog(withAuto).normalize(ThreadConfig(model = "model")).approvalPolicy)
        assertEquals(
            "bypassPermissions",
            homeCatalog(trustedOnly).normalize(ThreadConfig(model = "model")).approvalPolicy,
        )
        assertNull(homeCatalog(withAuto, showAll = true).normalize(ThreadConfig(model = "model")).approvalPolicy)
        // A saved restricted choice is the user's own and is kept.
        assertEquals(
            "acceptEdits",
            homeCatalog(withAuto).normalize(ThreadConfig(model = "model", approvalPolicy = "acceptEdits")).approvalPolicy,
        )

        val codexTrusted = JsonObject(
            codexLike - "defaultApprovalsReviewer" + caps(
                """{"defaultApprovalPolicy":"never","defaultSandboxMode":"danger-full-access"}""",
            ),
        )
        for (showAll in listOf(false, true)) {
            val normalized = homeCatalog(codexTrusted, showAll = showAll).normalize(ThreadConfig(model = "model"))
            assertEquals("never", normalized.approvalPolicy)
            assertEquals("danger-full-access", normalized.sandboxMode)
        }
    }

    @Test
    fun composerOffersAutoAndTrustedOrCollapsesToATrustedToggle() {
        val auto = richCatalog(withAuto).permissionModes
        assertSame(PermissionControl.Picker, auto.control)
        val current = ThreadConfig(model = "model", approvalPolicy = "auto")
        assertEquals(listOf("auto", "bypassPermissions"), auto.visible(listOf("default", "auto", "acceptEdits", "dontAsk", "bypassPermissions"), current) { it })

        val toggle = richCatalog(trustedOnly).permissionModes
        // The off state falls back to the provider's restricted default.
        assertEquals(PermissionControl.TrustedToggle("bypassPermissions", "acceptEdits"), toggle.control)
        var configuration = ThreadConfig(model = "model", approvalPolicy = "default")
        assertFalse(toggle.isTrustedSelected(configuration))
        configuration = toggle.applyTrusted(configuration, isOn = true)
        assertEquals("bypassPermissions", configuration.approvalPolicy)
        assertTrue(toggle.isTrustedSelected(configuration))
        configuration = toggle.applyTrusted(configuration, isOn = false)
        assertEquals("acceptEdits", configuration.approvalPolicy)
        assertSame(PermissionControl.Picker, richCatalog(trustedOnly, showAll = true).permissionModes.control)
    }

    @Test
    fun autoSelectionAppliesItsDeclaredReviewerAndSandbox() {
        val layered = JsonObject(
            codexLike + caps("""{"defaultApprovalsReviewer":"user","defaultSandboxMode":"read-only"}"""),
        )
        val modes = richCatalog(layered).permissionModes
        val auto = modes.apply(ThreadConfig(model = "model", approvalPolicy = "never"), "on-request")
        assertEquals("auto_review", auto.approvalsReviewer)
        assertEquals("workspace-write", auto.sandboxMode)
        val trusted = modes.apply(auto, "never")
        assertEquals("danger-full-access", trusted.sandboxMode)
        assertEquals("", trusted.approvalsReviewer)
        assertTrue(modes.isTrustedSelected(trusted))
        // An unadvertised policy changes nothing.
        assertSame(trusted, modes.apply(trusted, "future"))

        // Layered configs with mismatched companions are not marked selected as Auto or Trusted.
        val userReviewed = ThreadConfig(
            approvalPolicy = "on-request",
            approvalsReviewer = "user",
            sandboxMode = "workspace-write",
        )
        assertFalse(modes.isOptionSelected("on-request", userReviewed))
        val readOnlyNever = ThreadConfig(
            approvalPolicy = "never",
            sandboxMode = "read-only",
        )
        assertFalse(modes.isOptionSelected("never", readOnlyNever))
        assertTrue(modes.isOptionSelected("on-request", auto))
        assertTrue(modes.isOptionSelected("never", trusted))

        val codexTrusted = JsonObject(
            codexLike - "defaultApprovalsReviewer" + caps(
                """{"approvalPolicies":[{"id":"on-request","label":"On Request"},{"id":"untrusted","label":"Untrusted"},{"id":"never","label":"Never Ask"}],
                  "defaultApprovalPolicy":"never","defaultSandboxMode":"danger-full-access"}""",
            ),
        )
        val codexModes = richCatalog(codexTrusted, showAll = true).permissionModes
        val backToAuto = codexModes.apply(ThreadConfig(model = "model", approvalPolicy = "never", sandboxMode = "danger-full-access"), "on-request")
        assertEquals("auto_review", backToAuto.approvalsReviewer)
        assertEquals("workspace-write", backToAuto.sandboxMode)
        val backToTrusted = codexModes.apply(backToAuto, "never")
        assertEquals("", backToTrusted.approvalsReviewer)
        assertEquals("danger-full-access", backToTrusted.sandboxMode)
        val switchedToRestricted = codexModes.apply(backToAuto, "untrusted")
        assertEquals("", switchedToRestricted.approvalsReviewer)
        assertTrue(switchedToRestricted.sandboxMode != "danger-full-access")
    }

    private fun caps(raw: String): JsonObject = RemoteJson.parseToJsonElement(raw) as JsonObject

    private fun visible(capabilities: JsonObject, current: String?, showAll: Boolean): List<String> =
        PermissionModes.visibleApprovalPolicies(
            capabilities,
            PermissionModes.optionIds(capabilities["approvalPolicies"]),
            current,
            showAll,
        ) { it }

    private fun agent(capabilities: JsonObject) = GitStateJsonAdapter.decodeAgentStatus(
        caps(
            """{"kind":"fixture","label":"Fixture","installed":true,"authState":"authenticated",
              "capabilities":${JsonObject(capabilities + ("models" to RemoteJson.parseToJsonElement("""[{"id":"model","label":"Model"}]""")))}}""",
        ),
    ) ?: error("fixture did not decode")

    private fun homeCatalog(capabilities: JsonObject, showAll: Boolean = false) = HomeQuickComposeCatalog(
        agent(capabilities),
        ThreadPresentationMode.Gui,
        ThreadConfig(model = "model"),
        showAllPermissionModes = showAll,
    )

    private fun richCatalog(capabilities: JsonObject, showAll: Boolean = false) = RichChatComposerControlCatalog(
        agent(capabilities),
        ThreadConfig(model = "model"),
        showAllPermissionModes = showAll,
    )
}
