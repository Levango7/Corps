// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => `dashboard.${key}`,
}));

import DelegationEntry from "@/components/DelegationEntry";

describe("DelegationEntry", () => {
  it("首页第一条内容入口指向委托助手，并提供示例材料入口", () => {
    render(<DelegationEntry wid="wid-1" />);
    expect(
      screen.getByRole("heading", { level: 2, name: "dashboard.delegationTitle" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "dashboard.delegationCta" })).toHaveAttribute(
      "href",
      "/w/wid-1/assistant",
    );
    expect(screen.getByRole("link", { name: "dashboard.delegationExampleCta" })).toHaveAttribute(
      "href",
      "/w/wid-1/assistant?example=1",
    );
  });
});
