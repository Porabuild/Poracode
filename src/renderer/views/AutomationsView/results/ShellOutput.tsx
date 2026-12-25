/** Terminal output as it was printed, scrolling sideways instead of wrapping columns. */
export function ShellOutput(props: { text: string; className?: string }) {
  return (
    <pre
      className={`max-h-[28rem] overflow-auto font-mono text-xs text-foreground ${props.className ?? ""}`}
    >
      {props.text}
    </pre>
  );
}
