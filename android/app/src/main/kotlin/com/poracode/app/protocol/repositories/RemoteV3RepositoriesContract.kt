package com.poracode.app.protocol.repositories

import com.poracode.app.model.RemoteClientException
import com.poracode.app.protocol.GeneratedRemoteV3Contract
import com.poracode.remote.v3.generated.RemoteContractMetadata
import com.poracode.remote.v3.generated.RemoteRootCodec
import com.poracode.remote.v3.generated.RemoteRootCodecs
import com.poracode.remote.v3.generated.procedureU2EAddWorktreeRepositoriesU2ERequest
import com.poracode.remote.v3.generated.procedureU2EAddWorktreeRepositoriesU2EResult
import com.poracode.remote.v3.generated.procedureU2ECreateRepositoryWorktreeU2ERequest
import com.poracode.remote.v3.generated.procedureU2ECreateRepositoryWorktreeU2EResult
import com.poracode.remote.v3.generated.procedureU2EInspectWorktreeRemovalU2ERequest
import com.poracode.remote.v3.generated.procedureU2EInspectWorktreeRemovalU2EResult
import com.poracode.remote.v3.generated.procedureU2EListProjectRepositoriesU2ERequest
import com.poracode.remote.v3.generated.procedureU2EListProjectRepositoriesU2EResult
import com.poracode.remote.v3.generated.procedureU2EListWorktreeRepositoriesU2ERequest
import com.poracode.remote.v3.generated.procedureU2EListWorktreeRepositoriesU2EResult
import com.poracode.remote.v3.generated.procedureU2EMoveThreadToRepositoryWorktreeU2ERequest
import com.poracode.remote.v3.generated.procedureU2EMoveThreadToRepositoryWorktreeU2EResult
import com.poracode.remote.v3.generated.procedureU2ERestoreRepositoryBranchU2ERequest
import com.poracode.remote.v3.generated.procedureU2ERestoreRepositoryBranchU2EResult
import com.poracode.remote.v3.generated.procedureU2EUpdateProjectRepositoryU2ERequest
import com.poracode.remote.v3.generated.procedureU2EUpdateProjectRepositoryU2EResult
import com.poracode.remote.v3.generated.routeU2EProcedureU2DCallU2ERequest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class RepositoryProcedure(
    val wireName: String,
    val scope: String,
    internal val requestCodec: RemoteRootCodec<*>,
    internal val resultCodec: RemoteRootCodec<*>,
    /** Several checkouts are made in one call, so it gets the time of a large one. */
    val createsCheckouts: Boolean = false,
) {
    ListProject(
        "listProjectRepositories",
        "session:read",
        RemoteRootCodecs.procedureU2EListProjectRepositoriesU2ERequest,
        RemoteRootCodecs.procedureU2EListProjectRepositoriesU2EResult,
    ),
    UpdateProject(
        "updateProjectRepository",
        "projects:manage",
        RemoteRootCodecs.procedureU2EUpdateProjectRepositoryU2ERequest,
        RemoteRootCodecs.procedureU2EUpdateProjectRepositoryU2EResult,
    ),
    ListWorktree(
        "listWorktreeRepositories",
        "session:read",
        RemoteRootCodecs.procedureU2EListWorktreeRepositoriesU2ERequest,
        RemoteRootCodecs.procedureU2EListWorktreeRepositoriesU2EResult,
    ),
    InspectRemoval(
        "inspectWorktreeRemoval",
        "session:read",
        RemoteRootCodecs.procedureU2EInspectWorktreeRemovalU2ERequest,
        RemoteRootCodecs.procedureU2EInspectWorktreeRemovalU2EResult,
    ),
    CreateWorktree(
        "createRepositoryWorktree",
        "session:operate",
        RemoteRootCodecs.procedureU2ECreateRepositoryWorktreeU2ERequest,
        RemoteRootCodecs.procedureU2ECreateRepositoryWorktreeU2EResult,
        createsCheckouts = true,
    ),
    AddToWorktree(
        "addWorktreeRepositories",
        "session:operate",
        RemoteRootCodecs.procedureU2EAddWorktreeRepositoriesU2ERequest,
        RemoteRootCodecs.procedureU2EAddWorktreeRepositoriesU2EResult,
        createsCheckouts = true,
    ),
    MoveThread(
        "moveThreadToRepositoryWorktree",
        "session:operate",
        RemoteRootCodecs.procedureU2EMoveThreadToRepositoryWorktreeU2ERequest,
        RemoteRootCodecs.procedureU2EMoveThreadToRepositoryWorktreeU2EResult,
        createsCheckouts = true,
    ),
    RestoreBranch(
        "restoreRepositoryBranch",
        "session:operate",
        RemoteRootCodecs.procedureU2ERestoreRepositoryBranchU2ERequest,
        RemoteRootCodecs.procedureU2ERestoreRepositoryBranchU2EResult,
    ),
    ;

    val isMutation: Boolean get() = scope != "session:read"
}

/** Bridges the repository models and the generated remote-v3 codecs. */
object RemoteV3RepositoriesContract {
    const val PROCEDURE_PATH = "/api/git/call"

    init {
        GeneratedRemoteV3Contract.verifyRuntimeCompatibility()
        val descriptors = RemoteContractMetadata.procedures.associateBy { it.name }
        RepositoryProcedure.entries.forEach { procedure ->
            check(checkNotNull(descriptors[procedure.wireName]).scope == procedure.scope)
        }
    }

    fun request(procedure: RepositoryProcedure, payload: JsonObject): String {
        val canonicalPayload = canonical(procedure.requestCodec, payload)
        val envelope = buildJsonObject {
            put("procedure", procedure.wireName)
            put("payload", canonicalPayload)
        }
        return canonical(RemoteRootCodecs.routeU2EProcedureU2DCallU2ERequest, envelope).toString()
    }

    fun result(procedure: RepositoryProcedure, raw: String): JsonElement {
        val value = runCatching { (Json.parseToJsonElement(raw) as? JsonObject)?.get("result") }.getOrNull()
            ?: throw invalid(procedure.wireName)
        return canonical(procedure.resultCodec, value)
    }

    private fun canonical(codec: RemoteRootCodec<*>, value: JsonElement): JsonElement = try {
        Json.parseToJsonElement(codec.decode(value.toString()).validatedSnapshot.toString())
    } catch (_: Exception) {
        throw invalid(codec.id)
    }

    private fun invalid(boundary: String): RemoteClientException =
        RemoteClientException.invalidResponse("Remote repository validation failed at $boundary.")
}
