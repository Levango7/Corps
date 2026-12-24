"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Loader2,
  Play,
  RotateCcw,
  Sparkles,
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

interface ExecutionItem {
  id: string;
  delegationId: string;
  input: string;
  status: string;
  plan: {
    summary: string;
    reasoning: string;
    actions: Array<{ type: string }>;
  };
  sources?: ExecutionSourceRef[];
  results?: {
    actions?: Array<{ success: boolean; result?: { id?: string } }>;
  } | null;
  lastError: string | null;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
  finishedAt: string | null;
}

interface MaterialOption {
  key: string;
  type: SourceType;
  id: string;
  title: string;
  updatedAt: string;
}

interface MaterialListResponse {
  items: Array<{ id: string; title: string; updatedAt: string }>;
}

/**
 * 状态图标与文字同源：失败（dead_letter）不再显示蓝色对勾。
 * 返回 JSX 而非内部组件，避免轮询刷新时重挂载图标。
 */
function statusIcon(status: string) {
  switch (status) {
    case "done":
      return (
        <CheckCircle2
          size={15}
          className="text-[var(--success)]"
          data-status-icon="done"
          aria-hidden="true"
        />
      );
    case "dead_letter":
      return (
        <AlertCircle
          size={15}
          className="text-[var(--danger)]"
          data-status-icon="dead_letter"
          aria-hidden="true"
        />
      );
    case "rolled_back":
      return (
        <RotateCcw
          size={15}
          className="text-[var(--muted)]"
          data-status-icon="rolled_back"
          aria-hidden="true"
        />
      );
    default:
      return (
        <Loader2
          size={15}
          className="text-[var(--accent)]"
          data-status-icon="pending"
          aria-hidden="true"
        />
      );
  }
}

export default function AgentExecutionPanel({
  wid,
  section = "all",
}: {
  wid: string;
  /** mobile 双 Tab：compose 只渲染委托表单，list 只渲染紧凑执行记录；all = 桌面原样 */
  section?: "all" | "compose" | "list";
}) {
  const showCompose = section !== "list";
  const showList = section !== "compose";
  const t = useTranslations("ai.execution");
  const [input, setInput] = useState("");
  const [items, setItems] = useState<ExecutionItem[] | null>(null);
  const [materials, setMaterials] = useState<MaterialOption[] | null>(null);
  const [selectedSources, setSelectedSources] = useState<string[]>([]);
  const [materialError, setMaterialError] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [rollbackId, setRollbackId] = useState<string | null>(null);
  /** 撤销被拒（如产物已被改派/编辑）：错误显示在对应执行卡片上，而不是页面级加载错误 */
  const [rollbackError, setRollbackError] = useState<{ id: string; message: string } | null>(null);
  const [exampleMode, setExampleMode] = useState(false);
  const [exampleReady, setExampleReady] = useState(false);
  const [exampleBusy, setExampleBusy] = useState(false);
  const [exampleError, setExampleError] = useState("");
  const exampleMaterialRef = useRef<MaterialOption | null>(null);

  // 初始 / 手动材料刷新可能晚于「创建示例」返回；始终把刚创建的示例保留在选项首位。
  const mergeExampleMaterial = useCallback((options: MaterialOption[]) => {
    const example = exampleMaterialRef.current;
    return example ? [example, ...options.filter((item) => item.key !== example.key)] : options;
  }, []);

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

  const loadMaterials = useCallback(async () => {
    try {
      const [minutes, docs] = await Promise.all([
        api<MaterialListResponse>(
          `/api/v1/workspaces/${encodeURIComponent(wid)}/meeting-minutes?limit=20`,
        ),
        api<MaterialListResponse>(
          `/api/v1/workspaces/${encodeURIComponent(wid)}/documents?limit=30`,
        ),
      ]);
      const options: MaterialOption[] = [
        ...minutes.items.map((item) => ({
          key: `meeting_minutes:${item.id}`,
          type: "meeting_minutes" as const,
          id: item.id,
          title: item.title,
          updatedAt: item.updatedAt,
        })),
        ...docs.items.map((item) => ({
          key: `document:${item.id}`,
          type: "document" as const,
          id: item.id,
          title: item.title,
          updatedAt: item.updatedAt,
        })),
      ].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
      setMaterials(mergeExampleMaterial(options));
      setMaterialError("");
    } catch {
      setMaterials(mergeExampleMaterial([]));
      setMaterialError(t("sourceLoadFailed"));
    }
  }, [mergeExampleMaterial, t, wid]);

  useEffect(() => {
    if (!showList) return;
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load, showList]);

  useEffect(() => {
    if (!showCompose) return;
    loadMaterials();
  }, [loadMaterials, showCompose]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("example") === "1") setExampleMode(true);
  }, []);

  function toggleSource(key: string) {
    setSelectedSources((current) => {
      if (current.includes(key)) return current.filter((candidate) => candidate !== key);
      if (current.length >= 3) return current;
      return [...current, key];
    });
  }

  function sourceTypeLabel(type: SourceType) {
    return type === "meeting_minutes" ? t("sourceMeetingMinutes") : t("sourceDocument");
  }

  function sourceHref(source: ExecutionSourceRef) {
    return source.type === "document"
      ? `/w/${wid}/documents/${source.id}`
      : `/w/${wid}/meeting-minutes/${source.id}`;
  }

  async function prepareExample() {
    if (exampleBusy || exampleReady) return;
    setExampleBusy(true);
    setExampleError("");
    try {
      const created = await api<{ id: string; title: string; updatedAt?: string }>(
        `/api/v1/workspaces/${encodeURIComponent(wid)}/documents`,
        {
          method: "POST",
          body: JSON.stringify({
            title: t("exampleDocTitle"),
            markdown: t("exampleDocMarkdown"),
          }),
        },
      );
      const material: MaterialOption = {
        key: `document:${created.id}`,
        type: "document",
        id: created.id,
        title: created.title,
        updatedAt: created.updatedAt ?? new Date().toISOString(),
      };
      exampleMaterialRef.current = material;
      setMaterials((current) => [
        material,
        ...(current ?? []).filter((item) => item.key !== material.key),
      ]);
      setSelectedSources([material.key]);
      setInput(t("exampleInput"));
      setExampleReady(true);
    } catch (e) {
      setExampleError(e instanceof Error ? e.message : t("error"));
    } finally {
      setExampleBusy(false);
    }
  }

  async function handleSubmit() {
    if (submitting || !input.trim()) return;
    setSubmitting(true);
    setError("");
    try {
      const sources = (materials ?? [])
        .filter((material) => selectedSources.includes(material.key))
        .map((material) => ({ type: material.type, id: material.id }));
      const created = await api<ExecutionItem>("/api/v1/ai/execution", {
        method: "POST",
        body: JSON.stringify({
          wid,
          delegationId: crypto.randomUUID(),
          input: input.trim(),
          sources,
        }),
      });
      setItems((current) => [created, ...(current ?? []).filter((item) => item.id !== created.id)]);
      setInput("");
      setSelectedSources([]);
      setExampleMode(false);
      setExampleReady(false);
      setExampleError("");
      if (window.location.search) window.history.replaceState({}, "", window.location.pathname);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("error"));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRollback(item: ExecutionItem) {
    if (rollbackId || !window.confirm(t("rollbackConfirm"))) return;
    setRollbackId(item.id);
    setRollbackError(null);
    setError("");
    try {
      const updated = await api<ExecutionItem>(
        `/api/v1/ai/execution/${encodeURIComponent(item.id)}/rollback`,
        { method: "POST", body: JSON.stringify({ wid }) },
      );
      setItems((current) =>
        (current ?? []).map((candidate) => (candidate.id === updated.id ? updated : candidate)),
      );
      setRollbackError(null);
    } catch (e) {
      setRollbackError({ id: item.id, message: e instanceof Error ? e.message : t("error") });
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
      {showCompose && (
        <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
          <h1 className="text-[length:var(--text-xl)] font-[weight:var(--weight-semibold)]">
            {t("title")}
          </h1>
          {section === "all" && (
            <p className="mt-1 text-[length:var(--text-sm)] text-[var(--muted)]">{t("subtitle")}</p>
          )}
          {exampleMode && (
            <div
              data-testid="execution-example-card"
              className="mt-4 rounded-[var(--radius-md)] border border-dashed border-[var(--accent)] bg-[var(--surface-2)] p-3"
            >
              <div className="flex items-start gap-2">
                <Sparkles
                  size={16}
                  className="mt-0.5 shrink-0 text-[var(--accent)]"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <h2 className="text-[length:var(--text-sm)] font-[weight:var(--weight-medium)]">
                    {t("exampleTitle")}
                  </h2>
                  <p className="mt-1 text-[length:var(--text-sm)] text-[var(--muted)]">
                    {exampleReady ? t("exampleReady") : t("exampleBody")}
                  </p>
                  {!exampleReady && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={exampleBusy}
                        onClick={prepareExample}
                        className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent)] px-3 py-1.5 text-[length:var(--text-sm)] text-[var(--accent-fg)] disabled:opacity-50"
                      >
                        {exampleBusy ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <Sparkles size={14} />
                        )}
                        {exampleBusy ? t("examplePreparing") : t("exampleCreate")}
                      </button>
                      <button
                        type="button"
                        onClick={() => setExampleMode(false)}
                        className="text-[length:var(--text-sm)] text-[var(--muted)] hover:text-[var(--fg)]"
                      >
                        {t("exampleDismiss")}
                      </button>
                    </div>
                  )}
                  {exampleError && (
                    <p
                      role="alert"
                      className="mt-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]"
                    >
                      {exampleError}
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}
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
          <fieldset className="mt-4 rounded-[var(--radius-md)] border border-[var(--border)] p-3">
            <legend className="px-1 text-[length:var(--text-sm)] font-[weight:var(--weight-medium)]">
              {t("sourceLabel")}
            </legend>
            <p className="text-[length:var(--text-xs)] text-[var(--muted)]">{t("sourceHelp")}</p>
            {materials === null ? (
              <p className="mt-2 text-[length:var(--text-sm)] text-[var(--muted)]">
                {t("loading")}
              </p>
            ) : materials.length === 0 ? (
              <p className="mt-2 text-[length:var(--text-sm)] text-[var(--muted)]">
                {t("sourceEmpty")}
              </p>
            ) : (
              <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
                {materials.map((material) => {
                  const checked = selectedSources.includes(material.key);
                  const atLimit = selectedSources.length >= 3;
                  return (
                    <label
                      key={material.key}
                      className="flex cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1 text-[length:var(--text-sm)] hover:bg-[var(--surface-2)]"
                    >
                      <input
                        type="checkbox"
                        aria-label={`${sourceTypeLabel(material.type)}: ${material.title}`}
                        checked={checked}
                        disabled={!checked && atLimit}
                        onChange={() => toggleSource(material.key)}
                      />
                      <span className="min-w-0 flex-1 truncate">{material.title}</span>
                      <span className="shrink-0 text-[length:var(--text-xs)] text-[var(--muted)]">
                        {sourceTypeLabel(material.type)}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            <p className="mt-2 text-[length:var(--text-xs)] text-[var(--muted)]">
              {t("sourceCount", { count: selectedSources.length, max: 3 })}
            </p>
            {materialError && (
              <p role="alert" className="mt-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]">
                {materialError}
              </p>
            )}
          </fieldset>
          <div
            className={
              section === "compose"
                ? "sticky bottom-0 -mx-4 -mb-4 mt-4 border-t border-[var(--border)] bg-[var(--surface)] p-4 pb-[calc(var(--space-4)+env(safe-area-inset-bottom))]"
                : "mt-3"
            }
          >
            <button
              type="button"
              disabled={submitting || !input.trim()}
              onClick={handleSubmit}
              className={`inline-flex items-center justify-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent)] px-4 py-2 text-[length:var(--text-sm)] text-[var(--accent-fg)] disabled:opacity-50 ${
                section === "compose" ? "h-11 w-full" : ""
              }`}
            >
              {submitting ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />}
              {submitting ? t("starting") : t("start")}
            </button>
          </div>
        </section>
      )}

      {error && (
        <p
          role="alert"
          className="flex items-center gap-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]"
        >
          <AlertCircle size={15} /> {error}
        </p>
      )}

      {showList && (
        <section className="rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] p-4">
          <div className="flex items-center justify-between">
            {section !== "list" && (
              <h2 className="text-[length:var(--text-md)] font-[weight:var(--weight-semibold)]">
                {t("listTitle")}
              </h2>
            )}
            <div className="ml-auto flex items-center gap-3">
              <a
                href={`/w/${wid}/assistant/executions`}
                className="inline-flex min-h-11 items-center text-[length:var(--text-sm)] text-[var(--accent)] hover:underline"
              >
                {t("openCockpit")}
              </a>
              <button
                type="button"
                onClick={load}
                className="inline-flex min-h-11 items-center text-[length:var(--text-sm)] text-[var(--accent)]"
              >
                {t("refresh")}
              </button>
            </div>
          </div>
          {items === null ? (
            <p className="py-6 text-[var(--muted)]">{t("loading")}</p>
          ) : items.length === 0 ? (
            <p className="py-6 text-center text-[var(--muted)]">{t("empty")}</p>
          ) : section === "list" ? (
            <div className="mt-3 space-y-2">
              {items.map((item) => (
                <article
                  key={item.id}
                  className="rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3"
                >
                  <div className="flex items-center gap-2">
                    {statusIcon(item.status)}
                    <strong className="text-[length:var(--text-sm)]">
                      {statusText(item.status)}
                    </strong>
                    <span className="ml-auto text-[length:var(--text-xs)] text-[var(--muted)]">
                      {new Date(item.createdAt).toLocaleDateString()}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-[length:var(--text-sm)] font-[weight:var(--weight-medium)]">
                    {item.plan.summary || item.input}
                  </p>
                  {item.lastError && (
                    <p className="mt-1 line-clamp-2 text-[length:var(--text-xs)] text-[var(--danger-fg)]">
                      {item.lastError}
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-[length:var(--text-xs)]">
                    <a
                      href={`/w/${wid}/assistant/executions/${item.id}`}
                      className="inline-flex min-h-11 items-center text-[var(--accent)] hover:underline"
                    >
                      {t("openRunbook")}
                    </a>
                    {item.status === "done" && (
                      <button
                        type="button"
                        disabled={rollbackId === item.id}
                        onClick={() => handleRollback(item)}
                        className="inline-flex min-h-11 items-center gap-1 text-[var(--accent)] disabled:opacity-50"
                      >
                        <RotateCcw size={12} /> {t("rollback")}
                      </button>
                    )}
                  </div>
                  {rollbackError?.id === item.id && (
                    <p
                      role="alert"
                      className="mt-2 text-[length:var(--text-xs)] text-[var(--danger-fg)]"
                    >
                      {rollbackError.message}
                    </p>
                  )}
                </article>
              ))}
            </div>
          ) : (
            <div className="mt-3 space-y-3">
              {items.map((item) => (
                <article
                  key={item.id}
                  className="rounded-[var(--radius-md)] border border-[var(--border-soft)] bg-[var(--surface-2)] p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {statusIcon(item.status)}
                    <strong>{statusText(item.status)}</strong>
                    {item.delegationId.startsWith("weekly-") && (
                      <span className="rounded-[var(--radius-sm)] border border-[var(--border)] px-1.5 py-0.5 text-[length:var(--text-xs)] text-[var(--muted)]">
                        {t("weeklyBadge")}
                      </span>
                    )}
                    <span className="text-[length:var(--text-sm)] text-[var(--fg)]">
                      {item.plan.summary}
                    </span>
                  </div>
                  <p className="mt-2 text-[length:var(--text-sm)] text-[var(--muted)]">
                    {item.plan.reasoning}
                  </p>
                  {item.sources && item.sources.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-[length:var(--text-xs)]">
                      <span className="text-[var(--muted)]">{t("sourcesUsed")}</span>
                      {item.sources.map((source, index) => (
                        <a
                          key={`${item.id}-source-${source.type}-${source.id}`}
                          href={sourceHref(source)}
                          className="rounded-[var(--radius-sm)] border border-[var(--border)] px-2 py-0.5 text-[var(--accent)] hover:underline"
                          title={source.truncated ? t("sourceTruncated") : undefined}
                        >
                          [S{index + 1}] {source.title}
                          {source.truncated && (
                            <span className="ml-1 text-[var(--muted)]">
                              ({t("sourceTruncated")})
                            </span>
                          )}
                        </a>
                      ))}
                    </div>
                  )}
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
                    <span>
                      {t("tokens", { input: item.inputTokens, output: item.outputTokens })}
                    </span>
                    <span>{new Date(item.createdAt).toLocaleString()}</span>
                    <a
                      href={`/w/${wid}/assistant/executions/${item.id}`}
                      className="text-[var(--accent)] hover:underline"
                    >
                      {t("openRunbook")}
                    </a>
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
                  {rollbackError?.id === item.id && (
                    <p
                      role="alert"
                      className="mt-2 text-[length:var(--text-sm)] text-[var(--danger-fg)]"
                    >
                      {rollbackError.message}
                    </p>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
      )}
      {section !== "compose" && (
        <p className="flex items-center gap-2 text-[length:var(--text-xs)] text-[var(--muted)]">
          <FileText size={13} /> {t("evidenceNote")}
        </p>
      )}
    </div>
  );
}
