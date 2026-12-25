import { useLayoutEffect, useRef } from "react";

/**
 * Terminal output as it was printed, scrolling sideways instead of wrapping
 * columns. Like a terminal it opens at the end, where a failure is.
 */
export function ShellOutput(props: { text: string; className?: string }) {
  const { text } = props;
  const output = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    if (text && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [text]);

  return (
    <pre
      ref={output}
      className={`max-h-[28rem] overflow-auto font-mono text-xs text-foreground ${props.className ?? ""}`}
    >
      {text}
    </pre>
  );
}
