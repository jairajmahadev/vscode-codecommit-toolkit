import * as vscode from 'vscode';
import type { AuthManager } from '../auth/authManager';
import type { CodeCommitService, PullRequestInfo } from '../codecommit/service';
import type { WorkspaceRepositories, WorkspaceRepoRef } from '../codecommit/workspaceRepos';

/** Which repositories the Pull Requests view scans. */
export type PullRequestScope = 'openAndStarred' | 'all';

const CLOSED_PER_REPO = 10;
const CONCURRENCY = 6;

/** Dropdowns inside each repository. */
type GroupKind = 'review' | 'mine' | 'open' | 'closed';

const GROUP_ICONS: Record<GroupKind, string> = {
  review: 'eye',
  mine: 'account',
  open: 'git-pull-request',
  closed: 'history',
};

export class PullRequestGroupNode extends vscode.TreeItem {
  constructor(
    readonly kind: GroupKind,
    label: string,
    expanded: boolean,
    count: number | undefined,
    readonly repositoryName: string,
  ) {
    super(label, expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `codecommit.prGroup/${repositoryName}/${kind}`;
    this.contextValue = `prGroup.${kind}`;
    this.iconPath = new vscode.ThemeIcon(GROUP_ICONS[kind]);
    if (count !== undefined) this.description = String(count);
  }
}

/** A repository at the top level of the view; its children are the pull request dropdowns. */
export class PullRequestRepoNode extends vscode.TreeItem {
  constructor(
    readonly repositoryName: string,
    kind: 'open' | 'starred' | 'other',
    openCount: number,
    reviewCount: number,
    clone?: WorkspaceRepoRef,
    failed = false,
  ) {
    super(repositoryName, openCount > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `codecommit.prRepo/${repositoryName}`;
    this.contextValue = 'prRepository';
    this.iconPath = new vscode.ThemeIcon(kind === 'open' ? 'root-folder-opened' : kind === 'starred' ? 'star-full' : 'repo');
    this.description = [
      failed ? "couldn't load" : `${openCount} open`,
      reviewCount > 0 ? `${reviewCount} to review` : undefined,
      clone?.branch ? `on ${clone.branch}` : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    this.tooltip =
      kind === 'open'
        ? `${repositoryName}: cloned at ${clone?.localPath}${clone?.branch ? ` (on ${clone.branch})` : ''}`
        : kind === 'starred'
          ? `${repositoryName}: starred`
          : repositoryName;
  }
}

export class PullRequestNode extends vscode.TreeItem {
  constructor(
    readonly pr: PullRequestInfo,
    readonly flags: { mine: boolean; approvedByMe: boolean; checkout?: WorkspaceRepoRef; isCurrent: boolean },
    /** Unique per place in the tree: the same PR can appear in several groups. */
    place: string,
  ) {
    super(`#${pr.id} ${pr.title}`, vscode.TreeItemCollapsibleState.None);
    this.id = `${place}/${pr.repositoryName}/${pr.id}`;
    this.iconPath = prIcon(pr);
    this.description = [
      flags.isCurrent && pr.status === 'OPEN' ? 'checked out' : undefined,
      approvalSummary(pr),
      `${pr.source} → ${pr.destination}`,
    ]
      .filter(Boolean)
      .join(' · ');
    this.tooltip = prTooltip(pr, flags.checkout);
    this.command = { command: 'codecommit.openPullRequest', title: 'Open Pull Request', arguments: [this] };

    // Space-separated flags; menus match with regular expressions on these words.
    const ctx = ['pullRequest'];
    if (pr.status === 'OPEN') {
      ctx.push('open');
      if (!flags.mine && !flags.approvedByMe && pr.revisionId) ctx.push('canApprove');
      if (flags.approvedByMe) ctx.push('canRevoke');
    }
    if (flags.checkout && pr.status === 'OPEN' && !flags.isCurrent) ctx.push('canCheckout');
    this.contextValue = ctx.join(' ');
  }
}

class InfoNode extends vscode.TreeItem {
  constructor(label: string, icon: string, tooltip?: string, command?: vscode.Command) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.tooltip = tooltip ?? label;
    this.command = command;
    this.contextValue = 'prInfo';
  }
}

type Node = PullRequestGroupNode | PullRequestRepoNode | PullRequestNode | InfoNode;

interface LoadResult {
  region: string;
  me?: string;
  repos: string[];
  prs: PullRequestInfo[];
  failures: { repo: string; message: string }[];
  /** Set when nothing could be loaded at all (e.g. expired credentials). */
  error?: Error;
  loadedAt: number;
}

export class PullRequestTreeProvider implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly loadedEmitter = new vscode.EventEmitter<void>();
  /** Fires after open pull requests were (re)loaded. */
  readonly onDidLoad = this.loadedEmitter.event;

  private data?: LoadResult;
  private inflight?: Promise<LoadResult>;
  private readonly closed = new Map<string, Promise<{ prs: PullRequestInfo[]; failed: boolean }>>();

  constructor(
    private readonly auth: AuthManager,
    private readonly service: CodeCommitService,
    private readonly workspaceRepos: WorkspaceRepositories,
    private readonly starredNames: (region: string) => string[],
    private readonly getAllRepositoryNames: () => Promise<string[]>,
  ) {}

  dispose(): void {
    this.emitter.dispose();
    this.loadedEmitter.dispose();
  }

  get scope(): PullRequestScope {
    return vscode.workspace.getConfiguration('codecommit').get<PullRequestScope>('pullRequests.repositories', 'openAndStarred');
  }

  /** Age of the loaded data in ms, or Infinity if nothing is loaded. */
  get age(): number {
    return this.data ? Date.now() - this.data.loadedAt : Infinity;
  }

  /** Open pull requests waiting for the signed-in identity's review. */
  get reviewCount(): number {
    const d = this.data;
    return d ? d.prs.filter((pr) => this.isWaitingForMe(pr, d.me)).length : 0;
  }

  /** Reload from AWS. */
  refresh(): void {
    this.data = undefined;
    this.inflight = undefined;
    this.closed.clear();
    this.emitter.fire(undefined);
  }

  /** Re-render without reloading (e.g. the checked-out branch changed). */
  rerender(): void {
    this.emitter.fire(undefined);
  }

  /** Replaces one pull request in the loaded data, e.g. after approving it. */
  async reloadPullRequest(id: string): Promise<void> {
    const d = this.data;
    if (!d) return;
    const updated = await this.service.getPullRequest(id);
    d.prs = d.prs.map((p) => (p.id === id ? updated : p)).filter((p) => p.status === 'OPEN');
    this.emitter.fire(undefined);
    this.loadedEmitter.fire();
  }

  /** Repositories to scan in the current region. */
  async scopeRepositories(): Promise<string[]> {
    if (this.scope === 'all') return this.getAllRepositoryNames();
    const region = this.service.region;
    const names = new Set<string>();
    for (const ref of this.workspaceRepos.refs) {
      if (!ref.region || ref.region === region) names.add(ref.name);
    }
    for (const name of this.starredNames(region)) names.add(name);
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  getTreeItem(element: Node): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: Node): Promise<Node[]> {
    if (!this.auth.isSignedIn) {
      await setContext('codecommit.prNoScope', false);
      return [];
    }
    if (!element) return this.getRoot();
    if (element instanceof PullRequestGroupNode) return this.getGroup(element);
    if (element instanceof PullRequestRepoNode) return this.getRepo(element.repositoryName);
    return [];
  }

  private load(): Promise<LoadResult> {
    if (this.data) return Promise.resolve(this.data);
    if (!this.inflight) {
      const inflight = this.fetchOpen().then((result) => {
        if (this.inflight === inflight) {
          this.data = result;
          this.inflight = undefined;
          this.loadedEmitter.fire();
        }
        return result;
      });
      this.inflight = inflight;
    }
    return this.inflight;
  }

  private async fetchOpen(): Promise<LoadResult> {
    const region = this.service.region;
    const loadedAt = Date.now();
    let repos: string[];
    try {
      repos = await this.scopeRepositories();
    } catch (err) {
      return { region, repos: [], prs: [], failures: [], error: asError(err), loadedAt };
    }
    if (repos.length === 0) return { region, repos, prs: [], failures: [], loadedAt };

    // Who am I: needed for "Created by me" and "Waiting for my review". Not fatal if STS fails.
    const mePromise = this.auth.getCallerArn().catch(() => undefined);
    const failures: LoadResult['failures'] = [];
    const idLists = await mapLimit(repos, CONCURRENCY, async (repo) => {
      try {
        return await this.service.listPullRequestIds(repo, 'OPEN');
      } catch (err) {
        failures.push({ repo, message: asError(err).message });
        return [];
      }
    });
    const ids = idLists.flat();
    const prs: PullRequestInfo[] = [];
    await mapLimit(ids, CONCURRENCY, async (id) => {
      try {
        prs.push(await this.service.getPullRequest(id));
      } catch (err) {
        failures.push({ repo: `#${id}`, message: asError(err).message });
      }
    });
    prs.sort(newestFirst);
    const me = await mePromise;
    // Every repository failed: report it as an error (most likely credentials or permissions).
    const error = failures.length > 0 && failures.length >= repos.length && prs.length === 0 ? new Error(failures[0].message) : undefined;
    return { region, me, repos, prs, failures, error, loadedAt };
  }

  private async getRoot(): Promise<Node[]> {
    const d = await vscode.window.withProgress({ location: { viewId: 'codecommit.pullRequests' } }, () => this.load());
    await setContext('codecommit.prNoScope', d.repos.length === 0 && !d.error);
    if (d.error) return errorNodes(d.error);
    if (d.repos.length === 0) return []; // welcome view explains how to pick repositories

    const nodes: Node[] = [];
    // Failures of individual pull requests (failed repositories are shown on their own row).
    const prFailures = d.failures.filter((f) => f.repo.startsWith('#'));
    if (prFailures.length > 0) {
      nodes.push(
        new InfoNode(
          prFailures.length === 1 ? `Couldn't load pull request ${prFailures[0].repo}` : `Couldn't load ${prFailures.length} pull requests`,
          'warning',
          prFailures.map((f) => `${f.repo}: ${f.message}`).join('\n'),
          { command: 'codecommit.refreshPullRequests', title: 'Retry' },
        ),
      );
    }

    // Repositories: cloned in this window first, then starred, then (in "all" scope) the rest.
    const open = new Set(this.workspaceRepos.refs.filter((r) => !r.region || r.region === d.region).map((r) => r.name));
    const starred = new Set(this.starredNames(d.region));
    const kindOf = (name: string) => (open.has(name) ? 'open' : starred.has(name) ? 'starred' : 'other');
    const rank = { open: 0, starred: 1, other: 2 } as const;
    const count = (name: string, filter: (pr: PullRequestInfo) => boolean = () => true) =>
      d.prs.filter((pr) => pr.repositoryName === name && filter(pr)).length;
    const repos = d.repos
      // With every repository in scope, only list the ones that matter: with open PRs, cloned or starred.
      .filter((name) => this.scope !== 'all' || count(name) > 0 || kindOf(name) !== 'other')
      .sort((a, b) => rank[kindOf(a)] - rank[kindOf(b)] || a.localeCompare(b));
    for (const name of repos) {
      nodes.push(
        new PullRequestRepoNode(
          name,
          kindOf(name),
          count(name),
          count(name, (pr) => this.isWaitingForMe(pr, d.me)),
          this.localClone(name, d.region),
          d.failures.some((f) => f.repo === name),
        ),
      );
    }
    if (this.scope === 'all' && repos.length === 0) {
      nodes.push(new InfoNode(`No open pull requests in ${plural(d.repos.length, 'repository', 'repositories')}`, 'info'));
    }
    return nodes;
  }

  /** The pull request dropdowns of one repository. */
  private async getRepo(repositoryName: string): Promise<Node[]> {
    const d = await this.load();
    const failure = d.failures.find((f) => f.repo === repositoryName);
    const closed = new PullRequestGroupNode('closed', 'Merged / closed', false, undefined, repositoryName);
    if (failure) return [new InfoNode("Couldn't load pull requests", 'warning', failure.message), closed];

    const prs = d.prs.filter((pr) => pr.repositoryName === repositoryName);
    const review = prs.filter((pr) => this.isWaitingForMe(pr, d.me)).length;
    const mine = prs.filter((pr) => isSameIdentity(pr.authorArn, d.me)).length;
    return [
      new PullRequestGroupNode('review', 'Waiting for my review', review > 0, review, repositoryName),
      new PullRequestGroupNode('mine', 'Created by me', mine > 0, mine, repositoryName),
      // Open everything only when there's nothing more specific to look at.
      new PullRequestGroupNode('open', 'All open', prs.length > 0 && review + mine === 0, prs.length, repositoryName),
      closed,
    ];
  }

  private async getGroup(group: PullRequestGroupNode): Promise<Node[]> {
    const d = await this.load();
    const repo = group.repositoryName;
    const place = `${repo}/${group.kind}`;
    if (group.kind === 'closed') {
      const closed = await this.loadClosed(repo);
      if (closed.failed) return [new InfoNode("Couldn't load merged or closed pull requests", 'warning')];
      if (closed.prs.length === 0) return [new InfoNode('No merged or closed pull requests', 'info')];
      return closed.prs.map((pr) => this.toNode(pr, place, d));
    }

    const inRepo = d.prs.filter((pr) => pr.repositoryName === repo);
    let prs: PullRequestInfo[];
    let empty: string;
    switch (group.kind) {
      case 'review':
        prs = inRepo.filter((pr) => this.isWaitingForMe(pr, d.me));
        empty = d.me ? 'Nothing waiting for your review' : "Couldn't determine who you are signed in as";
        break;
      case 'mine':
        prs = inRepo.filter((pr) => isSameIdentity(pr.authorArn, d.me));
        empty = 'You have no open pull requests here';
        break;
      case 'open':
        prs = inRepo;
        empty = 'No open pull requests';
        break;
    }
    if (prs.length === 0) return [new InfoNode(empty, 'info')];
    return prs.map((pr) => this.toNode(pr, place, d));
  }

  private loadClosed(repositoryName: string): Promise<{ prs: PullRequestInfo[]; failed: boolean }> {
    let pending = this.closed.get(repositoryName);
    if (!pending) {
      pending = (async () => {
        try {
          const ids = await this.service.listPullRequestIds(repositoryName, 'CLOSED', CLOSED_PER_REPO);
          const prs = await mapLimit(ids, CONCURRENCY, (id) => this.service.getPullRequest(id).catch(() => undefined));
          return { prs: prs.filter((p): p is PullRequestInfo => !!p).sort(newestFirst), failed: false };
        } catch {
          this.closed.delete(repositoryName); // retry on next expand
          return { prs: [], failed: true };
        }
      })();
      this.closed.set(repositoryName, pending);
    }
    return pending;
  }

  private toNode(pr: PullRequestInfo, place: string, d: LoadResult): PullRequestNode {
    const checkout = this.localClone(pr.repositoryName, d.region);
    return new PullRequestNode(
      pr,
      {
        mine: isSameIdentity(pr.authorArn, d.me),
        approvedByMe: !!d.me && (pr.approvedBy ?? []).some((a) => isSameIdentity(a, d.me)),
        checkout,
        isCurrent: !!checkout && checkout.branch === pr.source,
      },
      place,
    );
  }

  /** The folder in this window that is a clone of `repositoryName`, if any. */
  localClone(repositoryName: string, region = this.service.region): WorkspaceRepoRef | undefined {
    return this.workspaceRepos.refs.find((r) => r.name === repositoryName && (!r.region || r.region === region));
  }

  /**
   * Open, not mine, not yet approved by me, and approval rules not yet satisfied.
   * CodeCommit has no assigned reviewers, so this is the closest equivalent.
   */
  private isWaitingForMe(pr: PullRequestInfo, me?: string): boolean {
    if (!me || pr.status !== 'OPEN' || isSameIdentity(pr.authorArn, me)) return false;
    if (pr.approved === true) return false;
    return !(pr.approvedBy ?? []).some((a) => isSameIdentity(a, me));
  }
}

// ---- helpers ----

/** Short display name for an IAM/STS ARN: the session name for assumed roles, otherwise the user name. */
export function displayName(arn?: string): string {
  if (!arn) return 'unknown';
  const resource = arn.split(':').slice(5).join(':');
  const parts = resource.split('/');
  if (parts[0] === 'assumed-role' && parts.length >= 3) return parts.slice(2).join('/');
  if (resource === 'root') return `root (${arn.split(':')[4]})`;
  return parts[parts.length - 1] || arn;
}

function isSameIdentity(a?: string, b?: string): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

function approvalSummary(pr: PullRequestInfo): string {
  if (pr.status !== 'OPEN') return pr.isMerged ? 'merged' : 'closed';
  const count = pr.approvedBy?.length;
  const needed = Math.max(0, ...pr.rules.map((r) => r.approvalsNeeded ?? 0));
  if (pr.overridden) return 'rules overridden';
  if (needed > 0) return `${pr.approved ? '✓ ' : ''}${count ?? '?'}/${needed}`;
  return count ? `✓ ${count}` : '';
}

function prIcon(pr: PullRequestInfo): vscode.ThemeIcon {
  if (pr.status === 'CLOSED') {
    return pr.isMerged
      ? new vscode.ThemeIcon('git-merge', new vscode.ThemeColor('charts.purple'))
      : new vscode.ThemeIcon('git-pull-request-closed', new vscode.ThemeColor('charts.red'));
  }
  if (pr.approved) return new vscode.ThemeIcon('git-pull-request', new vscode.ThemeColor('testing.iconPassed'));
  return new vscode.ThemeIcon('git-pull-request', new vscode.ThemeColor('charts.blue'));
}

function prTooltip(pr: PullRequestInfo, clone: WorkspaceRepoRef | undefined): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown(`**${escape(pr.title)}** #${pr.id}\n\n`);
  md.appendMarkdown(`$(repo) ${escape(pr.repositoryName)} &nbsp; $(git-branch) \`${pr.source}\` → \`${pr.destination}\`\n\n`);
  const state = pr.status === 'OPEN' ? 'Open' : pr.isMerged ? `Merged${pr.mergedBy ? ` by ${escape(displayName(pr.mergedBy))}` : ''}` : 'Closed';
  md.appendMarkdown(`${state} · opened by **${escape(displayName(pr.authorArn))}**`);
  if (pr.creationDate) md.appendMarkdown(` ${relativeTime(pr.creationDate)}`);
  if (pr.lastActivityDate) md.appendMarkdown(` · updated ${relativeTime(pr.lastActivityDate)}`);
  md.appendMarkdown('\n\n');

  if (pr.status === 'OPEN') {
    md.appendMarkdown('---\n\n');
    if (pr.rules.length === 0) md.appendMarkdown('No approval rules\n\n');
    for (const rule of pr.rules) {
      const icon = rule.satisfied ? '$(pass-filled)' : '$(circle-large-outline)';
      const needs = rule.approvalsNeeded ? ` (${rule.approvalsNeeded} ${rule.approvalsNeeded === 1 ? 'approval' : 'approvals'})` : '';
      md.appendMarkdown(`${icon} ${escape(rule.name)}${needs}\n\n`);
    }
    if (pr.overridden) md.appendMarkdown('$(warning) Approval rules were overridden\n\n');
    if (pr.approvedBy) {
      md.appendMarkdown(
        pr.approvedBy.length
          ? `$(check) Approved by ${pr.approvedBy.map((a) => escape(displayName(a))).join(', ')}\n\n`
          : 'No approvals yet\n\n',
      );
    } else {
      md.appendMarkdown("$(warning) Couldn't read approvals (needs codecommit:GetPullRequestApprovalStates)\n\n");
    }
  }
  if (pr.description.trim()) {
    const text = pr.description.trim();
    md.appendMarkdown(`---\n\n${escape(text.length > 400 ? `${text.slice(0, 400)}…` : text)}\n\n`);
  }
  if (clone) md.appendMarkdown(`---\n\n$(folder-opened) Cloned at \`${clone.localPath}\`${clone.branch ? ` (on \`${clone.branch}\`)` : ''}\n\n`);
  return md;
}

function errorNodes(err: Error): Node[] {
  const authProblem = /SessionExpired|Credential|Token|Expired|UnrecognizedClient|InvalidClient|SSO|Not signed in/i.test(
    `${err.name} ${err.message}`,
  );
  const nodes: Node[] = [
    new InfoNode(err.message, 'error', `${err.message}\n\nClick to retry.`, { command: 'codecommit.refreshPullRequests', title: 'Retry' }),
  ];
  if (authProblem) nodes.push(new InfoNode('Sign in again…', 'sign-in', undefined, { command: 'codecommit.signInAgain', title: 'Sign In Again' }));
  return nodes;
}

/** By pull request number, newest first. CodeCommit numbers increase in the order PRs are created. */
function newestFirst(a: PullRequestInfo, b: PullRequestInfo): number {
  return Number(b.id) - Number(a.id) || b.id.localeCompare(a.id);
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function relativeTime(date: Date): string {
  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 31536000],
    ['month', 2592000],
    ['week', 604800],
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
  ];
  const fmt = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) return fmt.format(-Math.round(seconds / size), unit);
  }
  return 'just now';
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function setContext(key: string, value: unknown) {
  return vscode.commands.executeCommand('setContext', key, value);
}

function escape(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>$]/g, '\\$&');
}
