import * as vscode from 'vscode';
import type { AuthManager } from '../auth/authManager';
import type { CodeCommitService, Repository } from '../codecommit/service';
import type { WorkspaceRepositories, WorkspaceRepoRef } from '../codecommit/workspaceRepos';

export class RepositoryNode extends vscode.TreeItem {
  constructor(
    readonly repo: Repository,
    /** Local folder in this window that has this repository as a remote, if any. */
    localPath?: string,
    /** Character ranges of the name to highlight (search matches). */
    highlights?: [number, number][],
  ) {
    super({ label: repo.repositoryName, highlights }, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = repo.Arn ?? repo.repositoryName;
    this.contextValue = 'repository';
    this.iconPath = new vscode.ThemeIcon(localPath ? 'root-folder-opened' : 'repo');
    this.description = repo.repositoryDescription;

    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**$(repo) ${escape(repo.repositoryName)}**\n\n`);
    if (repo.repositoryDescription) md.appendMarkdown(`${escape(repo.repositoryDescription)}\n\n`);
    md.appendMarkdown(`---\n\n`);
    if (localPath) md.appendMarkdown(`$(folder-opened) Open in this window: \`${localPath}\`\n\n`);
    if (repo.detailsUnavailable) md.appendMarkdown(`$(warning) ${escape(repo.detailsUnavailable)}\n\n`);
    if (repo.defaultBranch) md.appendMarkdown(`$(git-branch) Default branch: \`${repo.defaultBranch}\`\n\n`);
    if (repo.lastModifiedDate) md.appendMarkdown(`$(history) Last modified: ${repo.lastModifiedDate.toLocaleString()}\n\n`);
    if (repo.creationDate) md.appendMarkdown(`$(calendar) Created: ${repo.creationDate.toLocaleString()}\n\n`);
    if (repo.cloneUrlHttp) md.appendMarkdown(`$(link) \`${repo.cloneUrlHttp}\``);
    this.tooltip = md;
  }
}

export class BranchNode extends vscode.TreeItem {
  constructor(repo: Repository, branch: string) {
    super(branch, vscode.TreeItemCollapsibleState.None);
    this.id = `${repo.Arn ?? repo.repositoryName}#${branch}`;
    this.contextValue = 'branch';
    const isDefault = branch === repo.defaultBranch;
    this.iconPath = new vscode.ThemeIcon(isDefault ? 'star-full' : 'git-branch');
    this.description = isDefault ? 'default' : undefined;
  }
}

export class MessageNode extends vscode.TreeItem {
  constructor(message: string, icon: string, command?: vscode.Command, tooltip?: string, description?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = command;
    this.tooltip = tooltip ?? message;
    this.description = description;
  }
}

/** The search bar row pinned to the top of the repository list. */
export class SearchNode extends vscode.TreeItem {
  constructor(query: string, shown: number, total: number) {
    super(query ? `"${query}"` : 'Search repositories…', vscode.TreeItemCollapsibleState.None);
    this.id = 'codecommit.search';
    this.iconPath = new vscode.ThemeIcon('search');
    this.command = { command: 'codecommit.searchRepositories', title: 'Search Repositories' };
    if (query) {
      this.contextValue = 'searchActive';
      this.description = `${shown} of ${total} ${total === 1 ? 'repository' : 'repositories'}`;
      this.tooltip = 'Click to change the search, or clear it with ✕.';
    } else {
      this.contextValue = 'search';
      this.tooltip = 'Search repositories by name or description';
    }
  }
}

type Node = RepositoryNode | BranchNode | MessageNode | SearchNode;

const SHOW_ALL_KEY = 'codecommit.showAllRepositories';

export class RepositoryTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  /** All repositories in the current region (unfiltered), used by palette commands. */
  repositories: Repository[] = [];
  /** Region the cached `repositories` belong to; undefined means the cache is stale. */
  private cachedRegion?: string;
  private query = '';

  constructor(
    private readonly auth: AuthManager,
    private readonly service: CodeCommitService,
    private readonly workspaceRepos: WorkspaceRepositories,
    private readonly state: vscode.Memento,
  ) {}

  /** Re-fetch repositories from AWS. */
  refresh(): void {
    this.cachedRegion = undefined;
    this.emitter.fire(undefined);
  }

  /** Re-render from the cached list (e.g. filter toggled, workspace folders changed). */
  rerender(): void {
    this.emitter.fire(undefined);
  }

  get showAll(): boolean {
    return this.state.get<boolean>(SHOW_ALL_KEY, false);
  }

  /** True when the view is currently showing only repositories open in this window. */
  get isFiltering(): boolean {
    return !this.showAll && this.workspaceRepos.refs.length > 0;
  }

  async setShowAll(showAll: boolean): Promise<void> {
    await this.state.update(SHOW_ALL_KEY, showAll);
    await this.updateContext();
    this.rerender();
  }

  get searchQuery(): string {
    return this.query;
  }

  /** Filters the list by name/description. Uses the cached list, so it's cheap to call on every keystroke. */
  async setSearch(query: string): Promise<void> {
    const next = query.trim();
    if (next === this.query) return;
    this.query = next;
    await vscode.commands.executeCommand('setContext', 'codecommit.searching', next.length > 0);
    this.rerender();
  }

  async updateContext(): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'codecommit.showAll', this.showAll);
    await vscode.commands.executeCommand('setContext', 'codecommit.hasWorkspaceRepos', this.workspaceRepos.refs.length > 0);
  }

  getTreeItem(element: Node): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: Node): Promise<Node[]> {
    if (!element) return this.getRoot();
    if (element instanceof RepositoryNode) return this.getBranches(element.repo);
    return [];
  }

  private async getRoot(): Promise<Node[]> {
    if (!this.auth.isSignedIn) {
      this.repositories = [];
      this.cachedRegion = undefined;
      await setEmpty(false);
      return [];
    }

    const region = this.service.region;
    try {
      if (this.cachedRegion !== region) {
        this.repositories = await this.service.listRepositories();
        this.cachedRegion = region;
      }
    } catch (err) {
      this.repositories = [];
      this.cachedRegion = undefined;
      await setEmpty(false);
      return errorNodes(err);
    }

    const refs = this.workspaceRepos.refs;
    const inRegion = (ref: WorkspaceRepoRef) => !ref.region || ref.region === region;
    const localPathOf = (repo: Repository) =>
      refs.find((ref) => ref.name === repo.repositoryName && inRegion(ref))?.localPath;

    const total = this.repositories.length;
    // Open-in-this-window repositories first; sort is stable, so name order is kept otherwise.
    const openFirst = (nodes: RepositoryNode[]) => nodes.sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)));

    // Searching: always searches all repositories in the region, regardless of the workspace filter.
    if (this.query) {
      await setEmpty(false);
      const terms = this.query.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = this.repositories.filter((r) => matchesSearch(r, terms));
      const nodes: Node[] = [new SearchNode(this.query, matches.length, total)];
      if (matches.length === 0) {
        nodes.push(new MessageNode(`No repositories match "${this.query}"`, 'circle-slash'));
      } else {
        nodes.push(...openFirst(matches.map((r) => new RepositoryNode(r, localPathOf(r), highlightRanges(r.repositoryName, terms)))));
      }
      return nodes;
    }

    if (!this.isFiltering) {
      await setEmpty(total === 0);
      // No search bar on an empty list, so the "No repositories found" welcome message can show.
      if (total === 0) return [];
      return [new SearchNode('', total, total), ...openFirst(this.repositories.map((r) => new RepositoryNode(r, localPathOf(r))))];
    }

    // Filtered: only repositories that folders in this window point at.
    await setEmpty(false);
    const nodes: Node[] = total > 0 ? [new SearchNode('', total, total)] : [];
    for (const repo of this.repositories) {
      const localPath = localPathOf(repo);
      if (localPath) nodes.push(new RepositoryNode(repo, localPath));
    }
    for (const ref of refs) {
      if (ref.region && ref.region !== region) {
        nodes.push(
          new MessageNode(
            ref.name,
            'globe',
            { command: 'codecommit.selectRegion', title: 'Switch Region', arguments: [ref.region] },
            `${ref.name} (open at ${ref.localPath}) is in ${ref.region}. Click to switch to that region.`,
            `in ${ref.region}, click to switch region`,
          ),
        );
      } else if (!this.repositories.some((r) => r.repositoryName === ref.name)) {
        nodes.push(
          new MessageNode(
            ref.name,
            'warning',
            undefined,
            `${ref.name} (open at ${ref.localPath}) wasn't found in ${region} for the signed-in account. It may belong to another account, or you may not have access.`,
            'not found in this account',
          ),
        );
      }
    }
    nodes.push(
      new MessageNode('Show all repositories…', 'list-unordered', {
        command: 'codecommit.showAllRepositories',
        title: 'Show All Repositories',
      }),
    );
    return nodes;
  }

  private async getBranches(repo: Repository): Promise<Node[]> {
    try {
      const branches = await this.service.listBranches(repo.repositoryName);
      if (branches.length === 0) return [new MessageNode('No branches (empty repository)', 'info')];
      // Default branch first.
      branches.sort((a, b) => Number(b === repo.defaultBranch) - Number(a === repo.defaultBranch));
      return branches.map((b) => new BranchNode(repo, b));
    } catch (err) {
      return errorNodes(err);
    }
  }
}

/** Every search word must appear in the name or description (case-insensitive). */
function matchesSearch(repo: Repository, terms: string[]): boolean {
  const haystack = `${repo.repositoryName} ${repo.repositoryDescription ?? ''}`.toLowerCase();
  return terms.every((t) => haystack.includes(t));
}

/** Non-overlapping [start, end) ranges of the search words within the repository name. */
function highlightRanges(name: string, terms: string[]): [number, number][] {
  const lower = name.toLowerCase();
  const ranges: [number, number][] = [];
  for (const term of terms) {
    const start = lower.indexOf(term);
    if (start >= 0) ranges.push([start, start + term.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

function isOpen(node: Node): boolean {
  return node.iconPath instanceof vscode.ThemeIcon && node.iconPath.id === 'root-folder-opened';
}

function errorNodes(err: unknown): Node[] {
  const e = err as Error;
  const message = e?.message ?? String(err);
  const authProblem =
    /SessionExpired|Credential|Token|Expired|UnrecognizedClient|InvalidClient|SSO/i.test(`${e?.name} ${message}`);
  const nodes: Node[] = [
    new MessageNode(message, 'error', { command: 'codecommit.refresh', title: 'Retry' }, `${message}\n\nClick to retry.`),
  ];
  if (authProblem) {
    nodes.push(new MessageNode('Sign in again…', 'sign-in', { command: 'codecommit.signIn', title: 'Sign In' }));
  }
  return nodes;
}

function setEmpty(empty: boolean) {
  return vscode.commands.executeCommand('setContext', 'codecommit.empty', empty);
}

function escape(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>$]/g, '\\$&');
}
