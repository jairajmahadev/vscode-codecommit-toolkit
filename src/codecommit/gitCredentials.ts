import { createHash, createHmac } from 'crypto';
import type { AwsCredentialIdentity } from '@smithy/types';

export interface GitCredentials {
  username: string;
  password: string;
}

/**
 * Builds short-lived HTTPS git credentials for a CodeCommit repository from AWS credentials.
 *
 * CodeCommit accepts a SigV4-signed password over HTTPS (the same scheme used by
 * `git-remote-codecommit` and `aws codecommit credential-helper`):
 *   username = AccessKeyId[%SessionToken]
 *   password = <timestamp>Z<signature of "GIT <path>" request>
 * This means no Git credentials need to be created in IAM or stored on disk.
 */
export function createGitCredentials(
  creds: AwsCredentialIdentity,
  cloneUrlHttp: string,
  now: Date = new Date(),
): GitCredentials {
  const url = new URL(cloneUrlHttp);
  const region = regionFromHost(url.hostname);

  const timestamp = now.toISOString().replace(/[-:]/g, '').slice(0, 15); // YYYYMMDDTHHMMSS
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${region}/codecommit/aws4_request`;

  const canonicalRequest = `GIT\n${url.pathname}\n\nhost:${url.hostname}\n\nhost\n`;
  const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, sha256Hex(canonicalRequest)].join('\n');

  let key: Buffer = hmac(`AWS4${creds.secretAccessKey}`, date);
  for (const part of [region, 'codecommit', 'aws4_request']) key = hmac(key, part);
  const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');

  return {
    username: creds.sessionToken ? `${creds.accessKeyId}%${creds.sessionToken}` : creds.accessKeyId,
    password: `${timestamp}Z${signature}`,
  };
}

function regionFromHost(hostname: string): string {
  // git-codecommit.<region>.amazonaws.com(.cn) or git-codecommit-fips.<region>.amazonaws.com
  const match = /^git-codecommit(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/.exec(hostname);
  if (!match) throw new Error(`Not a CodeCommit HTTPS URL: ${hostname}`);
  return match[1];
}

function sha256Hex(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}
