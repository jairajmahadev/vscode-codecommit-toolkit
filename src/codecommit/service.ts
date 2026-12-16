import {
  CodeCommitClient,
  ListRepositoriesCommand,
  BatchGetRepositoriesCommand,
  ListBranchesCommand,
  type RepositoryMetadata,
} from '@aws-sdk/client-codecommit';
import type { AuthManager } from '../auth/authManager';

export type Repository = RepositoryMetadata & {
  repositoryName: string;
  /**
   * Set when BatchGetRepositories failed and only ListRepositories data is available:
   * no description, default branch or dates; clone URLs are derived from the name and region.
   */
  detailsUnavailable?: string;
};

const BATCH_SIZE = 25; // BatchGetRepositories limit

export class CodeCommitService {
  private client?: CodeCommitClient;
  private clientRegion?: string;

  constructor(
    private readonly auth: AuthManager,
    private readonly getRegion: () => string,
  ) {}

  get region(): string {
    return this.getRegion();
  }

  private get api(): CodeCommitClient {
    const region = this.getRegion();
    if (!this.client || this.clientRegion !== region) {
      this.client?.destroy();
      this.client = new CodeCommitClient({ region, credentials: this.auth.credentialProvider });
      this.clientRegion = region;
    }
    return this.client;
  }

  /**
   * Lists all repositories in the current region with full metadata (description, clone URLs, …).
   * If BatchGetRepositories fails (e.g. the identity lacks codecommit:BatchGetRepositories), falls back
   * to the basic ListRepositories data for the affected repositories instead of failing the whole list.
   */
  async listRepositories(): Promise<Repository[]> {
    const region = this.getRegion();
    const basics: { repositoryName: string; repositoryId?: string }[] = [];
    let nextToken: string | undefined;
    do {
      const res = await this.api.send(new ListRepositoriesCommand({ nextToken, sortBy: 'repositoryName', order: 'ascending' }));
      for (const r of res.repositories ?? []) {
        if (r.repositoryName) basics.push({ repositoryName: r.repositoryName, repositoryId: r.repositoryId });
      }
      nextToken = res.nextToken;
    } while (nextToken);

    const batches: Promise<Repository[]>[] = [];
    for (let i = 0; i < basics.length; i += BATCH_SIZE) {
      const batch = basics.slice(i, i + BATCH_SIZE);
      batches.push(
        this.api
          .send(new BatchGetRepositoriesCommand({ repositoryNames: batch.map((b) => b.repositoryName) }))
          .then(
            (res) => {
              const detailed = (res.repositories ?? []) as Repository[];
              // Anything in the batch that wasn't returned (and isn't reported as deleted) keeps its basic entry.
              const missing = batch.filter(
                (b) =>
                  !detailed.some((d) => d.repositoryName === b.repositoryName) &&
                  !res.repositoriesNotFound?.includes(b.repositoryName),
              );
              return [...detailed, ...missing.map((b) => basicRepository(b, region, 'Repository details were not returned.'))];
            },
            (err: Error) =>
              batch.map((b) => basicRepository(b, region, `Couldn't load repository details: ${err.message}`)),
          ),
      );
    }
    const repos = (await Promise.all(batches)).flat();
    return repos.sort((a, b) => a.repositoryName.localeCompare(b.repositoryName, undefined, { sensitivity: 'base' }));
  }

  async listBranches(repositoryName: string): Promise<string[]> {
    const branches: string[] = [];
    let nextToken: string | undefined;
    do {
      const res = await this.api.send(new ListBranchesCommand({ repositoryName, nextToken }));
      branches.push(...(res.branches ?? []));
      nextToken = res.nextToken;
    } while (nextToken);
    return branches.sort((a, b) => a.localeCompare(b));
  }
}

/** Repository entry built from ListRepositories data only, with clone URLs derived from the name and region. */
function basicRepository(
  basic: { repositoryName: string; repositoryId?: string },
  region: string,
  reason: string,
): Repository {
  const host = `git-codecommit.${region}.amazonaws.com${region.startsWith('cn-') ? '.cn' : ''}`;
  const path = `/v1/repos/${encodeURIComponent(basic.repositoryName)}`;
  return {
    ...basic,
    cloneUrlHttp: `https://${host}${path}`,
    cloneUrlSsh: `ssh://${host}${path}`,
    detailsUnavailable: reason,
  };
}
