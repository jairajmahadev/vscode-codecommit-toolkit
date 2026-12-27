import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { CodeCommitService, CommitInfo, FileChange } from '../codecommit/service';

const BLOB_SCHEME = 'codecommit-blob';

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

/** Opens a file change in VS Code's diff editor, in a new (non-preview) tab. */
export async function openChangeDiff(
  repositoryName: string,
  change: FileChange,
  before: string | undefined,
  after: string,
): Promise<void> {
  const beforeLabel = before?.slice(0, 7) ?? 'empty';
  const afterLabel = after.slice(0, 7);
  const left = BlobContentProvider.uri(repositoryName, change.oldPath ?? change.path, change.beforeBlobId, beforeLabel);
  const right = BlobContentProvider.uri(repositoryName, change.path, change.afterBlobId, afterLabel);
  const fileName = change.path.split('/').pop() ?? change.path;
  const suffix = change.changeType === 'A' ? 'added' : change.changeType === 'D' ? 'deleted' : `${beforeLabel} ↔ ${afterLabel}`;
  await vscode.commands.executeCommand('vscode.diff', left, right, `${fileName} (${suffix})`, {
    preview: false,
    viewColumn: vscode.ViewColumn.Active,
  });
}

/** What the webviews need to list a file change. */
export function toWebviewFiles(changes: FileChange[]) {
  return changes.map((f) => ({ changeType: f.changeType, path: f.path, oldPath: f.oldPath }));
}

/** Commits as the webviews show them: oldest first, like GitHub. */
export function toWebviewCommits(commits: CommitInfo[]) {
  return [...commits].reverse().map((c) => {
    const [title, ...body] = c.message.trim().split('\n');
    return { id: c.id, title, body: body.join('\n').trim(), author: c.authorName, time: c.authorTime };
  });
}

export function countContributors(commits: CommitInfo[]): number {
  return new Set(commits.map((c) => c.authorEmail || c.authorName)).size;
}

/** Files changed by individual commits (against their first parent), loaded on demand and cached. */
export class CommitFiles {
  private readonly parents = new Map<string, string | undefined>();
  private readonly files = new Map<string, { parent?: string; changes: FileChange[] }>();

  constructor(
    private readonly service: CodeCommitService,
    private readonly repositoryName: string,
  ) {}

  /** Remembers parents of already-loaded commits, saving a lookup per commit. */
  addCommits(commits: CommitInfo[]): void {
    for (const c of commits) this.parents.set(c.id, c.parents[0]);
  }

  async list(commitId: string): Promise<FileChange[]> {
    let entry = this.files.get(commitId);
    if (!entry) {
      // Changes against the first parent, like `git show` (and GitHub) for merge commits.
      const parent = this.parents.has(commitId)
        ? this.parents.get(commitId)
        : (await this.service.getCommitParents(this.repositoryName, commitId))[0];
      entry = { parent, changes: await this.service.getDifferences(this.repositoryName, parent, commitId) };
      this.files.set(commitId, entry);
    }
    return entry.changes;
  }

  async openDiff(commitId: string, index: number): Promise<void> {
    const entry = this.files.get(commitId);
    const change = entry?.changes[index];
    if (entry && change) await openChangeDiff(this.repositoryName, change, entry.parent, commitId);
  }
}

/** Standard webview page: theme-aware shared styles, a page stylesheet and script, and a strict CSP. */
export function webviewPage(
  webview: vscode.Webview,
  media: vscode.Uri,
  page: { title: string; css: string; script: string; body: string },
): string {
  const nonce = randomBytes(16).toString('base64');
  const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('shared.css')}">
<link rel="stylesheet" href="${uri(page.css)}">
<title>${page.title}</title>
</head>
<body>
${page.body}
<script nonce="${nonce}" src="${uri('shared.js')}"></script>
<script nonce="${nonce}" src="${uri(page.script)}"></script>
</body>
</html>`;
}
