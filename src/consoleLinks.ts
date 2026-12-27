import * as vscode from 'vscode';
import type { AuthManager } from './auth/authManager';
import { listProfiles } from './auth/profiles';

const PORTAL_URLS_KEY = 'codecommit.accessPortalUrls';

export function repositoryUrl(region: string, repositoryName: string): string {
  return `${repositoryBase(region, repositoryName)}/browse?region=${region}`;
}

export function pullRequestUrl(region: string, repositoryName: string, pullRequestId: string): string {
  return `${repositoryBase(region, repositoryName)}/pull-requests/${pullRequestId}/details?region=${region}`;
}

function repositoryBase(region: string, repositoryName: string): string {
  return `https://${region}.console.aws.amazon.com/codesuite/codecommit/repositories/${encodeURIComponent(repositoryName)}`;
}

/**
 * Opens AWS console pages as the account and role signed in to the extension, not whichever one the browser
 * used last. Organization users go through their access portal's shortcut links, which switch role first:
 * https://docs.aws.amazon.com/singlesignon/latest/userguide/createshortcutlink.html
 */
export class ConsoleLinks {
  /** Accounts we already asked about in this window. */
  private readonly asked = new Set<string>();

  constructor(
    private readonly auth: AuthManager,
    private readonly state: vscode.Memento,
  ) {}

  async open(consoleUrl: string): Promise<void> {
    const role = await this.organizationRole();
    const url = role ? shortcutUrl(role, consoleUrl) : consoleUrl;
    // Pass the string as is: going through vscode.Uri changes the encoding and breaks the nested URL.
    await vscode.env.openExternal(url as unknown as vscode.Uri);
  }

  private async organizationRole(): Promise<OrganizationRole | undefined> {
    const s = this.auth.session;
    if (s?.kind === 'sso') return s;
    if (s?.kind === 'profile') {
      const sso = (await listProfiles()).find((p) => p.name === s.profile)?.sso;
      return sso?.accountId && sso.roleName
        ? { startUrl: sso.startUrl, accountId: sso.accountId, roleName: sso.roleName }
        : undefined;
    }
    if (s?.kind === 'console') {
      // Organization roles are named AWSReservedSSO_<permission set>_<16 hex digits>.
      const roleName = /AWSReservedSSO_(.+)_[0-9a-f]{16}(?:\/|$)/.exec(s.arn)?.[1];
      if (!roleName) return undefined;
      const startUrl = await this.portalUrl(s.accountId);
      return startUrl ? { startUrl, accountId: s.accountId, roleName } : undefined;
    }
    return undefined;
  }

  /** AWS doesn't tell us the portal URL after a plain browser sign-in, so ask once and remember it. */
  private async portalUrl(accountId: string): Promise<string | undefined> {
    const saved = this.state.get<Record<string, string>>(PORTAL_URLS_KEY, {});
    if (saved[accountId]) return saved[accountId];
    if (this.asked.has(accountId)) return undefined;
    this.asked.add(accountId);

    const input = await vscode.window.showInputBox({
      title: 'Open links with the right AWS account',
      prompt: `Your organization's AWS access portal (start) URL, so links always open in account ${accountId}. Press Escape to skip.`,
      placeHolder: 'https://my-org.awsapps.com/start',
      ignoreFocusOut: true,
      validateInput: (v) => (/^https:\/\/\S+$/.test(v.trim()) ? undefined : 'Enter an https:// URL'),
    });
    if (!input) return undefined;
    const startUrl = normalizePortalUrl(input);
    await this.state.update(PORTAL_URLS_KEY, { ...saved, [accountId]: startUrl });
    return startUrl;
  }
}

interface OrganizationRole {
  startUrl: string;
  accountId: string;
  roleName: string;
}

export function shortcutUrl(role: OrganizationRole, destination: string): string {
  const param = encodeURIComponent;
  return `${normalizePortalUrl(role.startUrl)}/#/console?account_id=${param(role.accountId)}&role_name=${param(role.roleName)}&destination=${param(destination)}`;
}

function normalizePortalUrl(url: string): string {
  return url.trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
}
