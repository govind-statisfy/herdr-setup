// GitHub through the `gh` CLI, as the login `gh auth login` set up. No credential is kept here.

import { exec } from "herdr";
import { listQuery, DETAIL_QUERY, normalize, checkRows, fileRows, timeline, cleanBody, errorText } from "./model.js";

// exec() answers a failed run with its code: that becomes an error with GitHub's HTTP status.
// `on`: the space's machine, null for this computer.
async function gh(args, { cwd, on = null }) {
  let r;
  try { r = await exec("gh", args, { cwd, on, timeout: 60_000 }); }
  catch (e) { throw new Error(`Could not start gh: ${e}`); }
  if (r.code !== 0) {
    const error = new Error(errorText(r.stderr, r.stdout) || `gh exited with status ${r.code}`);
    error.status = Number(/HTTP (\d{3})/.exec(r.stderr)?.[1]) || null;
    throw error;
  }
  return r.stdout;
}

// The GitHub repository of a folder: { slug: "owner/name", host }.
export async function repoOf(cwd, on) {
  const data = JSON.parse(await gh(["repo", "view", "--json", "nameWithOwner,url"], { cwd, on }));
  return { slug: data.nameWithOwner, host: new URL(data.url).host };
}

export class Github {
  constructor(repo, cwd, on) {
    this.repo = repo;
    this.at = { cwd, on };
    this.target = ["--repo", `${repo.host}/${repo.slug}`];
  }

  async graphql(query, numbers = {}) {
    const [owner, name] = this.repo.slug.split("/");
    const args = ["api", "graphql", "--hostname", this.repo.host, "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
    for (const [key, value] of Object.entries(numbers)) args.push("-F", `${key}=${value}`);
    return JSON.parse(await gh(args, this.at)).data;
  }

  // { me, labels, openCount, total, prs }: the open pull requests, or the last closed ones.
  async list(closed) {
    const data = await this.graphql(listQuery(closed));
    const r = data.repository;
    return { me: data.viewer.login, labels: r.labels.nodes, openCount: r.open.totalCount, total: r.pullRequests.totalCount, prs: r.pullRequests.nodes.map(normalize) };
  }

  async detail(number) {
    const node = (await this.graphql(DETAIL_QUERY, { number })).repository.pullRequest;
    if (!node) throw new Error(`Pull request #${number} was not found.`);
    return { pr: normalize(node), checks: checkRows(node), body: cleanBody(node.body), items: timeline(node) };
  }

  setDraft(number, draft) { return gh(["pr", "ready", String(number), ...(draft ? ["--undo"] : []), ...this.target], this.at); }
  // Every changed file with its patch. `--slurp` gives one array for each page.
  async files(number) {
    const out = await gh(["api", "--hostname", this.repo.host, "--paginate", "--slurp", `repos/${this.repo.slug}/pulls/${number}/files?per_page=100`], this.at);
    return fileRows(JSON.parse(out).flat());
  }

  setLabels(number, { add, remove }) {
    return gh(["pr", "edit", String(number), ...add.flatMap((name) => ["--add-label", name]), ...remove.flatMap((name) => ["--remove-label", name]), ...this.target], this.at);
  }
}
