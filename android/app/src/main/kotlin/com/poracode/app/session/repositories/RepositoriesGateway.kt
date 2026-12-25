package com.poracode.app.session.repositories

import com.poracode.app.model.GitRequests
import com.poracode.app.model.RemoteClientException
import com.poracode.app.model.RemoteJson
import com.poracode.app.model.repositories.AddWorktreeRepositoriesRequest
import com.poracode.app.model.repositories.CreateRepositoryWorktreeRequest
import com.poracode.app.model.repositories.MoveThreadToRepositoryWorktreeRequest
import com.poracode.app.model.repositories.MovedThread
import com.poracode.app.model.repositories.ProjectRepositories
import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.ProjectRepositoryPatch
import com.poracode.app.model.repositories.RepositoryBranchList
import com.poracode.app.model.repositories.RepositoryException
import com.poracode.app.model.repositories.RepositoryFailure
import com.poracode.app.model.repositories.RepositoryWorktree
import com.poracode.app.model.repositories.WorktreeRemovalRepository
import com.poracode.app.model.repositories.WorktreeRepository
import com.poracode.app.protocol.git.GitProcedure
import com.poracode.app.protocol.repositories.RepositoryProcedure
import com.poracode.app.session.projects.ProjectHostLease
import com.poracode.app.transport.GitRequestValidationException
import com.poracode.app.transport.ProjectWorkspaceRemoteGateway
import com.poracode.app.transport.ProjectWorkspaceRemoteGatewayProvider
import com.poracode.app.transport.RemoteMutationClassification
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The host's repository procedures. Every failure is a [RepositoryException]. */
interface RepositoriesGateway {
    suspend fun listProject(lease: ProjectHostLease, projectId: String, refresh: Boolean): ProjectRepositories
    suspend fun update(
        lease: ProjectHostLease,
        projectId: String,
        repositoryId: String,
        patch: ProjectRepositoryPatch,
    ): ProjectRepositories
    suspend fun listWorktree(lease: ProjectHostLease, projectId: String, path: String): List<WorktreeRepository>
    suspend fun inspectRemoval(
        lease: ProjectHostLease,
        projectId: String,
        path: String,
    ): List<WorktreeRemovalRepository>
    suspend fun create(lease: ProjectHostLease, request: CreateRepositoryWorktreeRequest): RepositoryWorktree
    suspend fun add(lease: ProjectHostLease, request: AddWorktreeRepositoriesRequest): List<WorktreeRepository>
    suspend fun move(lease: ProjectHostLease, request: MoveThreadToRepositoryWorktreeRequest): MovedThread
    suspend fun restoreBranch(
        lease: ProjectHostLease,
        projectId: String,
        path: String,
        repositoryId: String,
    ): WorktreeRepository

    /** Branches of one repository, read in its own folder. */
    suspend fun branches(lease: ProjectHostLease, repository: ProjectRepository): RepositoryBranchList
}

class GeneratedRepositoriesGateway(
    private val provider: ProjectWorkspaceRemoteGatewayProvider,
) : RepositoriesGateway {
    override suspend fun listProject(lease: ProjectHostLease, projectId: String, refresh: Boolean) =
        call(lease, RepositoryProcedure.ListProject, ProjectRepositories.serializer()) {
            put("projectId", projectId)
            if (refresh) put("refresh", true)
        }

    override suspend fun update(
        lease: ProjectHostLease,
        projectId: String,
        repositoryId: String,
        patch: ProjectRepositoryPatch,
    ) = call(lease, RepositoryProcedure.UpdateProject, ProjectRepositories.serializer()) {
        put("projectId", projectId)
        put("repositoryId", repositoryId)
        put("patch", patch.wire())
    }

    override suspend fun listWorktree(lease: ProjectHostLease, projectId: String, path: String) =
        call(lease, RepositoryProcedure.ListWorktree, ListSerializer(WorktreeRepository.serializer())) {
            put("projectId", projectId)
            put("worktreePath", path)
        }

    override suspend fun inspectRemoval(lease: ProjectHostLease, projectId: String, path: String) =
        call(lease, RepositoryProcedure.InspectRemoval, ListSerializer(WorktreeRemovalRepository.serializer())) {
            put("projectId", projectId)
            put("worktreePath", path)
        }

    override suspend fun create(lease: ProjectHostLease, request: CreateRepositoryWorktreeRequest) =
        call(
            lease,
            RepositoryProcedure.CreateWorktree,
            RepositoryWorktree.serializer(),
            encode(CreateRepositoryWorktreeRequest.serializer(), request),
        )

    override suspend fun add(lease: ProjectHostLease, request: AddWorktreeRepositoriesRequest) = call(
        lease,
        RepositoryProcedure.AddToWorktree,
        ListSerializer(WorktreeRepository.serializer()),
        encode(AddWorktreeRepositoriesRequest.serializer(), request),
    )

    override suspend fun move(lease: ProjectHostLease, request: MoveThreadToRepositoryWorktreeRequest) =
        call(
            lease,
            RepositoryProcedure.MoveThread,
            MovedThread.serializer(),
            encode(MoveThreadToRepositoryWorktreeRequest.serializer(), request),
        )

    override suspend fun restoreBranch(
        lease: ProjectHostLease,
        projectId: String,
        path: String,
        repositoryId: String,
    ) = call(lease, RepositoryProcedure.RestoreBranch, WorktreeRepository.serializer()) {
        put("projectId", projectId)
        put("worktreePath", path)
        put("repositoryId", repositoryId)
    }

    override suspend fun branches(lease: ProjectHostLease, repository: ProjectRepository) =
        invoke(lease, mutation = false, RepositoryBranchList.serializer()) {
            val request = GitRequests.create(
                GitProcedure.ListBranches,
                repository.location,
                mapOf("includeRemote" to JsonPrimitive(true)),
            )
            gitCall(request.procedure, request.payload)
        }

    private suspend fun <T> call(
        lease: ProjectHostLease,
        procedure: RepositoryProcedure,
        result: KSerializer<T>,
        fields: JsonObjectBuilder.() -> Unit,
    ): T = call(lease, procedure, result, buildJsonObject(fields))

    private suspend fun <T> call(
        lease: ProjectHostLease,
        procedure: RepositoryProcedure,
        result: KSerializer<T>,
        payload: JsonObject,
    ): T = invoke(lease, procedure.isMutation, result) { repositoryCall(procedure, payload) }

    private suspend fun <T> invoke(
        lease: ProjectHostLease,
        mutation: Boolean,
        result: KSerializer<T>,
        operation: suspend ProjectWorkspaceRemoteGateway.() -> JsonElement,
    ): T {
        // Nothing was sent yet, so this failure is never uncertain.
        val remote = try {
            provider.gatewayFor(lease)
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            null
        } ?: throw RepositoryException(RepositoryFailure.Unavailable)
        try {
            return RemoteJson.decodeFromJsonElement(result, remote.operation())
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            throw RepositoryException(repositoryFailure(error, mutation))
        }
    }

    private fun <T> encode(serializer: KSerializer<T>, value: T): JsonObject = JsonObject(
        (RemoteJson.encodeToJsonElement(serializer, value) as JsonObject)
            .filterValues { it !is kotlinx.serialization.json.JsonNull },
    )
}

internal fun repositoryFailure(error: Exception, mutation: Boolean): RepositoryFailure = when {
    error is RepositoryException -> error.failure
    error is GitRequestValidationException -> RepositoryFailure.Unavailable
    error !is RemoteClientException ->
        if (mutation) RepositoryFailure.Uncertain else RepositoryFailure.Unavailable
    isUnsupported(error) -> RepositoryFailure.Unsupported
    // The host answers these itself, so nothing about them is uncertain.
    mutation && !isRepositoryCode(error.code) &&
        RemoteMutationClassification.isAmbiguousOutcome(error.status, error.code) ->
        RepositoryFailure.Uncertain
    error.status <= 0 -> RepositoryFailure.Unavailable
    else -> RepositoryFailure.Rejected(error.code, error.message.orEmpty())
}

/** Codes whose message names a repository and may be shown as it is. */
internal fun isRepositoryCode(code: String): Boolean =
    code.startsWith("repository_") || code.startsWith("checkpoint_repository_")

private fun isUnsupported(error: RemoteClientException): Boolean = when (error.status) {
    403 -> error.code == "git_procedure_not_allowed"
    404 -> error.code in setOf(
        "git_procedure_not_allowed",
        "not_found",
        "procedure_not_found",
        "request_failed",
    )
    else -> false
}
