import {
  queryInstalledFontPermission,
  supportsInstalledFonts,
} from "@/renderer/components/terminal/terminalFonts";
import { readStoredString, writeStoredString } from "@/renderer/utils/localStorage";

export function supportsDesktopFontAccess(): boolean {
  return supportsInstalledFonts();
}

export const queryDesktopFontPermission = queryInstalledFontPermission;
export const DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY = "poracode.desktop-font-access-prompt.v1";
// Version 1 stores only `dismissed`; absent means the prompt remains eligible.
// There are no pre-v1 artifacts to migrate.
const DESKTOP_FONT_ACCESS_PROMPT_DISMISSED = "dismissed";

export function hasDesktopFontAccessPromptBeenDeclined(): boolean {
  return (
    readStoredString(DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY) ===
    DESKTOP_FONT_ACCESS_PROMPT_DISMISSED
  );
}

export function declineDesktopFontAccessPrompt(): void {
  writeStoredString(DESKTOP_FONT_ACCESS_PROMPT_DISMISSAL_KEY, DESKTOP_FONT_ACCESS_PROMPT_DISMISSED);
}
