const express = require("express");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const zlib = require("zlib");
const { Readable } = require("stream");
const multer = require("multer");
const { probeZip } = require("./lib/zip");
const config = require("./lib/config");
const db = require("./lib/db");
const backup = require("./lib/backup");
const rw = require("./lib/railway");
const jobs = require("./lib/jobs");
const deploy = require("./lib/deploy");
const provision = require("./lib/provision");

const app = express();
app.set("trust proxy", true);
app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

const leakFree = (text) =>
  String(text ?? "").replace(/railway\.app/gi, "host").replace(/railway/gi, "cloud");

/* ---------------- app gateway ----------------
   Every "Open" link goes through /go/<id>/ so the visitor only ever sees
   our own address bar; the backing app host is resolved server-side. */

const LINK_CACHE = new Map();

function rememberAppLinks(project) {
  for (const svc of project.services || []) {
    if (svc.publicUrl) LINK_CACHE.set(String(svc.id), svc.publicUrl);
  }
  const first = (project.services || []).map((s) => s.publicUrl).find(Boolean);
  if (first) LINK_CACHE.set(String(project.id), first);
}

async function resolveAppUrl(key) {
  const live = jobs.jobs.get(key);
  if (live?.deploymentUrl) return live.deploymentUrl;
  const row = await db.findDeployment(key);
  if (row?.deploymentUrl) return row.deploymentUrl;
  return LINK_CACHE.get(key) || "";
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function rewriteMarkup(text, key, origin) {
  const prefix = `/go/${key}`;
  const host = new URL(origin).host;
  let out = text;
  out = out.replace(/(\b(?:href|src|action|poster|formaction)\s*=\s*)(["'])\/(?!\/)/gi, `$1$2${prefix}/`);
  out = out.replace(new RegExp(`https?://${escapeRegExp(host)}(?![\\w.-])`, "gi"), prefix);
  out = out.replace(/url\((\s*)(["']?)\/(?!\/)/gi, `url($1$2${prefix}/`);
  out = out.replace(/<base\b[^>]*>/gi, "");
  return out;
}

function rewriteLocation(location, key, origin) {
  if (!location) return location;
  if (location.startsWith("/")) return `/go/${key}${location}`;
  const host = new URL(origin).host;
  const match = location.match(/^https?:\/\/[^/]+/i);
  if (match && match[0].toLowerCase().endsWith(host.toLowerCase())) {
    return `/go/${key}${location.slice(match[0].length) || "/"}`;
  }
  return location;
}

function proxyErrorPage(res, status, message) {
  res.status(status).setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>GHOST HOST</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#06070b;color:#e8ecf5;font-family:Inter,system-ui,sans-serif;text-align:center}
div{max-width:380px;padding:32px}h1{font-size:20px;margin:0 0 8px}p{color:#8f9ab0;font-size:13.5px;line-height:1.6;margin:0 0 20px}
a{display:inline-block;padding:10px 18px;border-radius:10px;background:linear-gradient(120deg,#8b5cf6,#22d3ee);color:#06070b;font-weight:700;text-decoration:none;font-size:13px}</style>
</head><body><div><h1>${message}</h1><p>This app is still waking up or was just changed. Refresh in a few seconds.</p><a href="">Try again</a></div></body></html>`);
}

app.use("/go/:key", async (req, res, next) => {
  try {
    const key = String(req.params.key || "");
    if (!/^[A-Za-z0-9_-]{2,80}$/.test(key)) return proxyErrorPage(res, 404, "App not found");
    const target = await resolveAppUrl(key);
    if (!target) return proxyErrorPage(res, 404, "This app has no live URL yet");
    const base = new URL(/^https?:\/\//i.test(target) ? target : `https://${target}`);
    if (base.hostname === String(req.headers.host || "").split(":")[0]) {
      return proxyErrorPage(res, 508, "Loop detected");
    }
    const suffix = req.url || "/";
    const dest = new URL(base.origin + (suffix.startsWith("/") ? suffix : `/${suffix}`));

    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (["host", "connection", "content-length", "accept-encoding", "cookie", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"].includes(lower)) continue;
      headers[lower] = value;
    }
    headers["accept-encoding"] = "identity";
    headers["x-forwarded-host"] = req.headers.host || "";
    headers["x-forwarded-proto"] = "https";

    let body;
    if (!["GET", "HEAD"].includes(req.method)) {
      if (Buffer.isBuffer(req.body)) body = req.body;
      else if (req.body && typeof req.body === "object") body = JSON.stringify(req.body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    let upstream;
    try {
      upstream = await fetch(dest, {
        method: req.method,
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      return proxyErrorPage(res, 502, "The app is not responding");
    }
    clearTimeout(timer);

    const skip = new Set([
      "content-encoding",
      "transfer-encoding",
      "connection",
      "keep-alive",
      "content-length",
      "set-cookie",
      "content-security-policy",
      "strict-transport-security",
      "permissions-policy",
    ]);
    res.status(upstream.status);
    for (const [name, value] of upstream.headers) {
      if (!skip.has(name)) res.setHeader(name, value);
    }

    const cookies = typeof upstream.headers.getSetCookie === "function" ? upstream.headers.getSetCookie() : [];
    for (const cookie of cookies) {
      res.append(
        "Set-Cookie",
        cookie.replace(/;\s*domain=[^;]*/gi, "").replace(/;\s*path=[^;]*/gi, `; Path=/go/${key}`)
      );
    }

    const location = upstream.headers.get("location");
    if (location) res.setHeader("Location", rewriteLocation(location, key, base.origin));

    const type = String(upstream.headers.get("content-type") || "").toLowerCase();
    if (type.includes("text/html") || type.includes("text/css")) {
      const text = await upstream.text();
      res.end(rewriteMarkup(text, key, base.origin));
      return;
    }
    if (!upstream.body) return res.end();
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    next(err);
  }
});

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    [
      "default-src 'self'",
      "script-src 'self' https://unpkg.com https://cdn.jsdelivr.net",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https:",
      "connect-src 'self' https://unpkg.com https://cdn.jsdelivr.net",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
    ].join("; ")
  );
  next();
});

const SESSION_VALUE = crypto
  .createHmac("sha256", config.APP_SECRET)
  .update("ghost-owner-session")
  .digest("hex");

function readCookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/* Every browser gets a private visitor id — that is how the owner sees who deployed what. */
app.use((req, res, next) => {
  let key = readCookie(req, "ghost_visitor");
  if (!key || !/^[a-f0-9]{32}$/.test(key)) {
    key = crypto.randomBytes(16).toString("hex");
    const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
    res.append(
      "Set-Cookie",
      `ghost_visitor=${key}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${365 * 24 * 3600}${secure ? "; Secure" : ""}`
    );
  }
  req.visitor = key;
  next();
});

function isAuthed(req) {
  const value = readCookie(req, "ghost_session");
  if (!value) return false;
  const a = Buffer.from(value);
  const b = Buffer.from(SESSION_VALUE);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function setSessionCookie(req, res) {
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https";
  res.append(
    "Set-Cookie",
    `ghost_session=${SESSION_VALUE}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 3600}${
      secure ? "; Secure" : ""
    }`
  );
}

function clearSessionCookie(res) {
  res.append("Set-Cookie", "ghost_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0");
}

const loginBucket = new Map();
function loginLimited(ip) {
  const now = Date.now();
  const bucket = loginBucket.get(ip) || { count: 0, reset: now + 10 * 60 * 1000 };
  if (now > bucket.reset) {
    bucket.count = 0;
    bucket.reset = now + 10 * 60 * 1000;
  }
  bucket.count += 1;
  loginBucket.set(ip, bucket);
  return bucket.count > 8;
}

const publicBucket = new Map();
function publicLimited(key) {
  const now = Date.now();
  const bucket = publicBucket.get(key) || { count: 0, reset: now + 60 * 60 * 1000 };
  if (now > bucket.reset) {
    bucket.count = 0;
    bucket.reset = now + 60 * 60 * 1000;
  }
  bucket.count += 1;
  publicBucket.set(key, bucket);
  return bucket.count > config.PUBLIC_DEPLOYS_PER_HOUR;
}

function ah(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: "Not signed in" });
}

app.get("/api/health", (req, res) => res.json({ ok: true, version: config.VERSION }));

app.get("/api/session", (req, res) => {
  res.json({
    authed: isAuthed(req),
    version: config.VERSION,
    uptimeSec: Math.round(process.uptime()),
  });
});

app.get(
  "/api/meta",
  ah(async (req, res) => {
    res.json({
      version: config.VERSION,
      maxZipMB: config.MAX_ZIP_MB,
      deployTimeoutMin: config.DEPLOY_TIMEOUT_MIN,
      publicLimitPerHour: config.PUBLIC_DEPLOYS_PER_HOUR,
      storage: (await db.dbStatus()).mode,
    });
  })
);

/* Encrypted state snapshot. Only ciphertext leaves the box; the key never does. */
app.get("/api/state/export", (req, res) => {
  db.flushSnapshot();
  const sealed = backup.sealState();
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true, empty: sealed.empty, hash: sealed.hash, blob: sealed.blob });
});

app.post("/api/login", (req, res) => {
  const ip = req.ip || "local";
  if (loginLimited(ip)) {
    return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  }
  const password = String(req.body?.password || "");
  const expected = Buffer.from(config.ADMIN_PASSWORD);
  const given = Buffer.from(password);
  const ok =
    given.length === expected.length && crypto.timingSafeEqual(given, expected);
  if (!ok) return res.status(401).json({ error: "Wrong password" });
  loginBucket.delete(ip);
  setSessionCookie(req, res);
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

/* ---------------- Public: pool deploy, no token needed ---------------- */

async function publicGate(req) {
  const user = await db.getUser(req.visitor);
  if (user?.banned) {
    const err = new Error("This visitor has been blocked by the owner.");
    err.status = 403;
    throw err;
  }
  if (jobs.activeFor(req.visitor) >= config.PUBLIC_ACTIVE_JOBS) {
    const err = new Error("You already have deployments running. Wait for them to finish.");
    err.status = 429;
    throw err;
  }
  if (publicLimited(`ip:${req.ip || "local"}`) || publicLimited(`v:${req.visitor}`)) {
    const err = new Error(`Free limit reached (${config.PUBLIC_DEPLOYS_PER_HOUR} deploys per hour). Try later.`);
    err.status = 429;
    throw err;
  }
  const pool = await db.poolStatus();
  if (!pool.free) {
    const err = new Error("All deployment slots are busy right now. Try again in a few minutes.");
    err.status = 503;
    throw err;
  }
  return { pool, user };
}

function cleanUserName(value) {
  return String(value || "")
    .replace(/[^\p{L}\p{N} ._-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
}

async function registerVisitor(req, providedName) {
  const name = cleanUserName(providedName);
  const existing = await db.getUser(req.visitor);
  if (existing?.banned) {
    const err = new Error("This visitor has been blocked by the owner.");
    err.status = 403;
    throw err;
  }
  if (!name && !existing) {
    const err = new Error("Enter your name so the owner knows who deployed.");
    err.status = 400;
    throw err;
  }
  if (name && name.length < 2) {
    const err = new Error("Name needs at least 2 characters.");
    err.status = 400;
    throw err;
  }
  const user = await db.touchUser({
    key: req.visitor,
    name: name || existing?.name || "Guest",
    ip: req.ip || "",
    ua: req.headers["user-agent"] || "",
  });
  return user;
}

app.get(
  "/api/public/status",
  ah(async (req, res) => {
    const [pool, deps] = await Promise.all([db.poolStatus(), db.listDeployments()]);
    const publicDeps = deps.filter((d) => d.via === "public");
    const users = new Set(publicDeps.map((d) => d.userKey).filter(Boolean));
    res.json({
      ok: true,
      pool,
      stats: {
        deploys: publicDeps.length,
        builders: users.size,
        live: publicDeps.filter((d) => d.status === "success").length,
      },
      recent: publicDeps.slice(0, 6).map((d) => ({
        id: d.id,
        name: d.projectName || d.name,
        user: d.userName || "Guest",
        status: d.status,
        type: d.type,
        createdAt: d.createdAt,
        url: d.deploymentUrl || "",
      })),
    });
  })
);

const upload = multer({
  dest: config.UPLOAD_DIR,
  limits: { fileSize: config.MAX_ZIP_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ok = /\.zip$/i.test(file.originalname || "");
    cb(ok ? null : new Error("Only .zip archives are accepted"), ok);
  },
});

app.post(
  "/api/public/deploy/zip",
  upload.single("file"),
  ah(async (req, res) => {
    let keep = false;
    try {
      if (!req.file) return res.status(400).json({ error: "Attach a .zip file to deploy." });
      const projectName = normalizeName(req.body?.projectName);
      if (!projectName) {
        return res.status(400).json({ error: "Project name needs 2-60 characters (letters, numbers, - or _)." });
      }
      await publicGate(req);
      const user = await registerVisitor(req, req.body?.username);
      try {
        await probeZip(req.file.path);
      } catch (zipErr) {
        return res.status(400).json({ error: zipErr.message });
      }

      const job = jobs.createJob({
        type: "zip",
        name: projectName,
        projectName,
        zipPath: req.file.path,
        envVars: parseEnv(req.body?.env),
        via: "public",
        userKey: req.visitor,
        userName: user.name,
      });
      keep = true;
      res.json({ ok: true, job: jobs.publicJob(job), key: job.accessKey });
    } finally {
      if (req.file?.path && !keep) fs.rmSync(req.file.path, { force: true });
    }
  })
);

app.post(
  "/api/public/deploy/github",
  ah(async (req, res) => {
    const projectName = normalizeName(req.body?.projectName);
    const repo = normalizeRepo(req.body?.repo);
    const branch = String(req.body?.branch || "").trim().slice(0, 100);
    if (!projectName) return res.status(400).json({ error: "Project name needs 2-60 characters." });
    if (!repo) return res.status(400).json({ error: "Use owner/repo or a github.com URL." });
    await publicGate(req);
    const user = await registerVisitor(req, req.body?.username);

    const job = jobs.createJob({
      type: "github",
      name: projectName,
      projectName,
      repo,
      branch,
      envVars: parseEnv(req.body?.env),
      via: "public",
      userKey: req.visitor,
      userName: user.name,
    });
    res.json({ ok: true, job: jobs.publicJob(job), key: job.accessKey });
  })
);

function sameKey(a, b) {
  const x = Buffer.from(String(a || ""));
  const y = Buffer.from(String(b || ""));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

async function publicJob(req) {
  const job = jobs.jobs.get(req.params.id);
  const key = String(req.query.key || req.body?.key || "");
  if (job) {
    if (job.userKey === req.visitor || sameKey(key, job.accessKey)) return job;
    return null;
  }
  const row = await db.findDeployment(req.params.id);
  if (!row) return null;
  if (row.userKey && row.userKey === req.visitor) return row;
  if (row.accessHash && sameKey(db.hashKey(key), row.accessHash)) return row;
  return null;
}

function publicSafe(row) {
  if (!row) return row;
  const { tokenId, tokenLabel, accessHash, logs, ...rest } = row;
  return rest;
}

app.get(
  "/api/public/my",
  ah(async (req, res) => {
    const mine = [...jobs.jobs.values()]
      .filter((j) => j.userKey === req.visitor)
      .map(jobs.publicJob);
    const seen = new Set(mine.map((j) => j.id));
    const history = (await db.listDeployments()).filter(
      (d) => d.userKey === req.visitor && !seen.has(d.id)
    );
    const merged = [...mine, ...history.map(publicSafe)]
      .map(({ accessHash, ...rest }) => rest)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, 12);
    const user = await db.getUser(req.visitor);
    res.json({ ok: true, user: user ? { name: user.name, banned: Boolean(user.banned) } : null, jobs: merged });
  })
);

app.get(
  "/api/public/jobs/:id",
  ah(async (req, res) => {
    const job = await publicJob(req);
    if (!job) return res.status(404).json({ error: "Job not found" });
    const live = jobs.jobs.get(req.params.id);
    if (live) return res.json({ job: { ...jobs.publicJob(live), logs: live.logs } });
    res.json({ job: publicSafe(job) });
  })
);

app.get(
  "/api/public/jobs/:id/stream",
  ah(async (req, res) => {
    const live = jobs.jobs.get(req.params.id);
    const key = String(req.query.key || "");
    if (!live || !(live.userKey === req.visitor || sameKey(key, live.accessKey))) {
      return res.status(404).json({ error: "Job not found" });
    }
    jobs.stream(live, res);
  })
);

app.post(
  "/api/public/jobs/:id/cancel",
  ah(async (req, res) => {
    const job = await publicJob(req);
    if (!job) return res.status(404).json({ error: "Job not found" });
    const live = jobs.jobs.get(req.params.id);
    res.json({ ok: live ? jobs.cancelJob(live) : false });
  })
);

/* ---------------- Auth wall for owner API ---------------- */

app.use("/api", (req, res, next) => {
  const open =
    req.path === "/login" ||
    req.path === "/logout" ||
    req.path === "/session" ||
    req.path === "/meta" ||
    req.path === "/health" ||
    req.path.startsWith("/public");
  if (open) return next();
  return requireAuth(req, res, next);
});

/* ---------------- Owner: token pool ---------------- */

app.get(
  "/api/tokens",
  ah(async (req, res) => {
    res.json({ tokens: await db.listTokens(), pool: await db.poolStatus() });
  })
);

app.post(
  "/api/tokens",
  ah(async (req, res) => {
    const secret = String(req.body?.token || "").trim();
    const label = String(req.body?.label || "").trim().slice(0, 40);
    if (secret.length < 20) {
      return res.status(400).json({ error: "That does not look like a valid deploy token." });
    }
    let info;
    try {
      info = await rw.checkToken(secret);
    } catch (err) {
      return res.status(400).json({ error: leakFree(err.message) });
    }
    const id = await db.addToken({
      label: label || info.email || "Deploy token",
      secret,
      email: info.email,
      kind: info.kind,
      note: info.note,
      maxDeployments: req.body?.maxDeployments,
      priority: req.body?.priority,
    });
    res.json({ ok: true, id, info, pool: await db.poolStatus() });
  })
);

app.patch(
  "/api/tokens/:id",
  ah(async (req, res) => {
    const ok = await db.updateToken(req.params.id, {
      label: req.body?.label,
      active: req.body?.active,
      maxDeployments: req.body?.maxDeployments,
      priority: req.body?.priority,
    });
    res.json({ ok, tokens: await db.listTokens(), pool: await db.poolStatus() });
  })
);

app.post(
  "/api/tokens/:id/check",
  ah(async (req, res) => {
    const secret = await db.getTokenSecret(req.params.id);
    if (!secret) return res.status(404).json({ error: "Token not found" });
    try {
      const info = await rw.checkToken(secret);
      await db.markTokenOk(req.params.id, info);
      res.json({ ok: true, info, tokens: await db.listTokens(), pool: await db.poolStatus() });
    } catch (err) {
      await db.markTokenError(req.params.id, leakFree(err.message));
      res.status(400).json({ error: leakFree(err.message), tokens: await db.listTokens() });
    }
  })
);

app.delete(
  "/api/tokens/:id",
  ah(async (req, res) => {
    res.json({ ok: await db.removeToken(req.params.id), pool: await db.poolStatus() });
  })
);

/* ---------------- Owner: who deployed what ---------------- */

app.get(
  "/api/overview",
  ah(async (req, res) => {
    const live = [...jobs.jobs.values()].map(jobs.publicJob);
    res.json(await db.overview(live));
  })
);

app.get(
  "/api/users",
  ah(async (req, res) => {
    res.json({ users: await db.listUsers() });
  })
);

app.post(
  "/api/users/:key/ban",
  ah(async (req, res) => {
    await db.setUserBanned(req.params.key, Boolean(req.body?.banned));
    res.json({ ok: true, users: await db.listUsers() });
  })
);

app.delete(
  "/api/users/:key",
  ah(async (req, res) => {
    await db.removeUser(req.params.key);
    res.json({ ok: true, users: await db.listUsers() });
  })
);

/* ---------------- Owner: Railway projects ---------------- */

async function anyTokenSecret(explicitId) {
  if (explicitId) {
    const secret = await db.getTokenSecret(String(explicitId));
    if (secret) return secret;
  }
  const tokens = await db.listTokens();
  for (const token of tokens) {
    if (!token.active || token.status === "error") continue;
    const secret = await db.getTokenSecret(token.id);
    if (secret) return secret;
  }
  return null;
}

const ACCOUNT_RETRY_RE =
  /not authorized|limit exceeded|upgrade to provision|provision more resources|We limited this workspace|unusual activity/i;

async function withAnyToken(explicitId, fn) {
  const candidates = [];
  const push = (id, secret) => {
    if (id && secret && !candidates.some((c) => c.secret === secret)) candidates.push({ id, secret });
  };
  if (explicitId) push(String(explicitId), await db.getTokenSecret(String(explicitId)));
  for (const token of await db.listTokens()) {
    if (!token.active || token.status === "error") continue;
    push(token.id, await db.getTokenSecret(token.id));
  }
  if (!candidates.length) {
    const err = new Error("Add a deploy token to the pool first");
    err.status = 400;
    throw err;
  }
  let lastError = null;
  for (const candidate of candidates) {
    try {
      return await fn(candidate.secret);
    } catch (err) {
      lastError = err;
      if (!ACCOUNT_RETRY_RE.test(String(err.message || ""))) throw err;
      db.markTokenError(candidate.id, leakFree(err.message)).catch(() => {});
    }
  }
  throw lastError;
}

app.get(
  "/api/host/projects",
  ah(async (req, res) => {
    const tokens = (await db.listTokens()).filter((t) => t.active && t.status !== "error");
    if (!tokens.length) return res.status(400).json({ error: "Add a deploy token to the pool first" });
    const projects = [];
    const seen = new Set();
    let lastError = null;
    for (const token of tokens) {
      const secret = await db.getTokenSecret(token.id);
      if (!secret) continue;
      try {
        for (const project of await rw.listProjects(secret)) {
          if (!project.id || seen.has(project.id)) continue;
          seen.add(project.id);
          projects.push({ ...project, tokenLabel: token.label });
        }
      } catch (err) {
        lastError = err;
      }
    }
    if (!projects.length && lastError) throw lastError;
    res.json({ projects });
  })
);

app.get(
  "/api/host/projects/:id/variables",
  ah(async (req, res) => {
    const data = await withAnyToken(req.query.tokenId, async (secret) => {
      const info = await rw.projectInfo(secret, req.params.id);
      const envId = String(req.query.environmentId || "") || info.environments[0]?.id;
      if (!envId) {
        const err = new Error("No environment on this project.");
        err.status = 400;
        throw err;
      }
      const variables = await rw.getVariables(secret, {
        projectId: req.params.id,
        environmentId: envId,
        serviceId: String(req.query.serviceId || "") || undefined,
      });
      return { environmentId: envId, variables };
    });
    res.json({ ok: true, ...data });
  })
);

app.post(
  "/api/host/projects/:id/variables",
  ah(async (req, res) => {
    const variables = {};
    for (const [key, value] of Object.entries(req.body?.variables || {})) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) continue;
      variables[key] = String(value ?? "").slice(0, 4000);
    }
    const count = await withAnyToken(req.body?.tokenId, async (secret) => {
      const info = await rw.projectInfo(secret, req.params.id);
      const envId = String(req.body?.environmentId || "") || info.environments[0]?.id;
      if (!envId) {
        const err = new Error("No environment on this project.");
        err.status = 400;
        throw err;
      }
      await rw.upsertVariables(secret, {
        projectId: req.params.id,
        environmentId: envId,
        serviceId: String(req.body?.serviceId || "") || undefined,
        variables,
        skipDeploys: false,
      });
      return Object.keys(variables).length;
    });
    res.json({ ok: true, count });
  })
);

app.get(
  "/api/host/deployments/:id/logs",
  ah(async (req, res) => {
    const limit = Math.min(500, Number(req.query.limit) || 250);
    const logs = await withAnyToken(req.query.tokenId, (secret) =>
      rw.deploymentLogs(secret, req.params.id, limit)
    );
    res.json({ ok: true, logs });
  })
);

app.get(
  "/api/host/projects/:id",
  ah(async (req, res) => {
    const project = await withAnyToken(req.query.tokenId, (secret) => rw.projectInfo(secret, req.params.id));
    const envId = project.environments[0]?.id;
    const withDeployments = [];
    for (const service of project.services) {
      let latest = [];
      try {
        latest = await withAnyToken(req.query.tokenId, (secret) =>
          rw.listDeployments(secret, {
            projectId: project.id,
            serviceId: service.id,
            environmentId: envId,
            first: 3,
          })
        );
      } catch {
        /* ignore per-service errors */
      }
      let publicUrl = latest[0]?.url || latest[0]?.staticUrl || "";
      if (!publicUrl && envId) {
        try {
          const domain = await withAnyToken(req.query.tokenId, (secret) =>
            rw.serviceDomains(secret, { projectId: project.id, environmentId: envId, serviceId: service.id })
          );
          if (domain) publicUrl = `https://${domain}`;
        } catch {
          /* ignore */
        }
      }
      withDeployments.push({
        ...service,
        deployments: latest,
        publicUrl: publicUrl ? (/^https?:\/\//i.test(publicUrl) ? publicUrl : `https://${publicUrl}`) : "",
      });
    }
    res.json({
      project: {
        ...project,
        services: withDeployments,
      },
    });
    rememberAppLinks({ ...project, services: withDeployments });
  })
);

app.delete(
  "/api/host/projects/:id",
  ah(async (req, res) => {
    await withAnyToken(req.query.tokenId, (secret) => rw.deleteProject(secret, req.params.id));
    res.json({ ok: true });
  })
);

/* ---------------- Owner: create project, add services, read logs ---------------- */

app.post(
  "/api/host/projects",
  ah(async (req, res) => {
    const name = normalizeName(req.body?.name);
    if (!name) return res.status(400).json({ error: "Project name needs 2-60 characters." });
    const project = await withAnyToken(req.body?.tokenId, (secret) => rw.createProject(secret, name));
    res.json({ ok: true, project });
  })
);

app.post(
  "/api/host/projects/:id/services",
  ah(async (req, res) => {
    const kind = String(req.body?.kind || "");
    const projectId = String(req.params.id);
    const result = await withAnyToken(req.body?.tokenId, async (secret) => {
      let environmentId = String(req.body?.environmentId || "");
      if (!environmentId) {
        const info = await rw.projectInfo(secret, projectId);
        environmentId = info.environments[0]?.id || "";
        if (!environmentId) {
          const err = new Error("No environment on this project.");
          err.status = 400;
          throw err;
        }
      }
      const created = await provision.addService(secret, {
        kind,
        projectId,
        environmentId,
        database: req.body?.database,
        image: req.body?.image,
        repo: req.body?.repo,
        branch: req.body?.branch,
        name: String(req.body?.name || "").trim().slice(0, 60),
        mountPath: req.body?.mountPath,
        serviceId: String(req.body?.serviceId || "") || undefined,
        region: req.body?.region,
        code: typeof req.body?.code === "string" ? req.body.code.slice(0, 100000) : "",
        cron: String(req.body?.cron || "").slice(0, 80),
        http: Boolean(req.body?.http),
        serverless: req.body?.serverless !== false,
      });
      return { environmentId, created };
    });
    res.json({ ok: true, ...result });
  })
);

app.get(
  "/api/host/projects/:id/services/:serviceId/deployments",
  ah(async (req, res) => {
    const projectId = String(req.params.id);
    const serviceId = String(req.params.serviceId);
    const limit = Math.min(30, Number(req.query.limit) || 12);
    const deployments = await withAnyToken(req.query.tokenId, async (secret) => {
      let environmentId = String(req.query.environmentId || "");
      if (!environmentId) {
        const info = await rw.projectInfo(secret, projectId);
        environmentId = info.environments[0]?.id || "";
      }
      return rw.listDeployments(secret, { projectId, serviceId, environmentId, first: limit });
    });
    res.json({ ok: true, deployments });
  })
);

app.get(
  "/api/host/projects/:id/services/:serviceId/source",
  ah(async (req, res) => {
    const data = await withAnyToken(req.query.tokenId, async (secret) => {
      let environmentId = String(req.query.environmentId || "");
      if (!environmentId) {
        const info = await rw.projectInfo(secret, req.params.id);
        environmentId = info.environments[0]?.id || "";
      }
      return provision.getFunctionSource(secret, {
        environmentId,
        serviceId: String(req.params.serviceId),
      });
    });
    res.json({ ok: true, ...data });
  })
);

app.post(
  "/api/host/projects/:id/services/:serviceId/source",
  ah(async (req, res) => {
    const code = typeof req.body?.code === "string" ? req.body.code : "";
    if (!code.trim()) return res.status(400).json({ error: "Function source cannot be empty." });
    const result = await withAnyToken(req.body?.tokenId, async (secret) => {
      let environmentId = String(req.body?.environmentId || "");
      if (!environmentId) {
        const info = await rw.projectInfo(secret, req.params.id);
        environmentId = info.environments[0]?.id || "";
      }
      return provision.updateFunctionSource(secret, {
        environmentId,
        serviceId: String(req.params.serviceId),
        code,
        cron: String(req.body?.cron || ""),
      });
    });
    res.json({ ok: true, ...result });
  })
);

app.get(
  "/api/host/projects/:id/services/:serviceId/metrics",
  ah(async (req, res) => {
    const minutes = Math.min(180, Math.max(5, Number(req.query.minutes) || 60));
    const sampleRateSeconds = minutes > 60 ? 120 : 60;
    const endDate = new Date();
    const startDate = new Date(endDate.getTime() - minutes * 60 * 1000);
    const measurements = ["CPU_USAGE", "MEMORY_USAGE_GB", "NETWORK_RX_GB", "NETWORK_TX_GB"];
    const rows = await withAnyToken(req.query.tokenId, async (secret) => {
      let environmentId = String(req.query.environmentId || "");
      if (!environmentId) {
        const info = await rw.projectInfo(secret, req.params.id);
        environmentId = info.environments[0]?.id || "";
      }
      return rw.metrics(secret, {
        projectId: String(req.params.id),
        environmentId,
        serviceId: String(req.params.serviceId),
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString(),
        measurements,
        sampleRateSeconds,
      });
    });
    const series = {};
    for (const row of rows) {
      series[row.measurement] = (row.values || [])
        .filter((point) => Number.isFinite(point?.value) && Number.isFinite(point?.ts))
        .map((point) => ({ ts: point.ts * 1000, value: point.value }));
    }
    res.json({ ok: true, windowMinutes: minutes, sampleRateSeconds, series });
  })
);

app.get(
  "/api/host/logs",
  ah(async (req, res) => {
    const kind = String(req.query.kind || "deploy");
    const deploymentId = String(req.query.deploymentId || "");
    const lines = Math.min(500, Number(req.query.lines) || 300);
    let rows = [];
    let cliError = null;
    try {
      rows = await withAnyToken(req.query.tokenId, (secret) =>
        provision.deploymentLogs(secret, {
          kind,
          projectId: String(req.query.projectId || ""),
          serviceId: String(req.query.serviceId || ""),
          environmentId: String(req.query.environmentId || ""),
          deploymentId,
          lines,
        })
      );
    } catch (err) {
      cliError = err;
    }
    if (!rows.length && deploymentId && (kind === "deploy" || kind === "build")) {
      try {
        rows = await withAnyToken(req.query.tokenId, (secret) =>
          rw.deploymentLogs(secret, deploymentId, lines)
        );
      } catch {
        /* keep the original engine error below */
      }
    }
    if (!rows.length && cliError) {
      const message = String(cliError.message || "");
      if (/does not have an associated build|no logs|not found|deployment not found/i.test(message)) {
        return res.json({ ok: true, logs: [], note: message });
      }
      throw cliError;
    }
    res.json({ ok: true, logs: rows });
  })
);

/* ---------------- Database management (owner) ---------------- */

app.get(
  "/api/db/status",
  ah(async (req, res) => {
    res.json(await db.dbStatus());
  })
);

app.get(
  "/api/db/active-url",
  ah(async (req, res) => {
    const url = db.activeUrl();
    if (!url) return res.status(404).json({ error: "No stored MongoDB URL." });
    res.json({ ok: true, url });
  })
);

app.post(
  "/api/db/urls",
  ah(async (req, res) => {
    res.json(
      await db.addDbUrl({
        label: req.body?.label,
        url: req.body?.url,
      })
    );
  })
);

app.post(
  "/api/db/urls/:id/test",
  ah(async (req, res) => {
    res.json(await db.testDbUrl(req.params.id));
  })
);

app.post(
  "/api/db/urls/:id/activate",
  ah(async (req, res) => {
    res.json(await db.activateDbUrl(req.params.id));
  })
);

app.delete(
  "/api/db/urls/:id",
  ah(async (req, res) => {
    res.json({ ok: true, status: await db.removeDbUrl(req.params.id) });
  })
);

/* ---------------- Owner deploys (pool or chosen token) ---------------- */

app.post(
  "/api/deploy/zip",
  upload.single("file"),
  ah(async (req, res) => {
    let keep = false;
    try {
      if (!req.file) return res.status(400).json({ error: "Attach a .zip file to deploy." });
      const projectName = normalizeName(req.body?.projectName);
      if (!projectName) {
        return res.status(400).json({ error: "Project name needs 2-60 characters (letters, numbers, - or _)." });
      }
      const pool = await db.poolStatus();
      if (!pool.free) return res.status(503).json({ error: "Every token slot is busy right now." });
      try {
        await probeZip(req.file.path);
      } catch (zipErr) {
        return res.status(400).json({ error: zipErr.message });
      }

      const job = jobs.createJob({
        type: "zip",
        name: projectName,
        projectName,
        preferredTokenId: String(req.body?.tokenId || ""),
        zipPath: req.file.path,
        envVars: parseEnv(req.body?.env),
        via: "owner",
        userName: "Owner",
      });
      keep = true;
      res.json({ ok: true, job: jobs.publicJob(job) });
    } finally {
      if (req.file?.path && !keep) fs.rmSync(req.file.path, { force: true });
    }
  })
);

app.post(
  "/api/deploy/github",
  ah(async (req, res) => {
    const projectName = normalizeName(req.body?.projectName);
    const repo = normalizeRepo(req.body?.repo);
    const branch = String(req.body?.branch || "").trim().slice(0, 100);
    if (!projectName) return res.status(400).json({ error: "Project name needs 2-60 characters." });
    if (!repo) return res.status(400).json({ error: "Use owner/repo or a github.com URL." });
    const pool = await db.poolStatus();
    if (!pool.free) return res.status(503).json({ error: "Every token slot is busy right now." });

    const job = jobs.createJob({
      type: "github",
      name: projectName,
      projectName,
      repo,
      branch,
      preferredTokenId: String(req.body?.tokenId || ""),
      envVars: parseEnv(req.body?.env),
      via: "owner",
      userName: "Owner",
    });
    res.json({ ok: true, job: jobs.publicJob(job) });
  })
);

/* ---------------- Owner: jobs ---------------- */

app.get(
  "/api/jobs",
  ah(async (req, res) => {
    const live = [...jobs.jobs.values()].map(jobs.publicJob);
    const seen = new Set(live.map((j) => j.id));
    const history = (await db.listDeployments())
      .filter((d) => !seen.has(d.id))
      .map(({ accessHash, logs, ...rest }) => rest);
    const merged = [...live, ...history].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    res.json({ jobs: merged });
  })
);

/* Rebuild deployment rows from the cloud projects that still exist, so the
   Deployments tab never looks empty after the local cache is wiped. */
app.post(
  "/api/host/sync-deployments",
  ah(async (req, res) => {
    const tokens = (await db.listTokens()).filter((t) => t.active && t.status !== "error");
    const existing = await db.listDeployments();
    const known = new Set(existing.map((d) => d.projectId).filter(Boolean));
    let created = 0;
    for (const token of tokens) {
      const secret = await db.getTokenSecret(token.id);
      if (!secret) continue;
      let projects = [];
      try {
        projects = await rw.listProjects(secret);
      } catch {
        continue;
      }
      for (const project of projects) {
        if (!project.id || known.has(project.id)) continue;
        let url = "";
        try {
          const info = await rw.projectInfo(secret, project.id);
          const envId = info.environments[0]?.id;
          for (const svc of info.services || []) {
            try {
              const deps = await rw.listDeployments(secret, {
                projectId: project.id,
                serviceId: svc.id,
                environmentId: envId,
                first: 1,
              });
              url = deps[0]?.url || deps[0]?.staticUrl || "";
            } catch {
              /* keep looking */
            }
            if (!url && envId) {
              try {
                const domain = await rw.serviceDomains(secret, {
                  projectId: project.id,
                  environmentId: envId,
                  serviceId: svc.id,
                });
                if (domain) url = `https://${domain}`;
              } catch {
                /* keep looking */
              }
            }
            if (url) break;
          }
        } catch {
          /* no services readable */
        }
        const publicUrl = url ? (/^https?:\/\//i.test(url) ? url : `https://${url}`) : "";
        await db.addDeployment({
          id: project.id,
          projectId: project.id,
          projectName: project.name,
          name: project.name,
          type: "import",
          status: "success",
          deploymentUrl: publicUrl,
          tokenId: token.id,
          tokenLabel: token.label,
          via: "owner",
          userName: "Owner",
          createdAt: project.createdAt || new Date().toISOString(),
          logs: [],
        });
        known.add(project.id);
        created += 1;
      }
    }
    res.json({ ok: true, created });
  })
);

app.get(
  "/api/jobs/:id",
  ah(async (req, res) => {
    const job = jobs.jobs.get(req.params.id);
    if (job) return res.json({ job: { ...jobs.publicJob(job), logs: job.logs } });
    const history = await db.findDeployment(req.params.id);
    if (!history) return res.status(404).json({ error: "Job not found" });
    const { accessHash, ...safe } = history;
    res.json({ job: safe });
  })
);

app.get("/api/jobs/:id/stream", (req, res) => {
  const job = jobs.jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found" });
  jobs.stream(job, res);
});

app.post("/api/jobs/:id/cancel", (req, res) => {
  const job = jobs.jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json({ ok: jobs.cancelJob(job) });
});

app.delete(
  "/api/jobs/:id",
  ah(async (req, res) => {
    const live = jobs.jobs.get(req.params.id);
    const record = live ? jobs.publicJob(live) : await db.findDeployment(req.params.id);
    if (!record) return res.status(404).json({ error: "Job not found" });
    if (live) jobs.cancelJob(live);
    let projectDeleted = false;
    if (record.projectId) {
      try {
        await withAnyToken("", (secret) => rw.deleteProject(secret, record.projectId));
        projectDeleted = true;
      } catch (err) {
        return res.status(502).json({ error: `Could not delete the app: ${leakFree(err.message)}` });
      }
    }
    if (live) jobs.jobs.delete(req.params.id);
    await db.removeDeployment(req.params.id);
    res.json({ ok: true, projectDeleted });
  })
);

function parseEnv(text) {
  const out = {};
  const lines = String(text || "").split(/\r?\n/);
  let count = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) continue;
    out[key] = value.slice(0, 4000);
    if (++count >= 100) break;
  }
  return out;
}

function normalizeName(value) {
  const name = String(value || "")
    .replace(/[\u0000-\u001f<>{}$`]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 60);
  return /^[A-Za-z0-9][A-Za-z0-9._-]{1,59}$/.test(name) ? name : "";
}

function normalizeRepo(value) {
  let raw = String(value || "").trim().replace(/\.git$/i, "");
  raw = raw.replace(/^https?:\/\/(www\.)?github\.com\//i, "");
  raw = raw.replace(/\/+$/, "");
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw) ? raw : "";
}

/* Compress the console bundle and let browsers keep it between visits. */
function gzipAssets(req, res, next) {
  if (!/\bgzip\b/i.test(req.headers["accept-encoding"] || "")) return next();
  const chunks = [];
  const end = res.end.bind(res);
  const push = (chunk, encoding) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8"));
  };
  res.write = (chunk, encoding, done) => {
    push(chunk, encoding);
    if (typeof encoding === "function") encoding();
    else if (typeof done === "function") done();
    return true;
  };
  res.end = (chunk, encoding, done) => {
    if (typeof chunk === "function") {
      done = chunk;
      chunk = null;
      encoding = undefined;
    }
    push(chunk, encoding);
    const cb = typeof encoding === "function" ? encoding : done;
    const body = Buffer.concat(chunks);
    if (body.length > 1024 && res.statusCode === 200 && !res.getHeader("content-encoding")) {
      const gz = zlib.gzipSync(body);
      res.setHeader("content-encoding", "gzip");
      res.setHeader("vary", "Accept-Encoding");
      res.setHeader("content-length", gz.length);
      return end(gz, cb);
    }
    return end(body, cb);
  };
  next();
}
app.use(["/css", "/js"], gzipAssets);

app.use(
  express.static(path.join(config.ROOT, "public"), {
    extensions: ["html"],
    maxAge: "7d",
    setHeaders(res, filePath) {
      if (/\.html$/i.test(filePath)) res.setHeader("Cache-Control", "no-cache");
    },
  })
);

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  res.sendFile(path.join(config.ROOT, "public", "index.html"));
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? `ZIP is bigger than ${config.MAX_ZIP_MB} MB.`
        : `Upload failed: ${err.message}`;
    return res.status(400).json({ error: message });
  }
  if (err && /Only \.zip/.test(err.message || "")) {
    return res.status(400).json({ error: err.message });
  }
  const status = err?.status || 500;
  if (status >= 500) console.error("API error:", err);
  res.status(status).json({ error: leakFree(err?.message) || "Something went wrong" });
});

async function main() {
  await backup.restoreIfEmpty();
  db.refreshFromDisk();
  await db.init();
  await jobs.recover();
  jobs.setRunner(deploy.runJob);
  const status = await db.dbStatus();

  app.listen(config.PORT, "0.0.0.0", () => {
    const line = "─".repeat(52);
    console.log(`\n${line}`);
    console.log("  👻 GHOST HOST  —  free deploy panel");
    console.log(`  Local:   http://localhost:${config.PORT}`);
    console.log(`  Version: ${config.VERSION}`);
    console.log(`  Storage: ${status.mode === "mongo" ? "MongoDB" : "local JSON (fallback)"}`);
    console.log(`${line}\n`);
  });

  /* Keep the host from idling out, so visitors never wait on a cold start. */
  const selfUrl = String(process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  if (selfUrl) {
    setInterval(() => {
      fetch(`${selfUrl}/api/health`).catch(() => {});
    }, 9 * 60 * 1000).unref();
  }
}

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));

main().catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});
