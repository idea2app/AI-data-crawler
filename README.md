# AI-data-crawler

Data Crawler scaffold based on TypeScript, LLM & GitHub.

Turn data collection requests into reviewable crawlers using GitHub Issues, AI agents, and GitHub Actions. Automation uses [TypeScript][1], [zx][2], and [pnpm][3]; requirement source lists, crawler manifests, and collected data use native [YAML][4].

## Workflow

```mermaid
flowchart TB
  subgraph requirements[Requirement]
    direction LR
    A[Data crawling request] --> B[Discover and verify sources]
    B --> C[Review and merge requirement PR]
    C --> D[Requirement issue completed]
    D --> E[Create and attach source issues]
  end
  subgraph implementation[Implementation and sampling]
    direction RL
    F[Copilot assignment or CLI implementation] --> G[Draft crawler PR]
    G --> H[Reviewer marks PR ready]
    H --> I[Run and validate sample]
    I --> J[Commit sample to PR]
  end
  subgraph collection[Collection]
    direction LR
    K[Review and merge crawler PR] --> L[Scheduled crawl and deduplication]
    L --> M[Push YAML data]
    M --> N[Optional Web hook]
  end
  requirements --> implementation --> collection
```

1. Open a **Data crawling request** issue describing the content domain, geographic scope, desired fields, update frequency, and AI agent. Suggested sources, a text-based time span, and additional details are optional.
2. The requirement workflow discovers and verifies source websites, then opens a pull request with `document/{issue-title}-{issue-number}/requirements.md` and the adjacent `sources.yml` source list. Review the sources and merge the pull request.
3. Completing the requirement issue creates a sub-issue for each source. The chosen agent examines the page and available APIs, chooses [JSDOM][5], [Playwright][6], or [KoAJAX][7], and writes a crawler based on [mobx-restful-migrator][8]. Review the crawler in its draft pull request before marking it ready for review. The Actions workflow then runs it with `--limit 10` and adds a sample of 1–10 records.
4. Once merged, registered crawlers run at the requested frequency. Records are deduplicated by structural equality against existing data and within each batch, then stored in YAML files organized by source domain and path. An optional webhook receives the source URL and newly added records.

## Setup

Create a repository from this template, enable Issues and Actions, and allow Actions to create pull requests and push collected data to the default branch. Enable GitHub Copilot coding agent when choosing Copilot for source implementation. Configure the following repository Actions secrets, following the separate token roles in the [Web-full-stack reference][9]:

| Secret                 | Purpose and permissions                                                                                                                                                                                                                                                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GH_TOKEN`             | Personal access token (PAT) for GitHub API operations, including issue and pull request management, sub-issues, agent assignment, and workflow dispatch. The reference uses a **classic PAT** with `repo` and `workflow` scopes. These scopes grant broad access; `project` or `read:project` applies only when using GitHub Projects. |
| `COPILOT_GITHUB_TOKEN` | Separate personal **fine-grained PAT** for Copilot CLI. Grant **Account permissions → Copilot Requests: Read**. This authorizes Copilot requests rather than repository writes. Copilot CLI prioritizes this variable over `GH_TOKEN` and `GITHUB_TOKEN`.                                                                              |
| `WEBHOOK_URL`          | Optional endpoint for a JSON POST containing `source` and `records` after collected data is pushed.                                                                                                                                                                                                                                    |

For `GH_TOKEN`, a repository-scoped fine-grained PAT can use **Metadata: Read** and **Actions, Contents, Issues, and Pull requests: Read and write**. GitHub documents these permissions for [Copilot agent assignment][10]; organization approval, repository access, and an eligible Copilot license or policy also apply. The Copilot-specific fine-grained token grants separate account-level access, while repository operations require repository permissions. GitHub App installation tokens and the automatic Actions `GITHUB_TOKEN` have different capabilities; use a PAT for agent assignment. Review [GitHub's fine-grained PAT limitations][11] and your organization's policies when choosing a token.

`GITHUB_TOKEN` is automatically issued to each workflow and uses the workflow's declared permissions. In repository Actions settings, choose the appropriate read/write permissions and enable **Allow GitHub Actions to create and approve pull requests** where needed. For organization-billed Copilot CLI requests, an organization owner must enable the Copilot CLI policy. See [Copilot CLI in Actions][12] and [Copilot CLI authentication][13].

Configure the provider secret for each selected non-Copilot agent:

| Agent        | Repository secret                                                              |
| ------------ | ------------------------------------------------------------------------------ |
| OpenAI Codex | `OPENAI_API_KEY`                                                               |
| Gemini CLI   | `GEMINI_API_KEY`                                                               |
| Claude Code  | `ANTHROPIC_API_KEY`                                                            |
| Qoder CLI    | `QODER_PERSONAL_ACCESS_TOKEN`                                                  |
| Kimi CLI     | `MOONSHOT_API_KEY`                                                             |
| Kilo CLI     | `KILO_CONFIG_CONTENT` (JSON configuration with model and provider credentials) |

## Scheduling and operation

Schedules use UTC: hourly, daily at 00:00, weekly on Monday at 00:00, or monthly on the first day at 00:00. The recurring crawl workflow also supports manual execution. GitHub scheduled runs can be delayed; missed intervals are collected in a subsequent run.

Crawler registration under `crawlers/` identifies each source, frequency, and script. Scripts emit a YAML list of records on standard output; Playwright registrations identify the browser to install. Source `example.com/path` writes to `example.com/path.yml`, with `index.yml` for a trailing slash. Query parameters receive a hash in the output filename to distinguish source URLs. The `.crawl-schedule.yml` file tracks scheduling; failed sources are reported as warnings and remain due for a later run.

Retry failed requirement or source implementation jobs from Actions, or manually dispatch their workflows with the issue number. Check the dispatched implementation run and its pull request for completion. Webhooks are sent after the data push; delivery failure leaves the committed data intact.

Command execution and diagnostics are logged; collected YAML is written to files rather than streamed to logs.

Source tasks are processed in batches, with individual failures reported as warnings. GitHub allows at most [100 direct sub-issues per parent][14], including any existing sub-issues; sources beyond that capacity cannot be attached or routed until space is available. The workflow checks capacity before creating new issues, but concurrent changes can still leave an issue unattached. Review failed task warnings and retry the source-task workflow after resolving them.

## Development

Use Node.js 26+ and pnpm 11+:

```shell
pnpm install
pnpm test
pnpm typecheck
```

Installing dependencies enables a Husky pre-commit hook that runs lint-staged and Prettier on staged Markdown, JSON, YAML and TypeScript files.

Framework scripts live under `scripts/`; crawler implementations and manifests live under `crawlers/`. Run TypeScript scripts with [tsx][15]: `pnpm exec tsx <script>`.

Integration with AI providers, GitHub, and source websites requires appropriate credentials and network access.

## Security and responsible use

AI agents read issue text and source content and can execute commands. Malicious content can influence generated code through prompt injection or expose credentials available to an agent. Review sources, generated code, and data before merging; grant the minimum practical permissions, protect secrets and webhook endpoints, and assess authorization, privacy, and website terms for each collection.

Sampling for same-repository Copilot and CLI PRs runs only after a draft pull request is marked ready for review and on an ephemeral GitHub Actions runner without repository or provider secrets. Review the generated crawler before it runs and rely on GitHub-hosted runner isolation rather than adding a nested container.

[1]: https://github.com/microsoft/TypeScript
[2]: https://github.com/google/zx
[3]: https://github.com/pnpm/pnpm
[4]: https://github.com/eemeli/yaml
[5]: https://github.com/jsdom/jsdom
[6]: https://github.com/microsoft/playwright
[7]: https://github.com/EasyWebApp/KoAJAX
[8]: https://github.com/idea2app/MobX-RESTful-Migrator
[9]: https://github.com/idea2app/Web-full-stack/blob/main/ReadMe.md#github-tokens
[10]: https://github.github.com/gh-aw/reference/copilot-cloud-agent/#using-a-personal-access-token-pat
[11]: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#fine-grained-personal-access-tokens
[12]: https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions
[13]: https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli
[14]: https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues
[15]: https://github.com/privatenumber/tsx
