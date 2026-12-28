import {
  ArrowDown,
  AudioLines,
  CalendarClock,
  CircleCheck,
  FileCode2,
  FileDiff,
  Flame,
  FolderGit2,
  GitBranchMinus,
  GitBranchPlus,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Globe,
  House,
  Minimize2,
  MonitorSmartphone,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PanelsTopLeft,
  PinOff,
  Plus,
  PowerOff,
  QrCode,
  SearchCode,
  Settings2,
  Sparkles,
  SquareArrowOutUpRight,
  SquareTerminal,
  Waves,
  Webhook,
  X,
} from "lucide-react";

const symbols = [
  [Plus, Plus, Plus, Plus, Plus, Plus, Sparkles, Settings2],
  [Plus, Sparkles, X, QrCode, CalendarClock, FolderGit2, Globe, SquareTerminal],
  [
    PanelLeftClose,
    PanelLeftOpen,
    PanelRightClose,
    PanelRightOpen,
    PanelsTopLeft,
    Minimize2,
    AudioLines,
    FileDiff,
  ],
  [
    FileCode2,
    GitPullRequestClosed,
    GitPullRequestDraft,
    GitBranchPlus,
    GitBranchMinus,
    MonitorSmartphone,
    PinOff,
    PowerOff,
  ],
  [Webhook, SearchCode, SquareArrowOutUpRight, Flame, Waves, CircleCheck, ArrowDown, House],
];
const widths = [1.5, 1.75, 2, 2.5, 3, 4, 1.75, 2];

export function IconStrip() {
  return (
    <section
      style={{ display: "grid", gridTemplateColumns: "repeat(8,calc(var(--spacing) * 10))" }}
    >
      {symbols.flatMap((row, i) =>
        row.map((Mark, j) => (
          <span key={i * 8 + j} className="grid size-10 place-items-center">
            <Mark
              data-kit-icon={i * 8 + j}
              className={
                i === 1 ? "text-muted opacity-60" : i === 4 ? "text-muted" : "text-foreground"
              }
              size={24}
              strokeWidth={i === 0 ? widths[j] : 2}
            />
          </span>
        )),
      )}
    </section>
  );
}
