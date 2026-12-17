import * as vscode from 'vscode';
import type { CodeCommitService, Repository } from '../codecommit/service';
import { CommitFiles, countContributors, toWebviewCommits, toWebviewFiles, webviewPage } from './diffs';

const SAVED_BRANCHES_KEY = 'codecommit.pullRequestBranches';

type SavedBranches = Record<string, { base: string; compare: string }>;

type FromWebview =
  | { type: 'ready' }
  | { type: 'compare'; base: string; compare: string; seq: number }
  | { type: 'loadFiles'; commitId: string }
  | { type: 'openDiff'; commitId: string; index: number }
  | { type: 'create'; title: string; description: string; base: string; compare: string }
  | { type: 'openInConsole'; pullRequestId: string };

/** "Open a pull request" editor tab for one repository. */
export class CreatePullRequestPanel {
  private static readonly panels = new Map<string, CreatePullRequestPanel>();
  private static readonly createdEmitter = new vscode.EventEmitter<{ repositoryName: string; pullRequestId: string }>();
  /** Fires after a pull request was created from any panel. */
  static readonly onDidCreate = CreatePullRequestPanel.createdEmitter.event;

  private readonly panel: vscode.WebviewPanel;
  private readonly commitFiles: CommitFiles;
  private readonly region: string;

  static show(
    context: vscode.ExtensionContext,
    service: CodeCommitService,
    repo: Repository,
  ): void {
    const key = `${service.region}/${repo.repositoryName}`;
    const existing = CreatePullRequestPanel.panels.get(key);
    if (existing) {
      existing.panel.reveal();
      return;
    }
    CreatePullRequestPanel.panels.set(key, new CreatePullRequestPanel(context, service, repo, key));
  }

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly service: CodeCommitService,
    private readonly repo: Repository,
    private readonly key: string,
  ) {
    this.region = service.region;
    this.commitFiles = new CommitFiles(service, repo.repositoryName);
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel(
      'codecommit.createPullRequest',
      `New PR: ${repo.repositoryName}`,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] },
    );
    this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'resources', 'logo.svg');
    this.panel.webview.html = this.html(media);
    this.panel.onDidDispose(() => CreatePullRequestPanel.panels.delete(this.key));
    this.panel.webview.onDidReceiveMessage((msg: FromWebview) => {
      this.handle(msg).catch((err) => this.post({ type: 'error', message: errorMessage(err) }));
    });
  }

  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  private get savedBranches(): SavedBranches {
    return this.context.globalState.get<SavedBranches>(SAVED_BRANCHES_KEY, {});
  }

  private async handle(msg: FromWebview): Promise<void> {
    switch (msg.type) {
      case 'ready':
        return this.init();
      case 'compare':
        return this.compare(msg.base, msg.compare, msg.seq);
      case 'loadFiles':
        return this.loadFiles(msg.commitId);
      case 'openDiff':
        return this.openDiff(msg.commitId, msg.index);
      case 'create':
        return this.create(msg);
      case 'openInConsole':
        await vscode.env.openExternal(vscode.Uri.parse(this.consoleUrl(msg.pullRequestId)));
        return;
    }
  }

  private async init(): Promise<void> {
    let branches: string[];
    try {
      branches = await this.service.listBranches(this.repo.repositoryName);
    } catch (err) {
      this.post({ type: 'fatal', message: `Couldn't list branches: ${errorMessage(err)}` });
      return;
    }
    if (branches.length === 0) {
      this.post({ type: 'fatal', message: 'This repository has no branches yet. Push a branch first.' });
      return;
    }

    // Last used branches for this repository, if they still exist; otherwise default branch ← first other branch.
    const saved = this.savedBranches[this.key];
    const fallbackBase =
      [this.repo.defaultBranch, 'main', 'master'].find((b): b is string => !!b && branches.includes(b)) ?? branches[0];
    const base = saved && branches.includes(saved.base) ? saved.base : fallbackBase;
    const compare =
      saved && branches.includes(saved.compare) ? saved.compare : (branches.find((b) => b !== base) ?? base);

    this.post({ type: 'init', repositoryName: this.repo.repositoryName, branches, base, compare });
  }

  private async compare(base: string, compare: string, seq: number): Promise<void> {
    if (base === compare) {
      this.post({ type: 'comparison', seq, status: 'same' });
      return;
    }
    try {
      const result = await this.service.compareBranches(this.repo.repositoryName, base, compare);
      this.commitFiles.addCommits(result.commits);
      this.post({
        type: 'comparison',
        seq,
        status: result.commits.length === 0 ? 'nothing' : 'ok',
        mergeable: result.mergeable,
        truncated: result.truncated,
        filesChanged: result.filesChanged,
        contributors: countContributors(result.commits),
        commits: toWebviewCommits(result.commits),
      });
    } catch (err) {
      this.post({ type: 'comparison', seq, status: 'error', message: errorMessage(err) });
    }
  }

  private async loadFiles(commitId: string): Promise<void> {
    try {
      this.post({ type: 'files', commitId, files: toWebviewFiles(await this.commitFiles.list(commitId)) });
    } catch (err) {
      this.post({ type: 'files', commitId, error: errorMessage(err) });
    }
  }

  private openDiff(commitId: string, index: number): Promise<void> {
    return this.commitFiles.openDiff(commitId, index);
  }

  private async create(msg: { title: string; description: string; base: string; compare: string }): Promise<void> {
    const title = msg.title.trim();
    if (!title) {
      this.post({ type: 'createFailed', message: 'Add a title.' });
      return;
    }
    try {
      const { pullRequestId } = await this.service.createPullRequest({
        repositoryName: this.repo.repositoryName,
        title,
        description: msg.description.trim(),
        base: msg.base,
        compare: msg.compare,
      });
      await this.context.globalState.update(SAVED_BRANCHES_KEY, {
        ...this.savedBranches,
        [this.key]: { base: msg.base, compare: msg.compare },
      });
      this.post({ type: 'created', pullRequestId, title, base: msg.base, compare: msg.compare });
      CreatePullRequestPanel.createdEmitter.fire({ repositoryName: this.repo.repositoryName, pullRequestId });
      void vscode.window
        .showInformationMessage(`Pull request #${pullRequestId} created in ${this.repo.repositoryName}.`, 'Open in AWS Console')
        .then((choice) => {
          if (choice) void vscode.env.openExternal(vscode.Uri.parse(this.consoleUrl(pullRequestId)));
        });
    } catch (err) {
      this.post({ type: 'createFailed', message: errorMessage(err) });
    }
  }

  private consoleUrl(pullRequestId: string): string {
    const r = this.region;
    return `https://${r}.console.aws.amazon.com/codesuite/codecommit/repositories/${encodeURIComponent(this.repo.repositoryName)}/pull-requests/${pullRequestId}/details?region=${r}`;
  }

  private html(media: vscode.Uri): string {
    return webviewPage(this.panel.webview, media, {
      title: 'Open a pull request',
      css: 'createPullRequest.css',
      script: 'createPullRequest.js',
      body: `<main id="app">
  <h1>Open a pull request</h1>
  <p class="subtitle">Create a new pull request by comparing changes across two branches.</p>
  <div id="fatal" class="fatal" hidden></div>
  <div id="content" hidden>
    <div class="range">
      <svg class="range-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0 0 .005V3.25Z"/></svg>
      <label class="branch"><span>base:</span><select id="base" aria-label="Base branch"></select></label>
      <span class="arrow" aria-hidden="true">&larr;</span>
      <label class="branch"><span>compare:</span><select id="compare" aria-label="Compare branch"></select></label>
      <button id="swap" class="btn" type="button">Swap</button>
      <span id="status" class="status"></span>
    </div>

    <form id="form" class="composer">
      <label for="title" class="field-label">Add a title <span class="required">*</span></label>
      <input id="title" type="text" placeholder="Title" autocomplete="off" required>
      <label for="description" class="field-label">Add a description</label>
      <textarea id="description" placeholder="Add your description here..." rows="12"></textarea>
      <div class="actions">
        <span id="formError" class="form-error"></span>
        <button id="create" class="btn btn-primary" type="submit" disabled>Create pull request</button>
      </div>
    </form>

    <div id="created" class="created" hidden></div>

    <section id="comparison" class="comparison"></section>
  </div>
</main>`,
    });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
