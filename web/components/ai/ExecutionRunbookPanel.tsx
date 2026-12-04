"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  FileText,
  Loader2,
  MessageSquare,
  Save,
} from "lucide-react";
import { api } from "@/lib/api";

type SourceType = "meeting_minutes" | "document";

interface ExecutionSourceRef {
  type: SourceType;
  id: string;
  title: string;
  updatedAt: string;
  truncated: boolean;
}

interface RunbookTask {
  id: string;
  title: string;
  status: string;
  priority: string;
  assigneeId: string | null;
  assigneeName: string | null;
  dueDate: string | null;
  overdue: boolean;
  blocked: boolean;
  blockedReason: string | null;
  updatedAt: string;
}

interface RunbookDocument {
  id: string;
  title: string;
  updatedAt: string;
}

interface RunbookNotification {
  id: string;
  recipientId: string;
  recipientName: string | null;
  message: string;
  read: boolean;
  createdAt: string;
}

interface RunbookAction {
  index: number;
  type: string;
  title: string;
  plannedAssigneeId: string | null;
  state: "live" | "missing" | "unavailable" | "not_created" | "failed";
  error?: string;
  task?: RunbookTask;
  document?: RunbookDocument;
  notification?: RunbookNotification;
}

interface RunbookData {
  id: string;
  delegationId: string;
  input: string;
  status: string;
  plan: { summary: string; reasoning: string; actions: Array<{ type: string }> };
  sources?: ExecutionSourceRef[] | null;
  humanNote: string | null;
  canEditNote: boolean;
  lastError: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  finishedAt: string | null;
  trace: {
    actions: RunbookAction[];
    kpi: {
      tasks: number;
      completed: number;
      overdue: number;
      blocked: number;
      unassigned: number;
      completionRate: number;
    };
  };
}

const HUMAN_NOTE_MAX = 500;

export default function ExecutionRunbookPanel({ wid, id }: { wid: string; id: string }) {
  const t = useTranslations("ai.execution");
  const [data, setData] = useState<RunbookData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [noteMessage, setNoteMessage] = useState("");
  const [noteError, setNoteError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const item = await api<RunbookData>(
        `/api/v1/ai/execution/${encodeURIComponent(id)}?wid=${encodeURIComponent(wid)}`,
      );
      setData(item);
      setNoteDraft(item.humanNote ?? "");
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
    } finally {
      setLoading(false);
    }
  }, [id, t, wid]);

  useEffect(() => {
    load();
  }, [load]);

  const sources = useMemo(() => data?.sources ?? [], [data]);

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

  function actionTypeText(type: string) {
    if (type === "createDocument") return t("actionDocument");
    if (type === "createTask") return t("actionTask");
    if (type === "notify") return t("actionNotify");
    return type;
  }

  function artifactStateText(state: RunbookAction["state"], rolledBack: boolean) {
    if (rolledBack && (state === "missing" || state === "unavailable" || state === "not_created")) {
      return t("stateRolledBack");
    }
    switch (state) {
      case "live":
        return t("stateLive");
      case "missing":
        return t("stateMissing");
      case "unavailable":
        return t("stateUnavailable");
      case "failed":
        return t("stateFailed");
      default:
        return t("stateNotCreated");
    }
  }

  function sourceHref(source: ExecutionSourceRef) {
    return source.type === "document"
      ? `/w/${wid}/documents/${source.id}`
      : `/w/${wid}/meeting-minutes/${source.id}`;
  }

  async function saveNote() {
    if (!data || saving) return;
    setSaving(true);
    setNoteMessage("");
    setNoteError("");
    try {
      const updated = await api<{ id: string; humanNote: string | null }>(
        `/api/v1/ai/execution/${encodeURIComponent(id)}`,
        {
          method: "PATCH",
          body: JSON.stringify({ wid, humanNote: noteDraft }),
        },
      );
      setData({ ...data, humanNote: updated.humanNote });
      setNoteDraft(updated.humanNote ?? "");
      setNoteMessage(t("humanNoteSaved"));
    } catch (e) {
      setNoteError(e instanceof Error ? e.message : t("humanNoteError"));
    } finally {
      setSaving(false);
    }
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

  const rolledBack = data.status === "rolled_back";
  const kpi = data.trace.kpi;

  return (
    <div className="mx-auto max-w-[var(--container-max)] space-y-[var(--space-4)] p-[var(--space-4)]">
      <a
        href={`/w/${wid}/assistant`}
        className="inline-flex items-center gap-1 text-[length:var(--text-sm)] text-[var(--accent)]"
      >
        <ArrowLeft size={14} /> {t("backToExecutions")}
      </a>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-[length:var(--text-xl)] font-[weight:var(--weight-semibold)]">
            {t("runbookTitle")}
          </h1>
          <span className="rounded-[var(--radius-sm)] border border-[var(--border)] px-2 py-0.5 text-[length:var(--text-xs)]">
            {statusText(data.status)}
          </span>
          {data.delegationId.startsWith("weekly-") && (
            <span className="rounded-[var(--radius-sm)] border border-[var(--border)] px-1.5 py-0.5 text-[length:var(--text-xs)] text-[var(--muted)]">
              {t("weeklyBadge")}
            </span>
          )}
        </div>
        <p className="mt-1 text-[length:var(--text-sm)] text-[var(--muted)]">
          {t("runbookSubtitle")}
        </p>
        <p className="mt-3 text-[length:var(--text-md)] font-[weight:var(--weight-medium)]">
          {data.plan.summary}
        </p>
        {data.plan.reasoning && (
          <p className="mt-2 whitespace-pre-wrap text-[length:var(--text-sm)] text-[var(--muted)]">
            {data.plan.reasoning}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-3 text-[length:var(--text-xs)] text-[var(--muted)]">
          <span>{t("executedAt", { date: new Date(data.createdAt).toLocaleString() })}</span>
          {data.finishedAt && (
            <span>{t("finishedAt", { date: new Date(data.finishedAt).toLocaleString() })}</span>
          )}
          <span>{t("tokens", { input: data.inputTokens, output: data.outputTokens })}</span>
          <span className="font-mono">{data.delegationId}</span>
        </div>
        {rolledBack && (
          <p className="mt-3 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-2)] p-2 text-[length:var(--text-sm)] text-[var(--muted)]">
            {t("rollbackKpiHint")}
          </p>
        )}
        {data.lastError && (
          <p className="mt-3 text-[length:var(--text-sm)] text-[var(--danger-fg)]">
            {data.lastError}
          </p>
        )}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
          {t("kpiTitle")}
        </h2>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
          {[
            [t("kpiTasks"), String(kpi.tasks)],
            [t("kpiCompletion"), `${kpi.completionRate}%`],
            [t("kpiOverdue"), String(kpi.overdue)],
            [t("kpiBlocked"), String(kpi.blocked)],
            [t("kpiUnassigned"), String(kpi.unassigned)],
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
        <p className="mt-2 text-[length:var(--text-xs)] text-[var(--muted)]">{t("kpiHint")}</p>
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
          {t("traceTitle")}
        </h2>
        {data.trace.actions.length === 0 ? (
          <p className="py-6 text-center text-[var(--muted)]">{t("traceEmpty")}</p>
        ) : (
          <ol className="mt-3 space-y-3">
            {data.trace.actions.map((action) => (
              <li
                key={action.index}
                className="rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  {action.state === "live" ? (
                    <CheckCircle2 size={15} className="text-[var(--accent)]" />
                  ) : (
                    <AlertCircle size={15} className="text-[var(--muted)]" />
                  )}
                  <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                    {actionTypeText(action.type)}
                  </span>
                  <strong className="text-[length:var(--text-sm)]">
                    {action.task?.title || action.document?.title || action.title}
                  </strong>
                  <span className="rounded-[var(--radius-sm)] border border-[var(--border)] px-1.5 py-0.5 text-[length:var(--text-xs)] text-[var(--muted)]">
                    {artifactStateText(action.state, rolledBack)}
                  </span>
                </div>

                {action.error && (
                  <p className="mt-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]">
                    {action.error}
                  </p>
                )}

                {action.task && (
                  <div className="mt-2 flex flex-wrap gap-3 text-[length:var(--text-sm)]">
                    <span>{t("taskState", { state: taskStatusText(action.task.status) })}</span>
                    <span className="text-[var(--muted)]">
                      {action.task.assigneeId
                        ? t("assignee", {
                            name: action.task.assigneeName ?? t("assigneeUnknown"),
                          })
                        : t("unassigned")}
                    </span>
                    {action.task.dueDate && (
                      <span className={action.task.overdue ? "text-[var(--danger-fg)]" : ""}>
                        {t("due", { date: action.task.dueDate.slice(0, 10) })}
                        {action.task.overdue ? ` · ${t("overdue")}` : ""}
                      </span>
                    )}
                    {action.task.blocked && action.task.status !== "done" && (
                      <span className="text-[var(--danger-fg)]">
                        {t("blocked")}
                        {action.task.blockedReason ? `：${action.task.blockedReason}` : ""}
                      </span>
                    )}
                    <a
                      href={`/w/${wid}/task/${action.task.id}`}
                      className="text-[var(--accent)] hover:underline"
                    >
                      {t("openTask")}
                    </a>
                  </div>
                )}

                {action.document && (
                  <div className="mt-2 flex flex-wrap gap-3 text-[length:var(--text-sm)]">
                    <a
                      href={`/w/${wid}/documents/${action.document.id}`}
                      className="text-[var(--accent)] hover:underline"
                    >
                      {t("openDocument")}
                    </a>
                    <span className="text-[var(--muted)]">
                      {t("documentUpdated", {
                        date: new Date(action.document.updatedAt).toLocaleString(),
                      })}
                    </span>
                  </div>
                )}

                {action.notification && (
                  <div className="mt-2 flex flex-wrap gap-3 text-[length:var(--text-sm)]">
                    <span>
                      {action.notification.recipientName
                        ? t("notificationTo", { name: action.notification.recipientName })
                        : t("notificationSent")}
                    </span>
                    <span className="text-[var(--muted)]">
                      {action.notification.read ? t("notificationRead") : t("notificationUnread")}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[var(--muted)]">
                      {action.notification.message}
                    </span>
                  </div>
                )}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="flex items-center gap-2 text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
          <MessageSquare size={16} /> {t("humanNoteTitle")}
        </h2>
        <p className="mt-1 text-[length:var(--text-sm)] text-[var(--muted)]">
          {t("humanNoteHelp")}
        </p>
        {data.canEditNote ? (
          <>
            <textarea
              aria-label={t("humanNoteTitle")}
              className="mt-3 w-full rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3 text-[length:var(--text-sm)]"
              rows={3}
              value={noteDraft}
              onChange={(event) => {
                // 按码点截断：HTML maxLength 按 UTF-16 code unit 计数，emoji 会被腰斩。
                setNoteDraft(Array.from(event.target.value).slice(0, HUMAN_NOTE_MAX).join(""));
                setNoteMessage("");
                setNoteError("");
              }}
              placeholder={t("humanNotePlaceholder")}
            />
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={saving || noteDraft === (data.humanNote ?? "")}
                onClick={saveNote}
                className="inline-flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent)] px-3 py-1.5 text-[length:var(--text-sm)] text-[var(--accent-fg)] disabled:opacity-50"
              >
                {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                {saving ? t("humanNoteSaving") : t("humanNoteSave")}
              </button>
              <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                {t("humanNoteCount", {
                  count: Array.from(noteDraft).length,
                  max: HUMAN_NOTE_MAX,
                })}
              </span>
              {noteMessage && (
                <span role="status" className="text-[length:var(--text-sm)] text-[var(--accent)]">
                  {noteMessage}
                </span>
              )}
              {noteError && (
                <span role="alert" className="text-[length:var(--text-sm)] text-[var(--danger-fg)]">
                  {noteError}
                </span>
              )}
            </div>
          </>
        ) : (
          <div className="mt-3 rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3">
            {data.humanNote ? (
              <p className="whitespace-pre-wrap text-[length:var(--text-sm)]">{data.humanNote}</p>
            ) : (
              <p className="text-[length:var(--text-sm)] text-[var(--muted)]">
                {t("humanNoteEmpty")}
              </p>
            )}
            <p className="mt-2 text-[length:var(--text-xs)] text-[var(--muted)]">
              {t("humanNoteReadonly")}
            </p>
          </div>
        )}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
          {t("delegationTitle")}
        </h2>
        <p className="mt-2 whitespace-pre-wrap text-[length:var(--text-sm)]">{data.input}</p>
        {sources.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-[length:var(--text-xs)]">
            <span className="text-[var(--muted)]">{t("sourcesUsed")}</span>
            {sources.map((source, index) => (
              <a
                key={`${source.type}-${source.id}`}
                href={sourceHref(source)}
                className="rounded-[var(--radius-sm)] border border-[var(--border)] px-2 py-0.5 text-[var(--accent)] hover:underline"
                title={source.truncated ? t("sourceTruncated") : undefined}
              >
                [S{index + 1}] {source.title}
              </a>
            ))}
          </div>
        )}
      </section>

      <p className="flex items-center gap-2 text-[length:var(--text-xs)] text-[var(--muted)]">
        <FileText size={13} /> {t("evidenceNote")}
      </p>
    </div>
  );
}
