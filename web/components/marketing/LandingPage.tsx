import { getTranslations } from "next-intl/server";
import {
  ArrowRight,
  CheckCircle2,
  FileText,
  ListChecks,
  Bell,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { Link } from "@/lib/i18n-navigation";
import { Logo } from "@/components/Logo";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { isDemoLoginEnabled } from "@/lib/auth-demo";

/**
 * 公开前门（`/`）——产品价值说明 + 一键演示入口。
 *
 * 纯服务端组件，零客户端 JS（语言切换器除外）；演示登录走原生表单 POST，
 * 由 /api/v1/auth/demo 在服务端读取凭据并 303 到演示工作区，凭据不入前端。
 * 未开启演示时只显示登录入口（由 isDemoLoginEnabled 决定）。
 */
export async function LandingPage({ locale }: { locale: string }) {
  const t = await getTranslations("landing");
  const demoEnabled = isDemoLoginEnabled();

  const primaryButton =
    "inline-flex h-11 items-center justify-center gap-2 rounded-[var(--radius-lg)] bg-[var(--accent)] px-[var(--space-5)] text-[length:var(--text-base)] font-[weight:var(--weight-semibold)] text-[var(--accent-fg)] shadow-[var(--shadow-md)] transition-colors duration-[var(--motion-fast)] hover:bg-[var(--accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]";
  const secondaryButton =
    "inline-flex h-11 items-center justify-center gap-2 rounded-[var(--radius-lg)] border border-[var(--border)] bg-[var(--surface)] px-[var(--space-5)] text-[length:var(--text-base)] font-[weight:var(--weight-semibold)] text-[var(--fg)] transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]";

  const steps = [
    { title: t("step1Title"), body: t("step1Body") },
    { title: t("step2Title"), body: t("step2Body") },
    { title: t("step3Title"), body: t("step3Body") },
  ];
  const features = [
    { icon: Sparkles, title: t("feature1Title"), body: t("feature1Body") },
    { icon: ShieldCheck, title: t("feature2Title"), body: t("feature2Body") },
    { icon: RotateCcw, title: t("feature3Title"), body: t("feature3Body") },
  ];

  return (
    <div className="relative min-h-dvh overflow-hidden bg-[var(--bg)] text-[var(--fg)]">
      {/* 装饰光晕：纯视觉，不参与可访问性树 */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 select-none">
        <div className="absolute -top-40 -right-40 h-[34rem] w-[34rem] rounded-full bg-[var(--accent)] opacity-[0.08] blur-[120px]" />
        <div className="absolute -bottom-48 -left-40 h-[30rem] w-[30rem] rounded-full bg-[var(--shell-blue)] opacity-[0.14] blur-[110px]" />
      </div>

      <header className="relative z-10 mx-auto flex h-16 w-full max-w-[var(--container-max)] items-center justify-between px-[var(--space-5)]">
        <Link href="/" aria-label="corps" className="inline-flex">
          <Logo size={26} />
        </Link>
        <div className="flex items-center gap-[var(--space-1)]">
          <Link
            href="/pricing"
            className="hidden h-9 items-center rounded-[var(--radius-md)] px-[var(--space-3)] text-[length:var(--text-sm)] font-[weight:var(--weight-medium)] text-[var(--muted)] transition-colors hover:bg-[var(--hover-soft)] hover:text-[var(--fg)] sm:inline-flex"
          >
            {t("navPricing")}
          </Link>
          <LanguageSwitcher />
          <Link
            href="/auth/login"
            className="inline-flex h-9 items-center rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-[var(--space-4)] text-[length:var(--text-sm)] font-[weight:var(--weight-semibold)] text-[var(--fg)] transition-colors hover:bg-[var(--surface-2)]"
          >
            {t("navLogin")}
          </Link>
        </div>
      </header>

      <main className="relative z-10">
        <section className="mx-auto grid w-full max-w-[var(--container-max)] gap-[var(--space-10)] px-[var(--space-5)] pb-[var(--space-16)] pt-[var(--space-10)] lg:grid-cols-[1.05fr_0.95fr] lg:items-center lg:pt-[var(--space-16)]">
          <div className="min-w-0">
            <span className="inline-flex items-center gap-2 rounded-[var(--radius-pill)] bg-[var(--accent-soft)] px-[var(--space-3)] py-1 text-[length:var(--text-xs)] font-[weight:var(--weight-semibold)] text-[var(--accent)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" aria-hidden="true" />
              {t("badge")}
            </span>
            <h1 className="mt-5 max-w-[18ch] text-[length:clamp(2.25rem,5vw,3.75rem)] font-[weight:var(--weight-semibold)] leading-[1.08] tracking-tight">
              {t("title")}
            </h1>
            <p className="mt-5 max-w-xl text-[length:var(--text-lg)] leading-relaxed text-[var(--muted)]">
              {t("subtitle")}
            </p>
            <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
              {demoEnabled && (
                <form method="post" action="/api/v1/auth/demo">
                  <input type="hidden" name="locale" value={locale} />
                  <button type="submit" className={primaryButton}>
                    {t("ctaDemo")}
                    <ArrowRight size={16} aria-hidden="true" />
                  </button>
                </form>
              )}
              <Link href="/auth/login" className={demoEnabled ? secondaryButton : primaryButton}>
                {t("ctaLogin")}
                <ArrowRight size={16} aria-hidden="true" />
              </Link>
            </div>
            {demoEnabled && (
              <p className="mt-3 text-[length:var(--text-xs)] text-[var(--meta)]">
                {t("demoHint")}
              </p>
            )}
          </div>

          {/* 右侧：决策执行结果示意卡（静态，不可交互） */}
          <div
            className="relative mx-auto w-full min-w-0 max-w-md lg:max-w-none"
            aria-hidden="true"
          >
            <div className="rounded-[var(--radius-xl)] border border-[var(--border)] bg-[var(--surface)] p-[var(--space-5)] shadow-[var(--shadow-lg)]">
              <div className="flex items-center justify-between">
                <span className="text-[length:var(--text-xs)] font-[weight:var(--weight-semibold)] uppercase tracking-wide text-[var(--meta)]">
                  {t("mockDelegationLabel")}
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-[var(--radius-pill)] bg-[var(--success-soft)] px-2 py-0.5 text-[length:var(--text-xs)] font-[weight:var(--weight-medium)] text-[var(--success)]">
                  <CheckCircle2 size={12} />
                  {t("mockStatus")}
                </span>
              </div>
              <p className="mt-3 rounded-[var(--radius-lg)] bg-[var(--surface-2)] px-[var(--space-4)] py-[var(--space-3)] text-[length:var(--text-sm)] leading-relaxed text-[var(--fg-2)]">
                {t("mockDelegationText")}
              </p>

              <div className="mt-4 rounded-[var(--radius-lg)] border border-[var(--border-soft)] p-[var(--space-4)]">
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-[var(--accent-soft)] text-[var(--accent)]">
                    <FileText size={16} />
                  </span>
                  <div className="min-w-0">
                    <p className="text-[length:var(--text-xs)] text-[var(--meta)]">
                      {t("mockDocLabel")}
                    </p>
                    <p className="mt-0.5 text-[length:var(--text-sm)] font-[weight:var(--weight-semibold)]">
                      {t("mockDocTitle")}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <span className="rounded-[var(--radius-sm)] bg-[var(--surface-2)] px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[length:var(--text-xs)] text-[var(--muted)]">
                        {t("mockSource1")}
                      </span>
                      <span className="rounded-[var(--radius-sm)] bg-[var(--surface-2)] px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[length:var(--text-xs)] text-[var(--muted)]">
                        {t("mockSource2")}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-3 space-y-2">
                <p className="text-[length:var(--text-xs)] text-[var(--meta)]">
                  {t("mockTaskLabel")}
                </p>
                {[t("mockTask1"), t("mockTask2")].map((task) => (
                  <div key={task} className="flex items-center gap-2.5">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--muted)]">
                      <ListChecks size={12} />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[length:var(--text-sm)] text-[var(--fg-2)]">
                      {task}
                    </span>
                    <span className="ml-auto shrink-0 rounded-[var(--radius-sm)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[length:var(--text-xs)] text-[var(--meta)]">
                      todo
                    </span>
                  </div>
                ))}
              </div>

              <div className="mt-4 flex items-center gap-2.5 border-t border-[var(--border-soft)] pt-3">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[var(--accent)]">
                  <Bell size={12} />
                </span>
                <div className="min-w-0">
                  <p className="text-[length:var(--text-xs)] text-[var(--meta)]">
                    {t("mockNotifyLabel")}
                  </p>
                  <p className="truncate text-[length:var(--text-sm)] text-[var(--fg-2)]">
                    {t("mockNotifyText")}
                  </p>
                </div>
              </div>
            </div>
            <div className="absolute -bottom-4 -right-3 -z-10 h-24 w-24 rounded-full bg-[var(--accent)] opacity-[0.12] blur-2xl" />
          </div>
        </section>

        <section className="border-y border-[var(--border-soft)] bg-[var(--surface)]">
          <div className="mx-auto w-full max-w-[var(--container-max)] px-[var(--space-5)] py-[var(--space-12)]">
            <h2 className="text-[length:var(--text-xl)] font-[weight:var(--weight-semibold)]">
              {t("stepsTitle")}
            </h2>
            <ol className="mt-[var(--space-6)] grid gap-[var(--space-5)] md:grid-cols-3">
              {steps.map((step, index) => (
                <li
                  key={step.title}
                  className="rounded-[var(--radius-xl)] border border-[var(--border)] bg-[var(--surface)] p-[var(--space-5)]"
                >
                  <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent-soft)] font-[family-name:var(--font-mono)] text-[length:var(--text-sm)] font-[weight:var(--weight-semibold)] text-[var(--accent)]">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <h3 className="mt-3 text-[length:var(--text-base)] font-[weight:var(--weight-semibold)]">
                    {step.title}
                  </h3>
                  <p className="mt-1.5 text-[length:var(--text-sm)] leading-relaxed text-[var(--muted)]">
                    {step.body}
                  </p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="mx-auto w-full max-w-[var(--container-max)] px-[var(--space-5)] py-[var(--space-12)]">
          <div className="grid gap-[var(--space-5)] md:grid-cols-3">
            {features.map(({ icon: Icon, title, body }) => (
              <div key={title} className="rounded-[var(--radius-xl)] p-[var(--space-5)]">
                <span className="inline-flex h-10 w-10 items-center justify-center rounded-[var(--radius-lg)] bg-[var(--accent-soft)] text-[var(--accent)]">
                  <Icon size={18} />
                </span>
                <h3 className="mt-3 text-[length:var(--text-base)] font-[weight:var(--weight-semibold)]">
                  {title}
                </h3>
                <p className="mt-1.5 text-[length:var(--text-sm)] leading-relaxed text-[var(--muted)]">
                  {body}
                </p>
              </div>
            ))}
          </div>
        </section>
      </main>

      <footer className="relative z-10 border-t border-[var(--border-soft)]">
        <div className="mx-auto flex w-full max-w-[var(--container-max)] items-center justify-between px-[var(--space-5)] py-[var(--space-5)] text-[length:var(--text-xs)] text-[var(--meta)]">
          <span>{t("footer")}</span>
          <Link href="/pricing" className="hover:text-[var(--fg-2)]">
            {t("navPricing")}
          </Link>
        </div>
      </footer>
    </div>
  );
}
