import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign } from 'crypto';
import { SigninClient, CreateOAuth2TokenCommand } from '@aws-sdk/nested-clients/signin';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import type { AwsCredentialIdentity } from '@smithy/types';
import type { AuthorizationRequest } from './loopback';

/**
 * AWS sign-in with the same flow as `aws login` (AWS CLI 2.32+): the user signs in on the regular
 * AWS sign-in page however they normally sign in to the console, and gets short-lived credentials
 * that are refreshed for up to the console session duration (max 12 hours).
 *
 * OAuth 2.0 authorization code + PKCE against https://<region>.signin.aws.amazon.com, with
 * DPoP-bound tokens (RFC 9449), exactly as implemented by the AWS SDK's login credential provider.
 */

const CLIENT_ID = 'arn:aws:signin:::devtools/same-device';
const DEFAULT_EXPIRES_IN_S = 900;

export interface ConsoleSessionToken {
  signInRegion: string;
  clientId: string;
  refreshToken: string;
  /** PEM (SEC1) private key the tokens are bound to via DPoP. */
  dpopKey: string;
  /** Identity that signed in (IAM user, root, or assumed-role ARN). */
  arn: string;
  accountId: string;
  credentials: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    expiresAt: number;
  };
}

/** Thrown when the session can no longer be refreshed and the user must sign in again. */
export class ConsoleSessionExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

export function beginConsoleLogin(
  signInRegion: string,
  redirectUri: string,
): AuthorizationRequest<ConsoleSessionToken> {
  const codeVerifier = randomBytes(48).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomUUID();
  const dpopKey = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ format: 'pem', type: 'sec1' })
    .toString();

  const url = new URL(`https://${signInRegion}.signin.aws.amazon.com/v1/authorize`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: 'openid',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'SHA-256',
  }).toString();

  return {
    url: url.toString(),
    state,
    finish: async (code) => {
      const output = await createToken(signInRegion, dpopKey, {
        clientId: CLIENT_ID,
        grantType: 'authorization_code',
        code,
        codeVerifier,
        redirectUri,
      });
      const { accessKeyId, secretAccessKey, sessionToken } = output.accessToken ?? {};
      if (!accessKeyId || !secretAccessKey || !sessionToken || !output.refreshToken) {
        throw new Error('AWS sign-in returned an incomplete token.');
      }
      const credentials = {
        accessKeyId,
        secretAccessKey,
        sessionToken,
        expiresAt: Date.now() + (output.expiresIn ?? DEFAULT_EXPIRES_IN_S) * 1000,
      };
      // The ID token's `sub` is the identity ARN; fall back to STS if it's missing.
      const arn = arnFromIdToken(output.idToken) ?? (await callerArn(signInRegion, credentials));
      const token: ConsoleSessionToken = {
        signInRegion,
        clientId: CLIENT_ID,
        refreshToken: output.refreshToken,
        dpopKey,
        arn,
        accountId: arn.split(':')[4] ?? 'unknown',
        credentials,
      };
      return {
        result: token,
        details: [
          { label: 'Signed in as', value: describeArn(token.arn) },
          { label: 'Account ID', value: token.accountId },
          { label: 'Sign-in method', value: 'AWS sign-in' },
          { label: 'Sign-in Region', value: signInRegion },
        ],
      };
    },
  };
}

/** Gets fresh credentials using the refresh token. Returns the updated token. */
export async function refreshConsoleSession(token: ConsoleSessionToken): Promise<ConsoleSessionToken> {
  try {
    const output = await createToken(token.signInRegion, token.dpopKey, {
      clientId: token.clientId,
      grantType: 'refresh_token',
      refreshToken: token.refreshToken,
    });
    const { accessKeyId, secretAccessKey, sessionToken } = output.accessToken ?? {};
    if (!accessKeyId || !secretAccessKey || !sessionToken || !output.refreshToken) {
      throw new Error('AWS sign-in returned an incomplete token.');
    }
    return {
      ...token,
      refreshToken: output.refreshToken,
      credentials: {
        accessKeyId,
        secretAccessKey,
        sessionToken,
        expiresAt: Date.now() + (output.expiresIn ?? DEFAULT_EXPIRES_IN_S) * 1000,
      },
    };
  } catch (err) {
    const e = err as { name?: string; error?: string; message?: string };
    if (e.name === 'AccessDeniedException') {
      const reason =
        e.error === 'TOKEN_EXPIRED'
          ? 'Your AWS sign-in session has expired.'
          : e.error === 'USER_CREDENTIALS_CHANGED'
            ? 'Your AWS credentials changed since you signed in.'
            : e.error === 'INSUFFICIENT_PERMISSIONS'
              ? "Your identity isn't allowed to refresh its session (signin:CreateOAuth2Token)."
              : 'Your AWS sign-in session is no longer valid.';
      throw new ConsoleSessionExpiredError(`${reason} Sign in again.`);
    }
    throw err;
  }
}

export function toCredentials(token: ConsoleSessionToken): AwsCredentialIdentity {
  return {
    accessKeyId: token.credentials.accessKeyId,
    secretAccessKey: token.credentials.secretAccessKey,
    sessionToken: token.credentials.sessionToken,
    expiration: new Date(token.credentials.expiresAt),
    accountId: token.accountId,
  };
}

/** "arn:aws:iam::123:user/jdoe" → "user/jdoe"; "arn:aws:sts::123:assumed-role/Admin/jdoe" → "assumed-role/Admin/jdoe". */
export function describeArn(arn: string): string {
  const parts = arn.split(':');
  return parts.length >= 6 ? parts.slice(5).join(':') : arn;
}

async function createToken(
  region: string,
  dpopKey: string,
  tokenInput: ConstructorParameters<typeof CreateOAuth2TokenCommand>[0]['tokenInput'],
) {
  // The token API is unsigned; credentials are placeholders (same as the AWS SDK's login provider).
  const client = new SigninClient({ region, credentials: { accessKeyId: '', secretAccessKey: '' } });
  client.middlewareStack.add(
    (next) => async (args) => {
      const req = args.request as {
        protocol?: string;
        hostname?: string;
        port?: number;
        path?: string;
        method?: string;
        headers?: Record<string, string>;
      };
      if (req && typeof req.hostname === 'string') {
        const endpoint = `${req.protocol}//${req.hostname}${req.port ? `:${req.port}` : ''}${req.path}`;
        req.headers = { ...req.headers, DPoP: dpopProof(dpopKey, req.method ?? 'POST', endpoint) };
      }
      return next(args);
    },
    { step: 'finalizeRequest', name: 'dpopInterceptor', override: true },
  );
  try {
    const res = await client.send(new CreateOAuth2TokenCommand({ tokenInput }));
    if (!res.tokenOutput) throw new Error('AWS sign-in returned no token.');
    return res.tokenOutput;
  } finally {
    client.destroy();
  }
}

/** DPoP proof JWT (RFC 9449) signed with ES256. */
function dpopProof(pemKey: string, method: string, endpoint: string): string {
  const privateKey = createPrivateKey({ key: pemKey, format: 'pem', type: 'sec1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const header = { alg: 'ES256', typ: 'dpop+jwt', jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } };
  const payload = { jti: randomUUID(), htm: method, htu: endpoint, iat: Math.floor(Date.now() / 1000) };
  const message = `${b64url(header)}.${b64url(payload)}`;
  const signature = sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${message}.${signature.toString('base64url')}`;
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function callerArn(
  region: string,
  c: { accessKeyId: string; secretAccessKey: string; sessionToken: string },
): Promise<string> {
  const sts = new STSClient({ region, credentials: c });
  try {
    const res = await sts.send(new GetCallerIdentityCommand({}));
    if (!res.Arn) throw new Error('Could not determine the signed-in identity.');
    return res.Arn;
  } finally {
    sts.destroy();
  }
}

/** The ID token's `sub` claim is the ARN of the identity that signed in. */
function arnFromIdToken(idToken: string | undefined): string | undefined {
  const payload = idToken?.split('.')[1];
  if (!payload) return undefined;
  try {
    const sub = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: unknown }).sub;
    return typeof sub === 'string' && sub.startsWith('arn:') ? sub : undefined;
  } catch {
    return undefined;
  }
}
