import { ContentSurface } from "../../../../src/renderer/components/common/ContentSurface";
import { EmptyState } from "../../../../src/renderer/components/common/EmptyState";
import { InlineAlert } from "../../../../src/renderer/components/common/InlineAlert";
import { Folder } from "lucide-react";

export function Surfaces({ compact }) {
  const line = { padding: "10px 12px" };
  return (
    <section className="text-sm" style={{ display: "grid", gap: 12, width: compact ? 344 : 520 }}>
      <ContentSurface style={line}>Content surface</ContentSurface>
      <ContentSurface variant="row" style={line}>
        Standalone row
      </ContentSurface>
      <ContentSurface variant="group">
        <div style={line}>First row</div>
        <div style={line}>Second row</div>
        <div style={line}>Last row</div>
      </ContentSurface>
      <InlineAlert tone="danger">Unable to connect</InlineAlert>
      <InlineAlert tone="warning">Review required</InlineAlert>
      <InlineAlert tone="success">Changes saved</InlineAlert>
      <InlineAlert tone="info">Sync enabled</InlineAlert>
      <EmptyState title="No files" description="This folder is empty." />
      <EmptyState
        framed
        icon={<Folder size={20} />}
        title="No results"
        description="Try a different search."
      />
    </section>
  );
}
