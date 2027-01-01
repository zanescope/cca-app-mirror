// SPDX-License-Identifier: AGPL-3.0-only
// Only the trusted mirror main branch runs this writer. Candidate modules are
// copied as data and exercised by a separate read-only workflow.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { files, git, lockFile, manager, readLock, snapshot, stage, verifyLock } from "./manager-rules.mjs";

const mirror = "zanescope/cca-app-mirror";
const branch = "automation/manager-rules";
const review = "codex/review-0.1.0-7139";
const allowed = [lockFile, ...files.keys()];
const repoGit = (...args) => git(".", ...args).trim();

function includes(repo, head, base) {
  const { status } = spawnSync("git", ["-C", repo, "merge-base", "--is-ancestor", base, head]);
  if (status !== 0 && status !== 1) throw new Error("Unable to verify manager ancestry");
  return status === 0;
}

export function selectSource(repo, base) {
  // Prefer main once the reviewed rules have landed. Do not follow a reset
  // or an unrelated ref if the chosen line of history is no longer available.
  const refs = git(repo, "for-each-ref", "--format=%(refname)", "refs/remotes/origin").trim().split(/\r?\n/);
  for (const name of ["main", review]) {
    const ref = "refs/remotes/origin/" + name;
    if (!refs.includes(ref)) continue;
    const head = git(repo, "rev-parse", ref).trim();
    if (includes(repo, head, base)) return { name, head };
  }
  throw new Error("Neither approved manager branch includes the current pin. Review the source branch before updating.");
}

async function api(endpoint, data) {
  const response = await fetch("https://api.github.com/repos/" + mirror + "/" + endpoint, {
    method: data ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(45000),
    headers: { Authorization: "Bearer " + process.env.GITHUB_TOKEN, "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!response.ok) throw new Error(endpoint + " failed: HTTP " + response.status);
  return response.status === 204 ? null : response.json();
}

function pushCandidate(revision, previous) {
  const base = repoGit("rev-parse", "HEAD");
  const parents = ["-p", base];
  if (previous && !includes(".", base, previous)) {
    const authors = repoGit("log", "--format=%ae", base + ".." + previous).split(/\r?\n/);
    assert.ok(authors.every(a => a === "41898282+github-actions[bot]@users.noreply.github.com"),
      "The automation branch has manual edits. Preserve them and resolve separately.");
    const changed = repoGit("diff", "--name-only", base + "..." + previous).split(/\r?\n/);
    assert.ok(changed.every(file => allowed.includes(file)), "Unexpected changes on automation branch");
    parents.push("-p", previous);
  }
  // Build a tree from the current main plus the allowlist. A previous proposal
  // remains an ancestor, so an ordinary fast-forward push is sufficient.
  repoGit("add", "--", ...allowed);
  const tree = repoGit("write-tree");
  const commit = repoGit("-c", "user.name=github-actions[bot]", "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit-tree", tree, ...parents, "-m", "Sync manager version rules at " + revision);
  repoGit("push", "origin", commit + ":refs/heads/" + branch);
  return commit;
}

async function sync(repo) {
  assert.equal(process.env.GITHUB_REPOSITORY, mirror);
  assert.equal(process.env.GITHUB_REF, "refs/heads/main");
  assert.ok(process.env.GITHUB_TOKEN);
  const current = verifyLock();
  const { name, head } = selectSource(repo, current.commit);
  const candidate = snapshot(repo, head).lock;
  console.log("Approved pin", current.commit, "candidate", name, head);
  if (candidate.rules === current.rules) {
    console.log("No changes in version rules or fixtures. No pull request required.");
    return;
  }
  const [pr] = await api("pulls?state=open&base=main&head=zanescope:" + encodeURIComponent(branch));
  const remote = repoGit("ls-remote", "--heads", "origin", "refs/heads/" + branch);
  let previous;
  if (remote) {
    repoGit("fetch", "--no-tags", "origin", "refs/heads/" + branch);
    previous = repoGit("rev-parse", "FETCH_HEAD");
  }
  if (pr) {
    assert.equal(pr.head.repo.full_name, mirror);
    assert.equal(pr.head.sha, previous, "PR moved during sync. Retry from current main.");
    const prior = JSON.parse(repoGit("show", previous + ":" + lockFile));
    if (prior.rules === candidate.rules) {
      console.log("Already proposed:", pr.html_url);
      return;
    }
  }

  stage(repo, head);
  const commit = pushCandidate(head, previous);
  const proposed = pr ?? await api("pulls", {
    title: "同步 CCA-App-Manager 桌面版本规则",
    head: branch, base: "main",
    body: [
      "来源为 " + manager + " 的 " + name + " 分支。",
      "首次对照 [管理器提交差异](https://github.com/" + manager + "/compare/" + current.commit + "..." + head + ")。",
      "最新提交以本 PR 的 manager-rules.lock.json 为准。请核对双仓测试、版本排序与安装包修订后人工合并。",
      "此 PR 不改安装包和清单，不触发管理器发布。",
    ].join("\n\n"),
  });
  console.log("Proposed", proposed.html_url, commit);
  // Workflow-created PRs may require manual approval of pull_request runs.
  // Request the read-only checks directly on the same branch as well.
  assert.equal(repoGit("ls-remote", "--heads", "origin", "refs/heads/" + branch).split(/\s/)[0],
    commit, "Candidate moved before verification");
  await api("actions/workflows/verify-manager.yml/dispatches", { ref: branch });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await sync(process.argv[2]);
}
