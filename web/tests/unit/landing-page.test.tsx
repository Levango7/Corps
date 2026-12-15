// @vitest-environment node
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({ demoEnabled: vi.fn() }));

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => `t:${key}`,
}));
vi.mock("@/lib/auth-demo", () => ({ isDemoLoginEnabled: mocks.demoEnabled }));
vi.mock("@/lib/i18n-navigation", () => ({
  Link: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@/components/Logo", () => ({ Logo: () => <span>logo</span> }));
vi.mock("@/components/LanguageSwitcher", () => ({ LanguageSwitcher: () => <span>lang</span> }));

import { LandingPage } from "@/components/marketing/LandingPage";

beforeEach(() => {
  vi.resetAllMocks();
});

describe("公开前门 LandingPage", () => {
  it("演示开启时渲染一键演示表单，并把 locale 作为隐藏字段", async () => {
    mocks.demoEnabled.mockReturnValue(true);
    const html = renderToStaticMarkup(await LandingPage({ locale: "en" }));

    expect(html).toContain('action="/api/v1/auth/demo"');
    expect(html).toContain('name="locale" value="en"');
    expect(html).toContain("t:ctaDemo");
    expect(html).toContain("t:demoHint");
    expect(html).toContain('href="/auth/login"');
  });

  it("演示关闭时不出示演示表单与提示，只保留登录入口", async () => {
    mocks.demoEnabled.mockReturnValue(false);
    const html = renderToStaticMarkup(await LandingPage({ locale: "zh" }));

    expect(html).not.toContain("/api/v1/auth/demo");
    expect(html).not.toContain("t:demoHint");
    expect(html).toContain("t:ctaLogin");
  });

  it("渲染价值说明、三步链路与结果示意卡", async () => {
    mocks.demoEnabled.mockReturnValue(false);
    const html = renderToStaticMarkup(await LandingPage({ locale: "zh" }));

    expect(html).toContain("t:title");
    expect(html).toContain("t:step1Title");
    expect(html).toContain("t:feature3Title");
    expect(html).toContain("t:mockDocTitle");
    expect(html).toContain("t:mockSource1");
    expect(html).toContain("t:footer");
  });
});
