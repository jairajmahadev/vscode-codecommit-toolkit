import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, execFile } from 'child_process';
import type { AuthManager } from '../auth/authManager';
import type { Repository } from '../codecommit/service';
import { createGitCredentials } from '../codecommit/gitCredentials';

/**
 * Inline git credential helper: answers git's credential request from environment variables
 * that only exist for the lifetime of the clone process, so nothing is written to disk.
 */
const ENV_HELPER = '!f() { test "$1" = get && echo "username=$CODECOMMIT_GIT_USERNAME" && echo "password=$CODECOMMIT_GIT_PASSWORD"; }; f';

export async function cloneRepository(repo: Repository, auth: AuthManager): Promise<void> {
  if (!repo.cloneUrlHttp) throw new Error(`Repository ${repo.repositoryName} has no HTTPS clone URL.`);

  const parentDir = await pickParentDirectory();
  if (!parentDir) return;

  const target = path.join(parentDir, repo.repositoryName);
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) {
    throw new Error(`Folder "${target}" already exists and is not empty.`);
  }

  const git = await getGitPath();
  const creds = await auth.getCredentials();
  const { username, password } = createGitCredentials(creds, repo.cloneUrlHttp);

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Cloning ${repo.repositoryName}`,
      cancellable: true,
    },
    (progress, token) =>
      runGit(
        git,
        ['-c', 'credential.helper=', '-c', `credential.helper=${ENV_HELPER}`, 'clone', '--progress', repo.cloneUrlHttp!, target],
        {
          cwd: parentDir,
          env: {
            ...process.env,
            CODECOMMIT_GIT_USERNAME: username,
            CODECOMMIT_GIT_PASSWORD: password,
            GIT_TERMINAL_PROMPT: '0',
          },
        },
        (line) => progress.report({ message: line }),
        token,
      ),
  );

  const session = auth.session;
  const helperProfile = session?.kind === 'profile' ? session.profile : undefined;
  let helperNote = '';
  if (helperProfile && vscode.workspace.getConfiguration('codecommit').get<boolean>('configureCredentialHelper', true)) {
    helperNote = (await configureCliCredentialHelper(git, target, helperProfile))
      ? ''
      : ' (AWS CLI not found: fetch/push will need separately configured credentials)';
  }

  const open = 'Open';
  const openNew = 'Open in New Window';
  const addToWorkspace = 'Add to Workspace';
  const choices = vscode.workspace.workspaceFolders?.length ? [open, openNew, addToWorkspace] : [open, openNew];
  const choice = await vscode.window.showInformationMessage(
    `Cloned ${repo.repositoryName} to ${target}${helperNote}`,
    ...choices,
  );
  const uri = vscode.Uri.file(target);
  if (choice === open) {
    await vscode.commands.executeCommand('vscode.openFolder', uri, { forceReuseWindow: true });
  } else if (choice === openNew) {
    await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: true });
  } else if (choice === addToWorkspace) {
    vscode.workspace.updateWorkspaceFolders(vscode.workspace.workspaceFolders?.length ?? 0, 0, { uri });
  }
}

async function pickParentDirectory(): Promise<string | undefined> {
  const configured = vscode.workspace.getConfiguration('codecommit').get<string>('defaultCloneDirectory')?.trim();
  if (configured) {
    const resolved = configured.replace(/^~(?=$|[\\/])/, os.homedir());
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  }
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Select as Clone Destination',
    title: 'Choose a folder to clone into',
    defaultUri: vscode.Uri.file(os.homedir()),
  });
  return picked?.[0]?.fsPath;
}

interface GitExtensionApi {
  git: { path: string };
}

async function getGitPath(): Promise<string> {
  try {
    const ext = vscode.extensions.getExtension<{ getAPI(version: 1): GitExtensionApi }>('vscode.git');
    if (ext) {
      const exports = ext.isActive ? ext.exports : await ext.activate();
      const p = exports.getAPI(1).git.path;
      if (p) return p;
    }
  } catch {
    // fall back to PATH
  }
  return 'git';
}

function runGit(
  git: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
  onProgress: (line: string) => void,
  token: vscode.CancellationToken,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(git, args, { cwd: options.cwd, env: options.env, windowsHide: true });
    const output: string[] = [];
    const cancelSub = token.onCancellationRequested(() => child.kill());

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      for (const raw of chunk.split(/[\r\n]+/)) {
        const line = raw.trim();
        if (!line) continue;
        output.push(line);
        if (output.length > 50) output.shift();
        onProgress(line);
      }
    });
    child.stdout.resume();

    child.on('error', (err) => {
      cancelSub.dispose();
      reject(new Error(`Failed to run git (${git}): ${err.message}. Is Git installed?`));
    });
    child.on('close', (code) => {
      cancelSub.dispose();
      if (token.isCancellationRequested) return reject(new vscode.CancellationError());
      if (code === 0) return resolve();
      const tail = output.slice(-5).join('\n');
      reject(new Error(`git clone failed (exit code ${code}).\n${tail}`));
    });
  });
}

/** Points the clone at `aws codecommit credential-helper` so VS Code's Git UI can fetch/pull/push later. */
async function configureCliCredentialHelper(git: string, repoDir: string, profile: string): Promise<boolean> {
  if (!(await commandSucceeds('aws', ['--version']))) return false;
  const run = (args: string[]) => commandSucceeds(git, ['-C', repoDir, 'config', ...args]);
  // An empty value resets helpers inherited from global config (e.g. Git Credential Manager).
  await run(['credential.helper', '']);
  await run(['--add', 'credential.helper', `!aws codecommit credential-helper --profile "${profile}" $@`]);
  await run(['credential.UseHttpPath', 'true']);
  return true;
}

function commandSucceeds(cmd: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err) => resolve(!err));
  });
}
