const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { WORK_DIR, ROOT } = require("./config");

const DATABASES = ["postgres", "mysql", "redis", "mongo"];
const LOG_KINDS = ["build", "deploy", "http", "network", "dns"];

function cliBin() {
  const base = path.join(ROOT, "node_modules", "@railway", "cli", "bin");
  const candidates =
    process.platform === "win32"
      ? [path.join(base, "railway.exe")]
      : [path.join(base, "railway"), path.join(base, "railway.js")];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "railway";
}

function runCli(args, { token, cwd, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const bin = cliBin();
    const env = {
      ...process.env,
      RAILWAY_API_TOKEN: token,
      CI: "true",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    };
    delete env.RAILWAY_TOKEN;
    const useNode = bin.endsWith(".js");
    const child = useNode
      ? spawn(process.execPath, [bin, ...args], { cwd, env, windowsHide: true })
      : spawn(bin, args, { cwd, env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      reject(new Error("The host took too long to answer. Try again in a minute."));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`Could not start the deploy engine: ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const scrubText = (text) =>
  String(text || "")
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\brailway\.app\b/gi, "host")
    .replace(/\brailway\b/gi, "cloud");

function parseJsonOutput(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  const attempts = [text];
  const firstCurly = text.indexOf("{");
  const firstBracket = text.indexOf("[");
  const start = [firstCurly, firstBracket].filter((n) => n >= 0).sort((a, b) => a - b)[0];
  if (start > 0) attempts.push(text.slice(start));
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* try the next shape */
    }
  }
  const lines = text.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      /* keep scanning */
    }
  }
  return null;
}

async function linkProject({ token, cwd, projectId, environmentId, serviceId }) {
  const args = ["link", "-p", projectId];
  if (environmentId) args.push("-e", environmentId);
  if (serviceId) args.push("-s", serviceId);
  const result = await runCli(args, { token, cwd, timeoutMs: 60000 });
  if (result.code !== 0) {
    throw new Error(scrubText(result.stderr || result.stdout || "Could not open the project.").trim());
  }
}

async function addService(token, opts) {
  const { kind } = opts;
  const dir = fs.mkdtempSync(path.join(WORK_DIR, "add-"));
  try {
    await linkProject({
      token,
      cwd: dir,
      projectId: opts.projectId,
      environmentId: opts.environmentId,
      serviceId: opts.serviceId,
    });

    let args = null;
    if (kind === "database") {
      const database = String(opts.database || "").toLowerCase();
      if (!DATABASES.includes(database)) throw new Error("Pick a database first.");
      args = ["add", "-d", database, "--json"];
    } else if (kind === "image") {
      const image = String(opts.image || "").trim();
      if (!/^[a-z0-9][a-z0-9._/-]*(:[a-zA-Z0-9._-]+)?$/i.test(image) || image.length > 200) {
        throw new Error("Use a Docker image name like nginx:latest.");
      }
      args = ["add", "--image", image, "--json"];
      if (opts.name) args.push("--service", opts.name);
    } else if (kind === "empty") {
      args = ["add", "--service", opts.name || `service-${Date.now().toString(36).slice(-4)}`, "--json"];
    } else if (kind === "repo") {
      const repo = String(opts.repo || "").trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Use a GitHub repo as owner/repo.");
      args = ["add", "--repo", repo, "--json"];
      if (opts.branch) args.push("--branch", String(opts.branch).slice(0, 100));
      if (opts.name) args.push("--service", opts.name);
    } else if (kind === "volume") {
      if (!opts.serviceId) throw new Error("Add a service to this project first, then attach a volume.");
      const mount = String(opts.mountPath || "/data").trim();
      if (!mount.startsWith("/") || mount.length > 120) throw new Error("Mount path must start with / — e.g. /data");
      args = ["volume", "add", "--mount-path", mount, "--json"];
    } else if (kind === "bucket") {
      const name = String(opts.name || "").trim();
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(name)) {
        throw new Error("Bucket name needs 2-41 lowercase letters, numbers or dashes.");
      }
      const region = ["sjc", "iad", "ams", "sin"].includes(opts.region) ? opts.region : "sjc";
      args = ["bucket", "create", name, "--region", region, "--json"];
    } else {
      throw new Error("That resource is not available yet.");
    }

    const result = await runCli(args, { token, cwd: dir, timeoutMs: 180000 });
    if (result.code !== 0) {
      throw new Error(
        scrubText(result.stderr || result.stdout || `The host refused this request (exit ${result.code}).`).trim()
      );
    }
    return parseJsonOutput(result.stdout) || { ok: true };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function parseLogLines(stdout) {
  const rows = [];
  const text = String(stdout || "");
  const pushRow = (row) => {
    if (!row) return;
    if (Array.isArray(row)) {
      row.forEach(pushRow);
      return;
    }
    const message = String(row.message ?? row.msg ?? row.text ?? "").trim();
    if (!message) return;
    let t = row.timestamp ?? row.time ?? row.ts ?? "";
    if (typeof t === "number") t = new Date(t < 1e12 ? t * 1000 : t).toISOString();
    const level = String(row.severity ?? row.level ?? "info").toLowerCase();
    rows.push({ t: String(t || ""), level, message: scrubText(message) });
  };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{" && trimmed[0] !== "[") {
      if (trimmed) pushRow({ message: trimmed });
      continue;
    }
    try {
      pushRow(JSON.parse(trimmed));
    } catch {
      pushRow({ message: trimmed });
    }
  }
  return rows.slice(-500);
}

async function deploymentLogs(token, opts) {
  const kindFlag = { build: "-b", deploy: "-d", http: "--http", network: "--network", dns: "--dns" }[
    LOG_KINDS.includes(opts.kind) ? opts.kind : "deploy"
  ];
  const args = ["logs"];
  if (opts.deploymentId) args.push(String(opts.deploymentId));
  if (opts.projectId) args.push("-p", String(opts.projectId));
  if (opts.serviceId) args.push("-s", String(opts.serviceId));
  if (opts.environmentId) args.push("-e", String(opts.environmentId));
  args.push(kindFlag, "-n", String(Math.min(500, Number(opts.lines) || 300)), "--json");
  const result = await runCli(args, { token, timeoutMs: 60000 });
  if (result.code !== 0 && !result.stdout.trim()) {
    throw new Error(scrubText(result.stderr || result.stdout || "Could not read logs.").trim());
  }
  return parseLogLines(result.stdout);
}

module.exports = { addService, deploymentLogs, DATABASES };
