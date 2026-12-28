import { ProjectAvatar } from "../../../../src/renderer/components/common/ProjectIcon";
import { PrStateIcon } from "../../../../src/renderer/components/common/PrStateIcon";
import { ColorfulBadges } from "../../../scripts/renderer-settings";

const examples = [
  ["project", "Project", "none"],
  ["alpha", "alpha-widgets", "none"],
  ["__lightcode_home__", "Home", "none"],
  ["remote", "Remote", "file:public/favicon.png"],
  ["fallback", "Fallback", "lucide:unknown"],
  ["invalid", "Secret", "file:../outside.png"],
  ["project", "Project", "none"],
  ["sky", "Sky", "none"],
];
const choices = [
  "code",
  "folder-git:amber",
  "workflow:5f6cd9",
  "network:green",
  "rocket:red",
  "terminal:violet",
  "star:teal",
  "smartphone:blue",
];
const status = [
  { state: "open" },
  { state: "merged" },
  { state: "closed" },
  { state: "draft" },
  { state: "open", isInMergeQueue: true },
  { state: "open", tone: "danger" },
  { state: "open", tone: "warning" },
  { state: "open", isDraft: true, isInMergeQueue: true },
];

export function ProjectStrip({ colorful }) {
  const view = (
    <section
      style={{ display: "grid", gridTemplateColumns: "repeat(8,calc(var(--spacing) * 10))" }}
    >
      {[false, true].flatMap((useGlyph) =>
        examples.map(([id, name, icon], i) => (
          <span key={String(useGlyph) + i} className="grid size-10 place-items-center">
            <ProjectAvatar
              project={{
                id,
                name,
                icon: useGlyph ? "lucide:" + choices[i] : icon,
                location: { kind: "local", path: "/fixture" },
                ...(i === 3 ? { remoteServerId: "remote" } : {}),
              }}
              size={!useGlyph && i >= 6 ? "xs" : "md"}
            />
          </span>
        )),
      )}
      {[14, 20].flatMap((size) =>
        status.map((props, i) => (
          <span key={size + "-" + i} className="grid size-10 place-items-center">
            <PrStateIcon {...props} size={size} />
          </span>
        )),
      )}
    </section>
  );
  return colorful ? <ColorfulBadges>{view}</ColorfulBadges> : view;
}
