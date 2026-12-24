import { createContext } from "react";

/** Id of the message whose markdown is being rendered, for leaves that need its history. */
export const MessageItemIdContext = createContext<string | undefined>(undefined);
