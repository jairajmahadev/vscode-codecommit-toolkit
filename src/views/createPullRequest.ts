import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { CodeCommitService, FileChange, Repository } from '../codecommit/service';

const BLOB_SCHEME = 'codecommit-blob';
const SAVED_BRANCHES_KEY = 'codecommit.pullRequestBranches';

/** Read-only documents for file contents at a commit, used by the diff editor. */
export class BlobContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly service: CodeCommitService) {}

  static register(service: CodeCommitService): vscode.Disposable {
    return vscode.workspace.registerTextDocumentContentProvider(BLOB_SCHEME, new BlobContentProvider(service));
  }

  /** `blobId` undefined gives an empty document (the missing side of an added/deleted file). */
  static uri(repositoryName: string, path: string, blobId: string | undefined, label: string): vscode.Uri {
    return vscode.Uri.from({
      scheme: BLOB_SCHEME,
      path: `/${repositoryName}/${path}`,
      query: new URLSearchParams({ repo: repositoryName, blob: blobId ?? '', at: label }).toString(),
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const params = new URLSearchParams(uri.query);
    const repo = params.get('repo');
    const blob = params.get('blob');
    if (!repo || !blob) return '';
    return new TextDecoder().decode(await this.service.getBlob(repo, blob));
  }
}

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
  /** Changed files per commit, as sent to the webview (indexes are used by openDiff). */
  private readonly files = new Map<string, { parent?: string; changes: FileChange[] }>();
  /** First parent of each commit in the current comparison. */
  private readonly parents = new Map<string, string | undefined>();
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
      for (const c of result.commits) this.parents.set(c.id, c.parents[0]);
      const contributors = new Set(result.commits.map((c) => c.authorEmail || c.authorName)).size;
      this.post({
        type: 'comparison',
        seq,
        status: result.commits.length === 0 ? 'nothing' : 'ok',
        mergeable: result.mergeable,
        truncated: result.truncated,
        filesChanged: result.filesChanged,
        contributors,
        // Oldest first, like GitHub.
        commits: [...result.commits].reverse().map((c) => {
          const [title, ...body] = c.message.trim().split('\n');
          return {
            id: c.id,
            title,
            body: body.join('\n').trim(),
            author: c.authorName,
            time: c.authorTime,
          };
        }),
      });
    } catch (err) {
      this.post({ type: 'comparison', seq, status: 'error', message: errorMessage(err) });
    }
  }

  private async loadFiles(commitId: string): Promise<void> {
    try {
      let entry = this.files.get(commitId);
      if (!entry) {
        // Changes against the first parent, like `git show` (and GitHub) for merge commits.
        const parent = this.parents.has(commitId)
          ? this.parents.get(commitId)
          : (await this.service.getCommitParents(this.repo.repositoryName, commitId))[0];
        entry = { parent, changes: await this.service.getDifferences(this.repo.repositoryName, parent, commitId) };
        this.files.set(commitId, entry);
      }
      this.post({
        type: 'files',
        commitId,
        files: entry.changes.map((f) => ({ changeType: f.changeType, path: f.path, oldPath: f.oldPath })),
      });
    } catch (err) {
      this.post({ type: 'files', commitId, error: errorMessage(err) });
    }
  }

  private async openDiff(commitId: string, index: number): Promise<void> {
    const entry = this.files.get(commitId);
    const change = entry?.changes[index];
    if (!entry || !change) return;
    const short = commitId.slice(0, 7);
    const parentShort = entry.parent?.slice(0, 7) ?? 'empty';
    const name = this.repo.repositoryName;
    const left = BlobContentProvider.uri(name, change.oldPath ?? change.path, change.beforeBlobId, parentShort);
    const right = BlobContentProvider.uri(name, change.path, change.afterBlobId, short);
    const fileName = change.path.split('/').pop() ?? change.path;
    const suffix = change.changeType === 'A' ? 'added' : change.changeType === 'D' ? 'deleted' : `${parentShort} ↔ ${short}`;
    await vscode.commands.executeCommand('vscode.diff', left, right, `${fileName} (${suffix})`, {
      preview: false,
      viewColumn: vscode.ViewColumn.Active,
    });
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
    const webview = this.panel.webview;
    const nonce = randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'createPullRequest.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'createPullRequest.js'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Open a pull request</title>
</head>
<body>
<main id="app">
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
</main>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
