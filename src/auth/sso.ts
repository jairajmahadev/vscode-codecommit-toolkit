import * as vscode from 'vscode';
import { createHash, randomBytes, randomUUID } from 'crypto';
import {
  SSOOIDCClient,
  RegisterClientCommand,
  StartDeviceAuthorizationCommand,
  CreateTokenCommand,
  type CreateTokenCommandOutput,
} from '@aws-sdk/client-sso-oidc';
import {
  SSOClient,
  ListAccountsCommand,
  ListAccountRolesCommand,
  GetRoleCredentialsCommand,
  type AccountInfo,
} from '@aws-sdk/client-sso';
import type { AwsCredentialIdentity } from '@smithy/types';

export type { AccountInfo };

const CLIENT_NAME = 'vscode-codecommit-toolkit';
const SCOPES = ['sso:account:access'];
const EXPIRY_BUFFER_MS = 5 * 60_000;
/** Loopback redirect registered with the OIDC client; any port is accepted at authorize time (RFC 8252). */
const LOOPBACK_REDIRECT = 'http://127.0.0.1/oauth/callback';

export interface SsoToken {
  startUrl: string;
  ssoRegion: string;
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
  clientId: string;
  clientSecret: string;
  clientExpiresAt: number;
}

interface RegisteredClient {
  clientId: string;
  clientSecret: string;
  clientExpiresAt: number;
}

/** Persists SSO tokens and OIDC client registrations in VS Code's SecretStorage (OS keychain). */
export class SsoTokenStore {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  async get(startUrl: string): Promise<SsoToken | undefined> {
    const raw = await this.secrets.get(`sso-token:${startUrl}`);
    return raw ? (JSON.parse(raw) as SsoToken) : undefined;
  }

  async set(token: SsoToken): Promise<void> {
    await this.secrets.store(`sso-token:${token.startUrl}`, JSON.stringify(token));
  }

  async delete(startUrl: string): Promise<void> {
    await this.secrets.delete(`sso-token:${startUrl}`);
  }

  async getClient(key: string): Promise<RegisteredClient | undefined> {
    const raw = await this.secrets.get(`sso-client:${key}`);
    if (!raw) return undefined;
    const client = JSON.parse(raw) as RegisteredClient;
    return client.clientExpiresAt - Date.now() > EXPIRY_BUFFER_MS ? client : undefined;
  }

  async setClient(key: string, client: RegisteredClient): Promise<void> {
    await this.secrets.store(`sso-client:${key}`, JSON.stringify(client));
  }
}

async function registerClient(
  store: SsoTokenStore,
  key: string,
  ssoRegion: string,
  extra: { grantTypes?: string[]; redirectUris?: string[]; issuerUrl?: string } = {},
): Promise<RegisteredClient> {
  const existing = await store.getClient(key);
  if (existing) return existing;

  const oidc = new SSOOIDCClient({ region: ssoRegion });
  const res = await oidc.send(
    new RegisterClientCommand({ clientName: CLIENT_NAME, clientType: 'public', scopes: SCOPES, ...extra }),
  );
  const client: RegisteredClient = {
    clientId: res.clientId!,
    clientSecret: res.clientSecret!,
    clientExpiresAt: (res.clientSecretExpiresAt ?? 0) * 1000,
  };
  await store.setClient(key, client);
  return client;
}

async function saveToken(
  store: SsoTokenStore,
  startUrl: string,
  ssoRegion: string,
  client: RegisteredClient,
  res: CreateTokenCommandOutput,
): Promise<SsoToken> {
  const token: SsoToken = {
    startUrl,
    ssoRegion,
    accessToken: res.accessToken!,
    expiresAt: Date.now() + (res.expiresIn ?? 3600) * 1000,
    refreshToken: res.refreshToken,
    ...client,
  };
  await store.set(token);
  return token;
}

// ---------------------------------------------------------------------------
// Authorization code + PKCE flow (browser redirect back to a loopback server)
// ---------------------------------------------------------------------------

export interface AuthCodeLogin {
  /** AWS sign-in page to send the browser to. */
  authorizeUrl: string;
  /** OAuth state value that the callback must echo back. */
  state: string;
  /** Exchanges the authorization code from the callback for a token (and stores it). */
  finish(code: string): Promise<SsoToken>;
}

export async function beginAuthCodeLogin(
  store: SsoTokenStore,
  startUrl: string,
  ssoRegion: string,
  redirectUri: string,
): Promise<AuthCodeLogin> {
  let client: RegisteredClient;
  try {
    client = await registerClient(store, `authcode:${ssoRegion}:${startUrl}`, ssoRegion, {
      grantTypes: ['authorization_code', 'refresh_token'],
      redirectUris: [LOOPBACK_REDIRECT],
      issuerUrl: startUrl,
    });
  } catch (err) {
    if ((err as Error).name === 'InvalidRequestException') {
      // AWS returns a bare "Invalid request" when the start URL isn't an Identity Center instance in that region.
      throw new Error(
        `No IAM Identity Center instance was found for ${startUrl} in ${ssoRegion}. ` +
          'Check the start URL, and that the region is the one where IAM Identity Center is enabled.',
      );
    }
    throw err;
  }

  const codeVerifier = randomBytes(48).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomUUID();

  const authorizeUrl = new URL(`https://oidc.${ssoRegion}.amazonaws.com/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.clientId,
    redirect_uri: redirectUri,
    scopes: SCOPES.join(','),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();

  return {
    authorizeUrl: authorizeUrl.toString(),
    state,
    finish: async (code) => {
      const oidc = new SSOOIDCClient({ region: ssoRegion });
      const res = await oidc.send(
        new CreateTokenCommand({
          clientId: client.clientId,
          clientSecret: client.clientSecret,
          grantType: 'authorization_code',
          code,
          codeVerifier,
          redirectUri,
        }),
      );
      return saveToken(store, startUrl, ssoRegion, client, res);
    },
  };
}

// ---------------------------------------------------------------------------
// Device code flow (fallback for remote windows, where a loopback redirect can't reach us)
// ---------------------------------------------------------------------------

function sleep(ms: number, token: vscode.CancellationToken): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sub.dispose();
      resolve();
    }, ms);
    const sub = token.onCancellationRequested(() => {
      clearTimeout(timer);
      sub.dispose();
      reject(new vscode.CancellationError());
    });
  });
}

export async function deviceCodeLogin(store: SsoTokenStore, startUrl: string, ssoRegion: string): Promise<SsoToken> {
  const client = await registerClient(store, `device:${ssoRegion}`, ssoRegion);
  const oidc = new SSOOIDCClient({ region: ssoRegion });

  const auth = await oidc.send(
    new StartDeviceAuthorizationCommand({ clientId: client.clientId, clientSecret: client.clientSecret, startUrl }),
  );
  const verificationUrl = auth.verificationUriComplete ?? auth.verificationUri!;

  const opened = await vscode.env.openExternal(vscode.Uri.parse(verificationUrl));
  if (!opened) {
    await vscode.env.clipboard.writeText(verificationUrl);
    void vscode.window.showInformationMessage(
      `Could not open a browser. The sign-in URL was copied to your clipboard: ${verificationUrl}`,
    );
  }

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `AWS sign-in: confirm code ${auth.userCode} in your browser…`,
      cancellable: true,
    },
    async (_progress, cancel) => {
      let intervalMs = (auth.interval ?? 5) * 1000;
      const deadline = Date.now() + (auth.expiresIn ?? 600) * 1000;

      while (Date.now() < deadline) {
        await sleep(intervalMs, cancel);
        try {
          const res = await oidc.send(
            new CreateTokenCommand({
              clientId: client.clientId,
              clientSecret: client.clientSecret,
              grantType: 'urn:ietf:params:oauth:grant-type:device_code',
              deviceCode: auth.deviceCode,
            }),
          );
          return saveToken(store, startUrl, ssoRegion, client, res);
        } catch (err) {
          const name = (err as Error).name;
          if (name === 'AuthorizationPendingException') continue;
          if (name === 'SlowDownException') {
            intervalMs += 5000;
            continue;
          }
          throw err;
        }
      }
      throw new Error('Timed out waiting for browser sign-in. Please try again.');
    },
  );
}

// ---------------------------------------------------------------------------
// Tokens, accounts, roles, credentials
// ---------------------------------------------------------------------------

/** Returns a non-expired token for the start URL, refreshing it silently if possible. */
export async function getValidToken(store: SsoTokenStore, startUrl: string): Promise<SsoToken | undefined> {
  const token = await store.get(startUrl);
  if (!token) return undefined;
  if (token.expiresAt - Date.now() > EXPIRY_BUFFER_MS) return token;

  if (token.refreshToken && token.clientExpiresAt > Date.now()) {
    try {
      const oidc = new SSOOIDCClient({ region: token.ssoRegion });
      const res = await oidc.send(
        new CreateTokenCommand({
          clientId: token.clientId,
          clientSecret: token.clientSecret,
          grantType: 'refresh_token',
          refreshToken: token.refreshToken,
        }),
      );
      const refreshed: SsoToken = {
        ...token,
        accessToken: res.accessToken!,
        expiresAt: Date.now() + (res.expiresIn ?? 3600) * 1000,
        refreshToken: res.refreshToken ?? token.refreshToken,
      };
      await store.set(refreshed);
      return refreshed;
    } catch (err) {
      // Only a rejected token means signing in again; network problems and throttling are worth a retry.
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode ?? 0;
      if (status < 400 || status >= 500 || status === 429) throw err;
    }
  }
  return undefined;
}

/** All AWS accounts the signed-in user can access through IAM Identity Center. */
export async function listAccounts(token: SsoToken): Promise<AccountInfo[]> {
  const sso = new SSOClient({ region: token.ssoRegion });
  const accounts: AccountInfo[] = [];
  let nextToken: string | undefined;
  do {
    const res = await sso.send(new ListAccountsCommand({ accessToken: token.accessToken, nextToken }));
    accounts.push(...(res.accountList ?? []));
    nextToken = res.nextToken;
  } while (nextToken);
  return accounts.sort((a, b) => (a.accountName ?? '').localeCompare(b.accountName ?? ''));
}

/** Roles (permission sets) the user can assume in an account. */
export async function listAccountRoles(token: SsoToken, accountId: string): Promise<string[]> {
  const sso = new SSOClient({ region: token.ssoRegion });
  const roles: string[] = [];
  let nextToken: string | undefined;
  do {
    const res = await sso.send(new ListAccountRolesCommand({ accessToken: token.accessToken, accountId, nextToken }));
    roles.push(...(res.roleList ?? []).map((r) => r.roleName!));
    nextToken = res.nextToken;
  } while (nextToken);
  return roles.sort();
}

export interface AccountRole {
  accountId: string;
  accountName?: string;
  roleName: string;
}

/** In-editor account/role picker (used for "Switch Account" and in remote windows). */
export async function pickAccountAndRole(token: SsoToken): Promise<AccountRole | undefined> {
  type AccountItem = vscode.QuickPickItem & { account: AccountInfo };
  const items: Promise<AccountItem[]> = listAccounts(token).then((accounts) =>
    accounts.map((a) => ({
      label: a.accountName ?? a.accountId!,
      description: a.accountId,
      detail: a.emailAddress,
      account: a,
    })),
  );
  const accountPick = await vscode.window.showQuickPick<AccountItem>(
    items,
    {
      title: 'Select AWS account',
      placeHolder: 'Accounts you can access through IAM Identity Center',
      matchOnDescription: true,
      matchOnDetail: true,
      ignoreFocusOut: true,
    },
  );
  if (!accountPick) return undefined;
  const accountId = accountPick.account.accountId!;

  const roles = await listAccountRoles(token, accountId);
  if (roles.length === 0) throw new Error(`You have no roles available in account ${accountId}.`);
  const roleName =
    roles.length === 1
      ? roles[0]
      : await vscode.window.showQuickPick(roles, {
          title: 'Select role',
          placeHolder: `Role to use in account ${accountId}`,
          ignoreFocusOut: true,
        });
  if (!roleName) return undefined;
  return { accountId, accountName: accountPick.account.accountName, roleName };
}

export async function getRoleCredentials(
  token: SsoToken,
  accountId: string,
  roleName: string,
): Promise<AwsCredentialIdentity> {
  const sso = new SSOClient({ region: token.ssoRegion });
  const res = await sso.send(
    new GetRoleCredentialsCommand({ accessToken: token.accessToken, accountId, roleName }),
  );
  const c = res.roleCredentials!;
  return {
    accessKeyId: c.accessKeyId!,
    secretAccessKey: c.secretAccessKey!,
    sessionToken: c.sessionToken,
    expiration: c.expiration ? new Date(c.expiration) : undefined,
  };
}
