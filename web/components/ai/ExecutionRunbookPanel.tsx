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
  PencilLine,
  Save,
  X,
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

type CorrectionAction = "reassign" | "reschedule" | "close";

interface CorrectionSnapshot {
  assigneeId: string | null;
  assigneeName: string | null;
  dueDate: string | null;
  status: string;
}

interface ExecutionCorrection {
  id: string;
  at: string;
  by: string;
  byName: string | null;
  taskId: string;
  taskTitle: string;
  action: CorrectionAction;
  reason: string;
  from: CorrectionSnapshot;
  to: CorrectionSnapshot;
}

interface CorrectionAssignee {
  id: string;
  name: string | null;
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
  canCorrectTasks?: boolean;
  canReassignTasks?: boolean;
  correctionAssignees?: CorrectionAssignee[];
  corrections?: ExecutionCorrection[];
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
const CORRECTION_REASON_MAX = 300;

export default function ExecutionRunbookPanel({ wid, id }: { wid: string; id: string }) {
  const t = useTranslations("ai.execution");
  const [data, setData] = useState<RunbookData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [noteMessage, setNoteMessage] = useState("");
  const [noteError, setNoteError] = useState("");
  const [correctTaskId, setCorrectTaskId] = useState<string | null>(null);
  const [correctionAction, setCorrectionAction] = useState<CorrectionAction>("reschedule");
  const [correctionAssignee, setCorrectionAssignee] = useState("");
  const [correctionDueDate, setCorrectionDueDate] = useState("");
  const [correctionReason, setCorrectionReason] = useState("");
  const [correctionSaving, setCorrectionSaving] = useState(false);
  const [correctionMessage, setCorrectionMessage] = useState("");
  const [correctionError, setCorrectionError] = useState("");
  const correctionAssignees = data?.correctionAssignees ?? [];
  const corrections = data?.corrections ?? [];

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

  function correctionActionText(action: CorrectionAction) {
    if (action === "reassign") return t("correctionReassign");
    if (action === "reschedule") return t("correctionReschedule");
    return t("correctionClose");
  }

  function correctionDetail(correction: ExecutionCorrection) {
    const assigneeLabel = (snapshot: CorrectionSnapshot) => {
      if (!snapshot.assigneeId) return t("unassigned");
      return snapshot.assigneeName ?? t("assigneeUnknown");
    };
    if (correction.action === "reassign") {
      return t("correctionReassignDetail", {
        from: assigneeLabel(correction.from),
        to: assigneeLabel(correction.to),
      });
    }
    if (correction.action === "reschedule") {
      return t("correctionRescheduleDetail", {
        from: correction.from.dueDate?.slice(0, 10) ?? t("correctionNoDue"),
        to: correction.to.dueDate?.slice(0, 10) ?? t("correctionNoDue"),
      });
    }
    return t("correctionCloseDetail", { state: taskStatusText(correction.from.status) });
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

  function openCorrection(task: RunbookTask) {
    const canReassign = Boolean(data?.canReassignTasks && correctionAssignees.length > 0);
    setCorrectTaskId(task.id);
    setCorrectionAction(canReassign ? "reassign" : "reschedule");
    setCorrectionAssignee(task.assigneeId ?? correctionAssignees[0]?.id ?? "");
    setCorrectionDueDate(task.dueDate ? task.dueDate.slice(0, 10) : "");
    setCorrectionReason("");
    setCorrectionMessage("");
    setCorrectionError("");
  }

  function closeCorrection() {
    setCorrectTaskId(null);
    setCorrectionReason("");
    setCorrectionMessage("");
    setCorrectionError("");
  }

  async function submitCorrection(task: RunbookTask) {
    if (!data || correctionSaving) return;
    const reason = correctionReason.trim();
    if (!reason) {
      setCorrectionError(t("correctionReasonRequired"));
      return;
    }
    if (correctionAction === "reassign" && !correctionAssignee) {
      setCorrectionError(t("correctionAssigneeRequired"));
      return;
    }
    setCorrectionSaving(true);
    setCorrectionMessage("");
    setCorrectionError("");
    const payload: Record<string, unknown> = {
      wid,
      taskId: task.id,
      action: correctionAction,
      reason,
      // 台账读取到的 updatedAt 就是本次写操作的并发令牌。
      expectedUpdatedAt: task.updatedAt,
    };
    if (correctionAction === "reassign") payload.assigneeId = correctionAssignee;
    if (correctionAction === "reschedule") {
      payload.dueDate = correctionDueDate
        ? new Date(`${correctionDueDate}T00:00:00.000Z`).toISOString()
        : null;
    }
    const preservedNote = noteDraft;
    try {
      await api<{ correction: ExecutionCorrection }>(
        `/api/v1/ai/execution/${encodeURIComponent(id)}/corrections`,
        { method: "POST", body: JSON.stringify(payload) },
      );
      setCorrectionMessage(t("correctionSaved"));
      setCorrectTaskId(null);
      setCorrectionReason("");
      // 重新拉取追踪，让任务状态/KPI/历史一致；未保存的备注草稿不被回读覆盖。
      await load();
      setNoteDraft(preservedNote);
    } catch (e) {
      setCorrectionError(e instanceof Error ? e.message : t("correctionError"));
    } finally {
      setCorrectionSaving(false);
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
        {correctionMessage && (
          <p
            role="status"
            className="mt-2 rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--accent)]"
          >
            {correctionMessage}
          </p>
        )}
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
                    {data.canCorrectTasks && action.task.status !== "done" && (
                      <div className="mt-1 w-full">
                        {correctTaskId === action.task.id ? (
                          <div className="space-y-2 rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <select
                                aria-label={t("correctionActionLabel")}
                                className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[length:var(--text-sm)]"
                                value={correctionAction}
                                onChange={(event) =>
                                  setCorrectionAction(event.target.value as CorrectionAction)
                                }
                              >
                                <option
                                  value="reassign"
                                  disabled={
                                    !data.canReassignTasks || correctionAssignees.length === 0
                                  }
                                >
                                  {t("correctionReassign")}
                                </option>
                                <option value="reschedule">{t("correctionReschedule")}</option>
                                <option value="close">{t("correctionClose")}</option>
                              </select>
                              {correctionAction === "reassign" && (
                                <select
                                  aria-label={t("correctionAssignee")}
                                  className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[length:var(--text-sm)]"
                                  value={correctionAssignee}
                                  onChange={(event) => setCorrectionAssignee(event.target.value)}
                                >
                                  {correctionAssignees.map((member) => (
                                    <option key={member.id} value={member.id}>
                                      {member.name ?? t("assigneeUnknown")}
                                    </option>
                                  ))}
                                </select>
                              )}
                              {correctionAction === "reschedule" && (
                                <input
                                  aria-label={t("correctionDueDate")}
                                  type="date"
                                  className="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[length:var(--text-sm)]"
                                  value={correctionDueDate}
                                  onChange={(event) => setCorrectionDueDate(event.target.value)}
                                />
                              )}
                            </div>
                            <textarea
                              aria-label={t("correctionReasonLabel")}
                              className="w-full rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-2 text-[length:var(--text-sm)]"
                              rows={2}
                              value={correctionReason}
                              onChange={(event) => {
                                setCorrectionReason(
                                  Array.from(event.target.value)
                                    .slice(0, CORRECTION_REASON_MAX)
                                    .join(""),
                                );
                                setCorrectionError("");
                              }}
                              placeholder={t("correctionReasonPlaceholder")}
                            />
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                disabled={correctionSaving}
                                onClick={() => submitCorrection(action.task!)}
                                className="inline-flex items-center gap-1 rounded-[var(--radius-md)] bg-[var(--accent)] px-3 py-1.5 text-[length:var(--text-sm)] text-[var(--accent-fg)] disabled:opacity-50"
                              >
                                {correctionSaving ? (
                                  <Loader2 size={14} className="animate-spin" />
                                ) : (
                                  <PencilLine size={14} />
                                )}
                                {correctionSaving ? t("correctionSaving") : t("correctionSubmit")}
                              </button>
                              <button
                                type="button"
                                onClick={closeCorrection}
                                className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border)] px-3 py-1.5 text-[length:var(--text-sm)]"
                              >
                                <X size={14} /> {t("correctionCancel")}
                              </button>
                              <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                                {t("correctionReasonCount", {
                                  count: Array.from(correctionReason).length,
                                  max: CORRECTION_REASON_MAX,
                                })}
                              </span>
                              {correctionError && (
                                <span
                                  role="alert"
                                  className="text-[length:var(--text-sm)] text-[var(--danger-fg)]"
                                >
                                  {correctionError}
                                </span>
                              )}
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => openCorrection(action.task!)}
                            className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--border)] px-2 py-1 text-[length:var(--text-xs)] hover:border-[var(--accent)]"
                          >
                            <PencilLine size={13} /> {t("correctTask")}
                          </button>
                        )}
                      </div>
                    )}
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

      {corrections.length > 0 && (
        <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
          <h2 className="text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
            {t("correctionHistoryTitle")}
          </h2>
          <p className="mt-1 text-[length:var(--text-xs)] text-[var(--muted)]">
            {t("correctionHistoryHelp")}
          </p>
          <ul className="mt-3 space-y-2">
            {[...corrections].reverse().map((correction) => (
              <li
                key={correction.id}
                className="rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-[length:var(--text-sm)]">{correction.taskTitle}</strong>
                  <span className="rounded-[var(--radius-sm)] border border-[var(--border)] px-1.5 py-0.5 text-[length:var(--text-xs)]">
                    {correctionActionText(correction.action)}
                  </span>
                  <span className="text-[length:var(--text-xs)] text-[var(--muted)]">
                    {new Date(correction.at).toLocaleString()}
                  </span>
                </div>
                <p className="mt-2 text-[length:var(--text-sm)]">{correction.reason}</p>
                <p className="mt-1 text-[length:var(--text-xs)] text-[var(--muted)]">
                  {correctionDetail(correction)}
                </p>
                <p className="mt-1 text-[length:var(--text-xs)] text-[var(--muted)]">
                  {t("correctionBy", {
                    name: correction.byName ?? t("correctionUnknownActor"),
                  })}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}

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
