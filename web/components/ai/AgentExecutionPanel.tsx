"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { AlertCircle, CheckCircle2, FileText, Loader2, Play, RotateCcw } from "lucide-react";
import { api } from "@/lib/api";

interface ExecutionItem {
  id: string;
  delegationId: string;
  input: string;
  status: string;
  plan: { summary: string; reasoning: string; actions: Array<{ type: string }> };
  results?: {
    actions?: Array<{ success: boolean; result?: { id?: string } }>;
  } | null;
  lastError: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  finishedAt: string | null;
}

export default function AgentExecutionPanel({ wid }: { wid: string }) {
  const t = useTranslations("ai.execution");
  const [input, setInput] = useState("");
  const [items, setItems] = useState<ExecutionItem[] | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [rollbackId, setRollbackId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<{ items: ExecutionItem[] }>(
        `/api/v1/ai/execution?wid=${encodeURIComponent(wid)}`,
      );
      setItems(data.items);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
    }
  }, [t, wid]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);

  async function handleSubmit() {
    if (submitting || !input.trim()) return;
    setSubmitting(true);
    setError("");
    try {
      const created = await api<ExecutionItem>("/api/v1/ai/execution", {
        method: "POST",
        body: JSON.stringify({ wid, delegationId: crypto.randomUUID(), input: input.trim() }),
      });
      setItems((current) => [created, ...(current ?? []).filter((item) => item.id !== created.id)]);
      setInput("");
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRollback(item: ExecutionItem) {
    if (rollbackId || !window.confirm(t("rollbackConfirm"))) return;
    setRollbackId(item.id);
    setError("");
    try {
      const updated = await api<ExecutionItem>(
        `/api/v1/ai/execution/${encodeURIComponent(item.id)}/rollback`,
        { method: "POST", body: JSON.stringify({ wid }) },
      );
      setItems((current) =>
        (current ?? []).map((candidate) => (candidate.id === updated.id ? updated : candidate)),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
    } finally {
      setRollbackId(null);
    }
  }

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

  function artifactLink(item: ExecutionItem, index: number, type: string) {
    // 撤销后只保留历史记录，不再给已删除产物提供活跃链接。
    if (item.status === "rolled_back" && type !== "notify") return null;
    const artifactId = item.results?.actions?.[index]?.result?.id;
    if (!artifactId) return null;
    const href =
      type === "createDocument"
        ? `/w/${wid}/documents/${artifactId}`
        : type === "createTask"
          ? `/w/${wid}/task/${artifactId}`
          : "";
    if (!href) return <span>{t("notificationSent")}</span>;
    return (
      <a href={href} className="text-[var(--accent)] hover:underline">
        {type === "createDocument" ? t("documentLink") : t("taskLink")}
      </a>
    );
  }

  return (
    <div className="mx-auto max-w-[var(--container-max)] space-y-[var(--space-4)] p-[var(--space-4)]">
      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h1 className="text-[length:var(--text-xl)] font-[weight:var(--weight-semibold)]">
          {t("title")}
        </h1>
        <p className="mt-1 text-[length:var(--text-sm)] text-[var(--muted)]">{t("subtitle")}</p>
        <label className="mt-4 block text-[length:var(--text-sm)] font-[weight:var(--weight-medium)]">
          {t("inputLabel")}
          <textarea
            aria-label={t("inputLabel")}
            className="mt-2 w-full rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] p-3 text-[length:var(--text-sm)]"
            rows={4}
            maxLength={2000}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder={t("inputPlaceholder")}
          />
        </label>
        <button
          type="button"
          disabled={submitting || !input.trim()}
          onClick={handleSubmit}
          className="mt-3 inline-flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent)] px-4 py-2 text-[length:var(--text-sm)] text-[var(--accent-fg)] disabled:opacity-50"
        >
          {submitting ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />}
          {submitting ? t("starting") : t("start")}
        </button>
      </section>

      {error && (
        <p
          role="alert"
          className="flex items-center gap-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]"
        >
          <AlertCircle size={15} /> {error}
        </p>
      )}

      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
            {t("listTitle")}
          </h2>
          <button
            type="button"
            onClick={load}
            className="text-[length:var(--text-sm)] text-[var(--accent)]"
          >
            {t("refresh")}
          </button>
        </div>
        {items === null ? (
          <p className="py-6 text-[var(--muted)]">{t("loading")}</p>
        ) : items.length === 0 ? (
          <p className="py-6 text-center text-[var(--muted)]">{t("empty")}</p>
        ) : (
          <div className="mt-3 space-y-3">
            {items.map((item) => (
              <article
                key={item.id}
                className="rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <CheckCircle2 size={15} className="text-[var(--accent)]" />
                  <strong>{statusText(item.status)}</strong>
                  <span className="text-[length:var(--text-sm)] text-[var(--fg)]">
                    {item.plan.summary}
                  </span>
                </div>
                <p className="mt-2 text-[length:var(--text-sm)] text-[var(--muted)]">
                  {item.plan.reasoning}
                </p>
                <div className="mt-2 flex flex-wrap gap-3 text-[length:var(--text-xs)]">
                  {item.plan.actions.map((action, index) => (
                    <span key={`${item.id}-${index}`}>
                      {artifactLink(item, index, action.type)}
                    </span>
                  ))}
                </div>
                {item.lastError && (
                  <p className="mt-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]">
                    {item.lastError}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-3 text-[length:var(--text-xs)] text-[var(--muted)]">
                  <span>{t("tokens", { input: item.inputTokens, output: item.outputTokens })}</span>
                  <span>{new Date(item.createdAt).toLocaleString()}</span>
                  {item.status === "done" && (
                    <button
                      type="button"
                      disabled={rollbackId === item.id}
                      onClick={() => handleRollback(item)}
                      className="inline-flex items-center gap-1 text-[var(--accent)] disabled:opacity-50"
                    >
                      <RotateCcw size={12} /> {t("rollback")}
                    </button>
                  )}
                </div>
              </article>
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
