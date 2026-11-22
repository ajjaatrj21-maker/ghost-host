const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const rw = require("./railway");
const jobs = require("./jobs");
const provision = require("./provision");
const db = require("./db");
const { extractZip, detectRoot } = require("./zip");
const { WORK_DIR, DEPLOY_TIMEOUT_MIN, ROOT } = require("./config");

function railwayBin() {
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

function spawnCli(args, cwd, token, job, onLine) {
  return new Promise((resolve, reject) => {
    const bin = railwayBin();
    const useNode = bin.endsWith(".js");
    const env = {
      ...process.env,
      RAILWAY_API_TOKEN: token,
      CI: "true",
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    };
    // RAILWAY_TOKEN makes the CLI treat the value as a project token; account tokens must only use RAILWAY_API_TOKEN.
    delete env.RAILWAY_TOKEN;
    const child = useNode
      ? spawn(process.execPath, [bin, ...args], { cwd, env, windowsHide: true })
      : spawn(bin, args, { cwd, env, windowsHide: true });

    job.child = child;
    let buffer = "";

    const flush = (chunk, level) => {
      buffer += chunk.toString();
      const parts = buffer.split(/\r?\n|\r/);
      buffer = parts.pop();
      for (const line of parts) {
        const clean = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
        if (clean) onLine(clean, level);
      }
    };

    child.stdout.on("data", (c) => flush(c, "info"));
    child.stderr.on("data", (c) => flush(c, "warn"));
    child.on("error", (err) => reject(new Error(`Could not start the deploy engine: ${err.message}`)));
    child.on("close", (code) => {
      if (buffer.trim()) onLine(buffer.trim(), "info");
      job.child = null;
      resolve(code);
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function friendlyStatus(status) {
  const map = {
    QUEUED: "Queued in the cloud",
    WAITING: "Waiting for approval",
    BUILDING: "Building image",
    DEPLOYING: "Starting container",
    SUCCESS: "Live and running",
    FAILED: "Build failed",
    CRASHED: "Crashed after start",
    SLEEPING: "Deployed (sleeping)",
    REMOVED: "Removed",
    SKIPPED: "Skipped",
  };
  return map[status] || status;
}

function detectStartCommand(appDir) {
  const has = (file) => fs.existsSync(path.join(appDir, file));
  if (has("Dockerfile") || has("Procfile")) return "";
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8"));
      if (pkg.scripts && pkg.scripts.start) return "npm start";
    } catch {
      /* ignore */
    }
  }
  const candidates = [
    ["main.py", "python main.py"],
    ["bot.py", "python bot.py"],
    ["app.py", "python app.py"],
    ["index.js", "node index.js"],
    ["server.js", "node server.js"],
  ];
  for (const [file, cmd] of candidates) {
    if (has(file)) return cmd;
  }
  return "";
}

async function configureService(job, token, serviceId, envId, startCommand) {
  try {
    await rw.updateServiceInstance(token, serviceId, envId, {
      ...(startCommand ? { startCommand } : {}),
      restartPolicyType: "ALWAYS",
    });
    jobs.addLog(
      job,
      `Service set to restart ALWAYS (24/7 keep-alive)${startCommand ? ` · start: ${startCommand}` : ""}.`,
      "ok"
    );
  } catch (err) {
    jobs.addLog(job, `Could not apply service settings: ${err.message}`, "warn");
  }
}

const BUILDING_STATUSES = new Set(["BUILDING", "DEPLOYING", "INITIALIZING", "QUEUED", "WAITING"]);

async function streamDeploymentLogs(job, token, ids, deployment, kind, seen) {
  if (!deployment?.id) return;
  try {
    const rows = await provision.deploymentLogs(token, {
      kind,
      projectId: ids.projectId,
      serviceId: ids.serviceId,
      environmentId: ids.environmentId,
      deploymentId: deployment.id,
      lines: kind === "build" ? 150 : 120,
    });
    for (const row of rows) {
      const key = `${row.t}|${row.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const level = /error|fatal/i.test(row.level || "") ? "error" : /warn/i.test(row.level || "") ? "warn" : "info";
      jobs.addLog(job, row.message, level);
    }
  } catch {
    /* logs are best-effort while the build runs */
  }
}

async function waitForDeployment(job, token, ids, { needsTrigger = false, initialWaitMs = 45000 } = {}) {
  const deadline = Date.now() + DEPLOY_TIMEOUT_MIN * 60 * 1000;
  const started = Date.now();
  let lastStatus = "";
  let triggered = !needsTrigger;
  let triggerTries = 0;
  let logDeployment = "";
  const seenLogs = new Set();

  while (Date.now() < deadline) {
    if (job.cancelRequested) throw new Error("Canceled");

    let deployments = [];
    try {
      deployments = await rw.listDeployments(token, { ...ids, first: 5 });
    } catch (err) {
      jobs.addLog(job, `Status check failed: ${err.message}`, "warn");
      await sleep(8000);
      continue;
    }

    if (!deployments.length) {
      if (!triggered && Date.now() - started > initialWaitMs) {
        triggerTries += 1;
        triggered = true;
        jobs.addLog(job, "No deployment detected after repo link — triggering manually…");
        await rw.deployService(token, ids.serviceId, ids.environmentId);
      } else if (triggered && triggerTries < 3 && Date.now() - started > 20000) {
        triggerTries += 1;
        jobs.addLog(job, "Still no deployment — retrying trigger…", "warn");
        await rw.deployService(token, ids.serviceId, ids.environmentId).catch(() => {});
      }
      await sleep(6000);
      continue;
    }

    const latest = deployments[0];
    if (latest.id && latest.id !== logDeployment) {
      logDeployment = latest.id;
      seenLogs.clear();
    }
    if (latest.status !== lastStatus) {
      lastStatus = latest.status;
      const url = latest.url || latest.staticUrl || "";
      if (url) job.deploymentUrl = url;
      jobs.addLog(job, `Build status → ${latest.status} (${friendlyStatus(latest.status)})`);
      jobs.setStatus(job, "running", friendlyStatus(latest.status));
    }
    if (latest.url || latest.staticUrl) {
      job.deploymentUrl = latest.url || latest.staticUrl;
      jobs.setStatus(job, "running", friendlyStatus(latest.status));
    }

    if (BUILDING_STATUSES.has(String(latest.status).toUpperCase())) {
      await streamDeploymentLogs(job, token, ids, latest, "build", seenLogs);
    }

    if (["SUCCESS", "SLEEPING"].includes(latest.status)) return latest;
    if (["FAILED", "CRASHED", "REMOVED"].includes(latest.status)) {
      await streamDeploymentLogs(job, token, ids, latest, "build", seenLogs);
      await streamDeploymentLogs(job, token, ids, latest, "deploy", seenLogs);
      throw new Error(`Build finished with status ${latest.status}. See the log lines above.`);
    }

    await sleep(8000);
  }

  throw new Error(`Timed out after ${DEPLOY_TIMEOUT_MIN} minutes waiting for the build host. The deployment may still finish — check back in a minute.`);
}

async function ensurePublicUrl(job, token, ids) {
  if (job.deploymentUrl) return;
  try {
    const domain = await rw.serviceDomainCreate(token, ids);
    if (domain?.domain) {
      job.deploymentUrl = `https://${domain.domain}`;
      jobs.addLog(job, "Public URL generated.", "ok");
    }
  } catch (err) {
    jobs.addLog(job, `Could not generate the public URL: ${err.message}`, "warn");
  }
}

async function prepareProject(job, token, projectName) {
  jobs.addLog(job, `Creating project "${projectName}"…`);
  const project = await rw.createProject(token, projectName);
  job.projectId = project.id;
  jobs.setStatus(job, "running", "Project created");
  jobs.addLog(job, `Project ready: ${project.name} (${project.id})`, "ok");

  const envs = await rw.getEnvironments(token, project.id);
  const env = envs.find((e) => /^production$/i.test(e.name)) || envs.find((e) => /prod/i.test(e.name)) || envs[0];
  if (!env) throw new Error("The build host did not return an environment for the new project.");
  job.environmentId = env.id;
  jobs.addLog(job, `Environment: ${env.name}`);
  return { project, env };
}

const UPLOAD_ATTEMPTS = 3;
const MAX_TOKEN_SWITCHES = 20;
const WORKSPACE_LIMITED_RE =
  /We limited this workspace|detected unusual activity|Upgrade to a paid plan|workspace is limited|has been limited|project limit reached|reached your .{0,20}limit|limit exceeded|upgrade to provision|provision more resources/i;
// Only these failures belong to the account/token itself. Build or upload trouble must never rotate the pool.
const TOKEN_PROBLEM_RE =
  /unauthor|invalid|not authorized|forbidden|expired|banned|suspended|revoked|disabled|deactivated|blocked|token was rejected|rate limit/i;

async function uploadSource(job, appDir, token, ids) {
  const args = ["up", "-y", "-c", "-p", ids.projectId, "-e", ids.environmentId, "-s", ids.serviceId];
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
    let transient = false;
    let limited = false;
    const code = await spawnCli(args, appDir, token, job, (line, level) => {
      if (WORKSPACE_LIMITED_RE.test(line)) limited = true;
      if (/Failed to upload code with status code 5\d\d|Failed to create code snapshot/i.test(line)) {
        transient = true;
      }
      jobs.addLog(job, line, level);
    });
    if (job.cancelRequested) return { code: 1, transient: false, limited: false };
    if (code === 0) return { code: 0, transient: false, limited: false };
    if (limited) return { code, transient: false, limited: true };
    if (!transient || attempt === UPLOAD_ATTEMPTS) return { code, transient, limited: false };
    const waitMs = attempt * 6000;
    jobs.addLog(
      job,
      `Cloud upload hiccup (attempt ${attempt}/${UPLOAD_ATTEMPTS}) — retrying in ${waitMs / 1000}s. Your files are safe.`,
      "warn"
    );
    await sleep(waitMs);
    if (job.cancelRequested) return { code: 1, transient: false, limited: false };
  }
  return { code: 1, transient: true, limited: false };
}

async function switchToken(job, reason) {
  if (job.tokenId) {
    const note = String(reason || "");
    if (
      WORKSPACE_LIMITED_RE.test(note) ||
      /\blimit(ed)?\b/i.test(note) ||
      /unauthor|invalid|forbidden|expired|not authorized/i.test(note)
    ) {
      await db.markTokenError(job.tokenId, note.slice(0, 300) || "Rejected by the hosting side").catch(() => {});
    }
    await db.releaseToken(job.tokenId, { failed: true }).catch(() => {});
  }
  job.tokenId = "";
  job.tokenLabel = "";
  job.secret = null;
  job.tokenAcquired = false;
  job.tokenReleased = false;
  const picked = await db.pickToken();
  if (!picked) return false;
  job.tokenId = picked.id;
  job.tokenLabel = picked.label;
  job.secret = picked.secret;
  job.tokenAcquired = true;
  jobs.addLog(job, "Switching to another free slot…", "warn");
  return true;
}

function isAccountProblem(err) {
  if (!err) return false;
  if (err.tokenLimited) return true;
  const note = String(err.message || "");
  return WORKSPACE_LIMITED_RE.test(note) || TOKEN_PROBLEM_RE.test(note);
}

async function deployZip(job, { zipPath, projectName, token }) {
  const jobDir = path.join(WORK_DIR, job.id);
  const extractDir = path.join(jobDir, "app");
  fs.mkdirSync(extractDir, { recursive: true });
  let preserveZip = false;

  try {
    jobs.addLog(job, "Unpacking your ZIP archive…");
    const count = await extractZip(zipPath, extractDir);
    const appDir = detectRoot(extractDir);
    jobs.addLog(job, `Archive unpacked: ${count} files.`, "ok");

    const { project, env } = await prepareProject(job, token, projectName);

    jobs.addLog(job, "Creating service…");
    const service = await rw.createService(token, { projectId: project.id, name: projectName });
    job.serviceId = service.id;
    jobs.addLog(job, `Service ready: ${service.name} (${service.id})`, "ok");

    if (job.envVars && Object.keys(job.envVars).length) {
      await rw.upsertVariables(token, {
        projectId: project.id,
        environmentId: env.id,
        serviceId: service.id,
        variables: job.envVars,
        skipDeploys: true,
      });
      jobs.addLog(job, `${Object.keys(job.envVars).length} environment variable(s) set.`, "ok");
    }

    const startCommand = detectStartCommand(appDir);
    await configureService(job, token, service.id, env.id, startCommand);

    if (!fs.existsSync(path.join(appDir, "Dockerfile"))) {
      jobs.addLog(job, "No Dockerfile found — the build host will auto-detect the stack.", "warn");
    }

    jobs.addLog(job, "Uploading files… (this can take a minute)");
    jobs.setStatus(job, "running", "Uploading source");
    const result = await uploadSource(job, appDir, token, {
      projectId: project.id,
      environmentId: env.id,
      serviceId: service.id,
    });
    if (job.cancelRequested) throw new Error("Canceled");
    if (result.limited) {
      const err = new Error("The hosting side has limited this deploy account.");
      err.tokenLimited = true;
      throw err;
    }
    if (result.code !== 0) {
      // Upload / engine failures are build-side problems: report them on the same account, never rotate tokens.
      throw new Error(
        result.transient
          ? `The build host's upload endpoint kept returning 500 after ${UPLOAD_ATTEMPTS} tries. That is trouble on their side, not your files — wait a few minutes and press Deploy again.`
          : `Deploy engine exited with code ${result.code}. See logs above.`
      );
    }
    jobs.addLog(job, "Source uploaded. Waiting for the build to finish…", "ok");

    jobs.addLog(job, "Deploy", "section");
    const freshEnvs = await rw.getEnvironments(token, project.id);
    const envId = freshEnvs.find((e) => /^production$/i.test(e.name))?.id || env.id;
    job.environmentId = envId;

    const deployment = await waitForDeployment(job, token, {
      projectId: project.id,
      serviceId: service.id,
      environmentId: envId,
    });

    job.deploymentUrl = deployment.url || deployment.staticUrl || job.deploymentUrl;
    await ensurePublicUrl(job, token, { serviceId: service.id, environmentId: envId });
    jobs.addLog(job, "Deployment is live.", "ok");
    jobs.setStatus(job, "success", "Live");
  } catch (err) {
    preserveZip = isAccountProblem(err);
    throw err;
  } finally {
    try {
      fs.rmSync(jobDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    if (!preserveZip) {
      try {
        fs.rmSync(zipPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

async function deployGithub(job, { repo, branch, projectName, token }) {
  const { project, env } = await prepareProject(job, token, projectName);

  jobs.addLog(job, `Connecting GitHub repo ${repo}${branch ? ` (branch: ${branch})` : ""}…`);
  const service = await rw.createService(token, {
    projectId: project.id,
    name: projectName,
    repo,
    branch: branch || undefined,
  });
  job.serviceId = service.id;
  jobs.addLog(job, `Service ready: ${service.name} (${service.id})`, "ok");

  if (job.envVars && Object.keys(job.envVars).length) {
    await rw.upsertVariables(token, {
      projectId: project.id,
      environmentId: env.id,
      serviceId: service.id,
      variables: job.envVars,
      skipDeploys: true,
    });
    jobs.addLog(job, `${Object.keys(job.envVars).length} environment variable(s) set.`, "ok");
  }

  jobs.addLog(job, "Deploy", "section");
  await configureService(job, token, service.id, env.id, "");

  const deployment = await waitForDeployment(
    job,
    token,
    { projectId: project.id, serviceId: service.id, environmentId: env.id },
    { needsTrigger: true, initialWaitMs: 35000 }
  );

  job.deploymentUrl = deployment.url || deployment.staticUrl || job.deploymentUrl;
  await ensurePublicUrl(job, token, { serviceId: service.id, environmentId: env.id });
  jobs.addLog(job, "Deployment is live.", "ok");
  jobs.setStatus(job, "success", "Live");
}

async function runJob(job) {
  let switches = 0;
  try {
    for (;;) {
      const token = job.secret || (await db.getTokenSecret(job.tokenId));
      let failure = null;
      let tokenStage = false;

      if (!token) {
        failure = new Error("Deploy token for this job was removed. Add a token and redeploy.");
        failure.tokenMissing = true;
      } else {
        jobs.addLog(job, switches ? `Build · retry ${switches}` : "Build", "section");
        try {
          tokenStage = true;
          await rw.checkToken(token);
          tokenStage = false;
          if (job.tokenId) db.markTokenOk(job.tokenId).catch(() => {});
          if (job.type === "zip") {
            await deployZip(job, { zipPath: job.zipPath, projectName: job.projectName, token });
          } else {
            await deployGithub(job, { repo: job.repo, branch: job.branch, projectName: job.projectName, token });
          }
          job.zipPath = null;
          if (job.tokenId) db.markTokenOk(job.tokenId).catch(() => {});
          return;
        } catch (err) {
          if (job.cancelRequested) throw err;
          failure = err;
        }
      }

      const tokenProblem = isAccountProblem(failure);
      const canSwitch = switches < MAX_TOKEN_SWITCHES && tokenProblem;
      if (!canSwitch) {
        if (tokenStage && tokenProblem) failure.tokenRejected = true;
        throw failure;
      }

      switches += 1;
      job.projectId = "";
      job.serviceId = "";
      job.environmentId = "";
      if (!(await switchToken(job, failure?.message))) {
        if (tokenStage) {
          failure.tokenRejected = true;
          throw failure;
        }
        throw new Error(
          `Every deploy account in the pool was tried and none could take this build (${failure.message || "unknown reason"}). Add a fresh account token in the owner console and deploy again.`
        );
      }
    }
  } catch (err) {
    if (job.cancelRequested) return;
    if (job.type === "zip" && job.zipPath) {
      try {
        fs.rmSync(job.zipPath, { force: true });
      } catch {
        /* ignore */
      }
      job.zipPath = null;
    }
    if (err.tokenMissing) {
      jobs.addLog(job, err.message, "error");
      jobs.setStatus(job, "failed", "Token missing");
      return;
    }
    if (err.tokenRejected) {
      jobs.addLog(job, `Deploy token rejected: ${err.message}`, "error");
      jobs.setStatus(job, "failed", "Token invalid");
      return;
    }
    jobs.addLog(job, err.message || String(err), "error");
    jobs.setStatus(job, "failed", "Deployment failed");
  }
}

module.exports = { runJob };
