import { isChatDownloadPath } from "@/shared/chatFile";
import { fileMediaType } from "@/shared/fileMedia";

/**
 * Whether clicking an inline file-path chip downloads the file instead of
 * opening it. Media files and explicitly openable artifacts (txt, csv, tsv,
 * pdf) keep the open route; other downloadable artifacts save directly.
 */
export function shouldDownloadFilePathOnClick(path: string, mimeType?: string): boolean {
  return (
    isChatDownloadPath(path, mimeType) &&
    !/\.(txt|csv|tsv|pdf)$/iu.test(path) &&
    !fileMediaType(path)
  );
}
