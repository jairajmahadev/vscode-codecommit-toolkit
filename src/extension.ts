import * as vscode from 'vscode';
import { AuthManager } from './auth/authManager';
import { CodeCommitService, type Repository } from './codecommit/service';
import { RepositoryTreeProvider, RepositoryNode } from './views/repoTree';
import { BlobContentProvider, CreatePullRequestPanel } from './views/createPullRequest';
import { cloneRepository } from './commands/clone';
import { WorkspaceRepositories } from './codecommit/workspaceRepos';
import { AWS_REGIONS } from './regions';

const DEFAULT_REGION = 'us-east-1';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const auth = new AuthManager(context);
  const getRegion = () =>
    vscode.workspace.getConfiguration('codecommit').get<string>('region')?.trim() || auth.sessionRegion || DEFAULT_REGION;

  const service = new CodeCommitService(auth, getRegion);
  const workspaceRepos = new WorkspaceRepositories();
  const tree = new RepositoryTreeProvider(auth, service, workspaceRepos, context.workspaceState, context.globalState);
  const view = vscode.window.createTreeView('codecommit.repositories', { treeDataProvider: tree, showCollapseAll: true });

  const updateViewDescription = () => {
    view.description = auth.isSignedIn
      ? `${auth.label} · ${getRegion()}${tree.isFiltering ? ' · this workspace' : ''}`
      : undefined;
  };

  context.subscriptions.push(
    auth,
    view,
    workspaceRepos,
    BlobContentProvider.register(service),
    auth.onDidChangeSession(() => {
      if (!auth.isSignedIn) void tree.setSearch('');
      updateViewDescription();
      tree.refresh();
    }),
    workspaceRepos.onDidChange(async () => {
      await tree.updateContext();
      updateViewDescription();
      tree.rerender();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codecommit.region')) {
        updateViewDescription();
        tree.refresh();
      }
    }),
  );

  /** Resolves the repository a command applies to: the clicked tree item, or a quick pick. */
  const resolveRepo = async (arg: unknown): Promise<Repository | undefined> => {
    if (arg instanceof RepositoryNode) return arg.repo;
    if (!auth.isSignedIn) {
      await auth.signIn();
      if (!auth.isSignedIn) return undefined;
    }
    const repos = tree.repositories.length ? tree.repositories : await service.listRepositories();
    if (repos.length === 0) {
      void vscode.window.showInformationMessage(`No CodeCommit repositories found in ${getRegion()}.`);
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(
      repos.map((r) => ({ label: r.repositoryName, description: r.repositoryDescription, repo: r })),
      { title: `CodeCommit repositories (${getRegion()})`, matchOnDescription: true },
    );
    return pick?.repo;
  };

  const register = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, (...args) => runSafely(() => fn(...args))));

  register('codecommit.signIn', () => auth.signIn());
  register('codecommit.signInWithProfile', () => auth.signInWithProfile());
  register('codecommit.signInWithSso', () => auth.signInWithSso());
  register('codecommit.switchAccount', () => auth.switchAccount());
  register('codecommit.signOut', () => auth.signOut());
  register('codecommit.refresh', () => tree.refresh());

  const setShowAll = async (showAll: boolean) => {
    await tree.setShowAll(showAll);
    updateViewDescription();
  };
  register('codecommit.showAllRepositories', () => setShowAll(true));
  register('codecommit.showWorkspaceRepositories', () => setShowAll(false));

  // Search bar: filters the list live as you type; Enter keeps the search, Escape restores the previous one.
  register('codecommit.searchRepositories', async () => {
    if (!auth.isSignedIn) {
      await auth.signIn();
      if (!auth.isSignedIn) return;
    }
    if (!view.visible) await vscode.commands.executeCommand('codecommit.repositories.focus');

    const previous = tree.searchQuery;
    const input = vscode.window.createInputBox();
    input.title = 'Search CodeCommit repositories';
    input.placeholder = 'Type to filter by name or description';
    input.value = previous;
    input.prompt = 'Enter to keep the search, Escape to cancel';

    let accepted = false;
    let timer: NodeJS.Timeout | undefined;
    input.onDidChangeValue((value) => {
      clearTimeout(timer);
      timer = setTimeout(() => void tree.setSearch(value), 120);
    });
    input.onDidAccept(() => {
      accepted = true;
      clearTimeout(timer);
      void tree.setSearch(input.value);
      input.hide();
    });
    input.onDidHide(() => {
      clearTimeout(timer);
      if (!accepted) void tree.setSearch(previous);
      input.dispose();
    });
    input.show();
  });
  register('codecommit.clearSearch', () => tree.setSearch(''));

  register('codecommit.selectRegion', async (regionArg?: unknown) => {
    const current = getRegion();
    // Called with a region from the tree ("in eu-west-1, click to switch region").
    if (typeof regionArg === 'string') {
      if (regionArg !== current) {
        await vscode.workspace.getConfiguration('codecommit').update('region', regionArg, vscode.ConfigurationTarget.Global);
      }
      return;
    }
    const qp = vscode.window.createQuickPick();
    qp.title = 'Select CodeCommit region';
    qp.placeholder = 'Pick a region or type one';
    qp.items = AWS_REGIONS.map((r) => ({ label: r, description: r === current ? 'current' : undefined }));
    qp.activeItems = qp.items.filter((i) => i.label === current);
    const region = await new Promise<string | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]?.label ?? (qp.value.trim() || undefined)));
      qp.onDidHide(() => resolve(undefined));
      qp.show();
    });
    qp.dispose();
    if (region && region !== current) {
      await vscode.workspace
        .getConfiguration('codecommit')
        .update('region', region, vscode.ConfigurationTarget.Global);
    }
  });

  register('codecommit.starRepository', async (arg?: unknown) => {
    const repo = await resolveRepo(arg);
    if (repo) await tree.setStarred(repo, true);
  });
  register('codecommit.unstarRepository', async (arg?: unknown) => {
    const repo = await resolveRepo(arg);
    if (repo) await tree.setStarred(repo, false);
  });

  register('codecommit.createPullRequest', async (arg?: unknown) => {
    const repo = await resolveRepo(arg);
    if (repo) CreatePullRequestPanel.show(context, service, repo);
  });

  register('codecommit.cloneRepository', async (arg?: unknown) => {
    const repo = await resolveRepo(arg);
    if (repo) await cloneRepository(repo, auth);
  });

  register('codecommit.copyCloneUrl', async (arg?: unknown) => {
    const repo = await resolveRepo(arg);
    if (!repo) return;
    const region = getRegion();
    const profile = auth.session?.profile;
    const options = [
      { label: 'HTTPS', detail: repo.cloneUrlHttp },
      { label: 'SSH', detail: repo.cloneUrlSsh },
      {
        label: 'HTTPS (GRC)',
        description: 'git-remote-codecommit',
        detail: `codecommit::${region}://${profile ? `${profile}@` : ''}${repo.repositoryName}`,
      },
    ].filter((o) => o.detail);
    const pick = await vscode.window.showQuickPick(options, { title: `Copy clone URL for ${repo.repositoryName}` });
    if (pick?.detail) {
      await vscode.env.clipboard.writeText(pick.detail);
      void vscode.window.setStatusBarMessage(`$(check) Copied ${pick.label} clone URL`, 3000);
    }
  });

  register('codecommit.openInConsole', async (arg?: unknown) => {
    const repo = await resolveRepo(arg);
    if (!repo) return;
    const region = getRegion();
    const url = `https://${region}.console.aws.amazon.com/codesuite/codecommit/repositories/${encodeURIComponent(repo.repositoryName)}/browse?region=${region}`;
    await vscode.env.openExternal(vscode.Uri.parse(url));
  });

  await tree.updateContext();
  await auth.restore();
  updateViewDescription();
  // Don't block activation on the Git extension; the view updates when it reports repositories.
  void workspaceRepos.initialize();
}

export function deactivate(): void {
  // nothing to clean up; disposables are registered on the extension context
}

async function runSafely(fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof vscode.CancellationError) return;
    const message = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`CodeCommit: ${message}`);
  }
}
