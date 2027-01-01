export function terminalTabTitle(rawTitle: string): string | null {
  // Shell titles are often full paths (e.g. "C:\Windows\System32\cmd.exe").
  // Extract the basename without extension for a cleaner tab label.
  const segment = rawTitle.split(/[/\\]/).pop() ?? rawTitle;
  const title = segment.replace(/\.[^.]+$/, "") || segment;
  // ConPTY reports "wsl" as the process title for wsl.exe — skip it
  // so the initial meaningful title (project/branch name) is preserved.
  return title === "wsl" ? null : title;
}
