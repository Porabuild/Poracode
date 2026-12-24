package com.poracode.app.ui.home

import com.poracode.app.model.RemoteThread
import com.poracode.app.ui.richchat.handoffRuntimes
import com.poracode.app.ui.richchat.isHandoffCandidate
import com.poracode.app.model.AgentStatusEntry
import com.poracode.app.model.GitMutationOutcome
import com.poracode.app.model.GitStateJsonAdapter
import com.poracode.app.model.PosixProjectLocation
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.RemoteProject
import com.poracode.app.model.ThreadConfig
import com.poracode.app.model.WslProjectLocation
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.model.threads.ThreadPresentationMode
import com.poracode.app.session.replay.HostReplayCacheUi
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeQuickComposeCatalogTest {
    @Test
    fun newThreadChoicesKeepAllThreeGrokBuildRuntimeIdentities() {
        val raw = """{
          "kind":"grok:work","label":"Grok Build Work","installed":true,"authState":"authenticated",
          "capabilities":{
            "presentationModes":["terminal","gui"],
            "presentationCapabilities":{"terminal":{"runtimeLabel":"CLI","models":[{"id":"shared","label":"CLI model"}]}}
          },
          "runtimeVariants":{
            "acp":{"installed":true,"authState":"authenticated","presentationMode":"gui","capabilities":{"models":[{"id":"shared","label":"ACP model"}]}},
            "sdk":{"installed":true,"authState":"authenticated","presentationMode":"gui","capabilities":{"models":[{"id":"shared","label":"SDK model"}]}}
          }
        }"""
        val grok = status(raw)
        assertEquals(listOf(HomeQuickComposeOption("grok:work", "Grok Build Work")),
            homeQuickComposeAgentOptions(listOf(grok), ThreadPresentationMode.Gui))
        val choices = homeQuickComposeRuntimes(grok)
        assertEquals(listOf("cli", "acp", "sdk"), choices.map { it.id })
        for (runtime in choices) {
            val seed = ThreadConfig(model = "shared", runtimeVariant = runtime.variant)
            val catalog = HomeQuickComposeCatalog(grok, runtime.mode, seed)
            assertEquals("${runtime.id.uppercase()} model", catalog.models.single().label)
            assertEquals(runtime.variant, catalog.applyModel(seed, "shared").runtimeVariant)
            assertEquals(runtime.variant, seed.toJsonObject()["runtimeVariant"]?.jsonPrimitive?.content)
        }
        for (source in choices) {
            val thread = RemoteThread(
                id = "source", projectId = "project", title = "Source", agentKind = grok.kind,
                config = ThreadConfig(runtimeVariant = source.variant), status = "idle", attention = "none",
                presentationMode = source.mode.wireValue, createdAt = "2026-01-01", updatedAt = "2026-01-01",
            )
            assertTrue(isHandoffCandidate(thread, grok))
            assertEquals(choices.filter { it != source }, handoffRuntimes(thread, grok))
        }
        val personal = status(raw.replace("grok:work", "grok:personal")
            .replace(
                """"sdk":{"installed":true,"authState":"authenticated"""",
                """"sdk":{"installed":true,"authState":"missing"""",
            ))
        assertEquals(listOf("cli", "acp"), homeQuickComposeRuntimes(personal).map { it.id })
        val aliased = status(
            """{"kind":"modern:work","label":"Modern Work","installed":true,"authState":"authenticated","legacyKinds":["legacy"]}""",
        )
        assertEquals("modern:work", canonicalHomeQuickComposeKind("legacy:work", listOf(aliased)))
        assertEquals("unknown:work", canonicalHomeQuickComposeKind("unknown:work", listOf(aliased)))
    }

    @Test
    fun declaredPermissionDefaultAppliesOnlyWhenNoPolicyIsSaved() {
        val agent = status("""{
          "kind":"fixture","label":"Fixture","installed":true,"authState":"authenticated",
          "capabilities":{"models":[{"id":"model","label":"Model"}],
            "approvalPolicies":[{"id":"default","label":"Default"},{"id":"auto","label":"Never Ask"}],
            "defaultApprovalPolicy":"auto",
            "bypassPermissions":{"approvalPolicy":"auto","preferDeclaredApprovalPolicy":true}}
        }""")
        val catalog = HomeQuickComposeCatalog(agent, ThreadPresentationMode.Gui, ThreadConfig(model = "model"))
        assertEquals("auto", catalog.normalize(ThreadConfig(model = "model")).approvalPolicy)
        assertEquals("default", catalog.normalize(ThreadConfig(model = "model", approvalPolicy = "default")).approvalPolicy)
    }

    @Test
    fun unsupportedSurfaceApprovalPolicyFallsBackToComposerDefaultInsteadOfFirstRestricted() {
        val agent = status("""{
          "kind":"fixture","label":"Fixture","installed":true,"authState":"authenticated",
          "capabilities":{"models":[{"id":"model","label":"Model"}],
            "approvalPolicies":[
              {"id":"default","label":"Default"},
              {"id":"auto","label":"Auto"},
              {"id":"never","label":"Trusted"}
            ],
            "sandboxModes":[
              {"id":"workspace-write","label":"Workspace"},
              {"id":"danger-full-access","label":"Full Access"}
            ],
            "defaultApprovalPolicy":"never",
            "defaultSandboxMode":"danger-full-access",
            "bypassPermissions":{"approvalPolicy":"never","sandboxMode":"danger-full-access"},
            "autoApproval":{"approvalPolicy":"auto","approvalsReviewer":"auto_review","sandboxMode":"workspace-write"}}
        }""")
        val catalog = HomeQuickComposeCatalog(agent, ThreadPresentationMode.Gui, ThreadConfig(model = "model"))
        val normalized = catalog.normalize(
            ThreadConfig(
                model = "model",
                approvalPolicy = "yolo",
                approvalsReviewer = "auto_review",
                sandboxMode = "workspace-write",
            ),
        )
        assertEquals("never", normalized.approvalPolicy)
        assertEquals("danger-full-access", normalized.sandboxMode)
        assertNull(normalized.approvalsReviewer)
    }
    @Test
    fun contextWindowsKeepTheModelDefaultAndSavedSelection() {
        val agent = status("""{
          "kind":"provider","label":"Provider","installed":true,"authState":"authenticated",
          "capabilities":{"models":[{"id":"wide","label":"Wide"}],
            "contextSizes":[{"id":"200k","label":"200k"},{"id":"400k","label":"400k"},{"id":"512k","label":"512k"},{"id":"1m","label":"1M"}],
            "modelContextSizes":{"wide":["1m","400k","512k"]},"defaultContextSize":"200k"}
        }""")
        val catalog = HomeQuickComposeCatalog(agent, ThreadPresentationMode.Gui, ThreadConfig(model = "wide"))
        assertEquals(listOf("1m", "400k", "512k"), catalog.contextOptions("wide").map { it.id })
        assertEquals("1m", catalog.applyModel(ThreadConfig(model = "wide"), "wide").contextSize)
        assertEquals("400k", catalog.applyModel(ThreadConfig(model = "wide", contextSize = "400k"), "wide").contextSize)
        assertEquals("512k", catalog.applyModel(ThreadConfig(model = "wide", contextSize = "512k"), "wide").contextSize)
    }

    @Test
    fun newChatStatesTheDefaultsTheHostDeclares() {
        val agent = status("""{
          "kind":"provider","label":"Provider","installed":true,"authState":"authenticated",
          "capabilities":{
            "models":[{"id":"big","label":"Big"},{"id":"small","label":"Small"},{"id":"plain","label":"Plain"}],
            "efforts":["low","medium","high"],
            "modelEfforts":{"small":["low"],"plain":[]},
            "defaultEffort":"medium",
            "contextSizes":["200k","1m"],
            "modelContextSizes":{"big":["1m","200k"]},
            "defaultContextSize":"200k"}
        }""")
        val catalog = HomeQuickComposeCatalog(agent, ThreadPresentationMode.Gui, ThreadConfig(model = "big"))
        fun started(config: ThreadConfig) = catalog.withDefaults(config).let { it.effort to it.contextSize }

        assertEquals("medium" to "1m", started(ThreadConfig(model = "big")))
        assertEquals("low" to "200k", started(ThreadConfig(model = "small")))
        assertEquals(null to "200k", started(ThreadConfig(model = "plain")))
        assertEquals("high" to "200k", started(ThreadConfig(model = "big", effort = "high", contextSize = "200k")))
    }

    @Test
    fun presentationScopedCapabilitiesDriveSafeModelControls() {
        val status = status(
            """
            {
              "kind":"provider","label":"Provider","installed":true,
              "authState":"authenticated","envKind":"posix",
              "capabilities":{
                "models":[{"id":"terminal-model","label":"Terminal"}],
                "presentationModes":["terminal","gui"],
                "presentationCapabilities":{"gui":{
                  "models":[
                    {"id":"gui-a","label":"GUI A"},
                    {"id":"gui-b","label":"GUI B"}
                  ],
                  "efforts":["low","high"],
                  "modelEfforts":{"gui-a":["low"],"gui-b":["high"]},
                  "defaultEffort":"high",
                  "contextSizes":["short","long"],
                  "modelContextSizes":{"gui-a":["short"],"gui-b":["long"]},
                  "fastModels":["gui-a"],
                  "thinkingModels":["gui-b"],
                  "approvalPolicies":[{"id":"default","label":"Default"},{"id":"never","label":"Full access"}],
                  "slashCommands":[{
                    "id":"review","label":"Review","section":"skills",
                    "skillName":"Review","skillInvocation":"/review",
                    "skillProvider":"local","skillScope":"project"
                  }]
                }}
              }
            }
            """,
        )
        val catalog = HomeQuickComposeCatalog(
            status,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "gui-a"),
        )

        assertEquals(listOf("gui-a", "gui-b"), catalog.models.map { it.id })
        assertEquals(listOf("low"), catalog.effortOptions("gui-a").map { it.id })
        assertEquals(listOf("long"), catalog.contextOptions("gui-b").map { it.id })
        assertEquals(listOf("default", "never"), catalog.approvalPolicies.map { it.id })
        assertTrue(catalog.supportsFast("gui-a"))
        assertFalse(catalog.supportsFast("gui-b"))
        assertTrue(catalog.supportsThinking("gui-b"))
        assertEquals("/review", catalog.slashCommands.single().invocation)
        assertEquals("Review", catalog.slashCommands.single().skill?.name)

        val changed = catalog.applyModel(
            ThreadConfig(
                model = "gui-a",
                effort = "low",
                contextSize = "short",
                fast = true,
                thinking = false,
            ),
            "gui-b",
        )
        assertEquals("gui-b", changed.model)
        assertEquals("high", changed.effort)
        assertEquals("long", changed.contextSize)
        assertFalse(changed.fast == true)
        assertFalse(changed.thinking == true)
    }

    @Test
    fun wslAgentsAreFilteredToTheProjectDistro() {
        val ubuntu = status("codex", AgentStatusEntry.ENV_WSL, "Ubuntu", "Ubuntu")
        val debian = status("codex", AgentStatusEntry.ENV_WSL, "Debian", "Debian")
        val replay = HostReplayCacheUi(
            agentWslStatuses = listOf(ubuntu, debian),
            agentWslLoaded = true,
        )

        assertEquals(
            listOf("Debian"),
            homeQuickComposeAgents(
                WslProjectLocation(
                    distro = "Debian",
                    linuxPath = "/srv/project",
                    uncPath = "\\\\wsl$\\Debian\\srv\\project",
                ),
                replay,
                ThreadPresentationMode.Gui,
            ).map { it.label },
        )
    }

    @Test
    fun legacyPosixAgentStatusRemainsEligibleForBothPresentationModes() {
        val legacy = status("codex", "", "", "Codex")
        val replay = HostReplayCacheUi(agentMergedStatuses = mapOf(legacy.identityKey to legacy))

        assertEquals(
            listOf("Codex"),
            homeQuickComposeAgents(
                PosixProjectLocation("/srv/project"),
                replay,
                ThreadPresentationMode.Gui,
            ).map { it.label },
        )
        assertTrue(supportsPresentation(legacy, ThreadPresentationMode.Terminal))
    }

    @Test
    fun newWorktreeRequestUsesGeneratedOperationWithoutInventingPath() {
        val request = homeQuickComposeAddWorktreeRequest(project(), " feature/mobile ")

        assertEquals(GitProcedure.AddWorktree, request.procedure)
        assertEquals("feature/mobile", request.payload["branch"]?.jsonPrimitive?.content)
        assertTrue(request.payload["createBranch"]?.jsonPrimitive?.content == "true")
        assertFalse(request.payload.containsKey("path"))
        assertFalse(request.requiresConfirmation)
    }

    @Test
    fun createdWorktreeRequiresHostReturnedPath() {
        val outcome = GitMutationOutcome.Applied(
            RemoteJson.parseToJsonElement("{\"path\":\"/tmp/feature\"}"),
        )

        assertEquals(
            HomeQuickComposeWorktree("/tmp/feature", "feature", isNew = true),
            homeQuickComposeWorktreeFromOutcome(outcome, " feature "),
        )
        assertNull(
            homeQuickComposeWorktreeFromOutcome(
                GitMutationOutcome.Applied(RemoteJson.parseToJsonElement("{}")),
                "feature",
            ),
        )
    }

    @Test(expected = IllegalArgumentException::class)
    fun newWorktreeRequestRejectsBlankBranch() {
        homeQuickComposeAddWorktreeRequest(project(), "  ")
    }

    @Test
    fun familyRelationsCollapseTheModelMenuAndResolveEditsAtomically() {
        val catalog = HomeQuickComposeCatalog(
            status(familyTerminalStatus),
            ThreadPresentationMode.Terminal,
            ThreadConfig(model = "solo"),
        )

        // 10 raw choices project to three rows: solo plus one row per family.
        assertEquals(
            listOf("solo", "duo-alpha-beta", "pair-charlie-beta"),
            catalog.models.map { it.id },
        )
        assertEquals(listOf("low", "high"), catalog.effortOptions("duo-alpha-beta").map { it.id })
        assertTrue(catalog.supportsFast("duo-alpha-beta"))
        // (alpha, beta, high, fast) has no member: the Fast control is unavailable.
        assertFalse(catalog.supportsFast("duo-alpha-beta-hi"))
        assertFalse(catalog.supportsThinking("duo-alpha-beta"))

        val fresh = catalog.applyModel(
            ThreadConfig(model = "solo", effort = "low", fast = true),
            "duo-alpha-beta",
        )
        assertEquals("duo-alpha-beta", fresh.model)
        assertEquals("", fresh.effort)
        assertEquals(false, fast(fresh))

        // Clicking the family row while already inside preserves the actual member.
        val inside = ThreadConfig(model = "duo-bravo-beta", effort = "", fast = false)
        assertEquals(inside, catalog.applyModel(inside, "duo-alpha-beta"))

        val bravo = catalog.applySelector(inside, "lead", "bravo")
        assertEquals("duo-bravo-beta", bravo.model)
        assertEquals("", bravo.effort)
        assertEquals(false, fast(bravo))
        // (alpha, delta, low, false) is a hole: the edit is refused untouched.
        val alphaBeta = ThreadConfig(model = "duo-alpha-beta", effort = "", fast = false)
        assertEquals(alphaBeta, catalog.applySelector(alphaBeta, "mate", "delta"))

        assertEquals("duo-alpha-beta-hi", catalog.applyEffort(alphaBeta, "high").model)
        assertEquals("duo-alpha-beta-fast", catalog.applyFast(alphaBeta, true).model)
        val noSibling = ThreadConfig(model = "duo-alpha-beta-hi")
        assertEquals(noSibling, catalog.applyFast(noSibling, true))
    }

    @Test
    fun familyDisplayDerivesStateAndRestoreKeepsExactUidAndSeeds() {
        val catalog = HomeQuickComposeCatalog(
            status(familyTerminalStatus),
            ThreadPresentationMode.Terminal,
            ThreadConfig(model = "duo-alpha-beta-fast", effort = "", fast = false),
        )

        // A raw Fast UID plus inert stored fast:false displays Fast — derived,
        // never persisted — while the exact UID stays the saved model.
        assertTrue(catalog.displayFast(ThreadConfig(model = "duo-alpha-beta-fast")) == true)
        assertEquals("low", catalog.displayEffort(ThreadConfig(model = "duo-alpha-beta-fast")))
        val memberConfig = ThreadConfig(model = "duo-alpha-beta-fast", effort = "", fast = false)
        assertEquals("duo-alpha-beta", catalog.displaySelectionId(memberConfig))

        // Restore: the exact UID and stored seeds survive normalization unchanged.
        assertEquals(memberConfig, catalog.normalize(memberConfig))

        // A meaningful legacy override is preserved for supervisor rejection,
        // never silently repaired into a valid tuple.
        val meaningful = ThreadConfig(model = "duo-alpha-beta", effort = "high")
        val normalizedMeaningful = catalog.normalize(meaningful)
        assertEquals("duo-alpha-beta", normalizedMeaningful.model)
        assertEquals("high", normalizedMeaningful.effort)
        assertTrue(catalog.selectorMenus(meaningful).isEmpty())

        // Callback → draft → save → reload: the sheet's explicit Fast toggle
        // resolves the atomic tuple and both save and reload keep it exactly.
        val saved = catalog.normalize(ThreadConfig(model = "duo-alpha-beta-fast", fast = false))
        val edited = catalog.applyFast(saved, false)
        assertEquals("duo-alpha-beta", edited.model)
        assertEquals("", edited.effort)
        val storedDraft = catalog.normalize(edited)
        assertEquals("duo-alpha-beta", storedDraft.model)
        assertEquals("", storedDraft.effort)
        assertEquals(false, fast(storedDraft))
        val reloaded = HomeQuickComposeCatalog(
            status(familyTerminalStatus),
            ThreadPresentationMode.Terminal,
            storedDraft,
        )
        assertEquals(storedDraft, reloaded.normalize(storedDraft))
    }

    @Test
    fun guiPresentationCarriesConfigBoundRelationWithoutRootLeak() {
        val status = status(
            """
            {
              "kind":"provider","label":"Provider","installed":true,
              "authState":"authenticated","envKind":"posix",
              "capabilities":{
                "models":[{"id":"terminal-model","label":"Terminal"}],
                "fastModels":["terminal-model"],
                "modelFamilies":$duoOnlyFamily,
                "presentationCapabilities":{"gui":{
                  "models":[
                    {"id":"pair-charlie-beta","label":"Charlie + Beta"},
                    {"id":"pair-charlie-delta","label":"Charlie + Delta"},
                    {"id":"pair-echo-beta","label":"Echo + Beta"},
                    {"id":"pair-echo-delta","label":"Echo + Delta"},
                    {"id":"solo","label":"Solo"}
                  ],
                  "efforts":["low","high"],
                  "fastModels":["solo"],
                  "modelFamilies":$pairOnlyFamily
                }}
              }
            }
            """,
        )
        val catalog = HomeQuickComposeCatalog(
            status,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "pair-charlie-beta", effort = "low", fast = true),
        )

        // The root Terminal relation never leaks: no Duo row, no encoded seeds.
        assertEquals(
            listOf("pair-charlie-beta", "solo"),
            catalog.models.map { it.id },
        )
        assertTrue(catalog.selectorMenus(ThreadConfig(model = "terminal-model")).isEmpty())

        // Config-bound selectors patch only the model; carriers are retained.
        val carriers = ThreadConfig(
            model = "pair-charlie-beta",
            effort = "low",
            contextSize = "short",
            fast = true,
            thinking = false,
        )
        val switched = catalog.applySelector(carriers, "lead", "echo")
        assertEquals("pair-echo-beta", switched.model)
        assertEquals(carriers.copy(model = "pair-echo-beta"), switched)
        assertEquals(
            carriers.copy(model = "pair-echo-beta"),
            catalog.applyModel(carriers, "pair-echo-beta"),
        )
        // Inside the family, the row click keeps the actual selected pair.
        assertEquals(carriers, catalog.applyModel(carriers, "pair-charlie-beta"))

        // Effort/Fast stay ordinary independent carriers.
        assertEquals(carriers.copy(effort = "high"), catalog.applyEffort(carriers, "high"))
        assertTrue(catalog.supportsFast("solo"))
        assertTrue(catalog.displayFast(carriers) == true)
    }

    @Test
    fun guiOverrideWithoutFamiliesKeepsTheRawMenuDespiteRootRelation() {
        val status = status(
            """
            {
              "kind":"provider","label":"Provider","installed":true,
              "authState":"authenticated","envKind":"posix",
              "capabilities":{
                "models":[{"id":"member-a","label":"Member A"}],
                "modelFamilies":$duoOnlyFamily,
                "presentationCapabilities":{"gui":{
                  "models":[
                    {"id":"member-a","label":"Member A"},
                    {"id":"member-b","label":"Member B"}
                  ]
                }}
              }
            }
            """,
        )
        val catalog = HomeQuickComposeCatalog(
            status,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "member-a"),
        )

        // The override declares no relation: raw choices, no collapse.
        assertEquals(listOf("member-a", "member-b"), catalog.models.map { it.id })
    }

    @Test
    fun workflowModeIsPerDraftAndOnlyLaunchesWhenOnAndSupported() {
        val status = status(
            """
            {
              "kind":"provider","label":"Provider","installed":true,
              "authState":"authenticated","envKind":"posix",
              "capabilities":{
                "models":[{"id":"flow-a","label":"A"},{"id":"plain-b","label":"B"}],
                "workflowModels":["flow-a"],
                "workflowLabel":"Provider Flow",
                "presentationCapabilities":{"gui":{
                  "models":[{"id":"flow-a","label":"A"},{"id":"plain-b","label":"B"}],
                  "workflowModels":["flow-a"],
                  "workflowLabel":"Gui Flow"
                }}
              }
            }
            """,
        )
        val gui = HomeQuickComposeCatalog(status, ThreadPresentationMode.Gui, ThreadConfig(model = "flow-a"))
        assertTrue(gui.supportsWorkflows("flow-a"))
        assertFalse(gui.supportsWorkflows("plain-b"))
        assertEquals("Gui Flow", gui.workflowLabel)

        // Off by default: nothing is sent unless the user turned it on.
        assertNull(gui.normalize(ThreadConfig(model = "flow-a")).workflows)
        assertNull(gui.normalize(ThreadConfig(model = "flow-a", workflows = false)).workflows)
        assertEquals(true, gui.normalize(ThreadConfig(model = "flow-a", workflows = true)).workflows)
        // Switching to an unsupported model drops it, and so does a stale launch config.
        assertNull(gui.applyModel(ThreadConfig(model = "flow-a", workflows = true), "plain-b").workflows)
        assertNull(gui.normalize(ThreadConfig(model = "plain-b", workflows = true)).workflows)
        assertEquals(true, gui.applyModel(ThreadConfig(model = "flow-a", workflows = true), "flow-a").workflows)
        assertEquals(
            "true",
            gui.normalize(ThreadConfig(model = "flow-a", workflows = true)).toJsonObject()["workflows"]
                ?.jsonPrimitive?.content,
        )
        assertFalse(
            gui.normalize(ThreadConfig(model = "plain-b", workflows = true)).toJsonObject()
                .containsKey("workflows"),
        )
    }

    @Test
    fun workflowCapabilitiesAreScopedToThePresentation() {
        val status = status(
            """
            {
              "kind":"provider","label":"Provider","installed":true,
              "authState":"authenticated","envKind":"posix",
              "capabilities":{
                "models":[{"id":"flow-a","label":"A"}],
                "workflowModels":["flow-a"],
                "workflowLabel":"Root Flow",
                "presentationCapabilities":{"gui":{
                  "models":[{"id":"flow-a","label":"A"}]
                }}
              }
            }
            """,
        )
        val gui = HomeQuickComposeCatalog(status, ThreadPresentationMode.Gui, ThreadConfig(model = "flow-a"))
        assertFalse(gui.supportsWorkflows("flow-a"))
        assertNull(gui.workflowLabel)
    }

    private fun fast(config: ThreadConfig): Boolean = config.fast == true

    private val duoOnlyFamily =
        """
        [{"model":"duo-alpha-beta","label":"Duo","selectors":[
          {"id":"lead","labelKey":"modelSelection.lead","options":[{"id":"alpha","label":"Alpha"}]}],
         "bindings":{"effort":"model","fast":"model"},
         "members":[
           {"model":"member-a","selections":{"lead":"alpha"},"effort":"low","fast":false},
           {"model":"member-b","selections":{"lead":"alpha"},"effort":"low","fast":true}
         ]}]
        """.trimIndent()

    private val pairOnlyFamily =
        """
        [{"model":"pair-charlie-beta","label":"Pair","selectors":[
          {"id":"lead","labelKey":"modelSelection.lead","options":[
            {"id":"charlie","label":"Charlie"},{"id":"echo","label":"Echo"}]},
          {"id":"mate","labelKey":"modelSelection.sidekick","options":[
            {"id":"beta","label":"Beta"},{"id":"delta","label":"Delta"}]}
         ],
         "bindings":{"effort":"config","fast":"config"},
         "members":[
           {"model":"pair-charlie-beta","selections":{"lead":"charlie","mate":"beta"}},
           {"model":"pair-charlie-delta","selections":{"lead":"charlie","mate":"delta"}},
           {"model":"pair-echo-beta","selections":{"lead":"echo","mate":"beta"}},
           {"model":"pair-echo-delta","selections":{"lead":"echo","mate":"delta"}}
         ]}]
        """.trimIndent()

    private val pairOnlyFamilyTrimmed = """
        {"model":"pair-charlie-beta","label":"Pair","selectors":[
          {"id":"lead","labelKey":"modelSelection.lead","options":[
            {"id":"charlie","label":"Charlie"},{"id":"echo","label":"Echo"}]},
          {"id":"mate","labelKey":"modelSelection.sidekick","options":[
            {"id":"beta","label":"Beta"},{"id":"delta","label":"Delta"}]}
         ],
         "bindings":{"effort":"config","fast":"config"},
         "members":[
           {"model":"pair-charlie-beta","selections":{"lead":"charlie","mate":"beta"}},
           {"model":"pair-charlie-delta","selections":{"lead":"charlie","mate":"delta"}},
           {"model":"pair-echo-beta","selections":{"lead":"echo","mate":"beta"}},
           {"model":"pair-echo-delta","selections":{"lead":"echo","mate":"delta"}}
         ]}
    """.trimIndent()

    private val familyTerminalStatus =
        """
        {
          "kind":"provider","label":"Provider","installed":true,
          "authState":"authenticated","envKind":"posix",
          "capabilities":{
            "models":[
              {"id":"solo","label":"Solo"},
              {"id":"duo-alpha-beta","label":"Alpha + Beta"},
              {"id":"duo-alpha-beta-fast","label":"Alpha + Beta Fast"},
              {"id":"duo-alpha-beta-hi","label":"Alpha + Beta High"},
              {"id":"duo-bravo-beta","label":"Bravo + Beta"},
              {"id":"duo-bravo-delta","label":"Bravo + Delta"},
              {"id":"pair-charlie-beta","label":"Pair Charlie Beta"},
              {"id":"pair-charlie-delta","label":"Pair Charlie Delta"},
              {"id":"pair-echo-beta","label":"Pair Echo Beta"},
              {"id":"pair-echo-delta","label":"Pair Echo Delta"}
            ],
            "efforts":["low","high"],
            "modelEfforts":{"solo":["low","high"]},
            "fastModels":["solo"],
            "modelFamilies":[
              {"model":"duo-alpha-beta","label":"Duo","selectors":[
                {"id":"lead","labelKey":"modelSelection.lead","options":[
                  {"id":"alpha","label":"Alpha"},{"id":"bravo","label":"Bravo"}]},
                {"id":"mate","labelKey":"modelSelection.sidekick","options":[
                  {"id":"beta","label":"Beta"},{"id":"delta","label":"Delta"}]}
              ],
              "bindings":{"effort":"model","fast":"model"},
              "members":[
                {"model":"duo-alpha-beta","selections":{"lead":"alpha","mate":"beta"},"effort":"low","fast":false},
                {"model":"duo-alpha-beta-fast","selections":{"lead":"alpha","mate":"beta"},"effort":"low","fast":true},
                {"model":"duo-alpha-beta-hi","selections":{"lead":"alpha","mate":"beta"},"effort":"high","fast":false},
                {"model":"duo-bravo-beta","selections":{"lead":"bravo","mate":"beta"},"effort":"low","fast":false},
                {"model":"duo-bravo-delta","selections":{"lead":"bravo","mate":"delta"},"effort":"low","fast":false}
              ]},
              $pairOnlyFamilyTrimmed
            ]
          }
        }
        """.trimIndent()

    private fun project() = RemoteProject(
        id = "project",
        name = "Project",
        location = PosixProjectLocation("/workspace/project"),
        createdAt = "2026-01-01T00:00:00Z",
    )

    private fun status(
        raw: String,
    ): AgentStatusEntry = GitStateJsonAdapter.decodeAgentStatus(
        RemoteJson.parseToJsonElement(raw) as JsonObject,
    ) ?: error("fixture did not decode")

    private val hiddenDefaultsStatus = status(
        """
        {
          "kind":"provider","label":"Provider","installed":true,
          "authState":"authenticated","envKind":"posix",
          "capabilities":{
            "models":[
              {"id":"recommended","label":"Recommended"},
              {"id":"retired-a","label":"Retired A"},
              {"id":"retired-b","label":"Retired B"},
              {"id":"kept","label":"Kept"}
            ],
            "defaultHiddenModels":["retired-a","retired-b"]
          }
        }
        """,
    )

    @Test
    fun defaultHiddenModelsFilterThePickerWhileTheConfiguredModelStaysListed() {
        assertEquals(
            listOf("recommended", "kept"),
            HomeQuickComposeCatalog(
                hiddenDefaultsStatus,
                ThreadPresentationMode.Gui,
                ThreadConfig(model = "recommended"),
            ).models.map { it.id },
        )
        // The configured hidden model is re-admitted at its advertised
        // position — exactly the current selection, never the whole set.
        assertEquals(
            listOf("recommended", "retired-a", "kept"),
            HomeQuickComposeCatalog(
                hiddenDefaultsStatus,
                ThreadPresentationMode.Gui,
                ThreadConfig(model = "retired-a"),
            ).models.map { it.id },
        )
    }

    @Test
    fun userVisibilityOverrideBeatsProviderDefaultsWithExactEmptyMeaningShowAll() {
        // The configured model is deliberately one no list hides, so each
        // assertion reads the pure filter effect.
        fun modelIds(userHiddenModels: JsonObject?): List<String> = HomeQuickComposeCatalog(
            hiddenDefaultsStatus,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "kept"),
            userHiddenModels = userHiddenModels,
        ).models.map { it.id }

        // Exact empty list: the user chose show all — defaults step aside.
        assertEquals(
            listOf("recommended", "retired-a", "retired-b", "kept"),
            modelIds(RemoteJson.parseToJsonElement("""{"provider":[]}""") as JsonObject),
        )
        // A saved provider list replaces the defaults outright.
        assertEquals(
            listOf("retired-a", "retired-b", "kept"),
            modelIds(RemoteJson.parseToJsonElement("""{"provider":["recommended"]}""") as JsonObject),
        )
        // The plain per-agent list applies before the defaults.
        assertEquals(
            listOf("recommended", "retired-b", "kept"),
            modelIds(RemoteJson.parseToJsonElement("""{"provider":["retired-a"]}""") as JsonObject),
        )
        // No user list: the provider defaults apply.
        assertEquals(listOf("recommended", "kept"), modelIds(null))
    }

    @Test
    fun hiddenFamilyRowsLeaveTheChooserUntilAConfiguredMemberRevivesThem() {
        val relation = """
            {"model":"duo-alpha-beta","label":"Duo","selectors":[
              {"id":"lead","labelKey":"modelSelection.lead","options":[
                {"id":"alpha","label":"Alpha"},{"id":"bravo","label":"Bravo"}]},
              {"id":"mate","labelKey":"modelSelection.sidekick","options":[
                {"id":"beta","label":"Beta"},{"id":"delta","label":"Delta"}]}
            ],
            "bindings":{"effort":"model","fast":"model"},
            "members":[
              {"model":"duo-alpha-beta","selections":{"lead":"alpha","mate":"beta"},"effort":"low","fast":false},
              {"model":"duo-bravo-beta","selections":{"lead":"bravo","mate":"beta"},"effort":"low","fast":false}
            ]}
        """.trimIndent()
        val status = status(
            """
            {
              "kind":"provider","label":"Provider","installed":true,
              "authState":"authenticated","envKind":"posix",
              "capabilities":{
                "models":[
                  {"id":"solo","label":"Solo"},
                  {"id":"duo-alpha-beta","label":"Alpha + Beta"},
                  {"id":"duo-bravo-beta","label":"Bravo + Beta"}
                ],
                "defaultHiddenModels":["duo-alpha-beta","duo-bravo-beta"],
                "modelFamilies":[$relation]
              }
            }
            """,
        )
        // Every member hidden: the family row disappears instead of
        // advertising an empty relation.
        val withoutMember = HomeQuickComposeCatalog(
            status,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "solo"),
        )
        assertEquals(listOf("solo"), withoutMember.models.map { it.id })
        // The configured hidden member is re-admitted: its family row revives
        // (the hidden representative substitutes) and the exact member stays
        // resumable through the untouched relation.
        val withMember = HomeQuickComposeCatalog(
            status,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "duo-bravo-beta"),
        )
        assertEquals(listOf("solo", "duo-bravo-beta"), withMember.models.map { it.id })
        assertEquals("Duo", withMember.models[1].label)
        assertEquals("duo-bravo-beta", withMember.displaySelectionId(ThreadConfig(model = "duo-bravo-beta")))
        val resumed = withMember.applyModel(ThreadConfig(model = "duo-bravo-beta"), "duo-bravo-beta")
        assertEquals("duo-bravo-beta", resumed.model)
    }

    @Test
    fun substitutedHiddenRepresentativePreservesActiveMemberAndNormalizesCrewLead() {
        val relation = """
            {"model":"pair-charlie-beta","label":"Pair","selectors":[
              {"id":"lead","labelKey":"modelSelection.lead","options":[
                {"id":"charlie","label":"Charlie"},{"id":"echo","label":"Echo"}]},
              {"id":"mate","labelKey":"modelSelection.sidekick","options":[
                {"id":"beta","label":"Beta"},{"id":"delta","label":"Delta"}]}
            ],
            "bindings":{"effort":"model","fast":"model"},
            "members":[
              {"model":"pair-charlie-beta","selections":{"lead":"charlie","mate":"beta"},"effort":"low","fast":false},
              {"model":"pair-charlie-delta","selections":{"lead":"charlie","mate":"delta"},"effort":"low","fast":false},
              {"model":"pair-echo-beta","selections":{"lead":"echo","mate":"beta"},"effort":"low","fast":false}
            ]}
        """.trimIndent()
        val st = status(
            """
            {
              "kind":"provider","label":"Provider","installed":true,
              "authState":"authenticated","envKind":"posix",
              "capabilities":{
                "models":[
                  {"id":"solo","label":"Solo Display"},
                  {"id":"pair-charlie-beta","label":"Charlie + Beta"},
                  {"id":"pair-charlie-delta","label":"Charlie + Delta"},
                  {"id":"pair-echo-beta","label":"Echo + Beta"}
                ],
                "modelFamilies":[$relation]
              }
            }
            """,
        )
        val hidden = RemoteJson.parseToJsonElement("""{"provider":["pair-charlie-beta"]}""") as JsonObject
        val catalog = HomeQuickComposeCatalog(
            st,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "pair-echo-beta"),
            userHiddenModels = hidden,
        )
        val preserved = catalog.applyModel(ThreadConfig(model = "pair-echo-beta"), "pair-charlie-delta")
        assertEquals("pair-echo-beta", preserved.model)

        // All-hidden fallback returns all advertised models rather than empty list,
        // and modelLabel/normalize preserve advertised hidden models (e.g. from a Saved Crew).
        val allHidden = RemoteJson.parseToJsonElement(
            """{"provider":["solo","pair-charlie-beta","pair-charlie-delta","pair-echo-beta"]}""",
        ) as JsonObject
        val fallbackCatalog = HomeQuickComposeCatalog(
            st,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "unknown"),
            userHiddenModels = allHidden,
        )
        assertEquals(listOf("unknown", "solo", "pair-charlie-beta"), fallbackCatalog.models.map { it.id })

        val hiddenCatalog = HomeQuickComposeCatalog(
            st,
            ThreadPresentationMode.Gui,
            ThreadConfig(model = "pair-echo-beta"),
            userHiddenModels = RemoteJson.parseToJsonElement("""{"provider":["solo"]}""") as JsonObject,
        )
        assertEquals("Solo Display", hiddenCatalog.modelLabel("solo"))
        assertEquals("solo", hiddenCatalog.normalize(ThreadConfig(model = "solo")).model)
    }

    private fun status(
        kind: String,
        envKind: String,
        envDistro: String,
        label: String,
    ): AgentStatusEntry = AgentStatusEntry(
        identityKey = AgentStatusEntry.identityKey(kind, envKind, envDistro),
        kind = kind,
        label = label,
        installed = true,
        version = null,
        authState = "authenticated",
        envKind = envKind,
        envDistro = envDistro,
    )
}
