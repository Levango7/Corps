"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { AlertCircle, CheckCircle2, Loader2, Play } from "lucide-react";
import { api } from "@/lib/api";

interface DecisionLoopSchedule {
  id: string;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastExecutionId: string | null;
  lastError: string | null;
}

function toLocalInput(date: Date): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

/** 下一个周一 09:00（浏览器本地时区），作为未配置计划的默认值。 */
function defaultNextLocal(): string {
  const now = new Date();
  const next = new Date(now);
  next.setHours(9, 0, 0, 0);
  const day = next.getDay();
  let addDays = (1 - day + 7) % 7;
  if (addDays === 0 && next <= now) addDays = 7;
  next.setDate(next.getDate() + addDays);
  return toLocalInput(next);
}

export default function DecisionLoopPanel({ wid }: { wid: string }) {
  const t = useTranslations("ai.decisionLoop");
  const [schedule, setSchedule] = useState<DecisionLoopSchedule | null>(null);
  const [nextRunAt, setNextRunAt] = useState(defaultNextLocal);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    try {
      const data = await api<{ schedule: DecisionLoopSchedule | null }>(
        `/api/v1/ai/execution/schedule?wid=${encodeURIComponent(wid)}`,
      );
      setSchedule(data.schedule);
      if (data.schedule) setNextRunAt(toLocalInput(new Date(data.schedule.nextRunAt)));
      setLoaded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
      setLoaded(true);
    }
  }, [t, wid]);

  useEffect(() => {
    load();
  }, [load]);

  async function save(enabled: boolean) {
    if (saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    const parsed = nextRunAt ? new Date(nextRunAt) : null;
    // 暂停后重新启用时，计划可能已过期；启用操作自动推到下一个本地周一 09:00。
    const effectiveNextRunAt =
      enabled && (!parsed || parsed <= new Date()) ? defaultNextLocal() : nextRunAt;
    if (effectiveNextRunAt !== nextRunAt) setNextRunAt(effectiveNextRunAt);
    try {
      const data = await api<{ schedule: DecisionLoopSchedule }>("/api/v1/ai/execution/schedule", {
        method: "PUT",
        body: JSON.stringify({
          wid,
          enabled,
          nextRunAt: effectiveNextRunAt ? new Date(effectiveNextRunAt).toISOString() : undefined,
        }),
      });
      setSchedule(data.schedule);
      setNextRunAt(toLocalInput(new Date(data.schedule.nextRunAt)));
      setNotice(enabled ? t("saved") : t("paused"));
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
    } finally {
      setSaving(false);
    }
  }

  async function runNow() {
    if (running) return;
    setRunning(true);
    setError("");
    setNotice("");
    try {
      await api("/api/v1/ai/execution/schedule/run", {
        method: "POST",
        body: JSON.stringify({ wid }),
      });
      setNotice(t("queued"));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="mx-auto max-w-[var(--container-max)] p-[var(--space-4)] pb-0">
      <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
        <h2 className="text-[length:var(--text-lg)] font-[weight:var(--weight-semibold)]">
          {t("title")}
        </h2>
        <p className="mt-1 text-[length:var(--text-sm)] text-[var(--muted)]">{t("subtitle")}</p>

        <div className="mt-4 flex flex-wrap items-end gap-3">
          <label className="text-[length:var(--text-sm)] font-[weight:var(--weight-medium)]">
            {t("nextRun")}
            <input
              aria-label={t("nextRun")}
              type="datetime-local"
              className="mt-1 block rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[length:var(--text-sm)]"
              value={nextRunAt}
              disabled={!loaded || saving}
              onChange={(event) => setNextRunAt(event.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={!loaded || saving}
            onClick={() => save(true)}
            className="inline-flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent)] px-4 py-2 text-[length:var(--text-sm)] text-[var(--accent-fg)] disabled:opacity-50"
          >
            {saving && <Loader2 size={15} className="animate-spin" />}
            {t("enable")}
          </button>
          <button
            type="button"
            disabled={!loaded || saving || !schedule?.enabled}
            onClick={() => save(false)}
            className="rounded-[var(--radius-md)] border border-[var(--border)] px-4 py-2 text-[length:var(--text-sm)] disabled:opacity-50"
          >
            {t("pause")}
          </button>
          <button
            type="button"
            disabled={!loaded || running}
            onClick={runNow}
            className="inline-flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--border)] px-4 py-2 text-[length:var(--text-sm)] disabled:opacity-50"
          >
            {running ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />}
            {running ? t("running") : t("runNow")}
          </button>
        </div>

        {schedule && (
          <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-[length:var(--text-xs)] text-[var(--muted)]">
            <span>{t("status", { status: schedule.enabled ? t("enabled") : t("disabled") })}</span>
            <span>
              {t("nextRunLabel", { time: new Date(schedule.nextRunAt).toLocaleString() })}
            </span>
            {schedule.lastRunAt && (
              <span>
                {t("lastRunLabel", { time: new Date(schedule.lastRunAt).toLocaleString() })}
              </span>
            )}
            {schedule.lastError && (
              <span className="text-[var(--danger-fg)]">
                {t("lastError", { message: schedule.lastError })}
              </span>
            )}
          </div>
        )}

        {notice && (
          <p className="mt-2 flex items-center gap-2 text-[length:var(--text-sm)] text-[var(--accent)]">
            <CheckCircle2 size={15} /> {notice}
          </p>
        )}
        {error && (
          <p
            role="alert"
            className="mt-2 flex items-center gap-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]"
          >
            <AlertCircle size={15} /> {error}
          </p>
        )}
        <p className="mt-2 text-[length:var(--text-xs)] text-[var(--muted)]">{t("hint")}</p>
      </section>
    </div>
  );
}
