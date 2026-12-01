import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  groupWorkflowRuns,
  workflowRunLists,
  type WorkflowRunNode,
} from "@t3tools/client-runtime/workflows";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";
import { randomUUID } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { isElectron } from "../../env";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";

import { WorkflowQuestionCard } from "./WorkflowRunFeed";

function focusNode(node: WorkflowRunNode): WorkflowRunNode {
  for (const child of node.children) {
    const focus = focusNode(child);
    if (focus.questions.length || focus.run.status === "paused") return focus;
  }
  return node;
}

export function WorkList({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const projects = useProjects().filter((p) => p.environmentId === environmentId && !p.archivedAt);
  const [selected, setSelected] = useState("");
  const project = projects.find((p) => p.id === selected) ?? projects[0];
  const [request, setRequest] = useState("");
  const [pending, setPending] = useState<{ title: string; runId?: string } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const retry = useRef({ key: "", signature: "" });
  const gate = useRef(false);
  const live = useEnvironmentQuery(serverEnvironment.workflowsLive({ environmentId, input: {} }));
  const start = useAtomCommand(serverEnvironment.startWorkItem, "Start PR feedback");
  const allowed = useAtomValue(serverEnvironment.startWorkItem.permissionAtom(environmentId));
  const snapshot = live.data;
  const installed = snapshot?.workflows.some((w) => w.name === "pr-feedback");
  const starting =
    pending && !snapshot?.runs.some((run) => run.runId === pending.runId) ? pending : null;
  const groups = groupWorkflowRuns(
    snapshot?.workflows ?? [],
    snapshot?.runs ?? [],
    snapshot?.questions ?? [],
  );
  const lists = workflowRunLists(groups);
  const items = (rows: readonly WorkflowRunNode[]) =>
    rows.filter((n) =>
      ["pr-feedback", "existing-pr-fix", "publish-pr-candidate"].includes(n.run.workflow),
    );
  const finished = items(lists.all).filter((n) => n.run.endedAt);
  const published = (n: WorkflowRunNode) =>
    n.run.status === "completed" &&
    typeof n.run.result === "object" &&
    n.run.result !== null &&
    "url" in n.run.result &&
    "sha" in n.run.result;
  const sections = [
    {
      label: gt("Needs you"),
      rows: items(lists["needs-you"]),
      empty: gt("Nothing needs your input."),
    },
    { label: gt("Working"), rows: items(lists.running), empty: gt("No work in progress.") },
    { label: gt("Done"), rows: finished.filter(published), empty: gt("No published changes yet.") },
    { label: gt("Closed locally"), rows: finished.filter((n) => !published(n)), empty: "" },
  ];
  async function submit() {
    const text = request.trim();
    if (!text || !project || !installed || !allowed || gate.current) return;
    gate.current = true;
    setBusy(true);
    setPending({ title: text });
    setError("");
    const signature = JSON.stringify([environmentId, project.id, text]);
    if (retry.current.signature !== signature) retry.current = { signature, key: randomUUID() };
    try {
      const result = await start({
        environmentId,
        input: { project: project.workspaceRoot, request: text, key: retry.current.key },
      });
      if (result._tag === "Failure") {
        setError(String(squashAtomCommandFailure(result)));
        setPending(null);
      } else {
        setPending({ title: text, runId: result.value.runId });
        setRequest("");
        retry.current = { key: "", signature: "" };
      }
    } catch (cause) {
      setError(String(cause));
      setPending(null);
    }
    gate.current = false;
    setBusy(false);
  }
  return (
    <SidebarInset className="min-w-0">
      <WorkspacePageHeader electron={isElectron}>
        <span className="text-sm font-semibold">
          <T>Work list</T>
        </span>
      </WorkspacePageHeader>
      <main className="scrollbar-gutter-both overflow-y-auto px-6 py-8">
        <div className="mx-auto max-w-3xl space-y-7">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            className="space-y-3"
          >
            <label className="block text-2xl font-semibold tracking-tight" htmlFor="work-request">
              <T>What needs doing?</T>
            </label>
            <div className="overflow-hidden rounded-xl border bg-card shadow-sm">
              <textarea
                id="work-request"
                value={request}
                disabled={busy}
                onChange={(e) => setRequest(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void submit();
                  }
                }}
                placeholder={gt("Describe the PR feedback to address…")}
                rows={3}
                className="block w-full resize-y bg-transparent p-4 text-sm -outline-offset-2"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2">
                <label className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
                  <select
                    aria-label={gt("Project")}
                    value={project?.id ?? ""}
                    onChange={(e) => setSelected(e.target.value)}
                    className="max-w-64 bg-background"
                  >
                    {!project && (
                      <option>
                        <T>Add a project first</T>
                      </option>
                    )}
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  type="submit"
                  size="sm"
                  disabled={!request.trim() || !project || !installed || !allowed || busy}
                >
                  {busy ? gt("Starting…") : gt("Start work")} <ArrowRightIcon size={14} />
                </Button>
              </div>
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            )}
            {snapshot && !installed && (
              <p role="status">
                <T>Install the PR feedback workflow in this environment to start work.</T>
              </p>
            )}
            {!allowed && (
              <p role="status">
                <T>Terminal access is required to start work.</T>
              </p>
            )}
          </form>
          {sections
            .filter((s) => s.rows.length || s.empty)
            .map((section) => (
              <section key={section.label} aria-label={section.label}>
                <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold">
                  {section.label}
                  <span className="text-xs text-muted-foreground">
                    {section.rows.length + (section.label === gt("Working") && starting ? 1 : 0)}
                  </span>
                </h2>
                <div className="divide-y rounded-lg border">
                  {section.label === gt("Working") && starting && (
                    <div role="status" className="px-4 py-3 text-sm">
                      <strong>{starting.title}</strong>
                      <p className="text-xs text-muted-foreground">
                        <T>Starting PR feedback…</T>
                      </p>
                    </div>
                  )}
                  {!section.rows.length && !(section.label === gt("Working") && starting) && (
                    <p className="px-4 py-3 text-sm text-muted-foreground">
                      {snapshot ? section.empty : gt("Loading…")}
                    </p>
                  )}
                  {section.rows.map((node) => {
                    const focus = focusNode(node);
                    const q = focus.questions[0]?.request;
                    const detail =
                      q && typeof q === "object" && "title" in q
                        ? String(q.title)
                        : (focus.run.detail ?? focus.run.status);
                    return (
                      <div key={node.run.runId}>
                        <div className="flex items-center gap-2 pr-4">
                          <Link
                            to="/workflows"
                            search={{ env: environmentId, run: focus.run.runId }}
                            className="flex min-w-0 flex-1 items-center justify-between gap-3 px-4 py-3 hover:bg-muted/50"
                          >
                            <span className="min-w-0">
                              <span className="block truncate text-sm font-medium">
                                {node.run.title}
                              </span>
                              <span className="block truncate text-xs text-muted-foreground">
                                {detail}
                              </span>
                            </span>
                            <span className="shrink-0 text-xs">
                              {focus.run.status === "paused"
                                ? gt("Inspect blocker")
                                : gt("View run")}{" "}
                              →
                            </span>
                          </Link>
                          {focus.questions.length > 0 && (
                            <Button
                              size="sm"
                              variant="outline"
                              aria-expanded={expanded === node.run.runId}
                              onClick={() =>
                                setExpanded(expanded === node.run.runId ? null : node.run.runId)
                              }
                            >
                              {expanded === node.run.runId ? gt("Hide decision") : gt("Respond")}
                            </Button>
                          )}
                        </div>
                        {expanded === node.run.runId &&
                          focus.questions.map((question) => (
                            <div className="px-4 pb-4" key={question.name}>
                              <WorkflowQuestionCard
                                environmentId={environmentId}
                                question={question}
                              />
                            </div>
                          ))}
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
        </div>
      </main>
    </SidebarInset>
  );
}
