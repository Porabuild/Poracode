/** Join each writer response once, even when a transcript spans many pipe reads. */
export function writerResponseLines(onLine: (line: string) => void): (chunk: string) => void {
  const fragments: string[] = [];
  return (chunk) => {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf("\n", start);
      if (end === -1) {
        if (start < chunk.length) fragments.push(chunk.slice(start));
        return;
      }
      const tail = chunk.slice(start, end);
      const line = fragments.length ? fragments.join("") + tail : tail;
      fragments.length = 0;
      if (line.trim()) onLine(line);
      start = end + 1;
    }
  };
}
