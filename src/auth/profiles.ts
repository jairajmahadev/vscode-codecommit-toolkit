import { loadSharedConfigFiles, loadSsoSessionData } from '@smithy/shared-ini-file-loader';

export type ProfileKind = 'sso' | 'access-keys' | 'assume-role' | 'process' | 'other';

export interface SsoSettings {
  startUrl: string;
  ssoRegion: string;
  accountId?: string;
  roleName?: string;
}

export interface ProfileInfo {
  name: string;
  kind: ProfileKind;
  region?: string;
  sso?: SsoSettings;
}

const NON_PROFILE_PREFIXES = ['sso-session.', 'services.'];

/** Reads profiles from ~/.aws/config and ~/.aws/credentials (honours AWS_CONFIG_FILE / AWS_SHARED_CREDENTIALS_FILE). */
export async function listProfiles(): Promise<ProfileInfo[]> {
  const { configFile, credentialsFile } = await loadSharedConfigFiles({ ignoreCache: true });
  const ssoSessions = await loadSsoSessionData();

  const names = new Set<string>([
    ...Object.keys(configFile).filter((k) => !NON_PROFILE_PREFIXES.some((p) => k.startsWith(p))),
    ...Object.keys(credentialsFile),
  ]);

  const profiles: ProfileInfo[] = [];
  for (const name of names) {
    // Credentials file values take precedence over config file values, matching the SDK.
    const p: Record<string, string | undefined> = { ...configFile[name], ...credentialsFile[name] };

    let sso: SsoSettings | undefined;
    const session = p.sso_session ? ssoSessions[p.sso_session] : undefined;
    const startUrl = session?.sso_start_url ?? p.sso_start_url;
    const ssoRegion = session?.sso_region ?? p.sso_region;
    if (startUrl && ssoRegion) {
      sso = { startUrl, ssoRegion, accountId: p.sso_account_id, roleName: p.sso_role_name };
    }

    let kind: ProfileKind = 'other';
    if (sso) kind = 'sso';
    else if (p.role_arn) kind = 'assume-role';
    else if (p.aws_access_key_id) kind = 'access-keys';
    else if (p.credential_process) kind = 'process';

    profiles.push({ name, kind, region: p.region, sso });
  }

  return profiles.sort((a, b) =>
    a.name === 'default' ? -1 : b.name === 'default' ? 1 : a.name.localeCompare(b.name),
  );
}

export function describeProfileKind(kind: ProfileKind): string {
  switch (kind) {
    case 'sso':
      return 'IAM Identity Center';
    case 'access-keys':
      return 'access keys';
    case 'assume-role':
      return 'assume role';
    case 'process':
      return 'credential process';
    default:
      return '';
  }
}
