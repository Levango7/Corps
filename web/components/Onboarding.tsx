"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useRouter } from "@/lib/i18n-navigation";
import { track } from "@/lib/analytics";
import { useTranslations } from "next-intl";
import {
  CheckCircle2,
  Sparkles,
  UserPlus,
  X,
  ArrowRight,
  ArrowLeft,
  PartyPopper,
  Loader2,
} from "lucide-react";
import { Ripple } from "@/components/Ripple";
import { useAiConfigured } from "@/lib/ai/use-ai-configured";

interface OnboardingProps {
  wid: string;
  /** 当前工作区的任务数（用于判断是否已完成引导） */
  taskCount: number;
  /** 当前工作区的成员数 */
  memberCount: number;
  /** 完成或跳过时回调 */
  onDismiss: () => void;
}

const STORAGE_KEY = "corps_onboarding_completed";
const TOTAL_STEPS = 4;

/**
 * Onboarding 引导流程（AC-07: 15 分钟内用示例材料完成第一次委托）
 *
 * 四步引导：
 * 1. 欢迎来到 corps
 * 2. 用示例材料委托一次（去助手）
 * 3. 邀请团队成员
 * 4. 完成恭喜
 *
 * 支持：跳过 / 返回上一步 / 步骤间过渡动画 / 进度指示器。
 * 完成后 localStorage 标记不再显示。
 * AI 未配置时（探测 /api/v1/ai/configured）：step2 显示未配置提示、CTA 改为「下一步」，
 * step4 CTA 改为「完成」，不再把用户引向无法执行的助手委托。
 */
export default function Onboarding({
  wid,
  taskCount,
  memberCount: _memberCount,
  onDismiss,
}: OnboardingProps) {
  const t = useTranslations("onboarding");
  const { configured: aiConfigured, loading: aiConfigLoading } = useAiConfigured();
  const [step, setStep] = useState(0);
  const [visible, setVisible] = useState(false);
  // 展开态：仅当用户点击小气泡后才显示完整模态卡片,默认只显示小气泡
  const [expanded, setExpanded] = useState(false);
  const [animDirection, setAnimDirection] = useState<"forward" | "backward">("forward");
  // LI-15：操作进行中（跳转/完成时按钮 loading 反馈，避免重复点击）
  const [acting, setActing] = useState(false);
  const router = useRouter();
  // 焦点陷阱：模态框容器 ref + 触发按钮 ref（关闭时返还焦点）
  const modalRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // 引导漏斗三步（onboarding_start / onboarding_complete / onboarding_skip）此前只在
  // 白名单里挂着、全仓没有 emit 站点 ⇒ AC-07「15 分钟内完成第一次委托」一直不可度量。
  // taskCount 会被父组件多次刷新触发本 effect，用 ref 保证「开始」只记一次。
  const startSentRef = useRef(false);

  useEffect(() => {
    const completed = localStorage.getItem(STORAGE_KEY) === "true";
    if (!completed && taskCount === 0) {
      setVisible(true);
      if (!startSentRef.current) {
        startSentRef.current = true;
        track("onboarding_start", { totalSteps: TOTAL_STEPS });
      }
    }
  }, [taskCount]);

  function complete() {
    localStorage.setItem(STORAGE_KEY, "true");
    track("onboarding_complete", { step });
    setVisible(false);
    setExpanded(false);
    onDismiss();
  }

  function skip() {
    localStorage.setItem(STORAGE_KEY, "true");
    track("onboarding_skip", { step });
    setVisible(false);
    onDismiss();
  }

  function next() {
    setAnimDirection("forward");
    if (step < TOTAL_STEPS - 1) {
      setStep((s) => s + 1);
    } else {
      complete();
    }
  }

  function back() {
    setAnimDirection("backward");
    if (step > 0) {
      setStep((s) => s - 1);
    }
  }

  // 焦点陷阱：expanded 时聚焦模态框，关闭时返还焦点到触发按钮
  useEffect(() => {
    if (!expanded) return;
    // 聚焦模态框内第一个可聚焦元素
    const modal = modalRef.current;
    if (modal) {
      const focusable = modal.querySelector<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      (focusable ?? modal).focus();
    }
  }, [expanded, step]);

  /** Tab 键循环焦点在模态框内（焦点陷阱） */
  function handleTrapKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab") return;
    const modal = modalRef.current;
    if (!modal) return;
    const focusables = Array.from(
      modal.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])',
      ),
    ).filter((el) => el.offsetParent !== null); // 排除不可见元素
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (e.shiftKey) {
      // Shift+Tab：从第一个跳到最后一个
      if (active === first || !modal.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else {
      // Tab：从最后一个跳到第一个
      if (active === last || !modal.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  function BubbleIcon() {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 4.5v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <circle cx="8" cy="11" r="0.9" fill="currentColor" />
      </svg>
    );
  }

  if (!visible) return null;

  // 折叠态:右下角小气泡,不挡视图,用户点开才进入模态引导
  if (!expanded) {
    return (
      <div className="fixed bottom-20 right-4 z-[var(--z-sticky)]">
        <button
          ref={triggerRef}
          onClick={() => setExpanded(true)}
          className="btn-press flex items-center gap-2 h-9 pl-3 pr-4 rounded-full bg-[var(--accent)] text-[var(--accent-fg)] shadow-[var(--elev-md)] hover:bg-[var(--accent-hover)] transition-colors duration-[var(--motion-fast)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
          aria-label={t("openGuide")}
        >
          <BubbleIcon />
          <span className="text-[length:var(--text-sm)] font-[weight:var(--weight-medium)]">
            {t("step1.title")}
          </span>
          <span className="ml-1 text-[length:var(--text-xs)] opacity-80">1/4</span>
        </button>
      </div>
    );
  }

  // 第 2 步是 AI 委托体验，不再因为工作区已有任务而跳过（已有任务不代表用过主线）。
  const effectiveStep = step;
  // AI 未配置（探测完成且 configured=false）：不把用户引向不可执行的助手委托。
  // 探测中按「已配置」处理，避免首屏闪烁（与 useAiConfigured 的 fail-open 口径一致）。
  const aiUnavailable = !aiConfigLoading && !aiConfigured;

  interface StepConfig {
    title: string;
    subtitle: string;
    icon: typeof CheckCircle2;
    content: ReactNode;
    action: { label: string; href: string | null };
    /** 是否允许返回上一步 */
    canBack: boolean;
  }

  const steps: StepConfig[] = [
    {
      title: t("step1.title"),
      subtitle: t("step1.subtitle"),
      icon: CheckCircle2,
      content: (
        <div className="space-y-3">
          <p className="text-[length:var(--text-base)] text-[var(--fg-2)]">{t("step1.desc1")}</p>
          <p className="text-[length:var(--text-base)] text-[var(--fg-2)]">
            <strong className="text-[var(--fg)] font-[weight:var(--weight-medium)]">
              {t("step1.desc2Highlight")}
            </strong>
            {t("step1.desc2")}
          </p>
          <div className="mt-4 p-3 bg-[var(--surface-2)] rounded-[var(--radius-md)] text-[length:var(--text-sm)] text-[var(--muted)]">
            {t("step1.tip")}
          </div>
        </div>
      ),
      action: { label: t("step1.cta"), href: null },
      canBack: false,
    },
    {
      title: t("step2.title"),
      subtitle: t("step2.subtitle"),
      icon: Sparkles,
      content: (
        <div className="space-y-3">
          <p className="text-[length:var(--text-base)] text-[var(--fg-2)]">{t("step2.desc1")}</p>
          <p className="text-[length:var(--text-base)] text-[var(--fg-2)]">{t("step2.desc2")}</p>
          {aiUnavailable && (
            <div
              role="status"
              className="mt-4 p-3 bg-[var(--surface-2)] rounded-[var(--radius-md)] text-[length:var(--text-sm)] text-[var(--muted)]"
            >
              {t("step2.aiUnavailable")}
            </div>
          )}
        </div>
      ),
      action: aiUnavailable
        ? { label: t("next"), href: null }
        : { label: t("step2.cta"), href: `/w/${wid}/assistant?example=1` },
      canBack: true,
    },
    {
      title: t("step3.title"),
      subtitle: t("step3.subtitle"),
      icon: UserPlus,
      content: (
        <div className="space-y-3">
          <p className="text-[length:var(--text-base)] text-[var(--fg-2)]">{t("step3.desc1")}</p>
          <p className="text-[length:var(--text-base)] text-[var(--fg-2)]">
            <strong className="text-[var(--fg)] font-[weight:var(--weight-medium)]">
              {t("step3.desc2Highlight")}
            </strong>
            {t("step3.desc2")}
          </p>
        </div>
      ),
      action: { label: t("step3.cta"), href: `/w/${wid}/members` },
      canBack: true,
    },
    {
      title: t("step4.title"),
      subtitle: t("step4.subtitle"),
      icon: PartyPopper,
      content: (
        <div className="space-y-3">
          <p className="text-[length:var(--text-base)] text-[var(--fg-2)]">{t("step4.desc1")}</p>
          <p className="text-[length:var(--text-base)] text-[var(--fg-2)]">{t("step4.desc2")}</p>
        </div>
      ),
      action: aiUnavailable
        ? { label: t("finish"), href: null }
        : { label: t("step4.cta"), href: `/w/${wid}/assistant` },
      canBack: true,
    },
  ];

  const current = steps[effectiveStep];
  const Icon = current.icon;

  function handleAction() {
    if (acting) return;
    setActing(true);
    // 跳转是异步的，next() 同步；用 rAF 让 loading 态有机会渲染再切步
    if (current.action.href) {
      router.push(current.action.href);
    }
    requestAnimationFrame(() => {
      next();
      setActing(false);
    });
  }

  // 过渡动画：根据方向选择 key 与动画类
  const animKey = `step-${effectiveStep}`;
  const animClass =
    animDirection === "forward"
      ? "animate-[onboarding-slide-in_0.3s_ease-out]"
      : "animate-[onboarding-slide-in-back_0.3s_ease-out]";

  return (
    <div className="fixed inset-0 z-[var(--z-modal)] flex items-center justify-center px-4 bg-[var(--overlay)]">
      <div
        ref={modalRef}
        onKeyDown={handleTrapKeyDown}
        tabIndex={-1}
        className="w-full max-w-[480px] bg-[var(--surface)] border border-[var(--border)] rounded-[var(--radius-xl)] shadow-[var(--elev-lg)] overflow-hidden focus:outline-none"
      >
        {/* 头部 */}
        <div className="flex items-center justify-between px-5 h-14 border-b border-[var(--border-soft)]">
          <div className="flex items-center gap-2">
            <Icon size={20} className="text-[var(--accent)]" />
            <span className="text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] text-[var(--muted)]">
              {t("badge", { current: effectiveStep + 1, total: TOTAL_STEPS })}
            </span>
          </div>
          <button
            onClick={() => {
              setExpanded(false);
              triggerRef.current?.focus();
            }}
            className="p-1.5 rounded-[var(--radius-md)] text-[var(--meta)] hover:bg-[var(--surface-2)] hover:text-[var(--fg)] transition-colors duration-[var(--motion-fast)]"
            aria-label={t("skipAria")}
          >
            <X size={16} />
          </button>
        </div>

        {/* 内容（带过渡动画） */}
        <div key={animKey} className={`px-6 py-6 ${animClass}`}>
          <h2 className="text-[length:var(--text-xl)] font-[weight:var(--weight-semibold)] text-[var(--fg)] tracking-[var(--tracking-tight)]">
            {current.title}
          </h2>
          <p className="mt-1 text-[length:var(--text-sm)] text-[var(--muted)]">
            {current.subtitle}
          </p>
          <div className="mt-5">{current.content}</div>
        </div>

        {/* 进度指示器 */}
        <div className="flex items-center justify-center gap-1.5 px-6 pb-4">
          {Array.from({ length: TOTAL_STEPS }).map((_, i) => (
            <div
              key={i}
              className={`h-1.5 rounded-full transition-all duration-[var(--motion-base)] ${
                i === effectiveStep
                  ? "w-6 bg-[var(--accent)]"
                  : i < effectiveStep
                    ? "w-1.5 bg-[var(--accent)]"
                    : "w-1.5 bg-[var(--border)]"
              }`}
            />
          ))}
        </div>

        {/* 底部操作 */}
        <div className="flex items-center justify-between px-6 py-4 border-t border-[var(--border-soft)] bg-[var(--surface-2)]">
          <div className="flex items-center gap-3">
            {current.canBack && effectiveStep > 0 && (
              <button
                onClick={back}
                className="flex items-center gap-1.5 text-[length:var(--text-sm)] text-[var(--muted)] hover:text-[var(--fg)] transition-colors duration-[var(--motion-fast)]"
              >
                <ArrowLeft size={15} />
                {t("back")}
              </button>
            )}
            {(!current.canBack || effectiveStep === 0) && (
              <button
                onClick={skip}
                className="text-[length:var(--text-sm)] text-[var(--muted)] hover:text-[var(--fg)] transition-colors duration-[var(--motion-fast)]"
              >
                {t("skip")}
              </button>
            )}
          </div>
          <button
            onClick={handleAction}
            disabled={acting}
            className="btn-press flex items-center gap-2 h-9 px-4 bg-[var(--accent)] text-[var(--accent-fg)] rounded-[var(--radius-md)] text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] hover:bg-[var(--accent-hover)] active:bg-[var(--accent-active)] disabled:opacity-50 transition-colors duration-[var(--motion-base)]"
          >
            {acting ? (
              <Loader2 size={15} className="animate-spin" />
            ) : (
              <>
                <Ripple>{current.action.label}</Ripple>
                <ArrowRight size={15} />
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
