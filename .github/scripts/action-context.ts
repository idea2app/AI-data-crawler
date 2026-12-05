import type * as core from '@actions/core';
import type * as actions from '@actions/github';

export type ActionContext = {
  github: ReturnType<typeof actions.getOctokit>;
  context: typeof actions.context;
  core: Pick<typeof core, 'warning' | 'setFailed' | 'setOutput'>;
};
