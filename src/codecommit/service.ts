import {
  CodeCommitClient,
  ListRepositoriesCommand,
  BatchGetRepositoriesCommand,
  ListBranchesCommand,
  GetBranchCommand,
  GetMergeConflictsCommand,
  BatchGetCommitsCommand,
  GetDifferencesCommand,
  GetBlobCommand,
  GetBlobDifferencesCommand,
  type GetBlobDifferencesCommandOutput,
  CreatePullRequestCommand,
  ListPullRequestsCommand,
  GetPullRequestCommand,
  GetPullRequestApprovalStatesCommand,
  EvaluatePullRequestApprovalRulesCommand,
  UpdatePullRequestApprovalStateCommand,
  GetCommentsForPullRequestCommand,
  DescribePullRequestEventsCommand,
  type DescribePullRequestEventsCommandOutput,
  type Commit,
  type RepositoryMetadata,
} from '@aws-sdk/client-codecommit';
import { randomUUID } from 'node:crypto';
import type { AuthManager } from '../auth/authManager';

export interface CommitInfo {
  id: string;
  parents: string[];
  message: string;
  authorName: string;
  authorEmail?: string;
  /** Commit (committer) time in ms since epoch, used for ordering. */
  time: number;
  /** Author time in ms since epoch, shown in the UI. */
  authorTime: number;
}

export interface FileChange {
  /** A = added, M = modified, D = deleted */
  changeType: 'A' | 'M' | 'D';
  path: string;
  oldPath?: string;
  beforeBlobId?: string;
  afterBlobId?: string;
}

export interface LineCounts {
  added: number;
  deleted: number;
}

export interface BranchComparison {
  baseTip: string;
  compareTip: string;
  mergeBase?: string;
  /** undefined when mergeability couldn't be checked */
  mergeable?: boolean;
  commits: CommitInfo[];
  truncated: boolean;
  filesChanged: number;
  /** Files changed between the merge base (or base tip) and the compare tip. */
  files: FileChange[];
}

/** CodeCommit dates look like "1484167798 -0800" (git format); ISO strings are accepted too. */
function parseGitDate(date?: string): number {
  if (!date) return 0;
  const seconds = /^(\d+)\s/.exec(date);
  if (seconds) return Number(seconds[1]) * 1000;
  const parsed = Date.parse(date);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function toCommitInfo(c: Commit): CommitInfo {
  return {
    id: c.commitId!,
    parents: c.parents ?? [],
    message: c.message ?? '',
    authorName: c.author?.name ?? 'Unknown',
    authorEmail: c.author?.email,
    time: parseGitDate(c.committer?.date ?? c.author?.date),
    authorTime: parseGitDate(c.author?.date ?? c.committer?.date),
  };
}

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

  async getBranchTip(repositoryName: string, branchName: string): Promise<string> {
    const res = await this.api.send(new GetBranchCommand({ repositoryName, branchName }));
    const id = res.branch?.commitId;
    if (!id) throw new Error(`Branch ${branchName} has no commits.`);
    return id;
  }

  /**
   * Compares `compare` against `base` the way a pull request would: whether it merges cleanly, the merge base,
   * and the commits on `compare` that aren't on `base`.
   */
  async compareBranches(repositoryName: string, base: string, compare: string): Promise<BranchComparison> {
    const [baseTip, compareTip] = await Promise.all([
      this.getBranchTip(repositoryName, base),
      this.getBranchTip(repositoryName, compare),
    ]);
    return this.compareCommits(repositoryName, baseTip, compareTip, { checkMergeable: true });
  }

  /**
   * Compares two commits like a pull request: commits on `compareTip` that aren't on `baseTip`, files changed since
   * the merge base, and (optionally) whether they merge cleanly. Pass a known `mergeBase` to skip looking it up.
   */
  async compareCommits(
    repositoryName: string,
    baseTip: string,
    compareTip: string,
    options: { checkMergeable: boolean; mergeBase?: string },
  ): Promise<BranchComparison> {
    if (baseTip === compareTip) {
      return { baseTip, compareTip, mergeBase: baseTip, mergeable: true, commits: [], truncated: false, filesChanged: 0, files: [] };
    }

    let mergeable: boolean | undefined;
    let mergeBase = options.mergeBase;
    if (options.checkMergeable || !mergeBase) {
      try {
        const res = await this.api.send(
          new GetMergeConflictsCommand({
            repositoryName,
            destinationCommitSpecifier: baseTip,
            sourceCommitSpecifier: compareTip,
            mergeOption: 'THREE_WAY_MERGE',
            maxConflictFiles: 1,
          }),
        );
        mergeable = res.mergeable;
        mergeBase = mergeBase ?? res.baseCommitId;
      } catch {
        // Not allowed or not computable; fall back to excluding everything reachable from the base tip.
      }
    }

    const exclude = mergeBase ?? baseTip;
    const [{ commits, truncated }, files] = await Promise.all([
      this.commitsBetween(repositoryName, compareTip, exclude),
      exclude === compareTip ? Promise.resolve([]) : this.getDifferences(repositoryName, exclude, compareTip),
    ]);
    return { baseTip, compareTip, mergeBase, mergeable, commits, truncated, filesChanged: files.length, files };
  }

  /**
   * Commits reachable from `head` but not from `exclude` (git's `exclude..head`), newest first.
   * Walks both sides by commit date, the same way git does, so merges from the base branch are excluded.
   */
  async commitsBetween(repositoryName: string, head: string, exclude: string, limit = 250): Promise<{ commits: CommitInfo[]; truncated: boolean }> {
    const cache = new Map<string, CommitInfo>();
    const fetchCommits = async (ids: string[]) => {
      const missing = [...new Set(ids)].filter((id) => !cache.has(id));
      for (let i = 0; i < missing.length; i += 100) {
        const res = await this.api.send(new BatchGetCommitsCommand({ repositoryName, commitIds: missing.slice(i, i + 100) }));
        for (const c of res.commits ?? []) {
          if (c.commitId) cache.set(c.commitId, toCommitInfo(c));
        }
      }
    };

    const excluded = new Set<string>();
    const included = new Set<string>();
    const queue: { id: string; exclude: boolean }[] = [
      { id: head, exclude: false },
      { id: exclude, exclude: true },
    ];
    let visited = 0;
    let truncated = false;
    const timeOf = (id: string) => cache.get(id)?.time ?? 0;
    for (;;) {
      await fetchCommits(queue.map((q) => q.id));
      // Keep going while something queued could still be included, or the exclude side hasn't yet walked
      // past the oldest included commit (it may still turn out to be reachable from the base).
      let oldestIncluded = Infinity;
      for (const id of included) oldestIncluded = Math.min(oldestIncluded, timeOf(id));
      const pending = queue.some(
        (q) =>
          (!q.exclude && !excluded.has(q.id) && !included.has(q.id)) ||
          (q.exclude && !excluded.has(q.id) && timeOf(q.id) >= oldestIncluded),
      );
      if (!pending) break;
      if (visited++ > limit * 4) {
        truncated = true;
        break;
      }
      // Newest first; on equal times handle the exclude side first.
      queue.sort((a, b) => timeOf(b.id) - timeOf(a.id) || Number(b.exclude) - Number(a.exclude));
      const { id, exclude: ex } = queue.shift()!;
      const commit = cache.get(id);
      if (ex) {
        if (excluded.has(id)) continue;
        excluded.add(id);
        included.delete(id);
      } else {
        if (excluded.has(id) || included.has(id)) continue;
        included.add(id);
        if (included.size >= limit) {
          truncated = true;
          break;
        }
      }
      for (const parent of commit?.parents ?? []) queue.push({ id: parent, exclude: ex });
    }
    const commits = [...included].map((id) => cache.get(id)!).filter(Boolean);
    commits.sort((a, b) => b.time - a.time);
    return { commits, truncated };
  }

  async getCommitParents(repositoryName: string, commitId: string): Promise<string[]> {
    const res = await this.api.send(new BatchGetCommitsCommand({ repositoryName, commitIds: [commitId] }));
    return res.commits?.[0]?.parents ?? [];
  }

  /** Files changed between two commits. `before` undefined means compare against an empty tree (root commit). */
  async getDifferences(repositoryName: string, before: string | undefined, after: string): Promise<FileChange[]> {
    const changes: FileChange[] = [];
    let nextToken: string | undefined;
    do {
      const res = await this.api.send(
        new GetDifferencesCommand({ repositoryName, beforeCommitSpecifier: before, afterCommitSpecifier: after, NextToken: nextToken }),
      );
      for (const d of res.differences ?? []) {
        changes.push({
          changeType: (d.changeType ?? 'M') as FileChange['changeType'],
          path: d.afterBlob?.path ?? d.beforeBlob?.path ?? '',
          oldPath: d.beforeBlob?.path,
          beforeBlobId: d.beforeBlob?.blobId,
          afterBlobId: d.afterBlob?.blobId,
        });
      }
      nextToken = res.NextToken;
    } while (nextToken);
    return changes.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Lines added and deleted by a file change; undefined for binary files. */
  async getLineCounts(repositoryName: string, change: FileChange): Promise<LineCounts | undefined> {
    const { beforeBlobId, afterBlobId } = change;
    if (beforeBlobId === afterBlobId) return { added: 0, deleted: 0 }; // e.g. only the file mode changed
    // The API needs an "after" blob, so a deleted file is compared as if it were added and the result swapped.
    const isDeletion = !afterBlobId;
    const counts = { added: 0, deleted: 0 };
    let nextToken: string | undefined;
    do {
      const res: GetBlobDifferencesCommandOutput = await this.api.send(
        new GetBlobDifferencesCommand({
          repositoryName,
          beforeBlobId: isDeletion ? undefined : beforeBlobId,
          afterBlobId: afterBlobId ?? beforeBlobId,
          contextLines: 0,
          NextToken: nextToken,
        }),
      );
      if (res.isBinary) return undefined;
      for (const hunk of res.hunks ?? []) {
        for (const line of hunk.changes ?? []) {
          if (line.type === 'ADD') counts.added++;
          else if (line.type === 'DELETE') counts.deleted++;
        }
      }
      nextToken = res.NextToken;
    } while (nextToken);
    return isDeletion ? { added: 0, deleted: counts.added } : counts;
  }

  async getBlob(repositoryName: string, blobId: string): Promise<Uint8Array> {
    const res = await this.api.send(new GetBlobCommand({ repositoryName, blobId }));
    return res.content ?? new Uint8Array();
  }

  async createPullRequest(input: {
    repositoryName: string;
    title: string;
    description?: string;
    base: string;
    compare: string;
  }): Promise<{ pullRequestId: string }> {
    const res = await this.api.send(
      new CreatePullRequestCommand({
        title: input.title,
        description: input.description || undefined,
        targets: [{ repositoryName: input.repositoryName, sourceReference: input.compare, destinationReference: input.base }],
        clientRequestToken: randomUUID(),
      }),
    );
    const id = res.pullRequest?.pullRequestId;
    if (!id) throw new Error('CodeCommit did not return a pull request ID.');
    return { pullRequestId: id };
  }

  // ---- Pull requests ----

  /** Repository names only (ListRepositories without BatchGetRepositories), for scanning pull requests. */
  async listRepositoryNames(): Promise<string[]> {
    const names: string[] = [];
    let nextToken: string | undefined;
    do {
      const res = await this.api.send(new ListRepositoriesCommand({ nextToken, sortBy: 'repositoryName', order: 'ascending' }));
      for (const r of res.repositories ?? []) if (r.repositoryName) names.push(r.repositoryName);
      nextToken = res.nextToken;
    } while (nextToken);
    return names;
  }

  /** Pull request IDs in a repository, newest first as CodeCommit returns them. Stops after `limit` if given. */
  async listPullRequestIds(repositoryName: string, status: 'OPEN' | 'CLOSED', limit?: number): Promise<string[]> {
    const ids: string[] = [];
    let nextToken: string | undefined;
    do {
      const res = await this.api.send(
        new ListPullRequestsCommand({
          repositoryName,
          pullRequestStatus: status,
          nextToken,
          maxResults: limit ? Math.min(limit - ids.length, 100) : 100,
        }),
      );
      ids.push(...(res.pullRequestIds ?? []));
      nextToken = res.nextToken;
    } while (nextToken && (!limit || ids.length < limit));
    return limit ? ids.slice(0, limit) : ids;
  }

  /**
   * A pull request with its approval state. Approval calls are made only for open pull requests, and
   * failures there (e.g. missing permissions) leave the approval fields undefined instead of failing.
   */
  async getPullRequest(pullRequestId: string): Promise<PullRequestInfo> {
    const res = await this.api.send(new GetPullRequestCommand({ pullRequestId }));
    const pr = res.pullRequest;
    const target = pr?.pullRequestTargets?.[0];
    if (!pr?.pullRequestId || !target?.repositoryName) throw new Error(`Pull request ${pullRequestId} was not found.`);

    const info: PullRequestInfo = {
      id: pr.pullRequestId,
      title: pr.title ?? '(no title)',
      description: pr.description ?? '',
      status: pr.pullRequestStatus === 'CLOSED' ? 'CLOSED' : 'OPEN',
      isMerged: target.mergeMetadata?.isMerged ?? false,
      mergedBy: target.mergeMetadata?.mergedBy,
      repositoryName: target.repositoryName,
      source: shortRef(target.sourceReference),
      destination: shortRef(target.destinationReference),
      sourceCommit: target.sourceCommit,
      destinationCommit: target.destinationCommit,
      mergeBase: target.mergeBase,
      authorArn: pr.authorArn ?? '',
      creationDate: pr.creationDate,
      lastActivityDate: pr.lastActivityDate ?? pr.creationDate,
      revisionId: pr.revisionId ?? '',
      rules: (pr.approvalRules ?? []).map((r) => ({
        name: r.approvalRuleName ?? 'Approval rule',
        approvalsNeeded: approvalsNeeded(r.approvalRuleContent),
        fromTemplate: r.originApprovalRuleTemplate?.approvalRuleTemplateName,
      })),
    };

    if (info.status === 'OPEN' && info.revisionId) {
      const [states, evaluation] = await Promise.all([
        this.api
          .send(new GetPullRequestApprovalStatesCommand({ pullRequestId, revisionId: info.revisionId }))
          .then((r) => r.approvals ?? [])
          .catch(() => undefined),
        this.api
          .send(new EvaluatePullRequestApprovalRulesCommand({ pullRequestId, revisionId: info.revisionId }))
          .then((r) => r.evaluation)
          .catch(() => undefined),
      ]);
      if (states) info.approvedBy = states.filter((a) => a.approvalState === 'APPROVE' && a.userArn).map((a) => a.userArn!);
      if (evaluation) {
        info.approved = evaluation.approved ?? false;
        info.overridden = evaluation.overridden ?? false;
        const satisfied = new Set(evaluation.approvalRulesSatisfied ?? []);
        for (const rule of info.rules) rule.satisfied = satisfied.has(rule.name);
      }
    }
    return info;
  }

  /** Comments (general and on files) and events of a pull request, oldest first. */
  async getPullRequestActivity(pullRequestId: string): Promise<{ comments: PullRequestComment[]; events: PullRequestEventInfo[] }> {
    const comments: PullRequestComment[] = [];
    let nextToken: string | undefined;
    do {
      const res = await this.api.send(new GetCommentsForPullRequestCommand({ pullRequestId, nextToken, maxResults: 100 }));
      for (const thread of res.commentsForPullRequestData ?? []) {
        for (const c of thread.comments ?? []) {
          if (!c.commentId) continue;
          comments.push({
            id: c.commentId,
            content: c.deleted ? '' : (c.content ?? ''),
            deleted: c.deleted ?? false,
            authorArn: c.authorArn ?? '',
            date: c.creationDate,
            inReplyTo: c.inReplyTo,
            filePath: thread.location?.filePath,
            line: thread.location?.filePosition,
            afterCommitId: thread.afterCommitId,
          });
        }
      }
      nextToken = res.nextToken;
    } while (nextToken);

    const events: PullRequestEventInfo[] = [];
    nextToken = undefined;
    do {
      const res: DescribePullRequestEventsCommandOutput = await this.api.send(new DescribePullRequestEventsCommand({ pullRequestId, nextToken, maxResults: 100 }));
      for (const e of res.pullRequestEvents ?? []) {
        events.push({
          type: e.pullRequestEventType ?? '',
          date: e.eventDate,
          actorArn: e.actorArn ?? '',
          approvalStatus: e.approvalStateChangedEventMetadata?.approvalStatus,
          status: e.pullRequestStatusChangedEventMetadata?.pullRequestStatus,
          beforeCommitId: e.pullRequestSourceReferenceUpdatedEventMetadata?.beforeCommitId,
          afterCommitId: e.pullRequestSourceReferenceUpdatedEventMetadata?.afterCommitId,
          ruleName: e.approvalRuleEventMetadata?.approvalRuleName,
          overrideStatus: e.approvalRuleOverriddenEventMetadata?.overrideStatus,
          mergeOption: e.pullRequestMergedStateChangedEventMetadata?.mergeMetadata?.mergeOption,
        });
      }
      nextToken = res.nextToken;
    } while (nextToken);

    const time = (d?: Date) => d?.getTime() ?? 0;
    comments.sort((a, b) => time(a.date) - time(b.date));
    events.sort((a, b) => time(a.date) - time(b.date));
    return { comments, events };
  }

  async setApproval(pullRequestId: string, revisionId: string, approve: boolean): Promise<void> {
    await this.api.send(
      new UpdatePullRequestApprovalStateCommand({ pullRequestId, revisionId, approvalState: approve ? 'APPROVE' : 'REVOKE' }),
    );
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

export interface PullRequestComment {
  id: string;
  content: string;
  deleted: boolean;
  authorArn: string;
  date?: Date;
  inReplyTo?: string;
  /** Set for comments on a file (and line) rather than on the pull request as a whole. */
  filePath?: string;
  line?: number;
  afterCommitId?: string;
}

export interface PullRequestEventInfo {
  type: string;
  date?: Date;
  actorArn: string;
  approvalStatus?: string;
  status?: string;
  beforeCommitId?: string;
  afterCommitId?: string;
  ruleName?: string;
  overrideStatus?: string;
  mergeOption?: string;
}

export interface PullRequestInfo {
  id: string;
  title: string;
  description: string;
  status: 'OPEN' | 'CLOSED';
  isMerged: boolean;
  mergedBy?: string;
  repositoryName: string;
  /** Branch names without refs/heads/ */
  source: string;
  destination: string;
  sourceCommit?: string;
  destinationCommit?: string;
  mergeBase?: string;
  authorArn: string;
  creationDate?: Date;
  lastActivityDate?: Date;
  revisionId: string;
  rules: { name: string; approvalsNeeded?: number; satisfied?: boolean; fromTemplate?: string }[];
  /** ARNs that currently approve; undefined if approval states couldn't be read. */
  approvedBy?: string[];
  /** Whether all approval rules are satisfied; undefined if they couldn't be evaluated. */
  approved?: boolean;
  overridden?: boolean;
}

function shortRef(ref?: string): string {
  return (ref ?? '').replace(/^refs\/heads\//, '');
}

/** Reads NumberOfApprovalsNeeded from approval rule content JSON. */
function approvalsNeeded(content?: string): number | undefined {
  try {
    const statements: { NumberOfApprovalsNeeded?: number }[] = JSON.parse(content ?? '').Statements ?? [];
    const counts = statements.map((s) => s.NumberOfApprovalsNeeded).filter((n): n is number => typeof n === 'number');
    return counts.length ? Math.max(...counts) : undefined;
  } catch {
    return undefined;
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
