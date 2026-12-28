"use client";

/**
 * 看板页内部子组件 —— 从 board/page.tsx 拆分。
 *
 * BoardColumn / BoardCard / ListTable / ListCard / BoardSkeleton / EmptyState
 * 原本内联在 751 行的 BoardPage 中，拆分后主组件仅保留状态 + 编排，
 * 各子组件职责单一，便于测试与复用。
 */

import { memo, useState, type DragEvent } from "react";
import { useRouter } from "next/navigation";
import type { TaskQuickAction } from "@/lib/task-quick-actions";
import {
  Plus,
  Kanban,
  GripVertical,
  ChevronUp,
  ChevronDown,
  AlertTriangle,
  Check,
  Copy,
  Trash2,
  Share2,
} from "lucide-react";
import { Skeleton, BoardColumnSkeleton } from "@/components/Skeleton";
import { DueTag } from "@/components/DueTag";
import { TaskLabels } from "@/components/TaskLabels";
import { QuickActionMenu, type QuickAction } from "@/components/QuickActionMenu";
import { useLongPress } from "@/lib/use-long-press";
import type { Task } from "@/lib/types";
import {
  COLUMNS,
  PRIORITY_BAR_COLORS,
  PRIORITY_LABEL_KEYS,
  STATUS_LABEL_KEYS,
  STATUS_BADGE_STYLES,
  PRIORITY_BADGE_STYLES,
} from "@/lib/task-meta";
import { formatTaskId } from "@/lib/format";
import { useTranslations } from "next-intl";
import { motion, useReducedMotion, LayoutGroup, AnimatePresence } from "framer-motion";
import { MOTION } from "@/lib/motion-tokens";

/** 拖拽起始位置：用于区分"拖拽"与"点击"，避免拖拽结束误触发跳转 */
export type DragStart = { x: number; y: number } | null;

/** 长按快捷菜单的动作种类：复用 lib 里的单一编辑源，避免前后端动作枚举漂移；
 *  未提供 onQuickAction 时不渲染快捷菜单——与 WidgetCard 的「按可用性动态构建」一致。 */
export type BoardQuickAction = TaskQuickAction;

interface BoardColumnProps {
  column: (typeof COLUMNS)[number];
  columnTasks: Task[];
  wid: string;
  draggingId: string | null;
  setDraggingId: (id: string | null) => void;
  dragStartRef: React.RefObject<DragStart>;
  selectedIds: Set<string>;
  selectionMode: boolean;
  onToggleSelect: (id: string) => void;
  onDropOnTask: (sourceId: string, targetId: string) => Promise<void>;
  onDropOnColumn: (sourceId: string, status: Task["status"]) => Promise<void>;
  onMoveByStep: (taskId: string, delta: -1 | 1) => Promise<void>;
  onQuickAction?: (action: BoardQuickAction, task: Task) => void;
  loading?: boolean;
}

/** 单个看板列：列头 + 任务卡片列表。 */
export function BoardColumn({
  column,
  columnTasks,
  wid,
  draggingId,
  setDraggingId,
  dragStartRef,
  selectedIds,
  selectionMode,
  onToggleSelect,
  onDropOnTask,
  onDropOnColumn,
  onMoveByStep,
  onQuickAction,
  loading,
}: BoardColumnProps) {
  const [dragOver, setDragOver] = useState(false);
  const tStatus = useTranslations("status");

  // 加载态：用 BoardColumnSkeleton 替代整列内容，避免列容器样式跳动
  if (loading) {
    return <BoardColumnSkeleton />;
  }

  return (
    <div
      // data-column：E2E 拖拽 drop 目标定位（移动端列选择器按钮与桌面列头同名，
      // 纯文本匹配在 BoardView 双渲染下有歧义）
      // L11 修复：添加 role="group" + aria-label，明确列容器的语义角色
      data-column={column.id}
      role="group"
      aria-label={tStatus(column.titleKey)}
      className={`bg-[var(--surface-2)] rounded-[var(--radius-lg)] p-[var(--space-4)] min-h-[var(--board-col-min-h)] min-w-[var(--board-col-min-w)] flex-shrink-0 snap-start lg:snap-none lg:min-w-0 transition-shadow duration-[var(--motion-fast)] ${dragOver ? "shadow-[var(--elev-md)] ring-2 ring-[var(--accent-ring)]" : ""}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        const taskId = e.dataTransfer.getData("text/plain");
        if (taskId) onDropOnColumn(taskId, column.id);
      }}
    >
      <div className="flex items-center gap-[var(--space-2)] mb-[var(--space-4)] pb-[var(--space-2)] border-b border-[var(--border)]">
        <div className="w-2 h-2 rounded-full" style={{ background: column.color }} />
        <span className="font-[weight:var(--weight-medium)] text-[var(--fg)]">
          {tStatus(column.titleKey)}
        </span>
        <span className="ml-auto text-[length:var(--text-xs)] text-[var(--muted)] bg-[var(--surface)] px-2 py-0.5 rounded-full">
          {columnTasks.length}
        </span>
      </div>

      <LayoutGroup id={`column-${column.id}`}>
        <div className="space-y-[var(--space-2)]">
          <AnimatePresence mode="popLayout" initial={false}>
            {columnTasks.map((task) => (
              <BoardCard
                key={task.id}
                task={task}
                wid={wid}
                draggingId={draggingId}
                setDraggingId={setDraggingId}
                dragStartRef={dragStartRef}
                selected={selectedIds.has(task.id)}
                selectionMode={selectionMode}
                onToggleSelect={onToggleSelect}
                onDropOnTask={onDropOnTask}
                onMoveByStep={onMoveByStep}
                onQuickAction={onQuickAction}
              />
            ))}
          </AnimatePresence>
        </div>
      </LayoutGroup>
    </div>
  );
}

interface BoardCardProps {
  task: Task;
  wid: string;
  draggingId: string | null;
  setDraggingId: (id: string | null) => void;
  dragStartRef: React.RefObject<DragStart>;
  selected: boolean;
  selectionMode: boolean;
  onToggleSelect: (id: string) => void;

  onDropOnTask: (sourceId: string, targetId: string) => Promise<void>;
  onMoveByStep: (taskId: string, delta: -1 | 1) => Promise<void>;
  /** 长按快捷菜单回调；缺省（如数据库看板复用本组件时）不渲染快捷菜单 */
  onQuickAction?: (action: BoardQuickAction, task: Task) => void;
}

/** 单个看板卡片：可拖拽 + 可选中 + 可点击跳转。
 *  React.memo 包装：当父组件因无关状态（selectionMode / showNew / view 等）
 *  重渲染时，props 未变的卡片跳过重渲染。配合 board/page.tsx 中
 *  useCallback 稳定的回调引用，仅在 task / draggingId / selected 等真正变化时重渲染。 */
function BoardCardImpl({
  task,
  wid,
  draggingId,
  setDraggingId,
  dragStartRef,
  selected,
  selectionMode,
  onToggleSelect,
  onDropOnTask,
  onMoveByStep,
  onQuickAction,
}: BoardCardProps) {
  const [dragOverCard, setDragOverCard] = useState(false);
  const router = useRouter();
  const t = useTranslations("task");
  // hover 抬升微交互：尊重 prefers-reduced-motion，降级时无 hover 位移动画
  const reduceMotion = useReducedMotion();

  // ── 长按快捷菜单（QuickActionMenu）──
  const [longPressOpen, setLongPressOpen] = useState(false);
  const [longPressX, setLongPressX] = useState(0);
  const [longPressY, setLongPressY] = useState(0);

  const longPressHandlers = useLongPress((pos) => {
    // 选择模式下不触发长按菜单
    if (selectionMode) return;
    setLongPressX(pos.x);
    setLongPressY(pos.y);
    setLongPressOpen(true);
  });

  // 长按快捷菜单：本组件只呈现与派发，副作用全部由看板页实现
  // （与 WidgetCard「按可用性动态构建」一致：无 onQuickAction 则不渲染菜单）。
  // 注：原「归档」项已移除——Task.status 枚举只有 todo/in_progress/review/done，
  // 且无 archived 字段（schema 中 deletedAt 仅存在于注释掉的软删除草案里），
  // 后端无对应能力；宁可少一项，也不留一个点了没反应的按钮。
  const quickActions: QuickAction[] = onQuickAction
    ? [
        {
          icon: Check,
          label: t("complete"),
          onClick: () => onQuickAction("complete", task),
        },
        {
          icon: Copy,
          label: t("copy"),
          onClick: () => onQuickAction("duplicate", task),
        },
        {
          icon: Share2,
          label: t("share"),
          onClick: () => onQuickAction("share", task),
        },
        {
          icon: Trash2,
          label: t("delete"),
          danger: true,
          onClick: () => onQuickAction("delete", task),
        },
      ]
    : [];

  return (
    <>
      <motion.div
        layout="position"
        draggable={!selectionMode}
        role="button"
        tabIndex={0}
        {...longPressHandlers}
        // hover 抬升 2px（y: -2）；拖拽中 / 降级时不抬升，避免与拖拽视觉冲突
        whileHover={reduceMotion || draggingId === task.id ? undefined : { y: -2 }}
        // 进出动画：AnimatePresence 驱动卡片增删时的淡入/淡出 + 微缩放
        initial={{ opacity: 0, scale: 0.92 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.92 }}
        transition={{ duration: MOTION.fast, ease: MOTION.easeStandard }}
        onClick={(e) => {
          if (selectionMode) {
            e.preventDefault();
            onToggleSelect(task.id);
            return;
          }
          // 拖拽与点击冲突：若拖拽距离 > 5px，视为拖拽而非点击，不触发跳转
          const start = dragStartRef.current;
          if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5) {
            return;
          }
          router.push(`/w/${wid}/task/${task.id}`);
        }}
        onKeyDown={(e) => {
          if (selectionMode && (e.key === " " || e.key === "Enter")) {
            e.preventDefault();
            onToggleSelect(task.id);
            return;
          }
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            router.push(`/w/${wid}/task/${task.id}`);
          }
        }}
        className={`bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-md)] p-2.5 cursor-pointer hover:shadow-[var(--elev-hover)] hover:border-[var(--muted)] transition-[box-shadow,border-color,opacity] focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] focus-visible:outline-none ${
          draggingId === task.id ? "opacity-50 rotate-2 scale-95" : ""
        } ${selected ? "ring-2 ring-[var(--accent)]" : ""} ${
          dragOverCard ? "ring-2 ring-[var(--accent-ring)]" : ""
        }`}
        style={{
          borderLeft: `3px solid ${PRIORITY_BAR_COLORS[task.priority]}`,
        }}
        onDragStart={(e) => {
          // motion.div 的 onDragStart 类型被 framer-motion gesture 覆盖为
          // MouseEvent | TouchEvent | PointerEvent，但运行时 HTML5 draggable
          // 仍触发原生 DragEvent，故断言为 React.DragEvent 以访问 dataTransfer / clientX
          const ev = e as unknown as DragEvent<HTMLDivElement>;
          ev.dataTransfer.setData("text/plain", task.id);
          dragStartRef.current = { x: ev.clientX, y: ev.clientY };
          setDraggingId(task.id);
        }}
        onDragEnd={() => {
          setDraggingId(null);
          dragStartRef.current = null;
        }}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOverCard(true);
        }}
        onDragLeave={() => setDragOverCard(false)}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const sourceId = e.dataTransfer.getData("text/plain");
          if (sourceId) onDropOnTask(sourceId, task.id);
          setDragOverCard(false);
        }}
      >
        <div className="flex items-start gap-2">
          {/* 多选模式下显示复选框 */}
          {selectionMode && (
            <input
              type="checkbox"
              checked={selected}
              onChange={() => onToggleSelect(task.id)}
              onClick={(e) => e.stopPropagation()}
              className="mt-0.5 shrink-0 accent-[var(--accent)]"
              aria-label={t("selectTask", { title: task.title })}
            />
          )}
          <GripVertical size={14} className="text-[var(--meta)] mt-0.5 shrink-0 cursor-grab" />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-[var(--space-2)] mb-[var(--space-1)]">
              <span className="text-[length:var(--text-xs)] font-[family-name:var(--font-mono)] text-[var(--muted)]">
                {formatTaskId(task.id)}
              </span>
            </div>
            <p className="text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] text-[var(--fg)] truncate">
              {task.title}
            </p>
            <div className="flex items-center gap-1.5 flex-wrap">
              {task.dueDate && <DueTag dueDate={task.dueDate} />}
              {/* 子任务进度徽标（v0.4.0：有子任务的父任务显示 done/total） */}
              {(task.subtaskTotal ?? 0) > 0 && (
                <span className="inline-flex items-center gap-1 text-[length:var(--text-xs)] text-[var(--meta)] tabular-nums">
                  <span className="inline-block w-8 h-1 rounded-full bg-[var(--surface-3)] overflow-hidden align-middle">
                    <span
                      className="block h-full rounded-full"
                      style={{
                        width: `${Math.round(((task.subtaskDone ?? 0) / (task.subtaskTotal ?? 1)) * 100)}%`,
                        background:
                          (task.subtaskDone ?? 0) === (task.subtaskTotal ?? 0)
                            ? "var(--success)"
                            : "var(--accent)",
                      }}
                    />
                  </span>
                  {task.subtaskDone}/{task.subtaskTotal}
                </span>
              )}
              {/* 阻塞徽标 */}
              {task.blocked && (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[var(--radius-sm)] bg-[var(--danger-soft)] text-[var(--danger-fg)] text-[length:var(--text-xs)]"
                  title={task.blockedReason ?? undefined}
                >
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span className="sr-only">{t("blockedBadge")}</span>
                </span>
              )}
            </div>
            {task.labels && task.labels.length > 0 && <TaskLabels labels={task.labels} />}
            {task.assignee && (
              <div className="flex items-center gap-[var(--space-1)] mt-[var(--space-2)]">
                <div className="w-5 h-5 rounded-full bg-[var(--accent)] text-[var(--accent-fg)] text-[length:var(--text-xs)] flex items-center justify-center shrink-0">
                  {task.assignee.name?.[0]}
                </div>
                <span className="text-[length:var(--text-xs)] text-[var(--muted)] truncate">
                  {task.assignee.name}
                </span>
              </div>
            )}
          </div>
          {/* 移动端上下移动按钮：触摸设备不支持 HTML5 DnD，提供显式按钮 */}
          <div className="md:hidden flex flex-col gap-0.5 shrink-0 -mr-1">
            <button
              onClick={(e) => {
                e.stopPropagation();
                onMoveByStep(task.id, -1);
              }}
              className="p-1 rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)] text-[var(--muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg)]"
              aria-label={t("moveUp")}
            >
              <ChevronUp size={14} />
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onMoveByStep(task.id, 1);
              }}
              className="p-1 rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)] text-[var(--muted)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg)]"
              aria-label={t("moveDown")}
            >
              <ChevronDown size={14} />
            </button>
          </div>
        </div>
      </motion.div>
      {quickActions.length > 0 && (
        <QuickActionMenu
          open={longPressOpen}
          onClose={() => setLongPressOpen(false)}
          actions={quickActions}
          x={longPressX}
          y={longPressY}
        />
      )}
    </>
  );
}

export const BoardCard = memo(BoardCardImpl);

interface ListTableProps {
  tasks: Task[];
  wid: string;
  selectedIds: Set<string>;
  selectionMode: boolean;
  onToggleSelect: (id: string) => void;
}

/** 列表视图表格（≥ md） */
export function ListTable({
  tasks,
  wid,
  selectedIds,
  selectionMode,
  onToggleSelect,
}: ListTableProps) {
  const t = useTranslations("task");
  const tStatus = useTranslations("status");
  const tPriority = useTranslations("priority");
  const router = useRouter();
  return (
    <div className="hidden md:block bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-lg)] overflow-hidden">
      <table className="w-full text-[length:var(--text-sm)]">
        <thead>
          <tr className="border-b border-[var(--border)] text-left text-[var(--muted)]">
            {selectionMode && (
              <th className="font-[weight:var(--weight-medium)] px-[var(--space-4)] h-10 w-10" />
            )}
            <th className="font-[weight:var(--weight-medium)] px-[var(--space-4)] h-10">
              {t("title")}
            </th>
            <th className="font-[weight:var(--weight-medium)] px-[var(--space-4)] h-10">
              {t("assignee")}
            </th>
            <th className="font-[weight:var(--weight-medium)] px-[var(--space-4)] h-10">
              {t("priority")}
            </th>
            <th className="font-[weight:var(--weight-medium)] px-[var(--space-4)] h-10">
              {t("status")}
            </th>
            <th className="font-[weight:var(--weight-medium)] px-[var(--space-4)] h-10">
              {t("dueDate")}
            </th>
            <th className="font-[weight:var(--weight-medium)] px-[var(--space-4)] h-10">
              {t("label")}
            </th>
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => {
            const selected = selectedIds.has(task.id);
            return (
              <tr
                key={task.id}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (selectionMode) {
                    onToggleSelect(task.id);
                    return;
                  }
                  router.push(`/w/${wid}/task/${task.id}`);
                }}
                onKeyDown={(e) => {
                  if (selectionMode && (e.key === " " || e.key === "Enter")) {
                    e.preventDefault();
                    onToggleSelect(task.id);
                    return;
                  }
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    router.push(`/w/${wid}/task/${task.id}`);
                  }
                }}
                className={`border-b border-[var(--border)] last:border-b-0 cursor-pointer hover:bg-[var(--surface-2)] transition-colors duration-[var(--motion-fast)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)] focus-visible:outline-none ${
                  selected ? "bg-[var(--accent-soft)]" : ""
                }`}
              >
                {selectionMode && (
                  <td className="px-[var(--space-4)] h-10 w-10">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={() => onToggleSelect(task.id)}
                      onClick={(e) => e.stopPropagation()}
                      className="accent-[var(--accent)]"
                      aria-label={t("selectTask", { title: task.title })}
                    />
                  </td>
                )}
                <td className="px-[var(--space-4)] h-10 text-[var(--fg)] font-[weight:var(--weight-medium)] truncate max-w-xs">
                  {task.title}
                </td>
                <td className="px-[var(--space-4)] h-10 text-[var(--muted)]">
                  {task.assignee?.name ?? "—"}
                </td>
                <td className="px-[var(--space-4)] h-10">
                  <span
                    className="text-[length:var(--text-xs)] px-1.5 py-0.5 rounded-[var(--radius-sm)]"
                    style={PRIORITY_BADGE_STYLES[task.priority]}
                  >
                    {tPriority(PRIORITY_LABEL_KEYS[task.priority])}
                  </span>
                </td>
                <td className="px-[var(--space-4)] h-10">
                  <span
                    className="text-[length:var(--text-xs)] px-1.5 py-0.5 rounded-[var(--radius-sm)]"
                    style={STATUS_BADGE_STYLES[task.status]}
                  >
                    {tStatus(STATUS_LABEL_KEYS[task.status])}
                  </span>
                </td>
                <td className="px-[var(--space-4)] h-10 text-[var(--muted)]">
                  {task.dueDate ? new Date(task.dueDate).toLocaleDateString() : "—"}
                </td>
                <td className="px-[var(--space-4)] h-10">
                  {task.labels && task.labels.length > 0 ? (
                    <TaskLabels labels={task.labels} max={2} />
                  ) : (
                    <span className="text-[var(--meta)]">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

interface ListCardProps {
  tasks: Task[];
  wid: string;
  selectedIds: Set<string>;
  selectionMode: boolean;
  onToggleSelect: (id: string) => void;
}

/** 列表视图卡片（< md） */
export function ListCards({
  tasks,
  wid,
  selectedIds,
  selectionMode,
  onToggleSelect,
}: ListCardProps) {
  const router = useRouter();
  const t = useTranslations("task");
  const tStatus = useTranslations("status");
  return (
    <div className="md:hidden space-y-[var(--space-2)]">
      {tasks.map((task) => {
        const selected = selectedIds.has(task.id);
        return (
          <div
            key={task.id}
            role="button"
            tabIndex={0}
            onClick={() => {
              if (selectionMode) {
                onToggleSelect(task.id);
                return;
              }
              router.push(`/w/${wid}/task/${task.id}`);
            }}
            onKeyDown={(e) => {
              if (selectionMode && (e.key === " " || e.key === "Enter")) {
                e.preventDefault();
                onToggleSelect(task.id);
                return;
              }
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                router.push(`/w/${wid}/task/${task.id}`);
              }
            }}
            className={`bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-md)] p-3 cursor-pointer hover:shadow-[var(--elev-hover)] hover:border-[var(--muted)] transition-[box-shadow,border-color,opacity,transform] focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] focus-visible:outline-none ${
              selected ? "ring-2 ring-[var(--accent)]" : ""
            }`}
            style={{
              borderLeft: `3px solid ${PRIORITY_BAR_COLORS[task.priority]}`,
            }}
          >
            <div className="flex items-start justify-between gap-2 mb-1.5">
              <div className="flex items-center gap-2 flex-1 min-w-0">
                {selectionMode && (
                  <input
                    type="checkbox"
                    checked={selected}
                    onChange={() => onToggleSelect(task.id)}
                    className="shrink-0 accent-[var(--accent)]"
                    aria-label={t("selectTask", { title: task.title })}
                  />
                )}
                <p className="text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] text-[var(--fg)] truncate flex-1">
                  {task.title}
                </p>
              </div>
              <span
                className="text-[length:var(--text-xs)] px-1.5 py-0.5 rounded-[var(--radius-sm)] shrink-0"
                style={STATUS_BADGE_STYLES[task.status]}
              >
                {tStatus(STATUS_LABEL_KEYS[task.status])}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[length:var(--text-xs)] text-[var(--muted)]">
              <span className="font-[family-name:var(--font-mono)]">{formatTaskId(task.id)}</span>
              {task.dueDate && <DueTag dueDate={task.dueDate} inline />}
              {task.assignee && (
                <div className="ml-auto flex items-center gap-1">
                  <div className="w-5 h-5 rounded-full bg-[var(--accent)] text-[var(--accent-fg)] text-[length:var(--text-xs)] flex items-center justify-center shrink-0">
                    {task.assignee.name?.[0]}
                  </div>
                </div>
              )}
            </div>
            {task.labels && task.labels.length > 0 && <TaskLabels labels={task.labels} />}
          </div>
        );
      })}
    </div>
  );
}

/** 看板骨架：标题行 + 4 列占位，每列 3 张卡片占位。 */
export function BoardSkeleton() {
  return (
    <div aria-busy="true" aria-live="polite">
      <div className="flex items-center justify-between mb-[var(--space-6)] gap-[var(--space-3)]">
        <div>
          <Skeleton className="h-7 w-28 mb-2" />
          <Skeleton className="h-4 w-20" />
        </div>
        <div className="flex items-center gap-[var(--space-3)]">
          <Skeleton className="h-8 w-20 rounded-[var(--radius-md)]" />
          <Skeleton className="h-8 w-24 rounded-[var(--radius-md)]" />
        </div>
      </div>
      <div className="flex overflow-x-auto gap-[var(--space-4)] pb-[var(--space-2)] lg:grid lg:grid-cols-4 lg:overflow-visible lg:pb-0">
        {COLUMNS.map((col) => (
          <div
            key={col.id}
            className="bg-[var(--surface-2)] rounded-[var(--radius-lg)] p-[var(--space-4)] min-h-[var(--board-col-min-h)] min-w-[var(--board-col-min-w)] flex-shrink-0 lg:min-w-0"
          >
            <div className="flex items-center gap-[var(--space-2)] mb-[var(--space-4)] pb-[var(--space-2)] border-b border-[var(--border)]">
              <Skeleton className="w-2 h-2 rounded-full" />
              <Skeleton className="h-4 w-14" />
              <Skeleton className="ml-auto h-5 w-8 rounded-full" />
            </div>
            <div className="space-y-[var(--space-2)]">
              {Array.from({ length: 3 }).map((_, i) => (
                <div
                  key={i}
                  className="bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-md)] p-2.5"
                >
                  <Skeleton className="h-3 w-16 mb-2" />
                  <Skeleton
                    className="h-4 w-full mb-[var(--space-1)]"
                    style={{ maxWidth: `${70 + i * 8}%` }}
                  />
                  <Skeleton className="h-3 w-20 mt-[var(--space-2)]" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 空状态：工作区无任务时引导创建。 */
export function BoardEmptyState({ onCreate }: { onCreate: () => void }) {
  const tEmpty = useTranslations("empty");
  const tStatus = useTranslations("status");
  return (
    <div className="flex flex-col items-center justify-center min-h-[16rem] text-[var(--muted)]">
      <div className="empty-state-dot mb-[var(--space-4)]">
        <Kanban size={24} />
      </div>
      <p className="text-[length:var(--text-lg)] font-[weight:var(--weight-medium)] mb-2 text-[var(--fg-2)]">
        {tEmpty("noTasks")}
      </p>
      <p className="text-[length:var(--text-sm)] mb-[var(--space-4)]">{tEmpty("noTasksHint")}</p>
      <button
        onClick={onCreate}
        className="btn-press flex items-center gap-[var(--space-2)] px-[var(--space-4)] py-2 bg-[var(--accent)] text-[var(--accent-fg)] rounded-[var(--radius-md)] hover:bg-[var(--accent-hover)] transition-colors duration-[var(--motion-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg)]"
      >
        <Plus size={16} />
        {tStatus("newTask")}
      </button>
    </div>
  );
}
