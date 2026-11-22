const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { WORK_DIR, ROOT } = require("./config");
const rw = require("./railway");

const DATABASES = ["postgres", "mysql", "redis", "mongo"];
const LOG_KINDS = ["build", "deploy", "http", "network", "dns"];
const bad = (message) => Object.assign(new Error(message), { status: 400 });

const FUNCTION_MAX_BYTES = 96 * 1024 - 64;
const FUNCTION_STARTER = `export default {
  fetch: () =>
    new Response("Hello from your function", {
      headers: { "content-type": "text/plain" },
    }),
};
`;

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

function functionStartCommand(code) {
  const body = String(code || "").trim() || FUNCTION_STARTER;
  if (Buffer.byteLength(body, "utf8") > FUNCTION_MAX_BYTES) {
    throw bad("Function source is too large — keep it under 96 KB.");
  }
  return { body, command: `./run.sh ${Buffer.from(body, "utf8").toString("base64")}` };
}

function normalizeCron(value) {
  const cron = String(value || "").trim();
  if (!cron) return "";
  if (cron.length > 80 || cron.split(/\s+/).length !== 5 || !/^[\d*/,\-\sA-Za-z?#]+$/.test(cron)) {
    throw bad("Cron needs 5 fields, e.g. 0 2 * * * (every day at 02:00).");
  }
  return cron;
}

function functionName(value) {
  const clean = String(value || "").trim();
  if (!clean) return `function-${Date.now().toString(36).slice(-4)}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{1,40}$/.test(clean)) {
    throw bad("Function name needs 2-41 letters, numbers, spaces, dots or dashes.");
  }
  return clean;
}

async function addFunction(token, opts) {
  const { command } = functionStartCommand(opts.code);
  const cron = normalizeCron(opts.cron);
  const image = await rw.functionRuntimeImage(token);
  if (!image) throw new Error("The function runtime is not available right now. Try again in a minute.");
  const service = await rw.createService(token, {
    projectId: opts.projectId,
    environmentId: opts.environmentId,
    name: functionName(opts.name),
    image,
  });
  await rw.updateServiceInstance(token, service.id, opts.environmentId, {
    startCommand: command,
    sleepApplication: opts.serverless !== false,
    ...(cron ? { cronSchedule: cron } : {}),
  });
  let domain = "";
  let warning = "";
  if (opts.http) {
    try {
      const created = await rw.serviceDomainCreate(token, {
        serviceId: service.id,
        environmentId: opts.environmentId,
      });
      if (created?.domain) domain = `https://${created.domain}`;
    } catch (err) {
      warning = `Function created, but the public domain could not be assigned: ${scrubText(err.message)}`;
    }
  }
  try {
    await rw.deployService(token, service.id, opts.environmentId);
  } catch (err) {
    warning = warning || `Function created, but the first deploy didn't start: ${scrubText(err.message)}`;
  }
  return { ...service, kind: "function", domain, warning };
}

const FUNCTION_PREFIX = "./run.sh ";

async function getFunctionSource(token, { environmentId, serviceId }) {
  const instance = await rw.serviceInstance(token, environmentId, serviceId);
  const startCommand = String(instance?.startCommand || "");
  if (!startCommand.startsWith(FUNCTION_PREFIX)) return { function: false, startCommand };
  let code = "";
  try {
    code = Buffer.from(startCommand.slice(FUNCTION_PREFIX.length).trim(), "base64").toString("utf8");
  } catch {
    return { function: false, startCommand };
  }
  return {
    function: true,
    code,
    serverless: Boolean(instance?.sleepApplication),
    cronSchedule: instance?.cronSchedule || "",
    startCommand,
  };
}

async function updateFunctionSource(token, { environmentId, serviceId, code, cron }) {
  const { command } = functionStartCommand(code);
  const schedule = normalizeCron(cron);
  await rw.updateServiceInstance(token, serviceId, environmentId, {
    startCommand: command,
    ...(schedule ? { cronSchedule: schedule } : { cronSchedule: null }),
  });
  await rw.deployService(token, serviceId, environmentId);
  return { deployed: true };
}

async function addService(token, opts) {
  const { kind } = opts;
  if (kind === "function") return addFunction(token, opts);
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
      if (!DATABASES.includes(database)) throw bad("Pick a database first.");
      args = ["add", "-d", database, "--json"];
    } else if (kind === "image") {
      const image = String(opts.image || "").trim();
      if (!/^[a-z0-9][a-z0-9._/-]*(:[a-zA-Z0-9._-]+)?$/i.test(image) || image.length > 200) {
        throw bad("Use a Docker image name like nginx:latest.");
      }
      args = ["add", "--image", image, "--json"];
      if (opts.name) args.push("--service", opts.name);
    } else if (kind === "empty") {
      args = ["add", "--service", opts.name || `service-${Date.now().toString(36).slice(-4)}`, "--json"];
    } else if (kind === "repo") {
      const repo = String(opts.repo || "").trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw bad("Use a GitHub repo as owner/repo.");
      args = ["add", "--repo", repo, "--json"];
      if (opts.branch) args.push("--branch", String(opts.branch).slice(0, 100));
      if (opts.name) args.push("--service", opts.name);
    } else if (kind === "volume") {
      if (!opts.serviceId) throw bad("Add a service to this project first, then attach a volume.");
      const mount = String(opts.mountPath || "/data").trim();
      if (!mount.startsWith("/") || mount.length > 120) throw bad("Mount path must start with / — e.g. /data");
      args = ["volume", "add", "--mount-path", mount, "--json"];
    } else if (kind === "bucket") {
      const name = String(opts.name || "").trim();
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(name)) {
        throw bad("Bucket name needs 2-41 lowercase letters, numbers or dashes.");
      }
      const region = ["sjc", "iad", "ams", "sin"].includes(opts.region) ? opts.region : "sjc";
      args = ["bucket", "create", name, "--region", region, "--json"];
    } else {
      throw bad("That resource is not available yet.");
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

module.exports = {
  addService,
  deploymentLogs,
  getFunctionSource,
  updateFunctionSource,
  FUNCTION_STARTER,
  DATABASES,
};
