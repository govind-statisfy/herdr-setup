// GitHub through the `gh` CLI, as the login `gh auth login` set up. No credential is kept here.

import { exec } from "herdr";
import { runsPath, dispatchArgs, errorText } from "./model.js";

// exec() answers a failed run with its code: that becomes an error with GitHub's HTTP status.
// `on`: the space's machine, null for this computer.
async function gh(args, { cwd, on = null, timeout }) {
  let r;
  try { r = await exec("gh", args, { cwd, on, ...(timeout ? { timeout } : {}) }); }
  catch (e) { throw new Error(`Could not start gh: ${e}`); }
  if (r.code !== 0) {
    const error = new Error(errorText(r.stderr, r.stdout) || `gh exited with status ${r.code}`);
    error.status = Number(/HTTP (\d{3})/.exec(r.stderr)?.[1]) || null;
    throw error;
  }
  return r.stdout;
}

// The GitHub repository of a folder: { slug: "owner/name", host, defaultBranch }.
export async function repoOf(cwd, on) {
  const data = JSON.parse(await gh(["repo", "view", "--json", "nameWithOwner,url,defaultBranchRef"], { cwd, on }));
  return { slug: data.nameWithOwner, host: new URL(data.url).host, defaultBranch: data.defaultBranchRef?.name ?? "" };
}

export class Github {
  constructor(repo, cwd, on) {
    this.repo = repo;
    this.at = { cwd, on };
  }

  async api(path, method) {
    const out = await gh(["api", "--hostname", this.repo.host, ...(method ? ["--method", method] : []),
      "--header", "Accept: application/vnd.github+json", path], this.at);
    return out.trim() ? JSON.parse(out) : null;
  }

  async runs(branch) { return (await this.api(runsPath(this.repo, { branch })))?.workflow_runs ?? []; }
  run(id) { return this.api(`repos/${this.repo.slug}/actions/runs/${id}`); }
  async jobs(id) { return (await this.api(`repos/${this.repo.slug}/actions/runs/${id}/jobs?per_page=100&filter=latest`))?.jobs ?? []; }
  cancel(id) { return this.api(`repos/${this.repo.slug}/actions/runs/${id}/cancel`, "POST"); }
  rerun(id, failedOnly) { return this.api(`repos/${this.repo.slug}/actions/runs/${id}/${failedOnly ? "rerun-failed-jobs" : "rerun"}`, "POST"); }
  failedLog(jobId) { return gh(["run", "view", "--repo", `${this.repo.host}/${this.repo.slug}`, "--job", String(jobId), "--log-failed"], { ...this.at, timeout: 120_000 }); }
  dispatch(file, ref, inputs) { return gh(dispatchArgs(this.repo, file, ref, inputs), this.at); }
}
