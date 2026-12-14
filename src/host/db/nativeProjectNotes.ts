import {
  projectNotesSchema,
  projectNotesSaveResultSchema,
  type ProjectNotes,
  type ProjectNotesGuardedWrite,
} from "@/shared/contracts";
import { getAsyncDatabaseWrites } from "./asyncWrites";

/** Bind before reading a request body. A late editor may never save to
 * a successor profile, even if the project IDs happen to be identical. */
export function nativeProjectNotes() {
  const owner = getAsyncDatabaseWrites();
  async function request(op: string, params: Record<string, unknown>) {
    if (!owner || owner !== getAsyncDatabaseWrites())
      throw new Error("Native host unavailable for Project Notes.");
    const reply = await owner.executeOp(op, params);
    if (owner !== getAsyncDatabaseWrites())
      throw new Error("Native host changed during Project Notes request.");
    return reply;
  }

  function checked(projectId: string, notes: ProjectNotes | null) {
    if (notes && (notes.projectId !== projectId || !notes.revision))
      throw new Error("Invalid Project Notes receipt.");
    return notes;
  }

  return {
    async read(projectId: string, requireProject = true) {
      const reply = await request("read_project_notes", { projectId, requireProject });
      return checked(projectId, projectNotesSchema.nullable().parse(reply));
    },
    async compareAndSet(input: ProjectNotesGuardedWrite) {
      const result = projectNotesSaveResultSchema.parse(
        await request("compare_and_set_project_notes", input),
      );
      checked(input.projectId, result.notes);
      return result;
    },
    async setLegacy(notes: ProjectNotes) {
      if ((await request("set_project_notes", { notes })) !== null)
        throw new Error("Invalid Project Notes confirmation.");
    },
  };
}
