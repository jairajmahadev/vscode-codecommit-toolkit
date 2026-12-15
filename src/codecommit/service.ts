import {
  CodeCommitClient,
  ListRepositoriesCommand,
  BatchGetRepositoriesCommand,
  ListBranchesCommand,
  type RepositoryMetadata,
} from '@aws-sdk/client-codecommit';
import type { AuthManager } from '../auth/authManager';

export type Repository = RepositoryMetadata & { repositoryName: string };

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

  /** Lists all repositories in the current region with full metadata (description, clone URLs, …). */
  async listRepositories(): Promise<Repository[]> {
    const names: string[] = [];
    let nextToken: string | undefined;
    do {
      const res = await this.api.send(new ListRepositoriesCommand({ nextToken, sortBy: 'repositoryName', order: 'ascending' }));
      names.push(...(res.repositories ?? []).map((r) => r.repositoryName!).filter(Boolean));
      nextToken = res.nextToken;
    } while (nextToken);

    const batches: Promise<RepositoryMetadata[]>[] = [];
    for (let i = 0; i < names.length; i += BATCH_SIZE) {
      const repositoryNames = names.slice(i, i + BATCH_SIZE);
      batches.push(
        this.api.send(new BatchGetRepositoriesCommand({ repositoryNames })).then((r) => r.repositories ?? []),
      );
    }
    const repos = (await Promise.all(batches)).flat() as Repository[];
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
