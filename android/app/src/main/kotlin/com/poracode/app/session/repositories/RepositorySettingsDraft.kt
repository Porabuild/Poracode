package com.poracode.app.session.repositories

import com.poracode.app.model.repositories.ProjectRepository
import com.poracode.app.model.repositories.ProjectRepositoryPatch
import com.poracode.app.model.repositories.RepositoryTextChange

/** What the user edits for one repository. Only changed fields are sent. */
data class RepositorySettingsDraft(val description: String, val baseBranch: String, val hidden: Boolean) {
    constructor(repository: ProjectRepository) : this(
        description = repository.description.orEmpty(),
        baseBranch = repository.baseBranch.orEmpty(),
        hidden = repository.hidden,
    )

    /** An empty text or branch clears the saved one. */
    fun patch(repository: ProjectRepository): ProjectRepositoryPatch {
        val saved = RepositorySettingsDraft(repository)
        val text = description.trim()
        return ProjectRepositoryPatch(
            description = RepositoryTextChange(text.ifEmpty { null }).takeIf { text != saved.description },
            baseBranch = RepositoryTextChange(baseBranch.ifEmpty { null }).takeIf { baseBranch != saved.baseBranch },
            hidden = hidden.takeIf { it != saved.hidden },
        )
    }
}
