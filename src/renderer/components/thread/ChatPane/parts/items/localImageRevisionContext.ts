import { createContext } from "react";

/** Id of the transcript item whose Markdown is rendering; see `@/shared/localImageRevision`. */
export const LocalImageRevisionContext = createContext<string | undefined>(undefined);
