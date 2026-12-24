import { useEffect, useEffectEvent, useRef, useState } from "react";
import { FolderOpen, Link2 } from "lucide-react";
import { Button, Label, Modal, Tabs } from "@heroui/react";
import { Trans, useLingui } from "@lingui/react/macro";
import type { GitHubAccount, GitHubRepoSummary, ProjectLocation } from "@/shared/contracts";
import {
  cloneFolderNameFromRepo,
  cloneFolderNameFromUrl,
  splitPathLeaf,
  validateProjectName,
  validateScratchParent,
  wslHomeDir,
  type RuntimeChoice,
} from "@/shared/createProject";
import { getProjectFsPath } from "@/shared/wsl";
import { readBridge } from "@/renderer/bridge";
import { loadHomeScopeLocation } from "@/renderer/actions/projectActions";
import {
  commitCloneProject,
  commitRemoteCloneProject,
  resolveMachineHomeLocation,
  resolveRuntimeContextLocation,
} from "@/renderer/actions/createProjectActions";
import { usePanelStore } from "@/renderer/state/panelStore";
import { useSharedSettings } from "@/renderer/state/sharedSettingsStore";
import { ContentSurface, Input, PixelLoader } from "@/renderer/components/common";
import { GitHubMark } from "@/renderer/components/common/BrandIcons";
import { GitHubAccountPicker, GitHubRepoBrowser } from "./GitHubRepoBrowser";
import { MachineFolderPicker } from "./MachineFolderPicker";
import { machineConnectionKey, useProjectMachines } from "./projectMachines";
import { ProjectRuntimePicker } from "./ProjectRuntimePicker";

type CloneMode = "github" | "url";

function choiceForRuntime(runtimeKey: string): RuntimeChoice {
  return runtimeKey === "native" ? { kind: "native" } : { kind: "wsl", distro: runtimeKey };
}

/**
 * Where the GitHub CLI listing runs and browsing starts: this computer's (or a
 * WSL distro's) home, or a paired machine's home. A machine's home costs a
 * round trip, so the dialog resolves it once per machine.
 */
function contextLocationFor(
  runtimeKey: string,
  machineHomes: Map<string, Promise<ProjectLocation>>,
): Promise<ProjectLocation> {
  const connectionKey = machineConnectionKey(runtimeKey);
  if (!connectionKey) return resolveRuntimeContextLocation(choiceForRuntime(runtimeKey));
  let home = machineHomes.get(connectionKey);
  if (!home) {
    home = resolveMachineHomeLocation(connectionKey);
    machineHomes.set(connectionKey, home);
    void home.catch(() => machineHomes.delete(connectionKey));
  }
  return home;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/**
 * Modal for the "Clone a repository" flow. Two modes: browse a signed-in
 * GitHub CLI account's repositories, or paste any git clone URL. Either way the
 * clone lands in a chosen parent folder (defaulting to the last-used one, like
 * "New project") and is opened as a new project. The runtime can also be
 * a reachable paired machine, which lists its own GitHub accounts, browses its
 * own folders, and clones and registers the project itself.
 */
export function CloneProjectModal() {
  const open = usePanelStore((s) => s.cloneProjectModalOpen);

  return (
    <Modal.Backdrop
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) usePanelStore.getState().closeCloneProjectModal();
      }}
    >
      <Modal.Container scroll="inside">
        {/* Fixed height: tabs, loading, results and errors all swap in place. */}
        <Modal.Dialog className="h-[min(40rem,85vh)] sm:max-w-[560px]">
          {open ? <CloneProjectForm /> : null}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

function CloneProjectForm() {
  const { t } = useLingui();
  const lastUsedProjectDirs = useSharedSettings((s) => s.lastUsedProjectDirs);

  const [distros, setDistros] = useState<string[]>([]);
  const [runtimeKey, setRuntimeKey] = useState("native");
  const [defaultDir, setDefaultDir] = useState("");
  const [dir, setDir] = useState("");

  const [mode, setMode] = useState<CloneMode>("github");
  const modeTouched = useRef(false);

  // null while loading; [] once we know there are none.
  const [accounts, setAccounts] = useState<GitHubAccount[] | null>(null);
  const [selectedAccount, setSelectedAccount] = useState<GitHubAccount | null>(null);
  const [repos, setRepos] = useState<GitHubRepoSummary[] | null>(null);
  const [reposError, setReposError] = useState<string | null>(null);
  const [repoSearch, setRepoSearch] = useState("");
  const [selectedRepo, setSelectedRepo] = useState<GitHubRepoSummary | null>(null);

  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const nameTouched = useRef(false);

  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const machines = useProjectMachines();
  const machineHomes = useRef(new Map<string, Promise<ProjectLocation>>());
  const [machinePickerOpen, setMachinePickerOpen] = useState(false);
  const machineKey = machineConnectionKey(runtimeKey);
  const showRuntime = distros.length > 0 || machines.length > 0 || machineKey !== undefined;

  // Available WSL distros gate the runtime picker (Windows only in practice).
  useEffect(() => {
    let active = true;
    void readBridge()
      .listWslDistros()
      .then((list) => {
        if (active) setDistros(list);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // Resolve the default browse directory (last-used → home) for the runtime.
  const lastForRuntime = lastUsedProjectDirs[runtimeKey];
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      if (lastForRuntime) {
        setDefaultDir(lastForRuntime);
        return;
      }
      const onMachine = machineConnectionKey(runtimeKey) !== undefined;
      if (runtimeKey !== "native" && !onMachine) {
        setDefaultDir(wslHomeDir(runtimeKey));
        return;
      }
      setDefaultDir("");
      void (
        onMachine ? contextLocationFor(runtimeKey, machineHomes.current) : loadHomeScopeLocation()
      )
        .then((location) => {
          if (active) setDefaultDir(getProjectFsPath(location));
        })
        .catch(() => undefined);
    });
    return () => {
      active = false;
    };
  }, [runtimeKey, lastForRuntime]);

  // Switching runtime clears the browsed folder and any error.
  const [prevRuntimeKey, setPrevRuntimeKey] = useState(runtimeKey);
  if (prevRuntimeKey !== runtimeKey) {
    setPrevRuntimeKey(runtimeKey);
    setDir("");
    setSubmitError(null);
  }

  // Load the signed-in GitHub CLI accounts for the chosen runtime. Keyed on the
  // runtime only (not `mode`), so toggling the GitHub/Clone-URL tabs doesn't
  // re-fetch accounts or discard the user's account/repo selection.
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      setAccounts(null);
      setSelectedAccount(null);
      setRepos(null);
      setReposError(null);
      void contextLocationFor(runtimeKey, machineHomes.current)
        .then((runtime) => readBridge().ghListAccounts({ runtime }))
        .then((result) => {
          if (!active) return;
          setAccounts(result.accounts);
          setSelectedAccount(result.accounts.find((a) => a.active) ?? result.accounts[0] ?? null);
          // Nothing to browse → fall back to the paste-a-URL mode unless the user
          // has already chosen a mode themselves.
          if (result.accounts.length === 0 && !modeTouched.current) setMode("url");
        })
        .catch(() => {
          if (active) setAccounts([]);
        });
    });
    return () => {
      active = false;
    };
  }, [runtimeKey]);

  // Load the selected account's repositories.
  const accountKey = selectedAccount ? `${selectedAccount.host}\n${selectedAccount.login}` : null;
  const loadAccountRepos = useEffectEvent(
    (currentRuntimeKey: string, _accountKey: string | null) => {
      if (!selectedAccount) return undefined;
      let active = true;
      const account = { host: selectedAccount.host, login: selectedAccount.login };
      void Promise.resolve().then(() => {
        if (!active) return;
        setRepos(null);
        setReposError(null);
        setSelectedRepo(null);
        setRepoSearch("");
        void contextLocationFor(currentRuntimeKey, machineHomes.current)
          .then((runtime) => readBridge().ghListRepos({ runtime, account }))
          .then((result) => {
            if (active) setRepos(result.repos);
          })
          .catch((error) => {
            if (!active) return;
            setRepos([]);
            setReposError(errorMessage(error, t`Couldn't list repositories.`));
          });
      });
      return () => {
        active = false;
      };
    },
  );
  useEffect(() => loadAccountRepos(runtimeKey, accountKey), [runtimeKey, accountKey]);

  const query = repoSearch.trim().toLowerCase();
  const filteredRepos = (repos ?? []).filter(
    (r) =>
      !query ||
      r.nameWithOwner.toLowerCase().includes(query) ||
      r.description.toLowerCase().includes(query),
  );

  const scratchParent = dir || defaultDir;
  const pickerLeaf = scratchParent ? splitPathLeaf(scratchParent) : null;

  const targetError =
    mode === "github"
      ? selectedRepo
        ? null
        : t`Select a repository.`
      : url.trim()
        ? null
        : t`Enter a repository URL.`;
  const nameError = validateProjectName(name);
  // A machine's folder browser only returns folders that exist on it, so any
  // chosen folder works; this computer also checks the native/WSL match.
  const parentError = machineKey
    ? scratchParent
      ? null
      : t`Choose a folder…`
    : validateScratchParent(scratchParent, choiceForRuntime(runtimeKey));
  const validationError = targetError ?? nameError ?? parentError;
  const parentMismatch = scratchParent ? parentError : null;
  const inlineError = submitError ?? parentMismatch;

  function selectMode(next: CloneMode) {
    modeTouched.current = true;
    setMode(next);
    setSubmitError(null);
  }

  function selectRepo(repo: GitHubRepoSummary) {
    setSelectedRepo(repo);
    setSubmitError(null);
    if (!nameTouched.current) setName(cloneFolderNameFromRepo(repo.nameWithOwner));
  }

  function changeUrl(value: string) {
    setUrl(value);
    setSubmitError(null);
    if (!nameTouched.current) setName(cloneFolderNameFromUrl(value));
  }

  async function handleBrowse() {
    if (machineKey) {
      setMachinePickerOpen(true);
      return;
    }
    const picked = await readBridge().pickFolder(scratchParent || undefined);
    if (!picked) return;
    setDir(picked);
    setSubmitError(null);
  }

  async function handleSubmit() {
    if (validationError) return;
    setBusy(true);
    setSubmitError(null);
    try {
      const source =
        mode === "github"
          ? ({
              kind: "github",
              nameWithOwner: selectedRepo!.nameWithOwner,
              account: { host: selectedAccount!.host, login: selectedAccount!.login },
            } as const)
          : ({ kind: "url", url: url.trim() } as const);
      const target = { parentDir: scratchParent, name, source };
      await (machineKey
        ? commitRemoteCloneProject({ connectionKey: machineKey, ...target })
        : commitCloneProject({ choice: choiceForRuntime(runtimeKey), ...target }));
      usePanelStore.getState().closeCloneProjectModal();
    } catch (error) {
      setSubmitError(errorMessage(error, t`Couldn't clone the repository.`));
    } finally {
      setBusy(false);
    }
  }
  const cloneTarget =
    mode === "github"
      ? (selectedRepo?.nameWithOwner ?? t`repository`)
      : url.trim() || t`repository`;

  if (busy) {
    return (
      <>
        <Modal.Header>
          <Modal.Heading>
            <Trans>Cloning…</Trans>
          </Modal.Heading>
        </Modal.Header>
        <Modal.Body className="flex flex-col items-center justify-center gap-4 text-center">
          <PixelLoader size="lg" className="text-foreground" />
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium text-foreground">
              <Trans>Cloning {cloneTarget}</Trans>
            </p>
            <p className="text-xs text-muted">
              <Trans>
                Downloading into “{name || t`the chosen folder`}”. This can take a moment for large
                repositories.
              </Trans>
            </p>
          </div>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="tertiary" isDisabled isPending>
            <Trans>Cloning…</Trans>
          </Button>
        </Modal.Footer>
      </>
    );
  }

  return (
    <>
      <Modal.CloseTrigger />
      <Modal.Header className="gap-1">
        <Modal.Heading>
          <Trans>Clone a repository</Trans>
        </Modal.Heading>
        <p className="text-xs text-muted">
          <Trans>Browse your GitHub repositories or paste a clone URL.</Trans>
        </p>
      </Modal.Header>
      <Modal.Body className="mt-4 flex flex-col gap-3">
        <Tabs
          selectedKey={mode}
          onSelectionChange={(key) => selectMode(key as CloneMode)}
          className="flex min-h-64 flex-1 flex-col gap-2"
        >
          <div className="flex h-10 shrink-0 items-center justify-between gap-3">
            <Tabs.ListContainer className="form-tablist form-tablist-inline w-fit shrink-0">
              <Tabs.List aria-label={t`Repository source`}>
                <Tabs.Tab id="github" className="gap-1.5 whitespace-nowrap">
                  <GitHubMark className="size-3.5" />
                  GitHub
                  <Tabs.Indicator />
                </Tabs.Tab>
                <Tabs.Tab id="url" className="gap-1.5 whitespace-nowrap">
                  <Link2 className="size-3.5" />
                  <Trans>Clone URL</Trans>
                  <Tabs.Indicator />
                </Tabs.Tab>
              </Tabs.List>
            </Tabs.ListContainer>
            {mode === "github" && accounts ? (
              <GitHubAccountPicker
                accounts={accounts}
                selectedAccount={selectedAccount}
                onSelectAccount={setSelectedAccount}
              />
            ) : null}
          </div>
          <Tabs.Panel id={mode} className="m-0 flex min-h-0 flex-1 flex-col gap-2 p-0 outline-none">
            {mode === "github" ? (
              <GitHubRepoBrowser
                accounts={accounts}
                repos={repos}
                reposError={reposError}
                filteredRepos={filteredRepos}
                repoSearch={repoSearch}
                onSearch={setRepoSearch}
                selectedRepoId={selectedRepo?.nameWithOwner ?? null}
                onSelectRepo={selectRepo}
                onSwitchToUrl={() => selectMode("url")}
              />
            ) : (
              <>
                <Input
                  aria-label={t`Repository URL`}
                  className="shrink-0"
                  placeholder="https://github.com/owner/repo.git"
                  value={url}
                  onChange={(e) => changeUrl(e.target.value)}
                />
                <ContentSurface className="flex min-h-40 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-muted">
                  <Link2 className="size-5" />
                  <Trans>Works with HTTPS and SSH URLs from any Git host.</Trans>
                </ContentSurface>
              </>
            )}
          </Tabs.Panel>
        </Tabs>

        <div className="grid shrink-0 gap-3 sm:grid-cols-2">
          {/* Runtime (WSL distros and paired machines) */}
          {showRuntime ? (
            <ProjectRuntimePicker
              runtimeKey={runtimeKey}
              distros={distros}
              machines={machines}
              onChange={setRuntimeKey}
            />
          ) : null}

          {/* Folder name */}
          <div className="flex flex-col gap-1.5">
            <Label className="text-xs font-medium text-muted">
              <Trans>Folder name</Trans>
            </Label>
            <Input
              aria-label={t`Folder name`}
              placeholder={t`repository`}
              value={name}
              onChange={(e) => {
                nameTouched.current = true;
                setName(e.target.value);
              }}
            />
          </div>

          {/* Location */}
          <div className={`flex min-w-0 flex-col gap-1.5 ${showRuntime ? "sm:col-span-2" : ""}`}>
            <Label className="text-xs font-medium text-muted">
              <Trans>Location</Trans>
            </Label>
            <Button
              aria-label={t`Browse for parent folder`}
              variant="tertiary"
              className="form-field w-full justify-start gap-2 font-normal"
              onPress={() => void handleBrowse()}
            >
              <FolderOpen className="size-4 shrink-0 text-muted" />
              {pickerLeaf ? (
                <span className="flex min-w-0 flex-1 items-center text-left">
                  <span className="truncate">{pickerLeaf.head}</span>
                  <span className="shrink-0">{pickerLeaf.tail}</span>
                </span>
              ) : (
                <span className="flex-1 text-left text-muted">
                  <Trans>Choose a folder…</Trans>
                </span>
              )}
            </Button>
          </div>
        </div>
      </Modal.Body>
      <Modal.Footer>
        {/* Two lines fit beside the buttons, so an error never resizes the dialog. */}
        {inlineError ? (
          <p
            role="alert"
            title={inlineError}
            className="line-clamp-2 min-w-0 flex-1 break-words text-xs text-danger"
          >
            {inlineError}
          </p>
        ) : null}
        <Button slot="close" variant="ghost" className="text-muted">
          <Trans>Cancel</Trans>
        </Button>
        <Button
          variant="tertiary"
          isDisabled={!!validationError}
          onPress={() => void handleSubmit()}
        >
          <Trans>Clone</Trans>
        </Button>
      </Modal.Footer>
      {machinePickerOpen && machineKey ? (
        <MachineFolderPicker
          connectionKey={machineKey}
          initialPath={scratchParent}
          onClose={() => setMachinePickerOpen(false)}
          onSelect={(path) => {
            setDir(path);
            setSubmitError(null);
          }}
        />
      ) : null}
    </>
  );
}
