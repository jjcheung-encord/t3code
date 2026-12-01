// T3 Workflows Labs definition. The caller supplies the already resolved PR checkout.
import * as NodeChildProcess from "node:child_process";

const { workflow, agent, step, ask, stop, title } = T3;
const Input = Schema.Struct({
  project: Schema.String,
  branch: Schema.String,
  request: Schema.String,
  pr: Schema.optional(Schema.Number),
  draft: Schema.optional(
    Schema.Struct({ base: Schema.String, title: Schema.String, body: Schema.String }),
  ),
  review: Schema.optional(Schema.Boolean),
  preview: Schema.optional(Schema.Boolean),
});
const model = { instanceId: "codex", model: "gpt-6.2-sol" };
const revision = Schema.Struct({
  sha: Schema.String,
  summary: Schema.String,
  checks: Schema.String,
});
const route = Schema.Struct({
  review: Schema.Boolean,
  preview: Schema.Boolean,
  reason: Schema.String,
});

function currentHead(project: string, branch: string) {
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", project, ...args], { encoding: "utf8" }).trim();
  if (git("branch", "--show-current") !== branch)
    throw new Error("The checkout moved to a different branch.");
  if (git("status", "--porcelain", "--untracked-files=no"))
    throw new Error("The checkout has uncommitted tracked changes.");
  return git("rev-parse", "HEAD");
}

const Target = Schema.Struct({ number: Schema.Number, url: Schema.String, sha: Schema.String });
type Draft = { base: string; title: string; body: string };
type Publish = { project: string; branch: string; sha: string; pr?: number; draft?: Draft };

function publishCandidate(input: Publish) {
  const { project, branch, sha, draft } = input;
  const run = (cmd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync(cmd, args, {
      cwd: project,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  if (currentHead(project, branch) !== sha) throw new Error("Candidate changed after approval.");
  if (Boolean(input.pr) === Boolean(draft))
    throw new Error("Supply one existing PR or draft target.");
  const origin = run("git", "remote", "get-url", "--push", "origin");
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
      origin,
    );
  if (!match) throw new Error("Expected a GitHub origin for this pilot.");
  const repo = match[1];
  const gh = (...args: string[]) => run("gh", ...args, "--repo", repo);
  const find = () =>
    JSON.parse(
      gh(
        "pr",
        "list",
        "--state",
        "open",
        "--head",
        branch,
        "--base",
        draft!.base,
        "--json",
        "number,isCrossRepository,headRefName",
      ),
    ).find(
      (p: { isCrossRepository: boolean; headRefName: string }) =>
        !p.isCrossRepository && p.headRefName === branch,
    )?.number;
  let number = input.pr ?? find();
  const inspect = () => {
    const p = JSON.parse(
      gh(
        "pr",
        "view",
        String(number),
        "--json",
        "state,number,url,isCrossRepository,baseRefName,headRefName,headRefOid",
      ),
    );
    if (
      p.state !== "OPEN" ||
      p.isCrossRepository ||
      p.headRefName !== branch ||
      p.baseRefName === branch ||
      (draft && p.baseRefName !== draft.base)
    )
      throw new Error("PR target differs from the approved branch or base.");
    return p;
  };
  if (number) inspect();
  if (draft && (!draft.base || draft.base === branch)) throw new Error("Invalid draft base.");
  run("git", "push", "origin", sha + ":refs/heads/" + branch);
  if (!number) {
    gh(
      "pr",
      "create",
      "--draft",
      "--head",
      branch,
      "--base",
      draft!.base,
      "--title",
      draft!.title,
      "--body",
      draft!.body,
    );
    number = find();
  }
  const p = inspect();
  if (p.headRefOid !== sha)
    throw new Error("GitHub has not confirmed the approved SHA. Resume to verify.");
  return { number: p.number, url: p.url, sha };
}

const publish = workflow(
  "publish-pr-candidate",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      branch: Schema.String,
      sha: Schema.String,
      pr: Schema.optional(Schema.Number),
      draft: Schema.optional(
        Schema.Struct({
          base: Schema.String,
          title: Schema.String,
          body: Schema.String,
        }),
      ),
    }),
    returns: Target,
  },
  Effect.fn(function* (input) {
    yield* title(input.pr ? "Update PR #" + input.pr : "Publish draft · " + input.branch);
    const answer = yield* ask("publish", {
      title: input.pr
        ? "Push this revision to PR #" + input.pr + "?"
        : "Push this revision and open a draft PR?",
      choices: ["Publish", "Keep local"],
      data: input,
    });
    if (Option.isNone(answer) || answer.value.choice !== "Publish")
      return yield* stop("Kept local");
    return yield* step(
      "push-and-confirm-github-head",
      { returns: Target },
      Effect.try(() => publishCandidate(input)),
    );
  }),
);

const fix = workflow(
  "existing-pr-fix",
  { version: 5, concurrency: 1, payload: Input },
  Effect.fn(function* (input) {
    const { project, branch, request } = input;
    if (Boolean(input.pr) === Boolean(input.draft))
      return yield* stop("Choose one existing PR or draft target.");
    yield* title(request.split("\n")[0].slice(0, 110));
    let feedback = request;
    for (let round = 1; ; round++) {
      const verify = (name: string) =>
        step(
          name + "-" + round,
          { returns: Schema.String },
          Effect.try(() => currentHead(project, branch)),
        );
      const base = yield* verify("baseline");
      const dev = yield* agent("developer-" + round, {
        project,
        model,
        runtimeMode: "auto",
        title: "Developer · " + branch,
        returns: revision,
        brief: [
          "Implement the requested fix in the existing checkout on branch " + branch + ".",
          "Baseline " +
            base +
            ". Preserve unrelated work and existing untracked files. Run focused tests.",
          "Commit only the requested change locally. Return actual HEAD, summary, and checks. Leave publishing to the user.",
          "Original request: " + request,
          "Current feedback: " + feedback,
        ].join("\n"),
      });
      const sha = yield* verify("candidate");
      if (dev.value.sha !== sha || sha === base)
        return yield* stop("No matching new candidate commit: " + dev.value.summary);
      const decision = yield* agent("decider-" + round, {
        project,
        model,
        runtimeMode: "auto",
        title: "Decide review and preview",
        interactionMode: "plan",
        returns: route,
        brief:
          "Assess the local diff " +
          base +
          ".." +
          sha +
          " for independent review and/or local visual preview. " +
          "Use read-only inspection. Return both decisions and your reason. Request: " +
          request +
          "\nDeveloper results: " +
          JSON.stringify(dev.value),
      });
      let findings = "";
      if (input.review ?? decision.value.review) {
        const result = yield* agent("review-" + round, {
          project,
          model,
          runtimeMode: "auto",
          title: "Review candidate",
          interactionMode: "plan",
          returns: Schema.Struct({ findings: Schema.String }),
          brief:
            "Review only " +
            base +
            ".." +
            sha +
            " against this request: " +
            request +
            ". Return actionable findings or an empty string. Read only. Keep comments local.",
        });
        findings = result.value.findings;
      }
      let preview = "";
      if (input.preview ?? decision.value.preview) {
        if ((yield* verify("preview-head")) !== sha) return yield* stop("Preview checkout changed");
        const result = yield* agent("preview-" + round, {
          project,
          model,
          runtimeMode: "auto",
          title: "Preview candidate",
          returns: Schema.Struct({ url: Schema.String, evidence: Schema.String }),
          brief:
            "Prepare a local preview of commit " +
            sha +
            " for: " +
            request +
            ". Use the existing local fixture if suitable. Verify rendered content. Keep the local preview available. " +
            "Return the working URL and evidence, or an empty URL and the exact blocker. Preserve source files.",
        });
        preview = [result.value.url, result.value.evidence].filter(Boolean).join("\n");
      }
      const answer = yield* ask("feedback-" + round, {
        title: "How does the fix look?",
        links: preview.startsWith("http")
          ? [{ label: "Open preview", url: preview.split("\n")[0] }]
          : [],
        choices: ["Accept revision", "Keep local", { value: "Revise", requireReason: true }],
        data: {
          branch,
          sha,
          body: [dev.value.summary, dev.value.checks, findings].filter(Boolean).join("\n\n"),
          summary: dev.value.summary,
          checks: dev.value.checks,
          route: decision.value,
          findings,
          preview,
        },
      });
      if (Option.isNone(answer)) return yield* stop("Feedback withdrawn");
      if (answer.value.choice === "Keep local") return yield* stop("Kept local");
      if (answer.value.choice === "Accept revision") {
        const published = yield* T3.invoke("publish-" + round, publish, {
          project,
          branch,
          sha,
          pr: input.pr,
          draft: input.draft,
        });
        if (published.outcome !== "completed")
          return yield* stop("Publication " + published.outcome);
        return { ...published.value, branch, preview, findings };
      }
      feedback = [answer.value.reason, findings].filter(Boolean).join("\n");
    }
  }),
);

// Resolve a request to the existing checkout that owns the PR branch.
function locate(project: string, request: string) {
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", project, ...args], { encoding: "utf8" }).trim();
  const origin = git("remote", "get-url", "origin");
  const repo =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
      origin,
    )?.[1];
  if (!repo) throw new Error("Select a project with a GitHub origin.");
  const link = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i.exec(request);
  if (link && link[1].toLowerCase() !== repo.toLowerCase())
    throw new Error("The PR belongs to another project.");
  const number = link?.[2] ?? /(?:#|\bPR\s+)(\d+)\b/i.exec(request)?.[1];
  const fields = "number,headRefName,headRefOid,state,isCrossRepository";
  const get = (...args: string[]) =>
    JSON.parse(
      NodeChildProcess.execFileSync("gh", ["pr", ...args, "--repo", repo, "--json", fields], {
        cwd: project,
        encoding: "utf8",
        timeout: 30000,
      }),
    );
  const matches = number
    ? [get("view", number)]
    : get("list", "--state", "open", "--head", git("branch", "--show-current"));
  const pr = matches.length === 1 ? matches[0] : null;
  if (!pr || pr.isCrossRepository || pr.state !== "OPEN")
    throw new Error("Choose an open PR from this repository.");
  const entries = git("worktree", "list", "--porcelain", "-z").split("\0\0");
  const checkout = entries
    .map((entry) => entry.split("\0"))
    .find((lines) => lines.includes("branch refs/heads/" + pr.headRefName));
  const path = checkout?.find((line) => line.startsWith("worktree "))?.slice(9);
  if (!path) throw new Error("Check out the PR branch locally, then retry.");
  if (currentHead(path, pr.headRefName) !== pr.headRefOid)
    throw new Error("The checkout must match the current GitHub PR head.");
  return { project: path, branch: pr.headRefName, pr: pr.number };
}
workflow(
  "pr-feedback",
  { version: 1, payload: Schema.Struct({ project: Schema.String, request: Schema.String }) },
  Effect.fn(function* ({ project, request }) {
    yield* title(request);
    let hint = request;
    for (let i = 0; ; i++) {
      const resolved = yield* step.try(
        "resolve-" + i,
        {
          returns: Schema.Struct({
            project: Schema.String,
            branch: Schema.String,
            pr: Schema.Number,
          }),
        },
        Effect.try(() => locate(project, hint)),
      );
      if (resolved.outcome === "done") {
        const child = yield* T3.invoke("fix", fix, {
          ...resolved.value,
          request:
            request +
            "\nRead relevant open review threads on PR #" +
            resolved.value.pr +
            " before editing. Keep public replies local unless explicitly authorized.",
        });
        if (child.outcome !== "completed") return yield* stop(child.reason ?? child.outcome);
        return child.value;
      }
      const answer = yield* ask("target-" + i, {
        title: "Which PR should this request use?",
        data: { project, body: resolved.reason },
        choices: [
          { value: "Use PR", description: "Enter its number or GitHub link.", requireReason: true },
          "Retry checkout",
          "Stop",
        ],
      });
      if (Option.isNone(answer) || answer.value.choice === "Stop")
        return yield* stop("Stopped before editing");
      if (answer.value.choice === "Use PR")
        hint = (answer.value.reason ?? "").trim().replace(/^(\d+)$/, "#$1");
    }
  }),
);
