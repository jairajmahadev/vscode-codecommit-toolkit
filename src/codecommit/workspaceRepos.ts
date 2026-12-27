import * as vscode from 'vscode';

/** A CodeCommit repository referenced by a git remote of a folder open in this window. */
export interface WorkspaceRepoRef {
  name: string;
  /** Region from the remote URL; undefined for `codecommit://repo` remotes, which use the profile's region. */
  region?: string;
  localPath: string;
  /** Name of the git remote pointing at the repository. */
  remote: string;
  /** Checked-out branch, undefined when HEAD is detached. */
  branch?: string;
}

/**
 * Parses CodeCommit remote URLs:
 * - https://git-codecommit.<region>.amazonaws.com/v1/repos/<name>      (also -fips, .com.cn)
 * - ssh://[user@]git-codecommit.<region>.amazonaws.com/v1/repos/<name>
 * - codecommit::<region>://[profile@]<name>                              (git-remote-codecommit)
 * - codecommit://[profile@]<name>
 */
export function parseCodeCommitRemote(url: string): { name: string; region?: string } | undefined {
  const trimmed = url.trim();

  const grc = /^codecommit:(?::([a-z0-9-]+):)?\/\/(?:[^@/]+@)?([^/?#]+?)\/?$/i.exec(trimmed);
  if (grc) return { name: decodeURIComponent(grc[2]), region: grc[1]?.toLowerCase() };

  const http = /^(?:https|ssh):\/\/(?:[^@/]+@)?git-codecommit(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?(?::\d+)?\/v1\/repos\/([^/?#]+?)\/?$/i.exec(
    trimmed,
  );
  if (http) return { name: decodeURIComponent(http[2]), region: http[1].toLowerCase() };

  return undefined;
}

// Minimal typing of the built-in Git extension API (vscode.git, API version 1).
interface GitRemote {
  name: string;
  fetchUrl?: string;
  pushUrl?: string;
}
interface GitRepository {
  rootUri: vscode.Uri;
  state: { remotes: GitRemote[]; HEAD?: { name?: string }; onDidChange: vscode.Event<void> };
  fetch(remote?: string, ref?: string): Promise<void>;
  checkout(treeish: string): Promise<void>;
}
interface GitApi {
  repositories: GitRepository[];
  onDidOpenRepository: vscode.Event<GitRepository>;
  onDidCloseRepository: vscode.Event<GitRepository>;
}

/** Tracks which CodeCommit repositories are open in the current VS Code window (via their git remotes). */
export class WorkspaceRepositories implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly repoListeners = new Map<string, vscode.Disposable>();
  private git?: GitApi;
  private _refs: WorkspaceRepoRef[] = [];
  private key = '';

  get refs(): readonly WorkspaceRepoRef[] {
    return this._refs;
  }

  async initialize(): Promise<void> {
    try {
      const ext = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
      if (!ext) return;
      const exports = ext.isActive ? ext.exports : await ext.activate();
      this.git = exports.getAPI(1);
    } catch {
      return; // Git extension disabled: no workspace filtering, everything is shown.
    }

    const git = this.git;
    for (const repo of git.repositories) this.watch(repo);
    this.disposables.push(
      git.onDidOpenRepository((repo) => {
        this.watch(repo);
        this.update();
      }),
      git.onDidCloseRepository((repo) => {
        this.repoListeners.get(repo.rootUri.toString())?.dispose();
        this.repoListeners.delete(repo.rootUri.toString());
        this.update();
      }),
    );
    this.update();
  }

  /** Fetches `branch` from the repository's remote and checks it out in the local clone. */
  async checkout(ref: WorkspaceRepoRef, branch: string): Promise<void> {
    const repo = this.git?.repositories.find((r) => r.rootUri.fsPath === ref.localPath);
    if (!repo) throw new Error(`${ref.localPath} is no longer open in this window.`);
    await repo.fetch(ref.remote, branch);
    // Creates a local tracking branch from <remote>/<branch> if there isn't one yet.
    await repo.checkout(branch);
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.repoListeners.forEach((d) => d.dispose());
    this.emitter.dispose();
  }

  private watch(repo: GitRepository): void {
    const id = repo.rootUri.toString();
    if (this.repoListeners.has(id)) return;
    // Remotes can be added/changed after the repository is opened.
    this.repoListeners.set(id, repo.state.onDidChange(() => this.update()));
  }

  private update(): void {
    const refs: WorkspaceRepoRef[] = [];
    for (const repo of this.git?.repositories ?? []) {
      for (const remote of repo.state.remotes) {
        for (const url of [remote.fetchUrl, remote.pushUrl]) {
          const parsed = url ? parseCodeCommitRemote(url) : undefined;
          if (parsed && !refs.some((r) => r.name === parsed.name && r.region === parsed.region)) {
            refs.push({ ...parsed, localPath: repo.rootUri.fsPath, remote: remote.name, branch: repo.state.HEAD?.name });
          }
        }
      }
    }
    // Repository state changes fire often (every file change); only notify when the set of repos changes.
    // Includes the checked-out branch, so switching branches updates "Current branch" in the Pull Requests view.
    const key = refs.map((r) => `${r.region ?? ''}/${r.name}@${r.localPath}#${r.branch ?? ''}`).sort().join('|');
    if (key === this.key) return;
    this.key = key;
    this._refs = refs;
    this.emitter.fire();
  }
}
