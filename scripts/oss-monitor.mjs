import { appendFileSync } from "node:fs";

const ORG = "kairasystems";
const TRACKING_REPO = ".github";
const TRACKING_LABEL = "oss-monitor";
const TRACKING_TITLE = "[OSS Monitor] Kaira Systems OSS Status";
const API_BASE = "https://api.github.com";
const STATE_PREFIX = "<!-- oss-monitor-state: ";
const STATE_SUFFIX = " -->";
const FAILED_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
]);

const token = process.env.GITHUB_TOKEN;
if (!token) {
  throw new Error("GITHUB_TOKEN is required");
}

/** Perform an authenticated GitHub REST API request. */
async function ghFetch(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": "kaira-oss-monitor",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });

  if (options.allowStatuses?.includes(res.status)) {
    return { status: res.status, data: null };
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub API ${options.method || "GET"} ${path} failed (${res.status}): ${text}`);
  }
  const data = res.status === 204 ? null : await res.json();
  return { status: res.status, data };
}

/** Summarize check runs for a commit SHA into success/failure/pending/none. */
function summarizeChecks(checkRuns) {
  if (!checkRuns.length) return "none";
  if (checkRuns.some((c) => c.status !== "completed")) return "pending";
  const failed = checkRuns.some((c) => FAILED_CONCLUSIONS.has(c.conclusion));
  return failed ? "failure" : "success";
}

/** Collect latest completed default-branch workflow failures per workflow ID. */
function collectDefaultBranchCiFailures(repoName, workflowRuns) {
  const seenWorkflows = new Set();
  const ciFailures = {};
  for (const run of workflowRuns || []) {
    if (run.status !== "completed") continue;
    if (repoName === TRACKING_REPO && run.name === "OSS Monitor") continue;
    if (seenWorkflows.has(run.workflow_id)) continue;
    seenWorkflows.add(run.workflow_id);
    if (FAILED_CONCLUSIONS.has(run.conclusion)) {
      const wfKey = run.name || String(run.workflow_id);
      ciFailures[wfKey] = {
        conclusion: run.conclusion,
        url: run.html_url,
        runId: run.id,
      };
    }
  }
  return ciFailures;
}

/** Collect public repo state across the organization. */
async function collectSnapshot() {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: repos } = await ghFetch(`/orgs/${ORG}/repos?type=public&per_page=100&sort=full_name`);
  const activeRepos = repos.filter((r) => !r.archived).sort((a, b) => a.name.localeCompare(b.name));

  const snapshot = {};
  for (const repo of activeRepos) {
    const name = repo.name;
    const [{ data: pulls }, { data: issuesRaw }, { data: commentsRaw }, relRes, runsRes] = await Promise.all([
      ghFetch(`/repos/${ORG}/${name}/pulls?state=open&per_page=50`),
      ghFetch(`/repos/${ORG}/${name}/issues?state=open&per_page=50`),
      ghFetch(`/repos/${ORG}/${name}/issues/comments?since=${encodeURIComponent(since)}&per_page=50`),
      ghFetch(`/repos/${ORG}/${name}/releases/latest`, { allowStatuses: [404] }),
      ghFetch(`/repos/${ORG}/${name}/actions/runs?branch=${encodeURIComponent(repo.default_branch)}&per_page=20`, {
        allowStatuses: [404],
      }),
    ]);

    const prs = {};
    for (const pr of pulls) {
      const { data: crData } = await ghFetch(`/repos/${ORG}/${name}/commits/${pr.head.sha}/check-runs`);
      prs[String(pr.number)] = {
        title: pr.title,
        author: pr.user?.login || "unknown",
        draft: Boolean(pr.draft),
        ci: summarizeChecks(crData?.check_runs || []),
        url: pr.html_url,
      };
    }

    const issues = {};
    for (const item of issuesRaw) {
      if (item.pull_request || (item.title === TRACKING_TITLE && name === TRACKING_REPO)) continue;
      issues[String(item.number)] = {
        title: item.title,
        author: item.user?.login || "unknown",
        url: item.html_url,
      };
    }

    const recentComments = {};
    for (const c of commentsRaw) {
      if (name === TRACKING_REPO && c.body?.includes("<!-- oss-monitor-comment -->")) continue;
      recentComments[String(c.id)] = {
        author: c.user?.login || "unknown",
        url: c.html_url,
        createdAt: c.created_at,
      };
    }

    const ciFailures = collectDefaultBranchCiFailures(name, runsRes.data?.workflow_runs);

    snapshot[name] = {
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      release: relRes.data?.tag_name || null,
      prs,
      issues,
      recentComments,
      ciFailures,
    };
  }
  return snapshot;
}

/** Extract previous JSON snapshot from the tracking issue body. */
function parseEmbeddedState(body) {
  if (!body) return null;
  const start = body.lastIndexOf(STATE_PREFIX);
  if (start === -1) return null;
  const end = body.indexOf(STATE_SUFFIX, start + STATE_PREFIX.length);
  if (end === -1) return null;
  try {
    return JSON.parse(body.slice(start + STATE_PREFIX.length, end));
  } catch {
    return null;
  }
}

/** Compute human-readable delta lines between previous and current snapshots. */
function computeDeltas(prev, curr) {
  if (!prev) return ["Initial baseline snapshot captured."];
  const lines = [];
  const repoNames = new Set([...Object.keys(prev), ...Object.keys(curr)]);

  for (const repo of [...repoNames].sort()) {
    const p = prev[repo];
    const c = curr[repo];
    if (!p && c) {
      lines.push(`- **${repo}**: New public repository tracked`);
      continue;
    }
    if (p && !c) {
      lines.push(`- **${repo}**: Repository no longer public/active`);
      continue;
    }

    for (const [num, pr] of Object.entries(c.prs)) {
      const oldPr = p.prs?.[num];
      if (!oldPr) {
        lines.push(`- **${repo}** PR #${num} opened (${pr.author}, CI: ${pr.ci}): [${pr.title}](${pr.url})`);
      } else if (oldPr.ci !== pr.ci) {
        lines.push(`- **${repo}** PR #${num} CI changed: \`${oldPr.ci}\` -> \`${pr.ci}\` (${pr.url})`);
      }
    }
    for (const [num, oldPr] of Object.entries(p.prs || {})) {
      if (!c.prs[num]) {
        lines.push(`- **${repo}** PR #${num} closed/merged: ${oldPr.title}`);
      }
    }

    for (const [num, iss] of Object.entries(c.issues)) {
      if (!p.issues?.[num]) {
        lines.push(`- **${repo}** Issue #${num} opened (${iss.author}): [${iss.title}](${iss.url})`);
      }
    }
    for (const [num, oldIss] of Object.entries(p.issues || {})) {
      if (!c.issues[num]) {
        lines.push(`- **${repo}** Issue #${num} closed: ${oldIss.title}`);
      }
    }

    for (const [cid, comment] of Object.entries(c.recentComments)) {
      if (!p.recentComments?.[cid]) {
        lines.push(`- **${repo}** New comment by ${comment.author}: ${comment.url}`);
      }
    }

    const prevCi = p.ciFailures || {};
    const currCi = c.ciFailures || {};
    for (const [wf, info] of Object.entries(currCi)) {
      const oldInfo = prevCi[wf];
      if (!oldInfo || oldInfo.runId !== info.runId || oldInfo.conclusion !== info.conclusion) {
        lines.push(`- **${repo}** CI failed on default branch: [${wf}](${info.url}) (${info.conclusion})`);
      }
    }
    for (const wf of Object.keys(prevCi)) {
      if (!currCi[wf]) {
        lines.push(`- **${repo}** CI recovered on default branch: ${wf}`);
      }
    }

    if (c.stars !== p.stars) {
      lines.push(`- **${repo}** Stars: ${p.stars} -> ${c.stars}`);
    }
    if (c.forks !== p.forks) {
      lines.push(`- **${repo}** Forks: ${p.forks} -> ${c.forks}`);
    }
    if (c.release !== p.release && c.release) {
      lines.push(`- **${repo}** New release: \`${c.release}\``);
    }
  }
  return lines;
}

/** Render markdown status overview and embedded state block. */
function renderIssueBody(snapshot) {
  const rows = [
    "| Repository | Open PRs | Open Issues | CI | Stars | Forks | Latest Release |",
    "|---|---:|---:|---|---:|---:|---|",
  ];
  const details = [];

  for (const [repo, s] of Object.entries(snapshot)) {
    const prCount = Object.keys(s.prs).length;
    const issueCount = Object.keys(s.issues).length;
    const ciFailCount = Object.keys(s.ciFailures || {}).length;
    const ciStatus = ciFailCount === 0 ? "OK" : `FAIL (${ciFailCount})`;
    rows.push(
      `| [${repo}](https://github.com/${ORG}/${repo}) | ${prCount} | ${issueCount} | ${ciStatus} | ${s.stars} | ${s.forks} | ${s.release || "—"} |`
    );

    for (const [num, pr] of Object.entries(s.prs)) {
      details.push(`- **${repo}** PR #${num} (${pr.author}, CI: \`${pr.ci}\`${pr.draft ? ", draft" : ""}): [${pr.title}](${pr.url})`);
    }
    for (const [num, iss] of Object.entries(s.issues)) {
      details.push(`- **${repo}** Issue #${num} (${iss.author}): [${iss.title}](${iss.url})`);
    }
    for (const [wf, info] of Object.entries(s.ciFailures || {})) {
      details.push(`- **${repo}** CI failure on default branch: [${wf}](${info.url}) (\`${info.conclusion}\`)`);
    }
  }

  const safeJson = JSON.stringify(snapshot).replace(/-->/g, "--\\u003e");
  return [
    "# Kaira Systems OSS Status",
    "",
    rows.join("\n"),
    "",
    details.length
      ? "## Open PRs, Issues & CI Failures\n\n" + details.join("\n")
      : "## Open PRs, Issues & CI Failures\n\nNo open PRs, issues, or CI failures.",
    "",
    `${STATE_PREFIX}${safeJson}${STATE_SUFFIX}`,
  ].join("\n");
}

async function ensureLabel() {
  await ghFetch(`/repos/${ORG}/${TRACKING_REPO}/labels`, {
    method: "POST",
    body: JSON.stringify({
      name: TRACKING_LABEL,
      color: "0e8a16",
      description: "Automated Kaira Systems OSS repository monitor",
    }),
    allowStatuses: [422],
  });
}

async function findOrCreateTrackingIssue(initialBody) {
  const { data: issues } = await ghFetch(
    `/repos/${ORG}/${TRACKING_REPO}/issues?state=open&labels=${encodeURIComponent(TRACKING_LABEL)}&per_page=20`
  );
  const existing = issues.find((i) => !i.pull_request && i.title === TRACKING_TITLE);
  if (existing) return { issue: existing, created: false };

  const { data: created } = await ghFetch(`/repos/${ORG}/${TRACKING_REPO}/issues`, {
    method: "POST",
    body: JSON.stringify({
      title: TRACKING_TITLE,
      body: initialBody,
      labels: [TRACKING_LABEL],
    }),
  });
  return { issue: created, created: true };
}

async function main() {
  await ensureLabel();
  const snapshot = await collectSnapshot();
  const nextBody = renderIssueBody(snapshot);
  const { issue, created } = await findOrCreateTrackingIssue(nextBody);

  const prevState = created ? null : parseEmbeddedState(issue.body);
  const deltas = computeDeltas(prevState, snapshot);
  const stateChanged = created || JSON.stringify(prevState) !== JSON.stringify(snapshot);

  if (!created && issue.body !== nextBody) {
    await ghFetch(`/repos/${ORG}/${TRACKING_REPO}/issues/${issue.number}`, {
      method: "PATCH",
      body: JSON.stringify({ body: nextBody }),
    });
  }

  if (created || deltas.length > 0) {
    const now = new Date().toISOString();
    const commentBody = [
      "<!-- oss-monitor-comment -->",
      `### OSS Monitor Update (${now})`,
      "",
      ...deltas,
    ].join("\n");
    await ghFetch(`/repos/${ORG}/${TRACKING_REPO}/issues/${issue.number}/comments`, {
      method: "POST",
      body: JSON.stringify({ body: commentBody }),
    });
  }

  const summaryText = [
    `## OSS Monitor (${Object.keys(snapshot).length} public repos)`,
    "",
    `Tracking issue: ${issue.html_url}`,
    "",
    deltas.length ? "### Changes\n" + deltas.join("\n") : "No changes since last run.",
    "",
    stateChanged ? "Tracking issue updated." : "Tracking issue unchanged.",
  ].join("\n");

  console.log(summaryText);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryText}\n`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
