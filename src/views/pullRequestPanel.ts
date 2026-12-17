import * as vscode from 'vscode';
import type { CodeCommitService, FileChange, LineCounts, PullRequestComment, PullRequestEventInfo, PullRequestInfo } from '../codecommit/service';
import type { WorkspaceRepoRef } from '../codecommit/workspaceRepos';
import { CommitFiles, countContributors, openChangeDiff, toWebviewCommits, toWebviewFiles, webviewPage } from './diffs';
import { displayName, mapLimit } from './pullRequestTree';

const LINE_COUNT_CONCURRENCY = 6;

/** What the panel needs from the rest of the extension. */
export interface PullRequestPanelHost {
  readonly extensionUri: vscode.Uri;
  readonly service: CodeCommitService;
  getCallerArn(): Promise<string | undefined>;
  localClone(repositoryName: string): WorkspaceRepoRef | undefined;
  checkout(clone: WorkspaceRepoRef, branch: string): Promise<void>;
  consoleUrl(repositoryName: string, pullRequestId: string): string;
  /** Called after this panel changed the pull request (e.g. approved it), so the sidebar can update. */
  pullRequestChanged(pullRequestId: string): void;
}

type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'approve' }
  | { type: 'revoke' }
  | { type: 'checkout' }
  | { type: 'openInConsole' }
  | { type: 'loadFiles'; commitId: string }
  | { type: 'openDiff'; commitId: string; index: number }
  | { type: 'openFile'; index: number }
  | { type: 'loadLineCounts' };

/** Pull request page: conversation with approvals, commits and changed files, in an editor tab. */
export class PullRequestPanel {
  private static readonly panels = new Map<string, PullRequestPanel>();

  private readonly panel: vscode.WebviewPanel;
  private disposed = false;
  private pr?: PullRequestInfo;
  private commitFiles?: CommitFiles;
  /** Files changed by the whole pull request, and the commits they're compared between. */
  private prFiles?: { changes: FileChange[]; before: string; after: string };
  /** Line counts by blob pair. Blobs never change, so these stay valid across refreshes. */
  private readonly lineCounts = new Map<string, LineCounts | undefined>();
  private loadSeq = 0;

  static show(host: PullRequestPanelHost, pullRequestId: string, title?: string): void {
    const key = `${host.service.region}/${pullRequestId}`;
    const existing = PullRequestPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    PullRequestPanel.panels.set(key, new PullRequestPanel(host, pullRequestId, key, title));
  }

  /** Reloads an open panel for this pull request, e.g. after it was approved from the sidebar. */
  static refreshIfOpen(region: string, pullRequestId: string): void {
    void PullRequestPanel.panels.get(`${region}/${pullRequestId}`)?.load();
  }

  private constructor(
    private readonly host: PullRequestPanelHost,
    private readonly pullRequestId: string,
    private readonly key: string,
    title?: string,
  ) {
    const media = vscode.Uri.joinPath(host.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel(
      'codecommit.pullRequest',
      tabTitle(pullRequestId, title),
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] },
    );
    this.panel.iconPath = vscode.Uri.joinPath(host.extensionUri, 'resources', 'logo.svg');
    this.panel.webview.html = webviewPage(this.panel.webview, media, {
      title: `Pull request #${pullRequestId}`,
      css: 'pullRequest.css',
      script: 'pullRequest.js',
      body: `<main id="app"><div id="root"><p class="muted"><span class="spinner"></span>Loading pull request #${pullRequestId}…</p></div></main>`,
    });
    this.panel.onDidDispose(() => {
      this.disposed = true;
      PullRequestPanel.panels.delete(this.key);
    });
    this.panel.webview.onDidReceiveMessage((msg: FromWebview) => {
      this.handle(msg).catch((err) => this.post({ type: 'actionFailed', message: errorMessage(err) }));
    });
  }

  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  private async handle(msg: FromWebview): Promise<void> {
    switch (msg.type) {
      case 'ready':
      case 'refresh':
        return this.load();
      case 'approve':
      case 'revoke':
        return this.setApproval(msg.type === 'approve');
      case 'checkout':
        return this.checkout();
      case 'openInConsole':
        if (this.pr) await vscode.env.openExternal(vscode.Uri.parse(this.host.consoleUrl(this.pr.repositoryName, this.pr.id)));
        return;
      case 'loadFiles':
        try {
          const files = await this.commitFiles!.list(msg.commitId);
          this.post({ type: 'files', commitId: msg.commitId, files: toWebviewFiles(files) });
        } catch (err) {
          this.post({ type: 'files', commitId: msg.commitId, error: errorMessage(err) });
        }
        return;
      case 'openDiff':
        return this.commitFiles?.openDiff(msg.commitId, msg.index);
      case 'loadLineCounts':
        return this.loadLineCounts();
      case 'openFile': {
        const f = this.prFiles;
        const change = f?.changes[msg.index];
        if (f && change && this.pr) await openChangeDiff(this.pr.repositoryName, change, f.before, f.after);
        return;
      }
    }
  }

  /** Loads the pull request, then its commits/files and its activity in parallel. */
  private async load(): Promise<void> {
    const seq = ++this.loadSeq;
    const service = this.host.service;
    let pr: PullRequestInfo;
    let me: string | undefined;
    try {
      [pr, me] = await Promise.all([service.getPullRequest(this.pullRequestId), this.host.getCallerArn()]);
    } catch (err) {
      if (seq === this.loadSeq) this.post({ type: 'fatal', message: errorMessage(err) });
      return;
    }
    if (seq !== this.loadSeq) return;
    this.pr = pr;
    this.commitFiles = new CommitFiles(service, pr.repositoryName);
    this.prFiles = undefined;
    this.panel.title = tabTitle(pr.id, pr.title);
    this.post({ type: 'pr', pr: this.viewModel(pr, me) });

    await Promise.all([this.loadComparison(pr, seq), this.loadActivity(pr, me, seq)]);
  }

  private async loadComparison(pr: PullRequestInfo, seq: number): Promise<void> {
    const service = this.host.service;
    try {
      if (!pr.sourceCommit || !pr.destinationCommit) throw new Error('CodeCommit did not return the commits of this pull request.');
      // For open pull requests compare against the current tip of the destination branch, so mergeability is current.
      const open = pr.status === 'OPEN';
      const baseTip = open
        ? await service.getBranchTip(pr.repositoryName, pr.destination).catch(() => pr.destinationCommit!)
        : pr.destinationCommit;
      const result = await service.compareCommits(pr.repositoryName, baseTip, pr.sourceCommit, {
        checkMergeable: open,
        mergeBase: open ? undefined : pr.mergeBase,
      });
      if (seq !== this.loadSeq) return;
      this.commitFiles?.addCommits(result.commits);
      this.prFiles = { changes: result.files, before: result.mergeBase ?? baseTip, after: pr.sourceCommit };
      this.post({
        type: 'comparison',
        mergeable: result.mergeable,
        commits: toWebviewCommits(result.commits),
        truncated: result.truncated,
        contributors: countContributors(result.commits),
        files: toWebviewFiles(result.files),
      });
    } catch (err) {
      if (seq === this.loadSeq) this.post({ type: 'comparison', error: errorMessage(err) });
    }
  }

  /** Sends +/- line counts for the Files changed tab, file by file. Requested when the tab is first shown. */
  private async loadLineCounts(): Promise<void> {
    const files = this.prFiles;
    const repositoryName = this.pr?.repositoryName;
    if (!files || !repositoryName) return;
    let denied = false;
    await mapLimit([...files.changes.entries()], LINE_COUNT_CONCURRENCY, async ([index, change]) => {
      // Stop if the pull request was reloaded or the tab was closed.
      if (denied || this.disposed || this.prFiles !== files) return;
      const key = `${change.beforeBlobId ?? ''}:${change.afterBlobId ?? ''}`;
      try {
        if (!this.lineCounts.has(key)) {
          this.lineCounts.set(key, await this.host.service.getLineCounts(repositoryName, change));
        }
      } catch (err) {
        // Counts are optional: leave the row without them, and don't keep asking without permission.
        if ((err as Error).name === 'AccessDeniedException') denied = true;
        return;
      }
      const counts = this.lineCounts.get(key);
      if (counts && !this.disposed && this.prFiles === files) this.post({ type: 'lineCounts', index, ...counts });
    });
  }

  private async loadActivity(pr: PullRequestInfo, me: string | undefined, seq: number): Promise<void> {
    try {
      const { comments, events } = await this.host.service.getPullRequestActivity(pr.id);
      if (seq !== this.loadSeq) return;
      this.post({ type: 'activity', items: timeline(comments, events, me) });
    } catch (err) {
      if (seq === this.loadSeq) this.post({ type: 'activity', error: errorMessage(err) });
    }
  }

  private async setApproval(approve: boolean): Promise<void> {
    const pr = this.pr;
    if (!pr) return;
    try {
      await this.host.service.setApproval(pr.id, pr.revisionId, approve);
    } catch (err) {
      const e = err as Error;
      if (e.name === 'RevisionIdRequiredException' || e.name === 'InvalidRevisionIdException' || /revision/i.test(e.message)) {
        await this.load();
        throw new Error('This pull request was updated since you opened it. Review the latest changes, then try again.');
      }
      throw err;
    }
    this.host.pullRequestChanged(pr.id);
    await this.load();
    void vscode.window.setStatusBarMessage(`$(check) ${approve ? 'Approved' : 'Revoked approval for'} pull request #${pr.id}`, 4000);
  }

  private async checkout(): Promise<void> {
    const pr = this.pr;
    const clone = pr && this.host.localClone(pr.repositoryName);
    if (!pr || !clone) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Checking out ${pr.source} in ${pr.repositoryName}…` },
      () => this.host.checkout(clone, pr.source),
    );
    this.post({ type: 'pr', pr: this.viewModel(pr, await this.host.getCallerArn()) });
  }

  private viewModel(pr: PullRequestInfo, me: string | undefined) {
    const same = (a?: string) => !!a && !!me && a.toLowerCase() === me.toLowerCase();
    const mine = same(pr.authorArn);
    const approvedByMe = (pr.approvedBy ?? []).some(same);
    const open = pr.status === 'OPEN';
    const clone = this.host.localClone(pr.repositoryName);
    return {
      id: pr.id,
      title: pr.title,
      description: pr.description,
      status: pr.status,
      isMerged: pr.isMerged,
      mergedBy: pr.mergedBy ? displayName(pr.mergedBy) : undefined,
      repositoryName: pr.repositoryName,
      source: pr.source,
      destination: pr.destination,
      author: displayName(pr.authorArn),
      authorArn: pr.authorArn,
      created: pr.creationDate?.getTime(),
      updated: pr.lastActivityDate?.getTime(),
      rules: pr.rules,
      approvedBy: pr.approvedBy?.map((arn) => ({ name: displayName(arn), arn, isMe: same(arn) })),
      approved: pr.approved,
      overridden: pr.overridden,
      mine,
      knowsMe: !!me,
      approvedByMe,
      canApprove: open && !mine && !approvedByMe && !!pr.revisionId,
      canRevoke: open && approvedByMe,
      clone: clone ? { path: clone.localPath, branch: clone.branch } : undefined,
      canCheckout: open && !!clone && clone.branch !== pr.source,
    };
  }
}

/** Comments (as threads) and events in one chronological list for the Conversation tab. */
function timeline(comments: PullRequestComment[], events: PullRequestEventInfo[], me?: string) {
  const same = (a?: string) => !!a && !!me && a.toLowerCase() === me.toLowerCase();
  const toComment = (c: PullRequestComment) => ({
    id: c.id,
    author: displayName(c.authorArn),
    isMe: same(c.authorArn),
    time: c.date?.getTime() ?? 0,
    content: c.content,
    deleted: c.deleted,
  });

  // Replies can reply to replies; attach every reply to the root of its thread.
  const byId = new Map(comments.map((c) => [c.id, c]));
  const rootOf = (c: PullRequestComment): PullRequestComment => {
    let current = c;
    const seen = new Set<string>();
    while (current.inReplyTo && byId.has(current.inReplyTo) && !seen.has(current.id)) {
      seen.add(current.id);
      current = byId.get(current.inReplyTo)!;
    }
    return current;
  };
  const replies = new Map<string, PullRequestComment[]>();
  for (const c of comments) {
    const root = rootOf(c);
    if (root !== c) replies.set(root.id, [...(replies.get(root.id) ?? []), c]);
  }

  const items: { time: number; [key: string]: unknown }[] = [];
  for (const c of comments) {
    if (rootOf(c) !== c) continue;
    items.push({
      kind: 'comment',
      ...toComment(c),
      filePath: c.filePath,
      line: c.line,
      replies: (replies.get(c.id) ?? []).map(toComment),
    });
  }
  for (const e of events) {
    if (e.type === 'PULL_REQUEST_CREATED') continue; // shown as the description at the top
    items.push({
      kind: 'event',
      type: e.type,
      actor: displayName(e.actorArn),
      isMe: same(e.actorArn),
      time: e.date?.getTime() ?? 0,
      approvalStatus: e.approvalStatus,
      status: e.status,
      before: e.beforeCommitId?.slice(0, 7),
      after: e.afterCommitId?.slice(0, 7),
      ruleName: e.ruleName,
      overrideStatus: e.overrideStatus,
      mergeOption: e.mergeOption,
    });
  }
  return items.sort((a, b) => a.time - b.time);
}

function tabTitle(id: string, title?: string): string {
  if (!title) return `PR #${id}`;
  return `#${id} ${title.length > 40 ? `${title.slice(0, 40)}…` : title}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
