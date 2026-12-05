import type { ActionContext } from './action-context.ts';

type IssueReference = {
  number: number;
  body: string | null;
  repository: { nameWithOwner: string };
};
type IssueReferences = {
  repository: {
    pullRequest: {
      closingIssuesReferences: {
        nodes: IssueReference[];
      };
    };
  };
};

export async function identifyIssue({ github, context, core }: ActionContext) {
  const { owner, repo } = context.repo;
  const number = context.payload.pull_request?.number;

  if (!number) throw new Error('Missing pull request number');

  const result = await github.graphql<IssueReferences>(
    `query($owner:String!, $repo:String!, $number:Int!) {
    repository(owner:$owner, name:$repo) { pullRequest(number:$number) {
      closingIssuesReferences(first:50) { nodes { number body repository { nameWithOwner } } }
    } }
  }`,
    { owner, repo, number },
  );
  const issues = result.repository.pullRequest.closingIssuesReferences.nodes.filter(
    issue =>
      issue.repository.nameWithOwner.toLowerCase() === `${owner}/${repo}`.toLowerCase() &&
      /<!-- source-task:[A-Za-z0-9_-]+ -->/.test(issue.body || ''),
  );

  if (issues.length !== 1) throw new Error('Expected exactly one linked source issue');

  core.setOutput('issue', String(issues[0].number));
}

export async function validateHead({ github, context }: Pick<ActionContext, 'github' | 'context'>) {
  const { owner, repo } = context.repo;
  const event = context.payload.pull_request;

  if (!event) throw new Error('Missing pull request');

  const pr = (await github.rest.pulls.get({ owner, repo, pull_number: event.number })).data;

  if (
    pr.state !== 'open' ||
    pr.head.repo?.full_name !== `${owner}/${repo}` ||
    pr.head.sha !== event.head.sha
  )
    throw new Error('PR head changed before sample commit');

  const ref = `heads/${pr.head.ref}`;

  if ((await github.rest.git.getRef({ owner, repo, ref })).data.object.sha !== event.head.sha)
    throw new Error('Branch changed before sample commit');
}
