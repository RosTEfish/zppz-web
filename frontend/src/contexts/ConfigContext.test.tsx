import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockApi } from "../testServer";
import { BootstrapProvider } from "./BootstrapContext";
import { ConfigProvider, useConfig } from "./ConfigContext";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function Harness() {
  const { event, error, retry, loading } = useConfig();
  return (
    <div>
      <span data-testid="status">{loading ? "loading" : error ? `error:${error}` : event?.name ?? "empty"}</span>
      <button type="button" onClick={() => void retry()}>retry-config</button>
    </div>
  );
}

describe("ConfigContext bootstrap errors", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("exposes bootstrap errors and retries", async () => {
    let calls = 0;
    mockApi((path) => {
      if (path.endsWith("/bootstrap")) {
        calls += 1;
        if (calls === 1) return json({ detail: "服务暂时不可用" }, 503);
        return json({
          event: { id: 1, name: "恢复的赛事", slug: "recovered", is_current: true, settings: {} },
          user: null,
          phases: null,
          guess_availability: { available: false },
          backgrounds: [],
        });
      }
      return json({ detail: "not found" }, 404);
    });
    render(
      <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false, revalidateOnFocus: false }}>
        <BootstrapProvider>
          <ConfigProvider>
            <Harness />
          </ConfigProvider>
        </BootstrapProvider>
      </SWRConfig>,
    );
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("error:服务暂时不可用"));
    fireEvent.click(screen.getByRole("button", { name: "retry-config" }));
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("恢复的赛事"));
    expect(calls).toBe(2);
  });
});
