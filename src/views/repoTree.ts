import * as vscode from 'vscode';
import type { AuthManager } from '../auth/authManager';
import type { CodeCommitService, Repository } from '../codecommit/service';

export class RepositoryNode extends vscode.TreeItem {
  constructor(readonly repo: Repository) {
    super(repo.repositoryName, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = repo.Arn ?? repo.repositoryName;
    this.contextValue = 'repository';
    this.iconPath = new vscode.ThemeIcon('repo');
    this.description = repo.repositoryDescription;

    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**$(repo) ${escape(repo.repositoryName)}**\n\n`);
    if (repo.repositoryDescription) md.appendMarkdown(`${escape(repo.repositoryDescription)}\n\n`);
    md.appendMarkdown(`---\n\n`);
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
  constructor(message: string, icon: string, command?: vscode.Command, tooltip?: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = command;
    this.tooltip = tooltip ?? message;
  }
}

type Node = RepositoryNode | BranchNode | MessageNode;

export class RepositoryTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  /** Last successfully loaded repositories, used by palette commands. */
  repositories: Repository[] = [];

  constructor(
    private readonly auth: AuthManager,
    private readonly service: CodeCommitService,
  ) {}

  refresh(): void {
    this.emitter.fire(undefined);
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
      await setEmpty(false);
      return [];
    }
    try {
      this.repositories = await this.service.listRepositories();
      await setEmpty(this.repositories.length === 0);
      return this.repositories.map((r) => new RepositoryNode(r));
    } catch (err) {
      this.repositories = [];
      await setEmpty(false);
      return errorNodes(err);
    }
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
