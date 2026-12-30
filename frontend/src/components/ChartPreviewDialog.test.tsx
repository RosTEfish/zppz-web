import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type PreviewManifest } from "../api/v1";
import {
  ChartPreviewStage,
  setMiaViewCreatePreviewLoader,
  type CreateMiaViewPreview,
  type MiaViewPreview,
} from "./ChartPreviewDialog";
import { PREVIEW_VIDEO_MAX_BYTES } from "./previewPlayback";


const READY_MANIFEST: PreviewManifest = {
  status: "ready",
  message: "预览已就绪",
  source_version: "source-v1",
  expires_at: "2026-07-25T12:00:00Z",
  selected_level_slot: 4,
  levels: [{ slot: 4, difficulty_index: 3, level: "13+" }],
  assets: {
    maidata_url: "https://assets.example/maidata.txt?signature=1",
    track_url: "https://assets.example/track.mp3?signature=1",
    background_url: "https://assets.example/bg.jpg?signature=1",
    video_url: null,
  },
  player_url: "https://preview.przppz.club/miaview/test/sdk/index.mjs",
  renderer_url: "https://preview.przppz.club/miaview/test/renderer/index.html",
  player_origin: "https://preview.przppz.club",
};


function matchMedia(matches: boolean) {
  return (query: string) => ({
    matches,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  });
}

function createFakePreview(overrides: Partial<MiaViewPreview> = {}): MiaViewPreview {
  return {
    ready: Promise.resolve(),
    load: vi.fn().mockResolvedValue({ title: "测试歌曲" }),
    play: vi.fn().mockResolvedValue({ playing: true }),
    selectDifficulty: vi.fn().mockResolvedValue({ title: "测试歌曲" }),
    destroy: vi.fn(),
    on: vi.fn().mockReturnValue(() => undefined),
    ...overrides,
  };
}

function mockAssetFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("maidata")) {
      return new Response("&title=测试歌曲\n&inote_4=\n", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }
    if (url.includes("track") || url.includes("bg") || url.includes("video")) {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "application/octet-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  });
}


describe("ChartPreviewStage", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.restoreAllMocks();
    setMiaViewCreatePreviewLoader(null);
    window.matchMedia = matchMedia(false);
    Reflect.deleteProperty(navigator, "deviceMemory");
  });

  it("does not request a manifest before preview activation", () => {
    const manifest = vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    const activate = vi.fn();

    render(
      <ChartPreviewStage
        active={false}
        source="guess"
        sourceId={9}
        title="测试歌曲"
        levelLabel="13+"
        onActivate={activate}
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(manifest).not.toHaveBeenCalled();
    expect(screen.getByText("MiaView 实时渲染")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "开始在线预览" }));
    expect(activate).toHaveBeenCalledTimes(1);
    expect(manifest).not.toHaveBeenCalled();
  });

  it("loads the chart through createPreview after host-prefetching assets", async () => {
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    mockAssetFetch();
    const preview = createFakePreview();
    const createPreview = vi.fn<CreateMiaViewPreview>().mockReturnValue(preview);
    setMiaViewCreatePreviewLoader(async (sdkUrl) => {
      expect(sdkUrl).toBe(READY_MANIFEST.player_url);
      return createPreview;
    });

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() => expect(createPreview).toHaveBeenCalledTimes(1));
    expect(createPreview).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        rendererUrl: READY_MANIFEST.renderer_url,
        diagnostics: false,
        maxFps: "unlimited",
        resolution: { width: 1080, height: 1080 },
      }),
    );
    await waitFor(() => expect(preview.load).toHaveBeenCalledTimes(1));
    const loadArg = vi.mocked(preview.load).mock.calls[0][0];
    expect(loadArg.maidata).toContain("&title=测试歌曲");
    // jsdom/undici can expose different Blob constructors; assert duck-typed bodies.
    expect(loadArg.audio).toEqual(expect.objectContaining({ size: 3, type: "application/octet-stream" }));
    expect(loadArg.cover).toEqual(expect.objectContaining({ size: 3, type: "application/octet-stream" }));
    expect(loadArg.video).toBeUndefined();
    expect(loadArg.difficulty).toBe(4);
    await waitFor(() => expect(preview.play).toHaveBeenCalledTimes(1));
    expect(await screen.findByTitle("测试歌曲 MiaView 在线预览")).toBeInTheDocument();
  });

  it("reloads the chart after an in-flight player bootstrap is cancelled", async () => {
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    mockAssetFetch();

    let releaseReady: (() => void) | undefined;
    const readyGate = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    const first = createFakePreview({
      ready: readyGate,
      load: vi.fn().mockResolvedValue({ title: "first" }),
    });
    const second = createFakePreview({
      load: vi.fn().mockResolvedValue({ title: "second" }),
    });
    const createPreview = vi.fn<CreateMiaViewPreview>()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    setMiaViewCreatePreviewLoader(async () => createPreview);

    const props = {
      source: "guess" as const,
      sourceId: 9,
      title: "测试歌曲",
      onDownload: vi.fn().mockResolvedValue(undefined),
    };
    const view = render(<ChartPreviewStage active {...props} />);
    await waitFor(() => expect(createPreview).toHaveBeenCalledTimes(1));

    // Remount while the first instance is still waiting on ready — previously this
    // cancelled load() and then skipped recreation, leaving an empty player shell.
    view.rerender(<ChartPreviewStage active={false} {...props} />);
    releaseReady?.();
    view.rerender(<ChartPreviewStage active {...props} />);

    await waitFor(() => expect(createPreview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(second.load).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(second.play).toHaveBeenCalledTimes(1));
    expect(first.load).not.toHaveBeenCalled();
    expect(first.destroy).toHaveBeenCalled();
  });

  it("waits for the player host node before creating the first preview", async () => {
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    mockAssetFetch();
    const preview = createFakePreview();
    const createPreview = vi.fn<CreateMiaViewPreview>().mockReturnValue(preview);
    let resolveImport: ((value: CreateMiaViewPreview) => void) | undefined;
    setMiaViewCreatePreviewLoader(
      () => new Promise<CreateMiaViewPreview>((resolve) => {
        resolveImport = resolve;
      }),
    );

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(await screen.findByTitle("测试歌曲 MiaView 在线预览")).toBeInTheDocument();
    expect(createPreview).not.toHaveBeenCalled();
    resolveImport?.(createPreview);
    await waitFor(() => expect(createPreview).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(preview.load).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(preview.play).toHaveBeenCalledTimes(1));
  });

  it("requires mobile confirmation before requesting the manifest", async () => {
    window.matchMedia = matchMedia(true);
    const manifest = vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(await screen.findByText("播放器首次加载约几十 MB")).toBeInTheDocument();
    expect(manifest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "继续加载预览" }));
    await waitFor(() => expect(manifest).toHaveBeenCalledTimes(1));
  });

  it("manual retry destroys the failed player and creates a new instance", async () => {
    const manifest = vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    mockAssetFetch();
    const first = createFakePreview({
      load: vi.fn().mockRejectedValue(new Error("谱面接收器初始化失败")),
    });
    const second = createFakePreview();
    const createPreview = vi.fn<CreateMiaViewPreview>()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    setMiaViewCreatePreviewLoader(async () => createPreview);

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "重新加载预览" })).toBeInTheDocument());
    expect(first.destroy).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "重新加载预览" }));
    await waitFor(() => expect(second.load).toHaveBeenCalledTimes(1));
    expect(manifest).toHaveBeenCalledTimes(2);
  });

  it("destroys the player across ten activate/deactivate cycles", async () => {
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    mockAssetFetch();
    const previews: MiaViewPreview[] = [];
    const createPreview = vi.fn<CreateMiaViewPreview>().mockImplementation(() => {
      const preview = createFakePreview();
      previews.push(preview);
      return preview;
    });
    setMiaViewCreatePreviewLoader(async () => createPreview);

    const props = {
      source: "guess" as const,
      sourceId: 9,
      title: "测试歌曲",
      onDownload: vi.fn().mockResolvedValue(undefined),
    };
    const view = render(<ChartPreviewStage active {...props} />);

    for (let cycle = 0; cycle < 10; cycle += 1) {
      await waitFor(() => expect(previews.length).toBe(cycle + 1));
      await waitFor(() => expect(previews[cycle].load).toHaveBeenCalled());
      view.rerender(<ChartPreviewStage active={false} {...props} />);
      expect(previews[cycle].destroy).toHaveBeenCalled();
      expect(screen.queryByTitle("测试歌曲 MiaView 在线预览")).not.toBeInTheDocument();
      if (cycle < 9) view.rerender(<ChartPreviewStage active {...props} />);
    }

    expect(createPreview).toHaveBeenCalledTimes(10);
    expect(screen.getByRole("button", { name: "开始在线预览" })).toBeInTheDocument();
  });

  it("surfaces asset download failures before creating the player", async () => {
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("gone", { status: 403 }));
    const createPreview = vi.fn<CreateMiaViewPreview>();
    setMiaViewCreatePreviewLoader(async () => createPreview);

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(await screen.findByRole("button", { name: "重新加载预览" })).toBeInTheDocument();
    expect(createPreview).not.toHaveBeenCalled();
    expect(screen.getByText(/谱面下载失败|素材下载失败/)).toBeInTheDocument();
  });

  it("uses 720p and 30 fps after the mobile confirmation", async () => {
    window.matchMedia = matchMedia(true);
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    mockAssetFetch();
    const preview = createFakePreview();
    const createPreview = vi.fn<CreateMiaViewPreview>().mockReturnValue(preview);
    setMiaViewCreatePreviewLoader(async () => createPreview);

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "继续加载预览" }));
    await waitFor(() => expect(createPreview).toHaveBeenCalledTimes(1));
    expect(createPreview).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        resolution: { width: 720, height: 720 },
        maxFps: 30,
      }),
    );
  });

  it("uses 720p and 30 fps on a coarse pointer without the narrow-phone gate", async () => {
    window.matchMedia = (query: string) => ({
      matches: query.includes("pointer") && query.includes("coarse"),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    });
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    mockAssetFetch();
    const preview = createFakePreview();
    const createPreview = vi.fn<CreateMiaViewPreview>().mockReturnValue(preview);
    setMiaViewCreatePreviewLoader(async () => createPreview);

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() => expect(createPreview).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("播放器首次加载约几十 MB")).not.toBeInTheDocument();
    expect(createPreview).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        resolution: { width: 720, height: 720 },
        maxFps: 30,
      }),
    );
  });

  it("uses 720p and 30 fps when the device reports 4 GB of memory", async () => {
    Object.defineProperty(navigator, "deviceMemory", { configurable: true, value: 4 });
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue(READY_MANIFEST);
    mockAssetFetch();
    const preview = createFakePreview();
    const createPreview = vi.fn<CreateMiaViewPreview>().mockReturnValue(preview);
    setMiaViewCreatePreviewLoader(async () => createPreview);

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() => expect(createPreview).toHaveBeenCalledTimes(1));
    expect(createPreview).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        resolution: { width: 720, height: 720 },
        maxFps: 30,
      }),
    );
  });

  it("skips an oversized preview video and still loads the chart", async () => {
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue({
      ...READY_MANIFEST,
      assets: {
        ...READY_MANIFEST.assets!,
        video_url: "https://assets.example/video.mp4?signature=1",
      },
    });
    let videoPulls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("maidata")) {
        return new Response("&title=测试歌曲\n&inote_4=\n", { status: 200, headers: { "Content-Type": "text/plain" } });
      }
      if (url.includes("video")) {
        return new Response(new ReadableStream({
          pull(controller) {
            videoPulls += 1;
            controller.enqueue(new Uint8Array([1]));
          },
        }), {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": String(PREVIEW_VIDEO_MAX_BYTES + 1),
          },
        });
      }
      if (url.includes("track") || url.includes("bg")) {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    const preview = createFakePreview();
    const createPreview = vi.fn<CreateMiaViewPreview>().mockReturnValue(preview);
    setMiaViewCreatePreviewLoader(async () => createPreview);

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() => expect(preview.load).toHaveBeenCalledTimes(1));
    const loadArg = vi.mocked(preview.load).mock.calls[0][0];
    expect(loadArg.video).toBeUndefined();
    expect(loadArg.audio).toEqual(expect.objectContaining({ size: 3 }));
    expect(videoPulls).toBeLessThanOrEqual(2);
    expect(await screen.findByText(/预览视频超过 100 MB/)).toBeInTheDocument();
  });

  it("passes an in-cap preview video through to the player", async () => {
    vi.spyOn(api, "guessPreviewManifest").mockResolvedValue({
      ...READY_MANIFEST,
      assets: {
        ...READY_MANIFEST.assets!,
        video_url: "https://assets.example/video.mp4?signature=1",
      },
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("maidata")) {
        return new Response("&title=测试歌曲\n&inote_4=\n", { status: 200, headers: { "Content-Type": "text/plain" } });
      }
      if (url.includes("video")) {
        return new Response(new Uint8Array([4, 5, 6, 7]), {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Length": "4" },
        });
      }
      if (url.includes("track") || url.includes("bg")) {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    const preview = createFakePreview();
    const createPreview = vi.fn<CreateMiaViewPreview>().mockReturnValue(preview);
    setMiaViewCreatePreviewLoader(async () => createPreview);

    render(
      <ChartPreviewStage
        active
        source="guess"
        sourceId={9}
        title="测试歌曲"
        onDownload={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    await waitFor(() => expect(preview.load).toHaveBeenCalledTimes(1));
    const loadArg = vi.mocked(preview.load).mock.calls[0][0];
    expect(loadArg.video).toEqual(expect.objectContaining({ size: 4, type: "video/mp4" }));
    expect(screen.queryByText(/预览视频超过 100 MB/)).not.toBeInTheDocument();
  });
});
