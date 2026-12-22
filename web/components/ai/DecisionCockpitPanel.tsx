"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  FileText,
  RefreshCw,
  TrendingUp,
} from "lucide-react";
import { api } from "@/lib/api";

interface OverviewWeek {
  week: string;
  executions: number;
  tasks: number;
  completed: number;
  overdue: number;
  blocked: number;
  unassigned: number;
  completionRate: number;
  followUpAttempts: number;
  followUpHits: number;
  followUpRate: number | null;
}

interface AttentionItem {
  executionId: string;
  delegationId: string;
  executionStatus: string;
  taskId: string;
  title: string;
  status: string;
  priority: string;
  dueDate: string | null;
  overdue: boolean;
  blocked: boolean;
  blockedReason: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  reason: "blocked" | "overdue" | "unassigned";
}

interface RecentExecution {
  id: string;
  delegationId: string;
  status: string;
  summary: string;
  hasHumanNote: boolean;
  createdAt: string;
  finishedAt: string | null;
}

interface OverviewData {
  totals: {
    executions: number;
    done: number;
    failed: number;
    rolledBack: number;
    pending: number;
    weekly: number;
    corrected: number;
    correctedDone: number;
    correctionRate: number;
    successRate: number;
    rollbackRate: number;
    truncated: boolean;
    followUpAttempts: number;
    followUpHits: number;
    followUpRate: number | null;
  };
  tasks: {
    tasks: number;
    completed: number;
    overdue: number;
    blocked: number;
    unassigned: number;
    completionRate: number;
  };
  weeks: OverviewWeek[];
  attention: AttentionItem[];
  recent: RecentExecution[];
}

export default function DecisionCockpitPanel({ wid }: { wid: string }) {
  const t = useTranslations("ai.execution");
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const overview = await api<OverviewData>(
        `/api/v1/ai/execution/overview?wid=${encodeURIComponent(wid)}`,
      );
      setData(overview);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
    } finally {
      setLoading(false);
    }
  }, [t, wid]);

  useEffect(() => {
    load();
  }, [load]);

  function statusText(status: string) {
    switch (status) {
      case "done":
        return t("statusDone");
      case "processing":
        return t("statusProcessing");
      case "dead_letter":
        return t("statusDeadLetter");
      case "rolled_back":
        return t("statusRolledBack");
      default:
        return t("statusPending");
    }
  }

  function taskStatusText(status: string) {
    switch (status) {
      case "done":
        return t("statusTaskDone");
      case "in_progress":
        return t("statusTaskInProgress");
      case "review":
        return t("statusTaskReview");
      default:
        return t("statusTaskTodo");
    }
  }

  function reasonText(reason: AttentionItem["reason"]) {
    if (reason === "blocked") return t("attentionBlocked");
    if (reason === "overdue") return t("attentionOverdue");
    return t("attentionUnassigned");
  }

  if (loading) {
    return (
      <div className="mx-auto max-w-[var(--container-max)] p-[var(--space-4)]">
        <p className="py-10 text-center text-[var(--muted)]">{t("loading")}</p>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="mx-auto max-w-[var(--container-max)] space-y-[var(--space-4)] p-[var(--space-4)]">
        <a
          href={`/w/${wid}/assistant`}
          className="inline-flex items-center gap-1 text-[length:var(--text-sm)] text-[var(--accent)]"
        >
          <ArrowLeft size={14} /> {t("backToExecutions")}
        </a>
        <p
          role="alert"
          className="flex items-center gap-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]"
        >
          <AlertCircle size={15} /> {error || t("error")}
        </p>
      </div>
    );
  }

  const totals = data.totals;
  const tasks = data.tasks;

  return (
    <div className="mx-auto max-w-[var(--container-max)] space-y-[var(--space-4)] p-[var(--space-4)]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <a
          href={`/w/${wid}/assistant`}
          className="inline-flex items-center gap-1 text-[length:var(--text-sm)] text-[var(--accent)]"
        >
          <ArrowLeft size={14} /> {t("backToExecutions")}
        </a>
        <button
          type="button"
          onClick={load}
          className="inline-flex items-center gap-1 text-[length:var(--text-sm)] text-[var(--accent)]"
        >
          <RefreshCw size={14} /> {t("refresh")}
        </button>
      </div>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="flex items-center gap-2">
          <Activity size={18} className="text-[var(--accent)]" />
          <h1 className="text-[length:var(--text-xl)] font-[weight:var(--weight-semibold)]">
            {t("cockpitTitle")}
          </h1>
        </div>
        <p className="mt-1 text-[length:var(--text-sm)] text-[var(--muted)]">
          {t("cockpitSubtitle")}
        </p>
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {[
            [t("cockpitExecutions"), String(totals.executions)],
            [t("cockpitTasks"), String(tasks.tasks)],
            [t("cockpitCompletion"), `${tasks.completionRate}%`],
            [t("cockpitOverdue"), String(tasks.overdue)],
            [t("cockpitBlocked"), String(tasks.blocked)],
            [t("cockpitUnassigned"), String(tasks.unassigned)],
          ].map(([label, value]) => (
            <div
              key={label}
              className="rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3"
            >
              <p className="text-[length:var(--text-xs)] text-[var(--muted)]">{label}</p>
              <p className="mt-1 text-[length:var(--text-xl)] font-[weight:var(--weight-semibold)]">
                {value}
              </p>
            </div>
          ))}
        </div>
        <p className="mt-2 text-[length:var(--text-xs)] text-[var(--muted)]">
          {t("cockpitStatusSummary", {
            done: totals.done,
            failed: totals.failed,
            rolledBack: totals.rolledBack,
            pending: totals.pending,
            weekly: totals.weekly,
          })}
        </p>
        {totals.done + totals.failed + totals.rolledBack > 0 && (
          <p className="mt-1 text-[length:var(--text-xs)] text-[var(--muted)]">
            {t("cockpitHealthSummary", {
              successRate: totals.successRate,
              rollbackRate: totals.rollbackRate,
              correctedDone: totals.correctedDone,
              correctionRate: totals.correctionRate,
              done: totals.done,
            })}
          </p>
        )}
        <p className="mt-1 text-[length:var(--text-xs)] text-[var(--muted)]">
          {t("cockpitWindowHint")}
        </p>
        <p className="mt-1 text-[length:var(--text-xs)] text-[var(--muted)]">
          {totals.followUpRate === null
            ? t("cockpitFollowUpEmpty")
            : t("cockpitFollowUpSummary", {
                rate: totals.followUpRate,
                hits: totals.followUpHits,
                attempts: totals.followUpAttempts,
              })}
        </p>
        {totals.truncated && (
          <p role="status" className="mt-1 text-[length:var(--text-xs)] text-[var(--danger-fg)]">
            {t("cockpitTruncated", { limit: 500 })}
          </p>
        )}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="flex items-center gap-2 text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
          <TrendingUp size={16} /> {t("trendTitle")}
        </h2>
        {totals.executions === 0 ? (
          <p className="py-6 text-center text-[var(--muted)]">{t("cockpitEmpty")}</p>
        ) : (
          <div className="mt-3 space-y-2">
            {data.weeks.map((week) => (
              <div
                key={week.week}
                className="grid grid-cols-[5.5rem_1fr_auto] items-center gap-3 text-[length:var(--text-sm)]"
              >
                <span className="font-mono text-[length:var(--text-xs)] text-[var(--muted)]">
                  {week.week}
                </span>
                <div
                  className="h-2 overflow-hidden rounded-full bg-[var(--surface-2)]"
                  role="img"
                  aria-label={t("trendBarLabel", {
                    week: week.week,
                    completed: week.completed,
                    tasks: week.tasks,
                    rate: week.completionRate,
                  })}
                >
                  <div
                    className="h-full rounded-full bg-[var(--accent)]"
                    style={{
                      width: week.tasks === 0 ? "0%" : `${week.completionRate}%`,
                    }}
                  />
                </div>
                <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                  {t("trendCounts", {
                    completed: week.completed,
                    tasks: week.tasks,
                    executions: week.executions,
                  })}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="flex items-center gap-2 text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
          <AlertCircle size={16} /> {t("attentionTitle")}
        </h2>
        {data.attention.length === 0 ? (
          <p className="py-6 text-center text-[var(--muted)]">{t("attentionEmpty")}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {data.attention.map((item) => (
              <li
                key={`${item.executionId}-${item.taskId}`}
                className="rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-[var(--radius-sm)] border border-[var(--danger-fg)] px-1.5 py-0.5 text-[length:var(--text-xs)] text-[var(--danger-fg)]">
                    {reasonText(item.reason)}
                  </span>
                  <strong className="text-[length:var(--text-sm)]">{item.title}</strong>
                  <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                    {t("taskState", { state: taskStatusText(item.status) })}
                  </span>
                  {item.assigneeId ? (
                    <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                      {t("assignee", { name: item.assigneeName ?? t("assigneeUnknown") })}
                    </span>
                  ) : (
                    <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                      {t("unassigned")}
                    </span>
                  )}
                  {item.dueDate && (
                    <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                      {t("due", { date: item.dueDate.slice(0, 10) })}
                    </span>
                  )}
                </div>
                {item.blocked && item.blockedReason && (
                  <p className="mt-1 text-[length:var(--text-xs)] text-[var(--danger-fg)]">
                    {t("blockedReason", { reason: item.blockedReason })}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap gap-3 text-[length:var(--text-xs)]">
                  <a
                    href={`/w/${wid}/assistant/executions/${item.executionId}`}
                    className="text-[var(--accent)] hover:underline"
                  >
                    {t("openRunbook")}
                  </a>
                  <a
                    href={`/w/${wid}/task/${item.taskId}`}
                    className="text-[var(--accent)] hover:underline"
                  >
                    {t("openTask")}
                  </a>
                  <span className="text-[var(--muted)]">{item.delegationId}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="flex items-center gap-2 text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
          <CheckCircle2 size={16} /> {t("recentTitle")}
        </h2>
        {data.recent.length === 0 ? (
          <p className="py-6 text-center text-[var(--muted)]">{t("cockpitEmpty")}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {data.recent.map((execution) => (
              <li
                key={execution.id}
                className="flex flex-wrap items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3 text-[length:var(--text-sm)]"
              >
                <span className="rounded-[var(--radius-sm)] border border-[var(--border)] px-1.5 py-0.5 text-[length:var(--text-xs)]">
                  {statusText(execution.status)}
                </span>
                {execution.delegationId.startsWith("weekly-") && (
                  <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                    {t("weeklyBadge")}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate">{execution.summary}</span>
                {execution.hasHumanNote && (
                  <span className="rounded-[var(--radius-sm)] border border-[var(--border)] px-1.5 py-0.5 text-[length:var(--text-xs)] text-[var(--muted)]">
                    {t("cockpitHasNote")}
                  </span>
                )}
                <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                  {new Date(execution.createdAt).toLocaleString()}
                </span>
                <a
                  href={`/w/${wid}/assistant/executions/${execution.id}`}
                  className="text-[length:var(--text-xs)] text-[var(--accent)] hover:underline"
                >
                  {t("openRunbook")}
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="flex items-center gap-2 text-[length:var(--text-xs)] text-[var(--muted)]">
        <FileText size={13} /> {t("cockpitEvidenceNote")}
      </p>
    </div>
  );
}
