import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfirmProvider } from "material-ui-confirm";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockApi } from "../../testServer";
import AdminGuess from "./AdminGuess";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const chart = {
  id: 31,
  title: "低难度谱面",
  author: "曲师",
  designer: "谱师",
  level: "13+",
  lane: "normal",
  guess_group_key: "group-31",
  source_submission_type: "normal",
  source_submission_id: 31,
  source_level_slot: "4",
  cover_path: "",
  storage_path: "",
  is_self_selected: false,
  plays: 0,
  created_at: "2026-07-04T00:00:00",
  love_votes: 0,
  funny_votes: 0,
  my_votes: [],
  love_vote_bucket: "below_14",
  love_vote_bucket_auto: "below_14",
  love_vote_bucket_override: null,
};

describe("AdminGuess", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("saves a manual true-love bucket for one chart", async () => {
    const updates: unknown[] = [];
    mockApi((url, init) => {
      const path = new URL(url).pathname;
      if (path.includes("/admin/guess-game/charts/") && init.method === "PUT") {
        const payload = JSON.parse(String(init.body));
        updates.push(payload);
        return json({ ...chart, love_vote_bucket: "at_least_14", love_vote_bucket_override: "at_least_14" });
      }
      if (path.endsWith("/admin/guess-game/charts")) return json([chart]);
      if (path.endsWith("/admin/guess-game/import-issues")) return json([]);
      if (path.endsWith("/admin/guess-game/author-candidates")) return json([]);
      return json({ detail: "not found" }, 404);
    });

    render(
      <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
        <ConfirmProvider><AdminGuess /></ConfirmProvider>
      </SWRConfig>,
    );

    const bucket = await screen.findByRole("combobox", { name: "真爱票分类 低难度谱面 13+" });
    expect(bucket).toHaveTextContent("跟随等级（14 以下）");
    fireEvent.mouseDown(bucket);
    fireEvent.click(await screen.findByRole("option", { name: "14 及以上" }));

    await waitFor(() => expect(updates).toEqual([expect.objectContaining({
      title: "低难度谱面",
      level: "13+",
      love_vote_bucket_override: "at_least_14",
    })]));
    expect(await screen.findByText("已更新《低难度谱面》13+ 的真爱票分类")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "真爱票分类 低难度谱面 13+" })).toHaveTextContent("14 及以上");
  });

  it("shows chart import upload progress while the archive is uploading", async () => {
    let finishUpload: (() => void) | undefined;
    const uploadGate = new Promise<void>((resolve) => { finishUpload = resolve; });
    vi.stubGlobal("XMLHttpRequest", class {
      method = "";
      url = "";
      status = 0;
      responseText = "";
      withCredentials = false;
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      onload: (() => void) | null = null;
      open(method: string, url: string) { this.method = method; this.url = url; }
      setRequestHeader() {}
      abort() { this.onabort?.(); }
      send() {
        this.upload.onprogress?.({ loaded: 1, total: 4, lengthComputable: true } as ProgressEvent);
        void uploadGate.then(() => {
          this.upload.onprogress?.({ loaded: 4, total: 4, lengthComputable: true } as ProgressEvent);
          this.status = 200;
          this.responseText = JSON.stringify({ archive_id: 4, charts: [{ ...chart, id: 44, title: "新导入谱面" }] });
          this.onload?.();
        });
      }
    });
    mockApi((url) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/admin/guess-game/charts")) return json([chart]);
      if (path.endsWith("/admin/guess-game/import-issues")) return json([]);
      if (path.endsWith("/admin/guess-game/author-candidates")) return json([]);
      return json({ detail: "not found" }, 404);
    });

    render(
      <SWRConfig value={{ provider: () => new Map(), shouldRetryOnError: false }}>
        <ConfirmProvider><AdminGuess /></ConfirmProvider>
      </SWRConfig>,
    );

    expect(await screen.findByText("低难度谱面")).toBeInTheDocument();
    const input = document.querySelector('input[type="file"][accept=".zip,.7z,.rar"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["zip-bytes"], "import.zip", { type: "application/zip" })] } });

    expect(await screen.findByText("上传谱面压缩包")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "谱面上传进度" })).toBeInTheDocument();
    expect(await screen.findByText("25%")).toBeInTheDocument();

    finishUpload?.();
    expect(await screen.findByText("谱面导入成功")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "知道了" }));
    expect(await screen.findByText("已新增 1 张谱面")).toBeInTheDocument();
  });
});
