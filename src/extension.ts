import * as vscode from 'vscode';
import { AuthManager } from './auth/authManager';
import { CodeCommitService, type Repository } from './codecommit/service';
import { RepositoryTreeProvider, RepositoryNode } from './views/repoTree';
import { CreatePullRequestPanel } from './views/createPullRequest';
import { PullRequestPanel, type PullRequestPanelHost } from './views/pullRequestPanel';
import { BlobContentProvider } from './views/diffs';
import { PullRequestTreeProvider, PullRequestNode, PullRequestRepoNode } from './views/pullRequestTree';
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

  const prTree = new PullRequestTreeProvider(
    auth,
    service,
    workspaceRepos,
    (region) => tree.starredNames(region),
    () => service.listRepositoryNames(),
  );
  const prView = vscode.window.createTreeView('codecommit.pullRequests', { treeDataProvider: prTree, showCollapseAll: true });
  const updatePrView = () => {
    const n = prTree.reviewCount;
    prView.badge = auth.isSignedIn && n > 0 ? { value: n, tooltip: `${n} pull ${n === 1 ? 'request' : 'requests'} waiting for your review` } : undefined;
    prView.description = auth.isSignedIn
      ? `${getRegion()} · ${prTree.scope === 'all' ? 'all repositories' : 'open & starred repos'}`
      : undefined;
  };
  // Reload pull requests only when the set of scanned repositories changes, not on every branch switch.
  const prScopeKey = () => workspaceRepos.refs.map((r) => `${r.region ?? ''}/${r.name}`).sort().join('|');
  let lastPrScopeKey = prScopeKey();
  const PR_STALE_MS = 2 * 60_000;
  const PR_POLL_MS = 5 * 60_000;
  const poll = setInterval(() => {
    if (prView.visible && auth.isSignedIn && prTree.age > PR_POLL_MS - 5_000) prTree.refresh();
  }, PR_POLL_MS);

  const updateViewDescription = () => {
    view.description = auth.isSignedIn
      ? `${auth.label} · ${getRegion()}${tree.isFiltering ? ' · this workspace' : ''}`
      : undefined;
  };

  context.subscriptions.push(
    auth,
    view,
    workspaceRepos,
    prTree,
    prView,
    { dispose: () => clearInterval(poll) },
    BlobContentProvider.register(service),
    // Always empty, so VS Code shows its sign-in welcome content (package.json, viewsWelcome).
    vscode.window.registerTreeDataProvider('codecommit.signInView', {
      getChildren: () => [],
      getTreeItem: (item: vscode.TreeItem) => item,
    }),
    auth.onDidChangeSession(() => {
      if (!auth.isSignedIn) void tree.setSearch('');
      updateViewDescription();
      tree.refresh();
      prTree.refresh();
      updatePrView();
    }),
    workspaceRepos.onDidChange(async () => {
      await tree.updateContext();
      updateViewDescription();
      tree.rerender();
      const key = prScopeKey();
      if (key !== lastPrScopeKey && prTree.scope === 'openAndStarred') prTree.refresh();
      else prTree.rerender(); // e.g. checked-out branch changed: update "Current branch"
      lastPrScopeKey = key;
    }),
    tree.onDidChangeStars(() => {
      if (prTree.scope === 'openAndStarred') prTree.refresh();
    }),
    prTree.onDidLoad(updatePrView),
    prView.onDidChangeVisibility((e) => {
      if (e.visible && prTree.age > PR_STALE_MS) prTree.refresh();
    }),
    CreatePullRequestPanel.onDidCreate(() => prTree.refresh()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codecommit.region')) {
        updateViewDescription();
        tree.refresh();
      }
      if (e.affectsConfiguration('codecommit.region') || e.affectsConfiguration('codecommit.pullRequests.repositories')) {
        prTree.refresh();
        updatePrView();
      }
    }),
  );

  /** Resolves the repository a command applies to: the clicked tree item, or a quick pick. */
  const resolveRepo = async (arg: unknown): Promise<Repository | undefined> => {
    if (arg instanceof RepositoryNode) return arg.repo;
    if (arg instanceof PullRequestRepoNode) {
      const name = arg.repositoryName;
      return tree.repositories.find((r) => r.repositoryName === name) ?? { repositoryName: name };
    }
    if (!(await auth.ensureSignedIn())) return undefined;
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
  register('codecommit.signInAgain', () => auth.signInAgain());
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
    if (!(await auth.ensureSignedIn())) return;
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

  // ---- Pull requests ----
  const prConsoleUrl = (repositoryName: string, id: string) => {
    const region = getRegion();
    return `https://${region}.console.aws.amazon.com/codesuite/codecommit/repositories/${encodeURIComponent(repositoryName)}/pull-requests/${id}/details?region=${region}`;
  };
  const asPrNode = (arg: unknown): PullRequestNode => {
    if (arg instanceof PullRequestNode) return arg;
    throw new Error('Select a pull request in the Pull Requests view.');
  };

  register('codecommit.refreshPullRequests', () => prTree.refresh());
  register('codecommit.pullRequestsFromAllRepositories', () =>
    vscode.workspace.getConfiguration('codecommit').update('pullRequests.repositories', 'all', vscode.ConfigurationTarget.Global),
  );
  register('codecommit.pullRequestsFromOpenAndStarred', () =>
    vscode.workspace
      .getConfiguration('codecommit')
      .update('pullRequests.repositories', 'openAndStarred', vscode.ConfigurationTarget.Global),
  );

  const prPanelHost: PullRequestPanelHost = {
    extensionUri: context.extensionUri,
    service,
    getCallerArn: () => auth.getCallerArn().catch(() => undefined),
    localClone: (repositoryName) => prTree.localClone(repositoryName),
    checkout: (clone, branch) => workspaceRepos.checkout(clone, branch),
    consoleUrl: prConsoleUrl,
    pullRequestChanged: (id) => void prTree.reloadPullRequest(id).catch(() => prTree.refresh()),
  };
  register('codecommit.openPullRequest', (arg?: unknown) => {
    const { pr } = asPrNode(arg);
    PullRequestPanel.show(prPanelHost, pr.id, pr.title);
  });
  register('codecommit.openPullRequestInConsole', async (arg?: unknown) => {
    const { pr } = asPrNode(arg);
    await vscode.env.openExternal(vscode.Uri.parse(prConsoleUrl(pr.repositoryName, pr.id)));
  });

  const setApproval = async (arg: unknown, approve: boolean) => {
    const { pr } = asPrNode(arg);
    await vscode.window.withProgress(
      { location: { viewId: 'codecommit.pullRequests' }, title: approve ? 'Approving…' : 'Revoking approval…' },
      async () => {
        try {
          await service.setApproval(pr.id, pr.revisionId, approve);
        } catch (err) {
          // The PR was updated since it was loaded: reload so the user sees the new revision.
          if ((err as Error).name === 'RevisionIdRequiredException' || /revision/i.test((err as Error).message)) {
            await prTree.reloadPullRequest(pr.id);
            throw new Error(`Pull request #${pr.id} was updated. Review the latest changes, then try again.`);
          }
          throw err;
        }
        await prTree.reloadPullRequest(pr.id);
      },
    );
    PullRequestPanel.refreshIfOpen(getRegion(), pr.id);
    void vscode.window.setStatusBarMessage(
      `$(check) ${approve ? 'Approved' : 'Revoked approval for'} pull request #${pr.id}`,
      4000,
    );
  };
  register('codecommit.approvePullRequest', (arg?: unknown) => setApproval(arg, true));
  register('codecommit.revokePullRequestApproval', (arg?: unknown) => setApproval(arg, false));

  register('codecommit.checkoutPullRequest', async (arg?: unknown) => {
    const { pr } = asPrNode(arg);
    const clone = prTree.localClone(pr.repositoryName);
    if (!clone) {
      void vscode.window.showInformationMessage(`${pr.repositoryName} isn't cloned in this window. Clone it first to check out branches.`);
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Checking out ${pr.source} in ${pr.repositoryName}…` },
      () => workspaceRepos.checkout(clone, pr.source),
    );
    void vscode.window.setStatusBarMessage(`$(git-branch) Checked out ${pr.source}`, 4000);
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
  // Until now the sign-in view stays blank, so it doesn't flash its buttons when a saved session exists.
  await vscode.commands.executeCommand('setContext', 'codecommit.ready', true);
  updateViewDescription();
  updatePrView();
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
