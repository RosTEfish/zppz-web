import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Runs the real deployment script against a throwaway directory, with stand-ins for sudo and systemd. */
const REPO = join(import.meta.dir, "..", "..");
const STUBS = join(import.meta.dir, "deploy-stubs");
const root = realpathSync(mkdtempSync(join(tmpdir(), "zppz-deploy-")));
const hosts: Host[] = [];

const OLD_WEB_UNIT = (app: string, port: number) => `[Service]
WorkingDirectory=${app}
EnvironmentFile=-${app}/.env
ExecStart=/usr/bin/env python3 ${app}/old_server.py ${port}
`;
const OLD_WORKER_UNIT = (app: string) => `[Service]
WorkingDirectory=${app}
ExecStart=/usr/bin/env sleep 601
`;
const OLD_SERVER = `import http.server, sys
class Health(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"old release")
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), Health).serve_forever()
`;

class Host {
  readonly app: string;
  readonly units: string;
  readonly port: number;
  private readonly env: Record<string, string>;

  constructor(name: string) {
    this.app = join(root, name, "app");
    this.units = join(root, name, "units");
    mkdirSync(join(this.app, ".deploy", "incoming"), { recursive: true });
    mkdirSync(this.units, { recursive: true });
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    this.port = probe.port!;
    probe.stop(true);
    this.env = {
      PATH: `${STUBS}:/usr/local/bin:/usr/bin:/bin`,
      HOME: homedir(),
      DEPLOY_PATH: this.app,
      APP_PORT: String(this.port),
      SYSTEMD_UNIT_DIR: this.units,
      SERVER_NPM_REGISTRY_URL: "https://registry.npmjs.org",
      BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache"),
    };
    hosts.push(this);
  }

  /** Use the running Bun, so tests do not download it. */
  provideBun(): void {
    const target = join(this.app, ".deploy", "bun-1.5.0");
    mkdirSync(target);
    cpSync(process.execPath, join(target, "bun"));
  }

  /** A running earlier release, with its workers in a separate unit or inside the web unit. */
  async startOldRelease(workerUnit: boolean): Promise<void> {
    writeFileSync(join(this.app, "old_server.py"), OLD_SERVER);
    mkdirSync(join(this.app, "backend"));
    // PORT and BACKEND_RUNTIME in this file must not override the deployment.
    writeFileSync(join(this.app, ".env"), `SECRET_KEY=rehearsal-secret-key\nPORT=1\nBACKEND_RUNTIME=python\nDATABASE_URL=sqlite:///${this.app}/data/app.db\n`);
    writeFileSync(join(this.units, "zppz-web.service"), OLD_WEB_UNIT(this.app, this.port));
    await this.systemctl("enable", "zppz-web");
    await this.systemctl("restart", "zppz-web");
    if (!workerUnit) return;
    writeFileSync(join(this.units, "zppz-web-worker.service"), OLD_WORKER_UNIT(this.app));
    await this.systemctl("enable", "zppz-web-worker");
    await this.systemctl("restart", "zppz-web-worker");
  }

  async deploy(archive: string, env: Record<string, string> = {}): Promise<{ status: number; output: string }> {
    const incoming = join(this.app, ".deploy", "incoming");
    linkSync(archive, join(incoming, "release.tar.gz"));
    const storage = join(incoming, "release.storage.env");
    writeFileSync(storage, "OBJECT_STORAGE_BACKEND=local\nWEBHOOK_SIGNING_MASTER_KEY=rehearsal-signing-key\nADMIN_SEED_PASSWORD=rehearsal-password\n");
    // The workflow pipes the script over SSH in the same way.
    const run = Bun.spawn(["bash", "-s"], {
      cwd: root,
      env: { ...this.env, RELEASE_NAME: "release", STORAGE_CONFIG_PATH: storage, ...env },
      stdin: Bun.file(join(REPO, "scripts", "deploy_remote.sh")),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    rmSync(join(incoming, "release.tar.gz"), { force: true });
    return { status, output: out + err };
  }

  /** The privileged commands since the last call, with unit files named by unit. */
  takeCommands(): string[] {
    const log = join(this.units, "sudo.log");
    const lines = readFileSync(log, "utf8").trim().split("\n");
    rmSync(log);
    return lines.map((line) => line.replace(`${this.units}/`, "").replace(/^systemctl /, ""));
  }

  async systemctl(...args: string[]): Promise<boolean> {
    return (await Bun.spawn(["systemctl", ...args], { env: this.env, stdout: "ignore", stderr: "inherit" }).exited) === 0;
  }

  async health(): Promise<string> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const response = await fetch(`http://127.0.0.1:${this.port}/health`).catch(() => null);
      if (response) return response.text();
      await Bun.sleep(100);
    }
    return "unreachable";
  }

  unit(name: string): string {
    return readFileSync(join(this.units, `${name}.service`), "utf8");
  }

  processes(pattern: string): number {
    const found = Bun.spawnSync(["pgrep", "-fc", "--", `${this.app}/.*${pattern}`]);
    return Number(found.stdout.toString());
  }
}

let release = "";
let brokenRelease = "";

beforeAll(async () => {
  const stage = join(root, "stage");
  mkdirSync(stage);
  for (const path of ["backend-ts", "banlist", "scripts", "shared"]) {
    cpSync(join(REPO, path), join(stage, path), {
      recursive: true,
      filter: (source) => !/\/(node_modules|__pycache__|\.venv|tests)$|\.db$/.test(source),
    });
  }
  const pack = async (name: string) => {
    const target = join(root, name);
    expect(await Bun.spawn(["tar", "-czf", target, "-C", stage, "."]).exited).toBe(0);
    return target;
  };
  release = await pack("release.tar.gz");
  writeFileSync(join(stage, "backend-ts", "src", "server.ts"), 'console.error("this release cannot start");\nprocess.exit(1);\n');
  brokenRelease = await pack("broken.tar.gz");
  chmodSync(root, 0o755);
}, 60_000);

// The script counts the workers of the whole account, so none may outlive its test.
afterEach(async () => {
  for (const host of hosts.splice(0)) for (const name of ["zppz-web", "zppz-web-worker"]) await host.systemctl("stop", name);
}, 60_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("deployment", () => {
  test("a failed Bun release restores the previous web and worker units, a good one replaces them", async () => {
    const host = new Host("separate");
    host.provideBun();
    await host.startOldRelease(true);
    expect(await host.health()).toBe("old release");

    const failed = await host.deploy(brokenRelease, { BACKEND_RUNTIME: "bun" });
    expect(failed.status).not.toBe(0);
    expect(failed.output).toContain("this release cannot start");
    expect(host.unit("zppz-web")).toBe(OLD_WEB_UNIT(host.app, host.port));
    expect(host.unit("zppz-web-worker")).toBe(OLD_WORKER_UNIT(host.app));
    expect(await host.health()).toBe("old release");
    expect(await host.systemctl("is-active", "zppz-web-worker")).toBe(true);
    expect(host.processes("bun src/")).toBe(0);
    expect(existsSync(join(host.app, "backend-ts"))).toBe(false);
    expect(readFileSync(join(host.app, ".env"), "utf8")).toContain("PORT=1\nBACKEND_RUNTIME=python\n");

    const good = await host.deploy(release, { BACKEND_RUNTIME: "bun" });
    expect(good.output).toContain("health check passed");
    expect(good.status).toBe(0);
    expect(JSON.parse(await host.health())).toEqual({ status: "ok" });
    expect(host.unit("zppz-web")).toContain("Environment=BACKEND_RUNTIME=bun\n");
    expect(host.unit("zppz-web-worker")).toContain("src/workers/supervisor.ts\n");
    expect(host.processes("bun src/workers/submissionWorker")).toBe(1);
    expect(host.processes("bun src/workers/webhookWorker")).toBe(1);
    expect(readFileSync(join(host.app, ".env"), "utf8")).not.toContain("BACKEND_RUNTIME");
    expect(existsSync(join(host.app, "backend-ts", "node_modules", "elysia"))).toBe(true);
    expect(existsSync(join(host.app, "backend-ts", "node_modules", "bun-types"))).toBe(false);

    await host.systemctl("stop", "zppz-web-worker");
    expect(host.processes("bun src/workers/")).toBe(0);
  }, 120_000);

  test("without a worker unit, a failed release leaves none running and a good one runs the workers in the web unit", async () => {
    const host = new Host("combined");
    host.provideBun();
    await host.startOldRelease(false);

    const failed = await host.deploy(brokenRelease, { BACKEND_RUNTIME: "bun" });
    expect(failed.status).not.toBe(0);
    expect(await host.health()).toBe("old release");
    expect(await host.systemctl("is-active", "zppz-web-worker")).toBe(false);
    expect(await host.systemctl("is-enabled", "zppz-web-worker")).toBe(false);

    const good = await host.deploy(release, { BACKEND_RUNTIME: "bun", DENY_UNIT: "zppz-web-worker.service" });
    expect(good.output).toContain("running the submission Worker inside the Web service cgroup");
    expect(good.status).toBe(0);
    expect(JSON.parse(await host.health())).toEqual({ status: "ok" });
    expect(host.unit("zppz-web")).toContain("scripts/run_web_with_worker.sh\n");
    expect(host.processes("bun src/workers/submissionWorker")).toBe(1);
    expect(host.processes("bun src/workers/webhookWorker")).toBe(1);
  }, 120_000);

  test("the default runtime is Bun, and Python is rejected", async () => {
    const host = new Host("default-bun");
    host.provideBun();
    await host.startOldRelease(true);
    const run = await host.deploy(release);
    expect(run.output).toContain("health check passed");
    expect(run.status).toBe(0);
    expect(JSON.parse(await host.health())).toEqual({ status: "ok" });
    expect(host.unit("zppz-web")).toContain("src/server.ts\n");
    expect(host.unit("zppz-web-worker")).toContain("src/workers/supervisor.ts\n");

    const invalid = await host.deploy(release, { BACKEND_RUNTIME: "python" });
    expect(invalid.status).not.toBe(0);
    expect(invalid.output).toContain("BACKEND_RUNTIME must be bun.");
    expect(JSON.parse(await host.health())).toEqual({ status: "ok" });
  }, 120_000);
});
