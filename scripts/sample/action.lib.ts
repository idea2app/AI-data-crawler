import type { getOctokit } from '@actions/github';

type IssueReference = {
  number: number;
  body: string | null;
  repository: { nameWithOwner: string };
};
type IssueReferences = {
  repository: { pullRequest: { closingIssuesReferences: { nodes: IssueReference[] } } };
};

export class SampleAction {
  constructor(
    private readonly github: ReturnType<typeof getOctokit>,
    private readonly repo: { owner: string; repo: string },
  ) {}

  async identifyIssue(number: number | undefined) {
    const { owner, repo } = this.repo;

    if (!number) throw new Error('Missing pull request number');

    const result = await this.github.graphql<IssueReferences>(
      `query($owner:String!, $repo:String!, $number:Int!) {
    repository(owner:$owner, name:$repo) { pullRequest(number:$number) {
      closingIssuesReferences(first:50) { nodes { number body repository { nameWithOwner } } }
    } }
  }`,
      { owner, repo, number },
    );
    const issues = result.repository.pullRequest.closingIssuesReferences.nodes.filter(
      ({ repository: { nameWithOwner }, body }) =>
        nameWithOwner.toLowerCase() === `${owner}/${repo}`.toLowerCase() &&
        /<!-- source-task:[A-Za-z0-9_-]+ -->/.test(body || ''),
    );
    if (issues.length !== 1) throw new Error('Expected exactly one linked source issue');

    return issues[0].number;
  }

  async validateHead(event: { number: number; head?: unknown } | undefined) {
    const { github } = this;
    const { owner, repo } = this.repo;

    if (!event) throw new Error('Missing pull request');
    if (
      !event.head ||
      typeof event.head !== 'object' ||
      !('sha' in event.head) ||
      typeof event.head.sha !== 'string'
    )
      throw new Error('Missing pull request head SHA');

    const { state, head } = (
      await github.rest.pulls.get({ owner, repo, pull_number: event.number })
    ).data;

    if (
      state !== 'open' ||
      head.repo?.full_name !== `${owner}/${repo}` ||
      head.sha !== event.head.sha
    )
      throw new Error('PR head changed before sample commit');

    const ref = `heads/${head.ref}`;

    if ((await github.rest.git.getRef({ owner, repo, ref })).data.object.sha !== event.head.sha)
      throw new Error('Branch changed before sample commit');
  }
}
