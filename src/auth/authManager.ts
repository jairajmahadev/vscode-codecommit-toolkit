import * as vscode from 'vscode';
import { fromIni } from '@aws-sdk/credential-providers';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@smithy/types';
import { listProfiles, describeProfileKind, type ProfileInfo } from './profiles';
import {
  SsoTokenStore,
  beginAuthCodeLogin,
  deviceCodeLogin,
  getValidToken,
  pickAccountAndRole,
  getRoleCredentials,
  type SsoToken,
} from './sso';
import {
  beginConsoleLogin,
  refreshConsoleSession,
  toCredentials,
  describeArn,
  type ConsoleSessionToken,
} from './consoleLogin';
import { authorizeInBrowser } from './loopback';
import { REGION_PATTERN } from '../regions';

export type Session =
  /** Signed in on the AWS sign-in page (same flow as `aws login`). */
  | { kind: 'console'; arn: string; accountId: string; signInRegion: string; region?: undefined; profile?: undefined }
  /** A profile from ~/.aws/config or ~/.aws/credentials. */
  | { kind: 'profile'; profile: string; region?: string; accountId?: string }
  /** IAM Identity Center (organization) sign-in. */
  | {
      kind: 'sso';
      startUrl: string;
      ssoRegion: string;
      accountId: string;
      accountName?: string;
      roleName: string;
      /** Set when the session was created from an SSO profile in ~/.aws/config. */
      profile?: string;
      region?: string;
    };

/** Thrown when stored credentials can no longer be used and the user must sign in again. */
export class SessionExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

const SESSION_KEY = 'codecommit.session';
const CONSOLE_TOKEN_SECRET = 'console-session';
const LAST_START_URL_KEY = 'codecommit.lastStartUrl';
const LAST_SSO_REGION_KEY = 'codecommit.lastSsoRegion';
const DEFAULT_SIGNIN_REGION = 'us-east-1';
const CREDENTIAL_REFRESH_BUFFER_MS = 5 * 60_000;

interface SsoTarget {
  startUrl: string;
  ssoRegion: string;
  profile?: ProfileInfo;
  /** Sign back in to this account and role instead of asking. */
  keep?: { accountId: string; accountName?: string; roleName: string; profile?: string; region?: string };
}

export class AuthManager implements vscode.Disposable {
  private readonly store: SsoTokenStore;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeSession = this.emitter.event;

  private _session?: Session;
  /** The saved session can no longer get credentials; kept so "Sign in again" can reuse its details. */
  private expired = false;
  private provider?: AwsCredentialIdentityProvider;
  private cached?: AwsCredentialIdentity;
  private inflight?: Promise<AwsCredentialIdentity>;
  private callerArn?: Promise<string>;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.store = new SsoTokenStore(ctx.secrets);
  }

  dispose(): void {
    this.emitter.dispose();
  }

  get session(): Session | undefined {
    return this._session;
  }

  get isSignedIn(): boolean {
    return !!this._session && !this.expired;
  }

  /** Short human-readable description of who is signed in. */
  get label(): string {
    const s = this._session;
    if (!s) return '';
    switch (s.kind) {
      case 'console':
        return `${describeArn(s.arn)} (${s.accountId})`;
      case 'profile':
        return `profile: ${s.profile}`;
      case 'sso': {
        const who = `${s.accountName ?? s.accountId} / ${s.roleName}`;
        return s.profile ? `profile: ${s.profile} (${who})` : who;
      }
    }
  }

  /** Region associated with the session (from the profile), if any. */
  get sessionRegion(): string | undefined {
    return this._session?.region;
  }

  /**
   * ARN of the signed-in identity (e.g. arn:aws:sts::123456789012:assumed-role/Role/session), from STS.
   * Cached for the session; this is the ARN CodeCommit records as a pull request's author or approver.
   */
  async getCallerArn(): Promise<string> {
    const session = this._session;
    if (!session) throw new SessionExpiredError('Not signed in to AWS.');
    if (!this.callerArn) {
      const pending = getCallerIdentity(this.credentialProvider, session.region).then((id) => {
        if (!id.Arn) throw new Error('STS did not return the caller ARN.');
        return id.Arn;
      });
      this.callerArn = pending;
      pending.catch(() => {
        if (this.callerArn === pending) this.callerArn = undefined; // retry next time
      });
    }
    return this.callerArn;
  }

  /** Credential provider suitable for AWS SDK clients; always reflects the current session. */
  readonly credentialProvider: AwsCredentialIdentityProvider = () => this.getCredentials();

  async getCredentials(): Promise<AwsCredentialIdentity> {
    if (!this.provider) throw new SessionExpiredError('Not signed in to AWS.');
    const c = this.cached;
    if (c && (!c.expiration || c.expiration.getTime() - Date.now() > CREDENTIAL_REFRESH_BUFFER_MS)) {
      return c;
    }
    if (!this.inflight) {
      const provider = this.provider;
      this.inflight = provider()
        .then((creds) => {
          if (this.provider === provider) this.cached = creds;
          return creds;
        })
        .catch(async (err) => {
          if ((err as Error).name === 'SessionExpiredError' && this.provider === provider) await this.markExpired();
          throw err;
        })
        .finally(() => {
          this.inflight = undefined;
        });
    }
    return this.inflight;
  }

  /** Restores the session saved from a previous VS Code run without prompting. */
  async restore(): Promise<void> {
    const saved = this.ctx.globalState.get<Session>(SESSION_KEY);
    if (saved) await this.setSession(saved, false);
    else await this.updateContext();
  }

  // -------------------------------------------------------------------------
  // Sign-in entry points
  // -------------------------------------------------------------------------

  /**
   * Main sign-in: opens the AWS sign-in page in the browser (same flow as `aws login`), where the user
   * signs in however they normally sign in to the AWS console.
   */
  async signIn(): Promise<void> {
    if (isRemoteWindow()) {
      // The AWS page redirects to 127.0.0.1 on the *local* machine, which can't reach a remote extension host.
      await this.signInInEditor();
      return;
    }

    const configured = vscode.workspace.getConfiguration('codecommit').get<string>('region')?.trim();
    const signInRegion = configured || DEFAULT_SIGNIN_REGION;

    const token = await authorizeInBrowser('Sign in to AWS in your browser…', async (redirectUri) =>
      beginConsoleLogin(signInRegion, redirectUri),
    );

    await this.ctx.secrets.store(CONSOLE_TOKEN_SECRET, JSON.stringify(token));
    await this.setSession({ kind: 'console', arn: token.arn, accountId: token.accountId, signInRegion });
    void vscode.window.showInformationMessage(`Signed in to AWS as ${describeArn(token.arn)} (account ${token.accountId}).`);
  }

  /** Renews an expired session the same way it was started, keeping the account and role where possible. */
  async signInAgain(): Promise<void> {
    const s = this._session;
    if (s?.kind === 'sso') {
      const { startUrl, ssoRegion, accountId, accountName, roleName, profile, region } = s;
      await this.signInWithSso({ startUrl, ssoRegion, keep: { accountId, accountName, roleName, profile, region } });
      return;
    }
    if (s?.kind === 'profile') {
      const profile = (await listProfiles()).find((p) => p.name === s.profile);
      if (profile) await this.useProfile(profile);
      else await this.signInWithProfile();
      return;
    }
    await this.signIn();
  }

  /** For commands that need a session: signs in if needed. Returns false if the user didn't finish. */
  async ensureSignedIn(): Promise<boolean> {
    if (!this.isSignedIn) await this.signInAgain();
    return this.isSignedIn;
  }

  /** Pick a profile from ~/.aws in a quick pick. */
  async signInWithProfile(): Promise<void> {
    const profiles = await listProfiles();
    if (profiles.length === 0) {
      const choice = await vscode.window.showWarningMessage(
        'No AWS profiles found in ~/.aws/config or ~/.aws/credentials.',
        'Sign in with AWS',
        'Sign in with Organization',
      );
      if (choice === 'Sign in with AWS') await this.signIn();
      else if (choice) await this.signInWithSso();
      return;
    }

    const pick = await vscode.window.showQuickPick(
      profiles.map((p) => ({
        label: p.name,
        description: [describeProfileKind(p.kind), p.region].filter(Boolean).join(' · '),
        profile: p,
      })),
      { title: 'Select AWS profile', placeHolder: 'Profile to sign in with', ignoreFocusOut: true },
    );
    if (!pick) return;
    await this.useProfile(pick.profile);
  }

  /**
   * IAM Identity Center (organization) sign-in. AWS needs the organization's start URL to know which
   * sign-in page to show, so we ask for it (unless known from a profile), then open AWS's page directly.
   */
  async signInWithSso(target?: SsoTarget): Promise<void> {
    const details: SsoTarget | undefined = target ?? (await this.askSsoDetails());
    if (!details) return;
    const { startUrl, ssoRegion, profile, keep } = details;

    let token = await getValidToken(this.store, startUrl);
    if (!token) {
      token = isRemoteWindow()
        ? await deviceCodeLogin(this.store, startUrl, ssoRegion)
        : await authorizeInBrowser('Sign in with your organization in your browser…', async (redirectUri) => {
            const login = await beginAuthCodeLogin(this.store, startUrl, ssoRegion, redirectUri);
            return {
              url: login.authorizeUrl,
              state: login.state,
              finish: async (code) => ({
                result: await login.finish(code),
                details: [
                  { label: 'Access portal', value: startUrl },
                  { label: 'Sign-in method', value: 'IAM Identity Center' },
                  { label: 'Identity Center Region', value: ssoRegion },
                  ...(keep ? [] : [{ label: 'Next step', value: 'Choose an account and role in VS Code' }]),
                ],
              }),
            };
          });
    }

    if (keep) {
      const { accountId, accountName, roleName } = keep;
      const savedProfile = keep.profile ? { name: keep.profile, region: keep.region } : undefined;
      await this.applySso(token, { accountId, accountName, roleName }, savedProfile);
      return;
    }

    const fromProfile = profile?.sso;
    const picked =
      fromProfile?.accountId && fromProfile.roleName
        ? { accountId: fromProfile.accountId, roleName: fromProfile.roleName, accountName: undefined }
        : await pickAccountAndRole(token);
    if (!picked) return;
    await this.applySso(token, picked, profile);
  }

  /** For IAM Identity Center sessions: pick a different account/role, reusing the existing sign-in when possible. */
  async switchAccount(): Promise<void> {
    const s = this._session;
    if (s?.kind !== 'sso') {
      await this.signIn();
      return;
    }
    const token = await getValidToken(this.store, s.startUrl);
    if (!token) {
      await this.signInWithSso({ startUrl: s.startUrl, ssoRegion: s.ssoRegion });
      return;
    }
    const picked = await pickAccountAndRole(token);
    if (picked) await this.applySso(token, picked);
  }

  async signOut(): Promise<void> {
    const s = this._session;
    if (s?.kind === 'sso') await this.store.delete(s.startUrl);
    if (s?.kind === 'console') await this.ctx.secrets.delete(CONSOLE_TOKEN_SECRET);
    await this.setSession(undefined);
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private async askSsoDetails(): Promise<{ startUrl: string; ssoRegion: string; profile?: ProfileInfo } | undefined> {
    const startUrl = await vscode.window.showInputBox({
      title: 'Sign in with your organization (1/2)',
      prompt: "Your organization's AWS access portal (start) URL",
      placeHolder: 'https://my-org.awsapps.com/start',
      value: this.ctx.globalState.get<string>(LAST_START_URL_KEY),
      ignoreFocusOut: true,
      validateInput: (v) => (/^https:\/\/\S+$/.test(v.trim()) ? undefined : 'Enter an https:// URL'),
    });
    if (!startUrl) return undefined;
    const ssoRegion = await vscode.window.showInputBox({
      title: 'Sign in with your organization (2/2)',
      prompt: 'Region where IAM Identity Center is enabled',
      value: this.ctx.globalState.get<string>(LAST_SSO_REGION_KEY) ?? 'us-east-1',
      ignoreFocusOut: true,
      validateInput: (v) => (REGION_PATTERN.test(v.trim()) ? undefined : 'e.g. us-east-1'),
    });
    if (!ssoRegion) return undefined;

    const details = { startUrl: startUrl.trim().replace(/#.*$/, '').replace(/\/+$/, ''), ssoRegion: ssoRegion.trim() };
    await this.ctx.globalState.update(LAST_START_URL_KEY, details.startUrl);
    await this.ctx.globalState.update(LAST_SSO_REGION_KEY, details.ssoRegion);
    return details;
  }

  private async applySso(
    token: SsoToken,
    picked: { accountId: string; roleName: string; accountName?: string },
    profile?: Pick<ProfileInfo, 'name' | 'region'>,
  ): Promise<void> {
    await getRoleCredentials(token, picked.accountId, picked.roleName); // make sure the role works
    await this.setSession({
      kind: 'sso',
      startUrl: token.startUrl,
      ssoRegion: token.ssoRegion,
      ...picked,
      profile: profile?.name,
      region: profile?.region,
    });
    void vscode.window.showInformationMessage(`Signed in to ${picked.accountName ?? picked.accountId} as ${picked.roleName}.`);
  }

  /** Remote windows: choose between organization (device code) and profile sign-in inside VS Code. */
  private async signInInEditor(): Promise<void> {
    const pick = await vscode.window.showQuickPick(
      [
        {
          label: '$(organization) Sign in with your organization',
          detail: 'IAM Identity Center: approve a code in your browser, then choose an account and role',
          id: 'sso',
        },
        { label: '$(key) Use an AWS profile', detail: 'A profile from ~/.aws/config or ~/.aws/credentials', id: 'profile' },
      ],
      { title: 'Sign in to AWS', ignoreFocusOut: true },
    );
    if (pick?.id === 'profile') await this.signInWithProfile();
    else if (pick?.id === 'sso') await this.signInWithSso();
  }

  private async useProfile(profile: ProfileInfo): Promise<void> {
    try {
      const identity = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Signing in with profile "${profile.name}"…` },
        () => getCallerIdentity(this.profileProvider(profile.name), profile.region),
      );
      await this.setSession({ kind: 'profile', profile: profile.name, region: profile.region, accountId: identity.Account });
      void vscode.window.showInformationMessage(`Signed in to AWS account ${identity.Account} as ${identity.Arn}.`);
    } catch (err) {
      if (err instanceof vscode.CancellationError) throw err;
      // SSO profile whose cached CLI token is missing/expired: go to the organization's AWS sign-in page.
      if (profile.sso) {
        await this.signInWithSso({ startUrl: profile.sso.startUrl, ssoRegion: profile.sso.ssoRegion, profile });
        return;
      }
      throw new Error(`Could not sign in with profile "${profile.name}": ${(err as Error).message}`);
    }
  }

  private profileProvider(profile: string): AwsCredentialIdentityProvider {
    return fromIni({
      profile,
      ignoreCache: true,
      mfaCodeProvider: async (serial) => {
        const code = await vscode.window.showInputBox({
          title: `MFA code for profile "${profile}"`,
          prompt: `Enter the code for ${serial}`,
          ignoreFocusOut: true,
          validateInput: (v) => (/^\d{6}$/.test(v) ? undefined : 'Enter the 6-digit code'),
        });
        if (!code) throw new vscode.CancellationError();
        return code;
      },
    });
  }

  private ssoProvider(s: Extract<Session, { kind: 'sso' }>): AwsCredentialIdentityProvider {
    return async () => {
      const token = await getValidToken(this.store, s.startUrl);
      if (!token) throw new SessionExpiredError('Your IAM Identity Center session has expired. Sign in again.');
      try {
        return await getRoleCredentials(token, s.accountId, s.roleName);
      } catch (err) {
        if ((err as Error).name !== 'UnauthorizedException') throw err;
        // Revoked before it expired: forget it, so signing in again opens the AWS page.
        await this.store.delete(s.startUrl);
        throw new SessionExpiredError('Your IAM Identity Center session is no longer valid. Sign in again.');
      }
    };
  }

  private consoleProvider(): AwsCredentialIdentityProvider {
    return async () => {
      const raw = await this.ctx.secrets.get(CONSOLE_TOKEN_SECRET);
      if (!raw) throw new SessionExpiredError('Your AWS sign-in session has ended. Sign in again.');
      let token = JSON.parse(raw) as ConsoleSessionToken;
      if (token.credentials.expiresAt - Date.now() <= CREDENTIAL_REFRESH_BUFFER_MS) {
        token = await refreshConsoleSession(token);
        await this.ctx.secrets.store(CONSOLE_TOKEN_SECRET, JSON.stringify(token));
      }
      return toCredentials(token);
    };
  }

  private async markExpired(): Promise<void> {
    if (this.expired) return;
    this.expired = true;
    await this.updateContext();
    this.emitter.fire();
  }

  private async setSession(session: Session | undefined, persist = true): Promise<void> {
    this._session = session;
    this.expired = false;
    this.cached = undefined;
    this.inflight = undefined;
    this.callerArn = undefined;
    this.provider =
      session?.kind === 'profile'
        ? this.profileProvider(session.profile)
        : session?.kind === 'sso'
          ? this.ssoProvider(session)
          : session?.kind === 'console'
            ? this.consoleProvider()
            : undefined;
    if (persist) await this.ctx.globalState.update(SESSION_KEY, session);
    await this.updateContext();
    this.emitter.fire();
  }

  private async updateContext(): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'codecommit.sessionExpired', this.expired);
    await vscode.commands.executeCommand('setContext', 'codecommit.signedIn', this.isSignedIn);
    await vscode.commands.executeCommand('setContext', 'codecommit.ssoSession', this._session?.kind === 'sso');
  }
}

/** In remote windows (SSH, WSL, containers, Codespaces) the browser can't reach a loopback server on the remote host. */
function isRemoteWindow(): boolean {
  return vscode.env.remoteName !== undefined;
}

async function getCallerIdentity(provider: AwsCredentialIdentityProvider, region?: string) {
  const sts = new STSClient({ region: region ?? 'us-east-1', credentials: provider });
  try {
    return await sts.send(new GetCallerIdentityCommand({}));
  } finally {
    sts.destroy();
  }
}
