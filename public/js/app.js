const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  session: null,
  meta: null,
  publicStatus: null,
  deployType: "zip",
  file: null,
  key: null,
  jobId: null,
  es: null,
  owner: {
    view: "site",
    tab: "projects",
    tokens: [],
    pool: null,
    jobs: [],
    users: [],
    overview: null,
    filter: "all",
    query: "",
    expanded: new Set(),
    type: "zip",
    file: null,
    es: null,
    jobId: null,
    db: null,
    projects: [],
    project: "",
    svc: null,
    deplog: null,
    createKind: "",
  },
};

/* ---------------- helpers ---------------- */

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

const appHref = (id) => `/go/${encodeURIComponent(String(id))}/`;

function timeAgo(iso) {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff)) return "—";
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

function fmtBytes(bytes) {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function statusPill(status) {
  const cls = ["success", "failed", "canceled", "interrupted", "running", "queued"].includes(status) ? status : "";
  const label = status === "interrupted" ? "interrupted" : status || "queued";
  return `<span class="status ${cls}"><i></i>${esc(label)}</span>`;
}

function initials(name) {
  const text = String(name || "")
    .split(/\s+/)
    .map((part) => part[0] || "")
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return text || "G";
}

let toastTimer = null;
function toast(message, bad = false) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.toggle("bad", bad);
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}

async function api(path, { method = "GET", body, form } = {}) {
  const options = { method, headers: {} };
  if (form) {
    options.body = form;
  } else if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, options);
  } catch {
    throw new Error("Can't reach the server. Check your internet connection and try again.");
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    if (res.status === 401) handleUnauthorized();
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function uploadForm(path, form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.upload.onprogress = (event) => {
      if (onProgress && event.lengthComputable) onProgress(event.loaded, event.total);
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
        return;
      }
      if (xhr.status === 401) handleUnauthorized();
      reject(new Error(data?.error || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Upload failed — the connection dropped. Check your internet and try again."));
    xhr.ontimeout = () => reject(new Error("Upload timed out. Try again."));
    xhr.send(form);
  });
}

const FOLDER_ZIP_LIMIT = 400 * 1024 * 1024;

function readDirEntries(reader) {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function collectFolderFiles(entry, prefix, bucket) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    bucket.bytes += file.size;
    if (bucket.bytes > FOLDER_ZIP_LIMIT) {
      throw new Error("That folder is over 400 MB. Please zip it yourself and upload the .zip instead.");
    }
    bucket.files[prefix + entry.name] = new Uint8Array(await file.arrayBuffer());
    return;
  }
  if (!entry.isDirectory || entry.name === ".git" || entry.name === "node_modules") return;
  const reader = entry.createReader();
  for (;;) {
    const batch = await readDirEntries(reader);
    if (!batch.length) break;
    for (const child of batch) await collectFolderFiles(child, prefix + entry.name + "/", bucket);
  }
}

function zipBucket(bucket, zipName) {
  if (!window.fflate) throw new Error("The zip helper did not load. Refresh the page and try again.");
  const names = Object.keys(bucket.files);
  if (!names.length) throw new Error("That folder has no files inside. Pick your project folder instead.");
  return new Promise((resolve, reject) => {
    window.fflate.zip(bucket.files, { level: 6 }, (err, data) => {
      if (err) {
        reject(new Error("Could not zip that folder. Try zipping it yourself and upload the .zip."));
        return;
      }
      resolve(new File([data], zipName.endsWith(".zip") ? zipName : `${zipName}.zip`, { type: "application/zip" }));
    });
  });
}

async function zipFolderEntry(entry, onStatus) {
  onStatus?.(`Zipping folder “${entry.name}”…`);
  const bucket = { files: {}, bytes: 0 };
  await collectFolderFiles(entry, "", bucket);
  onStatus?.(`Packing ${Object.keys(bucket.files).length} files…`);
  return zipBucket(bucket, entry.name);
}

async function zipFolderInput(fileList) {
  const bucket = { files: {}, bytes: 0 };
  const files = [...fileList].filter((f) => f.size || f.name);
  if (!files.length) throw new Error("That folder has no files inside.");
  const root = (files[0].webkitRelativePath || "").split("/")[0] || `upload-${Date.now()}`;
  for (const file of files) {
    bucket.bytes += file.size;
    if (bucket.bytes > FOLDER_ZIP_LIMIT) {
      throw new Error("That folder is over 400 MB. Please zip it yourself and upload the .zip instead.");
    }
    bucket.files[file.webkitRelativePath || file.name] = new Uint8Array(await file.arrayBuffer());
  }
  return zipBucket(bucket, root);
}

function handleUnauthorized() {
  if (state.owner.view === "console") {
    closeConsole();
    showLogin("Session expired. Sign in again.");
  }
}

/* ---------------- log viewer ---------------- */

const TERM_LIMIT = 1200;

const logTime = (iso) => new Date(iso || Date.now()).toLocaleTimeString([], { hour12: false });

function closeLogBlock(block, state) {
  if (!block) return;
  const chip = block.querySelector(".log-state");
  if (chip && chip.classList.contains("running")) {
    let next = state;
    if (next === "done" && block.querySelector(".l-error")) next = "failed";
    chip.textContent = next;
    chip.className = `log-state ${next}`;
  }
  const dot = block.querySelector(".log-dot");
  if (dot) {
    let next = state;
    if (next === "done" && block.querySelector(".l-error")) next = "failed";
    dot.className = `log-dot ${next}`;
  }
}

function finishLogs(el, status) {
  const blocks = el.querySelectorAll(".log-block");
  const last = blocks[blocks.length - 1];
  if (!last) return;
  const state = status === "success" ? "success" : status === "failed" ? "failed" : "stopped";
  closeLogBlock(last, state);
}

function trimLogs(el) {
  const rows = el.querySelectorAll(".ln");
  const extra = rows.length - TERM_LIMIT;
  if (extra <= 0) return;
  for (let i = 0; i < extra; i += 1) rows[i].remove();
  el.querySelectorAll(".log-block").forEach((block) => {
    if (!block.querySelector(".ln") && block !== el.lastElementChild) block.remove();
  });
}

function termLine(el, line) {
  const auto = $("#autoscroll");
  if (line.level === "section") {
    closeLogBlock(el.lastElementChild, "done");
    const block = document.createElement("div");
    block.className = "log-block";
    block.innerHTML =
      `<div class="log-head"><span class="log-dot"></span><span class="log-title">${esc(line.message || "Build")}</span>` +
      `<span class="log-time">${esc(logTime(line.t))}</span><span class="log-state running">running</span></div>` +
      `<div class="log-lines"></div>`;
    el.appendChild(block);
  } else {
    const last = el.lastElementChild;
    const host = last && last.classList.contains("log-block") ? last.querySelector(".log-lines") : el;
    const row = document.createElement("div");
    row.className = "ln";
    row.innerHTML = `<span class="t">${esc(logTime(line.t))}</span><span class="m l-${esc(line.level || "info")}">${esc(line.message || "")}</span>`;
    host.appendChild(row);
    if (line.level === "error") {
      closeLogBlock(el.lastElementChild, "failed");
    }
  }
  trimLogs(el);
  if (!auto || auto.checked) el.scrollTop = el.scrollHeight;
}

function termNote(el, text) {
  const row = document.createElement("div");
  row.className = "ln ln-sys";
  row.innerHTML = `<span class="l-sys">${esc(text)}</span>`;
  el.appendChild(row);
  el.scrollTop = el.scrollHeight;
}

/* ---------------- public site ---------------- */

function setPoolUI(pool) {
  if (!pool) return;
  const free = pool.free || 0;
  const pill = $("#pool-pill");
  pill.classList.toggle("off", free === 0);
  $("#pool-free").textContent = free;
  const cPill = $("#c-pool-pill");
  if (cPill) {
    cPill.classList.toggle("off", free === 0);
    $("#c-pool-free").textContent = free;
  }
  const chip = $("#slot-chip");
  chip.classList.toggle("off", free === 0);
  $("#slot-chip-text").textContent =
    free > 0 ? `${free} slot${free === 1 ? "" : "s"} free` : pool.tokens === 0 ? "pool has no tokens" : "all slots busy";
  $("#stat-slots").textContent = free;
  const btn = $("#btn-deploy");
  if (btn && !btn.dataset.busy) {
    btn.disabled = free === 0;
    btn.style.opacity = free === 0 ? "0.55" : "";
  }
  $("#deploy-limit").textContent = state.meta
    ? `Limit: ${state.meta.publicLimitPerHour} deploys per hour · builds time out at ${state.meta.deployTimeoutMin} min.`
    : "";
}

async function loadPublic() {
  try {
    const data = await api("/api/public/status");
    state.publicStatus = data;
    setPoolUI(data.pool);
    $("#stat-deploys").textContent = data.stats.deploys;
    $("#stat-builders").textContent = data.stats.builders;
    $("#stat-live").textContent = data.stats.live;
    renderRecent(data.recent || []);
  } catch {
    /* keep last known numbers */
  }
}

function renderRecent(rows) {
  const wrap = $("#recent-list");
  const empty = $("#recent-empty");
  if (!rows.length) {
    wrap.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  wrap.innerHTML = rows
    .map(
      (row) => `
      <div class="build-row">
        <span class="name">${esc(row.name)}</span>
        <span class="muted">${esc(row.user || "Guest")}</span>
        <span class="mono">${row.type === "github" ? "GitHub" : "ZIP"}</span>
        ${statusPill(row.status)}
        <span class="when">${esc(timeAgo(row.createdAt))}</span>
      </div>`
    )
    .join("");
}

function setDeployType(type) {
  state.deployType = type;
  $$(".seg-btn[data-type]").forEach((btn) => {
    const active = btn.dataset.type === type;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  });
  $$("[data-pane]").forEach((pane) => {
    pane.hidden = pane.dataset.pane !== type;
  });
}

function setPublicFile(file) {
  state.file = file || null;
  const meta = $("#file-meta");
  const drop = $("#dz");
  if (!state.file) {
    meta.hidden = true;
    drop.hidden = false;
    return;
  }
  $("#file-name").textContent = state.file.name;
  $("#file-size").textContent = fmtBytes(state.file.size);
  meta.hidden = false;
  drop.hidden = true;
  const project = $("#deploy-project");
  if (!project.value.trim()) {
    project.value = state.file.name.replace(/\.zip$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
  }
}

function bindDropzone({ zone, input, onPick, onClear }) {
  const dz = $(zone);
  const fileInput = $(input);
  dz.addEventListener("click", () => fileInput.click());
  dz.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      fileInput.click();
    }
  });
  ["dragenter", "dragover"].forEach((name) =>
    dz.addEventListener(name, (event) => {
      event.preventDefault();
      dz.classList.add("is-over");
    })
  );
  ["dragleave", "drop"].forEach((name) =>
    dz.addEventListener(name, (event) => {
      event.preventDefault();
      dz.classList.remove("is-over");
    })
  );
  dz.addEventListener("drop", async (event) => {
    const items = event.dataTransfer?.items ? [...event.dataTransfer.items] : [];
    const entries = items.map((item) => (item.webkitGetAsEntry ? item.webkitGetAsEntry() : null)).filter(Boolean);
    const folder = entries.find((entry) => entry.isDirectory);
    if (folder) {
      try {
        onPick(await zipFolderEntry(folder, (text) => toast(text)));
      } catch (err) {
        toast(err.message, true);
      }
      return;
    }
    const file = event.dataTransfer?.files?.[0];
    if (file) onPick(file);
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) onPick(file);
  });
  return { onClear };
}

function wirePublic() {
  $$(".seg-btn[data-type]").forEach((btn) =>
    btn.addEventListener("click", () => setDeployType(btn.dataset.type))
  );

  bindDropzone({
    zone: "#dz",
    input: "#file",
    onPick: (file) => {
      if (!/\.zip$/i.test(file.name)) {
        $("#deploy-error").textContent = "Only .zip archives are accepted.";
        return;
      }
      $("#deploy-error").textContent = "";
      setPublicFile(file);
    },
  });
  $("#file-remove").addEventListener("click", () => {
    setPublicFile(null);
    $("#file").value = "";
    $("#folder").value = "";
  });
  $("#pick-folder").addEventListener("click", () => $("#folder").click());
  $("#folder").addEventListener("change", async () => {
    const errorEl = $("#deploy-error");
    errorEl.textContent = "";
    const files = $("#folder").files;
    if (!files?.length) return;
    try {
      toast("Zipping your folder…");
      setPublicFile(await zipFolderInput(files));
      toast("Folder zipped — ready to deploy.");
    } catch (err) {
      errorEl.textContent = err.message;
      toast(err.message, true);
    } finally {
      $("#folder").value = "";
    }
  });

  $("#gh-repo").addEventListener("input", () => {
    const project = $("#deploy-project");
    if (!project.value.trim()) {
      const raw = $("#gh-repo").value.trim().replace(/^https?:\/\/[^/]+\//, "");
      const repo = raw.split("/")[1] || "";
      if (repo) project.value = repo.replace(/\.git$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
    }
  });

  const stored = localStorage.getItem("ghost_name");
  if (stored) $("#deploy-name").value = stored;

  $("#btn-deploy").addEventListener("click", startPublicDeploy);
  $("#btn-stop").addEventListener("click", () => stopPublicJob());
  $("#btn-refresh-recent").addEventListener("click", loadPublic);
  $("#btn-console").addEventListener("click", () => {
    if (state.session?.authed) openConsole();
    else showLogin();
  });
}

async function startPublicDeploy() {
  const error = $("#deploy-error");
  error.textContent = "";
  const name = $("#deploy-name").value.trim();
  if (name.length < 2) {
    error.textContent = "Enter your name (at least 2 characters) so the owner knows who deployed.";
    $("#deploy-name").focus();
    return;
  }
  const projectName = $("#deploy-project").value.trim();
  if (!projectName) {
    error.textContent = "Give the project a name.";
    $("#deploy-project").focus();
    return;
  }
  if (state.deployType === "zip" && !state.file) {
    error.textContent = "Choose a .zip file first.";
    return;
  }
  if (state.deployType === "github" && !$("#gh-repo").value.trim()) {
    error.textContent = "Paste a GitHub repository.";
    return;
  }

  localStorage.setItem("ghost_name", name);
  const button = $("#btn-deploy");
  button.disabled = true;
  button.dataset.busy = "1";
  button.textContent = state.deployType === "zip" ? "Uploading…" : "Starting…";

  try {
    let data;
    if (state.deployType === "zip") {
      const form = new FormData();
      form.append("file", state.file);
      form.append("projectName", projectName);
      form.append("username", name);
      form.append("env", $("#deploy-env").value);
      data = await uploadForm("/api/public/deploy/zip", form, (loaded, total) => {
        button.textContent = `Uploading… ${Math.min(99, Math.round((loaded / total) * 100))}%`;
      });
    } else {
      data = await api("/api/public/deploy/github", {
        method: "POST",
        body: {
          projectName,
          username: name,
          repo: $("#gh-repo").value.trim(),
          branch: $("#gh-branch").value.trim(),
          env: $("#deploy-env").value,
        },
      });
    }
    state.key = data.key;
    openLiveJob(data.job);
    loadPublic();
  } catch (err) {
    error.textContent = err.message;
    if (err.status === 503) toast("All slots busy — try again in a few minutes.", true);
  } finally {
    delete button.dataset.busy;
    button.disabled = false;
    button.textContent = "Deploy now";
  }
}

function openLiveJob(job) {
  state.jobId = job.id;
  $("#live").hidden = false;
  $("#live-project").textContent = job.projectName || job.name;
  $("#live-id").textContent = job.id;
  $("#live-term").innerHTML = "";
  $("#btn-stop").hidden = false;
  $("#live-url").hidden = true;
  $("#live").scrollIntoView({ behavior: "smooth", block: "start" });
  applyLiveStatus(job);
  subscribePublic(job.id);
}

function applyLiveStatus(job) {
  const dot = $("#live-dot");
  dot.className = `status-dot ${job.status || ""}`;
  $("#live-stage").textContent = job.stage || job.status || "Queued";
  const url = job.deploymentUrl;
  if (url) {
    $("#live-url").href = appHref(job.id);
    $("#live-url").hidden = false;
  }
  const done = ["success", "failed", "canceled", "interrupted"].includes(job.status);
  $("#btn-stop").hidden = done;
  if (done) {
    finishLogs($("#live-term"), job.status);
    setTimeout(loadPublic, 400);
  }
}

function subscribePublic(id) {
  if (state.es) state.es.close();
  const query = state.key ? `?key=${encodeURIComponent(state.key)}` : "";
  const es = new EventSource(`/api/public/jobs/${id}/stream${query}`);
  state.es = es;
  const term = $("#live-term");

  es.addEventListener("init", (event) => {
    const data = JSON.parse(event.data);
    term.innerHTML = "";
    (data.logs || []).forEach((line) => termLine(term, line));
    if (!data.logs?.length) termNote(term, "Connected. Waiting for the first build line…");
    applyLiveStatus(data);
  });
  es.addEventListener("log", (event) => termLine(term, JSON.parse(event.data)));
  es.addEventListener("status", (event) => {
    const job = JSON.parse(event.data);
    applyLiveStatus(job);
    if (["success", "failed", "canceled", "interrupted"].includes(job.status)) {
      es.close();
      if (state.es === es) state.es = null;
      refreshMyJobs();
    }
  });
  es.onerror = () => {
    es.close();
    if (state.es === es) state.es = null;
  };
}

async function stopPublicJob() {
  if (!state.jobId) return;
  try {
    await api(`/api/public/jobs/${state.jobId}/cancel`, {
      method: "POST",
      body: { key: state.key || "" },
    });
  } catch (err) {
    toast(err.message, true);
  }
}

async function refreshMyJobs() {
  try {
    const data = await api("/api/public/my");
    if (data.user?.name) $("#deploy-name").value = data.user.name;
  } catch {
    /* ignore */
  }
}

/* ---------------- owner: console shell ---------------- */

function setView(view) {
  const consoleEl = $("#console");
  const site = $("#site");
  if (view === "console") {
    site.hidden = true;
    consoleEl.hidden = false;
    document.body.classList.add("console-view");
    window.scrollTo({ top: 0 });
  } else {
    consoleEl.hidden = true;
    site.hidden = false;
    document.body.classList.remove("console-view");
  }
  state.owner.view = view;
}

function openConsole() {
  setView("console");
  if (location.hash !== "#/console") history.replaceState(null, "", "#/console");
  switchTab("projects");
}

function closeConsole() {
  setView("site");
  if (location.hash === "#/console") history.replaceState(null, "", "#");
  if (state.owner.es) {
    state.owner.es.close();
    state.owner.es = null;
  }
}

function switchTab(tab) {
  state.owner.tab = tab;
  $$(".ctab, .ws-ico[data-tab]").forEach((btn) =>
    btn.classList.toggle("is-active", btn.dataset.tab === tab)
  );
  $$(".panel").forEach((panel) => panel.classList.toggle("is-active", panel.dataset.panel === tab));
  closeCreateMenu();
  if (tab === "projects") loadWorkspace();
  if (tab === "overview") loadOverview();
  if (tab === "deploy") loadDeployTokens();
  if (tab === "tokens") loadTokens();
  if (tab === "users") loadUsers();
  if (tab === "deployments") loadJobs();
  if (tab === "database") loadDb();
}

function wireConsole() {
  $$(".ctab, .ws-ico[data-tab]").forEach((btn) =>
    btn.addEventListener("click", () => switchTab(btn.dataset.tab))
  );
  $("#btn-back").addEventListener("click", closeConsole);
  $("#ws-rail-back").addEventListener("click", closeConsole);
  $("#btn-logout").addEventListener("click", async () => {
    await fetch("/api/logout", { method: "POST" });
    state.session = { authed: false };
    closeConsole();
    toast("Signed out.");
  });
  $("#btn-refresh-ov").addEventListener("click", loadOverview);
  $("#btn-refresh-tokens").addEventListener("click", loadTokens);
  $("#btn-refresh-users").addEventListener("click", loadUsers);
  $("#btn-refresh-jobs").addEventListener("click", loadJobs);
  $("#btn-refresh-db").addEventListener("click", loadDb);
  $("#btn-refresh-projects").addEventListener("click", loadWorkspace);

  $$("[data-goto]").forEach((btn) =>
    btn.addEventListener("click", () => switchTab(btn.dataset.goto))
  );

  $("#user-search").addEventListener("input", (event) => {
    state.owner.query = event.target.value.trim().toLowerCase();
    renderUsers();
  });

  $$("#job-filters .filter").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.owner.filter = btn.dataset.filter;
      $$("#job-filters .filter").forEach((other) => other.classList.toggle("is-active", other === btn));
      renderJobs();
    })
  );

  /* owner deploy */
  $$(".seg-btn[data-c-type]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.owner.type = btn.dataset.cType;
      $$(".seg-btn[data-c-type]").forEach((other) => other.classList.toggle("is-active", other === btn));
      $$("[data-c-pane]").forEach((pane) => (pane.hidden = pane.dataset.cPane !== state.owner.type));
    })
  );
  bindDropzone({
    zone: "#cdz",
    input: "#c-file",
    onPick: (file) => {
      if (!/\.zip$/i.test(file.name)) {
        $("#c-deploy-error").textContent = "Only .zip archives are accepted.";
        return;
      }
      state.owner.file = file;
      $("#c-file-name").textContent = file.name;
      $("#c-file-size").textContent = fmtBytes(file.size);
      $("#c-file-meta").hidden = false;
      $("#cdz").hidden = true;
      if (!$("#c-deploy-project").value.trim()) {
        $("#c-deploy-project").value = file.name.replace(/\.zip$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
      }
    },
  });
  $("#c-file-remove").addEventListener("click", () => {
    state.owner.file = null;
    $("#c-file-meta").hidden = true;
    $("#cdz").hidden = false;
    $("#c-file").value = "";
  });
  $("#c-gh-repo").addEventListener("input", () => {
    const target = $("#c-deploy-project");
    if (target.value.trim()) return;
    const repo = $("#c-gh-repo").value.trim().replace(/^https?:\/\/[^/]+\//, "").split("/")[1] || "";
    if (repo) target.value = repo.replace(/\.git$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
  });
  $("#form-owner-deploy").addEventListener("submit", startOwnerDeploy);
  $("#c-stop").addEventListener("click", stopOwnerJob);

  /* token form */
  $("#form-add-token").addEventListener("submit", addToken);
  $("#form-db-url").addEventListener("submit", addDbUrl);

  /* workspace */
  $("#ws-new-project").addEventListener("click", () => {
    if (state.owner.tab !== "projects") switchTab("projects");
    openCreateDialog("project");
  });
  $("#ws-add-btn").addEventListener("click", (event) => {
    event.stopPropagation();
    toggleCreateMenu();
  });
  $("#ws-project-back").addEventListener("click", () => {
    state.owner.project = "";
    loadWorkspace();
  });
  $("#create-menu").addEventListener("click", (event) => event.stopPropagation());
  document.addEventListener("click", closeCreateMenu);
  $$("#create-main [data-add]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const kind = btn.dataset.add;
      if (kind === "database") {
        $("#create-main").hidden = true;
        $("#create-db").hidden = false;
        $("#db-filter").value = "";
        $$("#create-db [data-db]").forEach((row) => (row.hidden = false));
        setTimeout(() => $("#db-filter").focus(), 30);
        return;
      }
      closeCreateMenu();
      if (kind === "zip") {
        switchTab("deploy");
        toast("Drop the ZIP — a new project is created for it automatically.");
        return;
      }
      openCreateDialog(kind);
    })
  );
  $("#db-back").addEventListener("click", () => {
    $("#create-db").hidden = true;
    $("#create-main").hidden = false;
  });
  $("#db-filter").addEventListener("input", (event) => {
    const q = event.target.value.trim().toLowerCase();
    $$("#create-db [data-db]").forEach((row) => {
      row.hidden = q && !row.textContent.toLowerCase().includes(q);
    });
  });
  $$("#create-db [data-db]").forEach((btn) =>
    btn.addEventListener("click", () => {
      closeCreateMenu();
      openCreateDialog("database", { database: btn.dataset.db });
    })
  );

  /* create dialog */
  $("#create-close").addEventListener("click", () => $("#create-modal").close());
  $("#create-cancel").addEventListener("click", () => $("#create-modal").close());
  $("#create-submit").addEventListener("click", submitCreate);

  /* service sheet */
  $("#svc-close").addEventListener("click", () => $("#service-modal").close());
  $("#service-modal").addEventListener("close", () => stopMetricsPoll());
  $$("#svc-tabs [data-svc-tab]").forEach((btn) =>
    btn.addEventListener("click", () => renderServiceTab(btn.dataset.svcTab))
  );

  /* deployment logs */
  $("#deplog-close").addEventListener("click", () => {
    if (state.owner.deplog) clearTimeout(state.owner.deplog.timer);
    $("#deplog-modal").close();
  });
  $$("#deplog-tabs [data-deplog]").forEach((btn) =>
    btn.addEventListener("click", () => renderDeplogTab(btn.dataset.deplog))
  );
  $("#deplog-search").addEventListener("input", filterDeplog);
  $("#deplog-refresh").addEventListener("click", () => {
    if (state.owner.deplog) renderDeplogTab(state.owner.deplog.tab);
  });

  $("#log-close").addEventListener("click", () => {
    closeLogStream();
    $("#log-modal").close();
  });
  $("#vars-close").addEventListener("click", () => $("#vars-modal").close());
  $("#vars-cancel").addEventListener("click", () => $("#vars-modal").close());
  $("#vars-save").addEventListener("click", saveVars);
}

async function startOwnerDeploy(event) {
  event.preventDefault();
  const error = $("#c-deploy-error");
  error.textContent = "";
  const projectName = $("#c-deploy-project").value.trim();
  if (!projectName) {
    error.textContent = "Project name is required.";
    return;
  }
  if (state.owner.type === "zip" && !state.owner.file) {
    error.textContent = "Choose a .zip file.";
    return;
  }
  if (state.owner.type === "github" && !$("#c-gh-repo").value.trim()) {
    error.textContent = "Repository is required.";
    return;
  }
  const button = $("#form-owner-deploy button[type=submit]");
  const buttonLabel = button.textContent;
  button.disabled = true;

  try {
    let data;
    if (state.owner.type === "zip") {
      const form = new FormData();
      form.append("file", state.owner.file);
      form.append("projectName", projectName);
      form.append("env", $("#c-deploy-env").value);
      data = await uploadForm("/api/deploy/zip", form, (loaded, total) => {
        button.textContent = `Uploading… ${Math.min(99, Math.round((loaded / total) * 100))}%`;
      });
    } else {
      data = await api("/api/deploy/github", {
        method: "POST",
        body: {
          projectName,
          repo: $("#c-gh-repo").value.trim(),
          branch: $("#c-gh-branch").value.trim(),
          env: $("#c-deploy-env").value,
        },
      });
    }
    state.owner.file = null;
    $("#c-file-remove").click();
    openOwnerJob(data.job);
    loadOverview();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = buttonLabel;
  }
}

function openOwnerJob(job) {
  state.owner.jobId = job.id;
  $("#c-live-project").textContent = job.projectName || job.name;
  $("#c-live-stage").textContent = job.stage || "Queued";
  $("#c-live-term").innerHTML = "";
  $("#c-stop").hidden = false;
  $("#c-live-url").hidden = true;
  $("#c-live-dot").className = `status-dot ${job.status || ""}`;
  subscribeOwner(job.id);
}

function applyOwnerStatus(job) {
  $("#c-live-dot").className = `status-dot ${job.status || ""}`;
  $("#c-live-stage").textContent = job.stage || job.status;
  if (job.deploymentUrl) {
    $("#c-live-url").href = appHref(job.id);
    $("#c-live-url").hidden = false;
  }
  const done = ["success", "failed", "canceled", "interrupted"].includes(job.status);
  $("#c-stop").hidden = done;
  if (done) finishLogs($("#c-live-term"), job.status);
}

function subscribeOwner(id) {
  if (state.owner.es) state.owner.es.close();
  const es = new EventSource(`/api/jobs/${id}/stream`);
  state.owner.es = es;
  const term = $("#c-live-term");
  es.addEventListener("init", (event) => {
    const data = JSON.parse(event.data);
    term.innerHTML = "";
    (data.logs || []).forEach((line) => termLine(term, line));
    applyOwnerStatus(data);
  });
  es.addEventListener("log", (event) => termLine(term, JSON.parse(event.data)));
  es.addEventListener("status", (event) => {
    const job = JSON.parse(event.data);
    applyOwnerStatus(job);
    if (["success", "failed", "canceled", "interrupted"].includes(job.status)) {
      es.close();
      if (state.owner.es === es) state.owner.es = null;
      loadOverview();
      if (state.owner.tab === "deployments") loadJobs();
    }
  });
}

async function stopOwnerJob() {
  if (!state.owner.jobId) return;
  try {
    await api(`/api/jobs/${state.owner.jobId}/cancel`, { method: "POST" });
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------------- owner: overview ---------------- */

async function loadOverview() {
  try {
    const data = await api("/api/overview");
    state.owner.overview = data;
    state.owner.pool = data.pool;
    $("#ov-builders").textContent = data.users;
    $("#ov-deploys").textContent = data.deployments;
    $("#ov-running").textContent = data.running;
    $("#ov-slots").textContent = data.pool.free;
    $("#ov-slots-note").textContent = `of ${data.pool.capacity} capacity`;
    $("#ov-pool-chip").textContent = `${data.pool.active}/${data.tokens.length} active`;

    const poolList = $("#ov-pool");
    const poolEmpty = $("#ov-pool-empty");
    if (!data.tokens.length) {
      poolList.innerHTML = "";
      poolEmpty.hidden = false;
    } else {
      poolEmpty.hidden = true;
      poolList.innerHTML = data.tokens
        .map((token) => {
          const max = token.maxDeployments || 1;
          const used = Math.min(token.current, max);
          const pct = Math.round((used / max) * 100);
          return `
            <div class="pool-item">
              <div class="pool-top">
                <b>${esc(token.label)}</b>
                <span>${used}/${max}${token.status === "error" ? " · error" : token.active === false ? " · off" : ""}</span>
              </div>
              <div class="bar ${used >= max ? "full" : ""}"><i style="width:${Math.max(3, pct)}%"></i></div>
            </div>`;
        })
        .join("");
    }

    const top = $("#ov-top");
    const topEmpty = $("#ov-top-empty");
    if (!data.topUsers.length) {
      top.innerHTML = "";
      topEmpty.hidden = false;
    } else {
      topEmpty.hidden = true;
      top.innerHTML = data.topUsers
        .map(
          (user, index) => `
          <div class="mini-row">
            <span class="rank">${String(index + 1).padStart(2, "0")}</span>
            <span class="avatar">${esc(initials(user.name))}</span>
            <span class="grow">${esc(user.name)}</span>
            <span class="count">${user.deploys}×</span>
          </div>`
        )
        .join("");
    }

    renderJobsTable($("#ov-table"), data.recent || []);
    setPoolUI(data.pool);
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------------- owner: tokens ---------------- */

function renderPoolChips(pool) {
  const el = $("#pool-chips");
  if (!pool) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = [
    ["Tokens", pool.tokens],
    ["Healthy", pool.healthy],
    ["Slots used", `${pool.used}/${pool.capacity}`],
    ["Free slots", pool.free],
    ["Deploys run", pool.deploys],
  ]
    .map(([label, value]) => `<div class="pool-chip"><b>${esc(value)}</b><span>${esc(label)}</span></div>`)
    .join("");
}

async function loadTokens() {
  try {
    const data = await api("/api/tokens");
    state.owner.tokens = data.tokens;
    state.owner.pool = data.pool;
    renderPoolChips(data.pool);
    setPoolUI(data.pool);
    renderTokens();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderTokens() {
  const list = $("#token-list");
  const empty = $("#token-empty");
  const tokens = state.owner.tokens;
  if (!tokens.length) {
    list.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  list.innerHTML = tokens
    .map((token) => {
      const restricted = token.status === "error";
      const off = token.active === false;
      const stateClass = restricted ? "error" : off ? "off" : "";
      const stateText = restricted ? "Restricted / invalid" : off ? "Disabled" : token.lastCheck ? "Alive · valid" : "Not checked";
      const metaBits = [];
      if (token.lastError) metaBits.push(token.lastError);
      else if (token.note) metaBits.push(token.note);
      if (token.lastCheck) metaBits.push(`last check ${timeAgo(token.lastCheck)}`);
      return `
      <div class="token-row" data-id="${esc(token.id)}">
        <div class="token-name">
          <b>${esc(token.label)}</b>
          <span>${esc(token.masked)}${token.email ? ` · ${esc(token.email)}` : ""} · ${token.total} deploys${metaBits.length ? `<br/><span class="tok-meta">${esc(metaBits.join(" · "))}</span>` : ""}</span>
        </div>
        <div class="token-state ${stateClass}"><i></i>${stateText}</div>
        <div class="token-usage">${token.current}/${token.maxDeployments}</div>
        <div class="token-cfg">
          <label>cap<input class="mini-input" data-field="maxDeployments" type="number" min="1" max="50" value="${token.maxDeployments}" /></label>
          <label>prio<input class="mini-input" data-field="priority" type="number" min="0" max="99" value="${token.priority}" /></label>
        </div>
        <div class="token-actions">
          <button class="btn btn-quiet btn-sm" data-act="check">Check</button>
          <button class="btn btn-quiet btn-sm" data-act="toggle">${token.active === false ? "Enable" : "Disable"}</button>
          <button class="btn btn-danger btn-sm" data-act="remove">Delete</button>
        </div>
      </div>`;
    })
    .join("");

  $$("#token-list .token-row").forEach((row) => {
    const id = row.dataset.id;
    row.querySelectorAll("[data-act]").forEach((btn) =>
      btn.addEventListener("click", () => tokenAction(id, btn.dataset.act))
    );
    row.querySelectorAll(".mini-input").forEach((input) =>
      input.addEventListener("change", () => updateTokenField(id, input.dataset.field, input.value))
    );
  });
}

async function addToken(event) {
  event.preventDefault();
  const error = $("#tok-error");
  error.textContent = "";
  const token = $("#tok-secret").value.trim();
  if (token.length < 20) {
    error.textContent = "Paste a full deploy token.";
    return;
  }
  const button = $("#form-add-token button[type=submit]");
  button.disabled = true;
  button.textContent = "Verifying…";
  try {
    const data = await api("/api/tokens", {
      method: "POST",
      body: {
        token,
        label: $("#tok-label").value.trim(),
        priority: Number($("#tok-prio").value || 0),
        maxDeployments: Number($("#tok-cap").value || 1),
      },
    });
    $("#tok-secret").value = "";
    $("#tok-label").value = "";
    $("#tok-prio").value = "0";
    $("#tok-cap").value = "1";
    toast(data.info?.kind === "workspace" ? "Workspace token added to the pool." : "Account token added to the pool.");
    loadTokens();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = "Verify & add to pool";
  }
}

async function tokenAction(id, action) {
  try {
    if (action === "check") {
      toast("Checking token…");
      await api(`/api/tokens/${id}/check`, { method: "POST" });
      toast("Token is healthy.");
      loadTokens();
    } else if (action === "toggle") {
      const token = state.owner.tokens.find((t) => t.id === id);
      const data = await api(`/api/tokens/${id}`, { method: "PATCH", body: { active: token.active === false } });
      applyTokenPayload(data);
    } else if (action === "remove") {
      if (!confirm("Remove this token from the pool? Running builds are not affected.")) return;
      await api(`/api/tokens/${id}`, { method: "DELETE" });
      loadTokens();
    }
  } catch (err) {
    toast(err.message, true);
  }
}

async function updateTokenField(id, field, value) {
  try {
    const data = await api(`/api/tokens/${id}`, {
      method: "PATCH",
      body: { [field]: Number(value) },
    });
    applyTokenPayload(data);
  } catch (err) {
    toast(err.message, true);
  }
}

function applyTokenPayload(data) {
  if (data.tokens) state.owner.tokens = data.tokens;
  if (data.pool) {
    state.owner.pool = data.pool;
    renderPoolChips(data.pool);
    setPoolUI(data.pool);
  }
  renderTokens();
}

async function loadDeployTokens() {
  if (!state.owner.tokens.length) await loadTokens();
  const term = $("#c-live-term");
  if (!term.children.length) termNote(term, "Idle. Start a deployment and the build log streams here.");
  if (!state.owner.jobId) $("#c-stop").hidden = true;
}

/* ---------------- owner: users ---------------- */

async function loadUsers() {
  try {
    const data = await api("/api/users");
    state.owner.users = data.users;
    renderUsers();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderUsers() {
  const wrap = $("#user-list");
  const empty = $("#users-empty");
  const query = state.owner.query;
  const users = state.owner.users.filter((user) => {
    if (!query) return true;
    return (
      user.name.toLowerCase().includes(query) ||
      String(user.key).toLowerCase().includes(query) ||
      (user.ip || "").includes(query)
    );
  });
  if (!users.length) {
    wrap.innerHTML = "";
    empty.hidden = false;
    empty.textContent = query ? "No users match that search." : "No visitors have deployed yet.";
    return;
  }
  empty.hidden = true;
  wrap.innerHTML = users
    .map(
      (user) => `
      <div class="user-row ${user.banned ? "banned" : ""}" data-key="${esc(user.key)}">
        <div class="user-main">
          <div class="user-id">
            <span class="avatar">${esc(initials(user.name))}</span>
            <div>
              <b>${esc(user.name)} ${user.banned ? '<span class="badge-you">blocked</span>' : ""}</b>
              <span>${esc(user.key.slice(0, 10))} · ${esc(user.ip || "no ip")}</span>
            </div>
          </div>
          <div class="user-stat">${user.deploys} deploy${user.deploys === 1 ? "" : "s"}</div>
          <div class="user-stat user-seen">${esc(timeAgo(user.lastSeen))}</div>
          <div class="user-stat">${user.deployments.filter((d) => d.status === "success").length} live</div>
          <div class="user-actions">
            <button class="btn btn-quiet btn-sm" data-act="deps">${state.owner.expanded.has(user.key) ? "Hide" : "Builds"}</button>
            <button class="btn btn-quiet btn-sm" data-act="ban">${user.banned ? "Unblock" : "Block"}</button>
            <button class="btn btn-danger btn-sm" data-act="delete">Delete</button>
          </div>
        </div>
        ${
          state.owner.expanded.has(user.key)
            ? `<div class="user-deps">${
                user.deployments.length
                  ? user.deployments
                      .map(
                        (dep) => `
                        <div class="dep-line">
                          <b>${esc(dep.name)}</b>
                          ${statusPill(dep.status)}
                          <span>${esc(dep.type === "github" ? "GitHub" : "ZIP")} · ${esc(dep.tokenLabel || "pool")}</span>
                          <span class="time">${esc(timeAgo(dep.createdAt))}</span>
                        </div>`
                      )
                      .join("")
                  : `<p class="empty">No deployment records.</p>`
              }</div>`
            : ""
        }
      </div>`
    )
    .join("");

  $$("#user-list .user-row").forEach((row) => {
    const key = row.dataset.key;
    row.querySelectorAll("[data-act]").forEach((btn) =>
      btn.addEventListener("click", () => userAction(key, btn.dataset.act))
    );
  });
}

async function userAction(key, action) {
  const user = state.owner.users.find((u) => u.key === key);
  try {
    if (action === "deps") {
      if (state.owner.expanded.has(key)) state.owner.expanded.delete(key);
      else state.owner.expanded.add(key);
      renderUsers();
    } else if (action === "ban") {
      const data = await api(`/api/users/${key}/ban`, { method: "POST", body: { banned: !user.banned } });
      state.owner.users = data.users;
      renderUsers();
      toast(user.banned ? "User unblocked." : "User blocked from deploying.");
    } else if (action === "delete") {
      if (!confirm(`Delete ${user.name} and their user record? Deployment history stays.`)) return;
      const data = await api(`/api/users/${key}`, { method: "DELETE" });
      state.owner.users = data.users;
      state.owner.expanded.delete(key);
      renderUsers();
      toast("User record removed.");
    }
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------------- owner: deployments ---------------- */

async function loadJobs(retry = true) {
  try {
    const data = await api("/api/jobs");
    state.owner.jobs = data.jobs;
    if (retry && !data.jobs.length) {
      const sync = await api("/api/host/sync-deployments", { method: "POST" });
      if (sync.created) return loadJobs(false);
    }
    renderJobs();
  } catch (err) {
    toast(err.message, true);
  }
}

function filteredJobs() {
  const filter = state.owner.filter;
  return state.owner.jobs.filter((job) => {
    if (filter === "all") return true;
    if (filter === "public" || filter === "owner") return job.via === filter;
    if (filter === "running") return ["queued", "running"].includes(job.status);
    return job.status === filter;
  });
}

function renderJobs() {
  const table = $("#job-table");
  const jobs = filteredJobs();
  $("#jobs-empty").hidden = jobs.length > 0;
  if (!jobs.length) {
    table.innerHTML = "";
    return;
  }

  const rows = jobs
    .map(
      (job) => `
      <tr>
        <td class="proj">${esc(job.projectName || job.name)}<span class="sub">${esc(job.type === "github" ? "github" : "zip")} · ${esc(job.id)}</span></td>
        <td>${esc(job.userName || "Owner")}<span class="sub">${esc(job.via || "owner")}</span></td>
        <td class="nowrap">${esc(job.tokenLabel || "pool")}</td>
        <td>${statusPill(job.status)}</td>
        <td class="nowrap row-muted">${esc(timeAgo(job.createdAt))}</td>
        <td>
          <div class="actions">
            ${job.type === "import" ? "" : `<button class="btn btn-quiet btn-sm" data-job="${esc(job.id)}" data-act="logs">Logs</button>`}
            ${job.deploymentUrl ? `<a class="btn btn-quiet btn-sm" href="${appHref(job.id)}" target="_blank" rel="noopener">Open</a>` : ""}
            ${
              ["queued", "running"].includes(job.status)
                ? `<button class="btn btn-danger btn-sm" data-job="${esc(job.id)}" data-act="cancel">Stop</button>`
                : `<button class="btn btn-danger btn-sm" data-job="${esc(job.id)}" data-act="delete">Delete</button>`
            }
          </div>
        </td>
      </tr>`
    )
    .join("");
  table.innerHTML = `<thead><tr><th>Project</th><th>Builder</th><th>Token</th><th>Status</th><th>Started</th><th></th></tr></thead><tbody>${rows}</tbody>`;

  $$("#job-table [data-job]").forEach((btn) =>
    btn.addEventListener("click", () => jobAction(btn.dataset.job, btn.dataset.act))
  );
}

function renderJobsTable(table, jobs) {
  if (!table) return;
  if (!jobs.length) {
    table.innerHTML = `<tbody><tr><td class="row-muted">Nothing here yet.</td></tr></tbody>`;
    return;
  }
  table.innerHTML = `<thead><tr><th>Project</th><th>Builder</th><th>Status</th><th>When</th></tr></thead><tbody>${jobs
    .map(
      (job) => `
      <tr>
        <td class="proj">${esc(job.projectName || job.name)}<span class="sub">${esc(job.type === "github" ? "github" : "zip")}</span></td>
        <td>${esc(job.userName || "Owner")}</td>
        <td>${statusPill(job.status)}</td>
        <td class="nowrap row-muted">${esc(timeAgo(job.createdAt))}</td>
      </tr>`
    )
    .join("")}</tbody>`;
}

async function jobAction(id, action) {
  try {
    if (action === "cancel") {
      await api(`/api/jobs/${id}/cancel`, { method: "POST" });
      toast("Deployment stopped.");
      loadJobs();
      return;
    }
    if (action === "delete") {
      if (!confirm("Delete this app? Its live site and services will be removed permanently.")) return;
      const data = await api(`/api/jobs/${id}`, { method: "DELETE" });
      toast(data.projectDeleted ? "App and its live site deleted." : "Deployment record deleted.");
      loadJobs();
      if (state.owner.tab === "projects") loadWorkspace();
      return;
    }
    if (action === "logs") openLogs(id);
  } catch (err) {
    toast(err.message, true);
  }
}

let logStream = null;
function closeLogStream() {
  if (logStream) {
    logStream.close();
    logStream = null;
  }
}

async function openLogs(id) {
  const modal = $("#log-modal");
  const body = $("#log-body");
  body.innerHTML = "";
  $("#log-title").textContent = "Build logs";
  $("#log-sub").textContent = id;
  modal.showModal();
  try {
    const data = await api(`/api/jobs/${id}`);
    const job = data.job;
    $("#log-title").textContent = job.projectName || job.name;
    $("#log-sub").textContent = `${job.stage || job.status} · ${id}`;
    (job.logs || []).forEach((line) => termLine(body, line));
    if (!job.logs?.length) termNote(body, "No log lines recorded.");
    if (["queued", "running"].includes(job.status)) {
      closeLogStream();
      const es = new EventSource(`/api/jobs/${id}/stream`);
      logStream = es;
      es.addEventListener("log", (event) => termLine(body, JSON.parse(event.data)));
      es.addEventListener("status", (event) => {
        const live = JSON.parse(event.data);
        $("#log-sub").textContent = `${live.stage || live.status} · ${id}`;
        if (["success", "failed", "canceled", "interrupted"].includes(live.status)) {
          es.close();
          if (logStream === es) logStream = null;
        }
      });
    }
  } catch (err) {
    termNote(body, err.message);
  }
}

/* ---------------- owner: workspace ---------------- */

const SERVICE_ICON = (name = "") => {
  const n = name.toLowerCase();
  if (/postgres|sql/.test(n)) return "🐘";
  if (/redis|cache/.test(n)) return "🧱";
  if (/mongo/.test(n)) return "🍃";
  if (/mysql/.test(n)) return "🐬";
  if (/bucket|storage/.test(n)) return "▥";
  if (/worker|queue/.test(n)) return "⚙";
  return "◉";
};

const TEMPLATES = [
  { name: "Node.js API", repo: "expressjs/express", note: "Express starter" },
  { name: "Next.js app", repo: "vercel/next.js", note: "Full-stack React" },
  { name: "Python service", repo: "tiangolo/fastapi", note: "FastAPI starter" },
];

const FUNCTION_STARTER = `export default {
  fetch: () =>
    new Response("Hello from your function", {
      headers: { "content-type": "text/plain" },
    }),
};
`;

function projectById(id) {
  return state.owner.projects.find((p) => p.id === id) || null;
}

async function loadWorkspace() {
  const grid = $("#ws-grid");
  const empty = $("#projects-empty");
  empty.hidden = true;
  grid.innerHTML = `<div class="ws-card"><span class="ws-card-sub">Loading workspace…</span></div>`;
  try {
    const data = await api("/api/host/projects");
    state.owner.projects = data.projects || [];
    renderWsProjects();
    const current = state.owner.project;
    if (current && projectById(current)) {
      await loadProjectCanvas(current);
    } else {
      state.owner.project = "";
      renderAllProjects();
    }
  } catch (err) {
    state.owner.projects = [];
    renderWsProjects();
    grid.innerHTML = "";
    empty.hidden = false;
    empty.textContent = err.message;
    $("#ws-project-name").textContent = "All's Projects";
    $("#ws-project-count").textContent = "0 projects";
  }
}

function renderWsProjects() {
  const box = $("#ws-projects");
  const projects = state.owner.projects;
  box.innerHTML = projects.length
    ? projects
        .map(
          (p) => `<button class="ws-proj${p.id === state.owner.project ? " is-active" : ""}" data-pid="${esc(p.id)}" type="button">
            <i></i><span>${esc(p.name)}</span>
          </button>`
        )
        .join("")
    : `<p class="empty" style="padding:6px 9px;font-size:11.5px">No projects yet.</p>`;
  $$("#ws-projects .ws-proj").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.owner.project = btn.dataset.pid;
      if (state.owner.tab === "projects") loadWorkspace();
      else switchTab("projects");
    })
  );
}

function renderAllProjects() {
  const grid = $("#ws-grid");
  const empty = $("#projects-empty");
  const projects = state.owner.projects;
  $("#ws-project-name").textContent = "All's Projects";
  $("#ws-project-env").hidden = true;
  $("#ws-project-back").hidden = true;
  $("#ws-project-count").textContent = `${projects.length} project${projects.length === 1 ? "" : "s"}`;
  empty.hidden = true;
  grid.innerHTML =
    projects
      .map(
        (p) => `<article class="ws-card" data-open-project="${esc(p.id)}" tabindex="0" role="button">
          <div class="ws-card-top">
            <span class="ws-card-logo">▦</span>
            <div style="min-width:0">
              <div class="ws-card-name">${esc(p.name)}</div>
              <div class="ws-card-sub">${esc(p.workspace || "workspace")}</div>
            </div>
          </div>
          <div class="ws-card-foot">
            <span class="ws-card-state">Open project</span>
            <span class="ws-card-tag">project</span>
          </div>
        </article>`
      )
      .join("") +
    `<button class="ws-add-tile" id="ws-add-tile" type="button">+ New project</button>`;
  $$("#ws-grid [data-open-project]").forEach((card) =>
    card.addEventListener("click", () => {
      state.owner.project = card.dataset.openProject;
      loadProjectCanvas(card.dataset.openProject);
    })
  );
  $("#ws-add-tile").addEventListener("click", () => openCreateDialog("project"));
}

async function loadProjectCanvas(projectId) {
  const grid = $("#ws-grid");
  const empty = $("#projects-empty");
  const meta = projectById(projectId);
  renderWsProjects();
  $("#ws-project-name").textContent = meta ? meta.name : "Project";
  $("#ws-project-env").hidden = false;
  $("#ws-project-back").hidden = false;
  $("#ws-project-count").textContent = "loading…";
  empty.hidden = true;
  grid.innerHTML = `<div class="ws-card"><span class="ws-card-sub">Loading services…</span></div>`;
  try {
    const data = await api(`/api/host/projects/${encodeURIComponent(projectId)}`);
    const project = data.project;
    state.owner.projectData = project;
    const services = project.services || [];
    $("#ws-project-count").textContent = `${services.length} service${services.length === 1 ? "" : "s"}`;
    grid.innerHTML =
      services
        .map((svc) => {
          const dep = (svc.deployments || [])[0];
          const stateText = dep ? friendlyDeployStatus(dep.status) : svc.publicUrl ? "live" : "offline";
          const stateClass = /live|success/i.test(stateText) ? "live" : /fail|crash/i.test(stateText) ? "bad" : "";
          return `<article class="ws-card" data-svc-id="${esc(svc.id)}" tabindex="0" role="button">
            <div class="ws-card-top">
              <span class="ws-card-logo">${SERVICE_ICON(svc.name)}</span>
              <div style="min-width:0">
                <div class="ws-card-name">${esc(svc.name)}</div>
                <div class="ws-card-sub">${esc(svc.publicUrl ? svc.publicUrl.replace(/^https?:\/\//, "") : "no public domain")}</div>
              </div>
            </div>
            <div class="ws-card-foot">
              <span class="ws-card-state ${stateClass}">${esc(stateText === "offline" ? "Service is offline" : stateText)}</span>
              <span class="ws-card-tag">service</span>
            </div>
          </article>`;
        })
        .join("") +
      `<button class="ws-add-tile" id="ws-add-tile" type="button">+ Add a service</button>`;
    $$("#ws-grid [data-svc-id]").forEach((card) =>
      card.addEventListener("click", () => {
        const svc = state.owner.projectData.services.find((s) => s.id === card.dataset.svcId);
        if (svc) openService(svc);
      })
    );
    $("#ws-add-tile").addEventListener("click", (event) => {
      event.stopPropagation();
      toggleCreateMenu();
    });
  } catch (err) {
    grid.innerHTML = "";
    empty.hidden = false;
    empty.textContent = err.message;
  }
}

/* -------- create menu -------- */

function toggleCreateMenu() {
  const menu = $("#create-menu");
  if (menu.hidden) {
    $("#create-main").hidden = false;
    $("#create-db").hidden = true;
    menu.hidden = false;
  } else {
    closeCreateMenu();
  }
}

function closeCreateMenu() {
  const menu = $("#create-menu");
  if (menu && !menu.hidden) menu.hidden = true;
}

/* -------- create dialog -------- */

function fieldHtml(id, label, opts = {}) {
  const { value = "", placeholder = "", type = "text", hint = "" } = opts;
  return `<label class="field"><span>${label}</span>
    <input data-f="${id}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off" />
    ${hint ? `<small>${hint}</small>` : ""}</label>`;
}

function openCreateDialog(kind, preset = {}) {
  const inProject = Boolean(state.owner.project && projectById(state.owner.project));
  const project = state.owner.projectData || {};
  const modal = $("#create-modal");
  const title = $("#create-title");
  const sub = $("#create-sub");
  const fields = $("#create-fields");
  const submit = $("#create-submit");
  $("#create-error").textContent = "";
  state.owner.createKind = kind;
  submit.disabled = false;

  const names = {
    project: ["New project", "A project holds your services and environments."],
    database: ["New database", `Add a database to ${project.name || "this project"}.`],
    repo: ["Deploy from GitHub", `Connect a repository to ${project.name || "this project"}.`],
    template: ["New from template", "Start from a starter repository."],
    image: ["Docker image", `Run a public image in ${project.name || "this project"}.`],
    empty: ["Empty service", "A service with no source — attach anything later."],
    volume: ["New volume", "Persistent disk attached to a service."],
    bucket: ["New bucket", "Object storage for files and uploads."],
    function: ["New function", `Run a single TypeScript file on Bun inside ${project.name || "this project"}.`],
  };
  const head = names[kind] || names.empty;
  title.textContent = head[0];
  sub.textContent = head[1];

  if (kind !== "project" && !inProject) {
    fields.innerHTML = `<p class="sheet-note">Create or open a project first — services live inside projects.</p>
      <button class="btn btn-quiet btn-block" id="create-project-jump" type="button">Create a project</button>`;
    submit.hidden = true;
    const jump = $("#create-project-jump");
    jump.addEventListener("click", () => openCreateDialog("project"));
    modal.showModal();
    return;
  }
  submit.hidden = false;

  if (kind === "project") {
    fields.innerHTML = `<div class="create-grid">${fieldHtml("name", "Project name", { placeholder: "my-app" })}</div>`;
  } else if (kind === "database") {
    const db = preset.database || "postgres";
    fields.innerHTML = `<div class="create-grid">
      ${fieldHtml("name", "Service name", { placeholder: db })}
      <label class="field"><span>Database</span><select data-f="database">
        <option value="postgres" ${db === "postgres" ? "selected" : ""}>PostgreSQL</option>
        <option value="mysql" ${db === "mysql" ? "selected" : ""}>MySQL</option>
        <option value="redis" ${db === "redis" ? "selected" : ""}>Redis</option>
        <option value="mongo" ${db === "mongo" ? "selected" : ""}>MongoDB</option>
      </select></label>
    </div>`;
    modal.showModal();
    setTimeout(() => $('[data-f="name"]', fields)?.focus(), 50);
    return;
  } else if (kind === "repo") {
    fields.innerHTML = `<div class="create-grid">
      ${fieldHtml("repo", "Repository", { placeholder: "owner/repo" })}
      ${fieldHtml("branch", "Branch", { value: "main" })}
      ${fieldHtml("name", "Service name", { placeholder: "optional — defaults to repo name" })}
    </div>`;
  } else if (kind === "template") {
    fields.innerHTML = `<div class="create-grid">
      <div class="tpl-grid">${TEMPLATES.map(
        (t, i) => `<button class="tpl-card${i === 0 ? " is-active" : ""}" data-tpl="${esc(t.repo)}" type="button">
          <b>${esc(t.name)}</b><span>${esc(t.note)}</span><span>${esc(t.repo)}</span>
        </button>`
      ).join("")}</div>
      ${fieldHtml("repo", "Repository", { value: TEMPLATES[0].repo })}
      ${fieldHtml("branch", "Branch", { value: "main" })}
      ${fieldHtml("name", "Service name", { placeholder: "optional" })}
    </div>`;
  } else if (kind === "image") {
    fields.innerHTML = `<div class="create-grid">
      ${fieldHtml("image", "Image", { placeholder: "nginx:latest" })}
      ${fieldHtml("name", "Service name", { placeholder: "optional" })}
    </div>`;
  } else if (kind === "empty") {
    fields.innerHTML = `<div class="create-grid">${fieldHtml("name", "Service name", { placeholder: "worker" })}</div>`;
  } else if (kind === "volume") {
    const services = (state.owner.projectData?.services || []).filter((s) => s.name);
    fields.innerHTML = `<div class="create-grid">
      <label class="field"><span>Attach to service</span><select data-f="serviceId">
        ${services.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")}
      </select></label>
      ${fieldHtml("mountPath", "Mount path", { value: "/data" })}
    </div>`;
  } else if (kind === "bucket") {
    fields.innerHTML = `<div class="create-grid">
      ${fieldHtml("name", "Bucket name", { placeholder: "uploads-prod" })}
      <label class="field"><span>Region</span><select data-f="region">
        <option value="sjc">US West (sjc)</option>
        <option value="iad">US East (iad)</option>
        <option value="ams">EU (ams)</option>
        <option value="sin">Asia (sin)</option>
      </select></label>
    </div>`;
  } else if (kind === "function") {
    fields.innerHTML = `<div class="create-grid">
      ${fieldHtml("name", "Function name", { placeholder: "optional — auto-generated" })}
      <label class="field"><span>Source · index.ts</span>
        <textarea class="code-area" data-f="code" spellcheck="false" autocomplete="off">${esc(FUNCTION_STARTER)}</textarea>
        <small>One TypeScript file, Bun runtime, up to 96 KB.</small>
      </label>
      <div class="check-row">
        <label><input type="checkbox" data-f="http" checked /> Public HTTP domain</label>
        <label><input type="checkbox" data-f="serverless" checked /> Serverless (sleep when idle)</label>
      </div>
      ${fieldHtml("cron", "Cron schedule", { placeholder: "optional — e.g. 0 2 * * *", hint: "Five fields — used when the HTTP domain is off." })}
    </div>`;
  } else {
    fields.innerHTML = `<p class="sheet-note">This resource is not available on this workspace yet.</p>`;
    submit.hidden = true;
  }

  modal.showModal();
  const first = $("input[data-f]", fields) || $("select[data-f]", fields);
  setTimeout(() => first?.focus(), 50);
}

async function submitCreate() {
  const kind = state.owner.createKind;
  const fields = $("#create-fields");
  const error = $("#create-error");
  const button = $("#create-submit");
  const value = (name) => ($(`[data-f="${name}"]`, fields)?.value || "").trim();
  error.textContent = "";
  button.disabled = true;
  const label = button.textContent;
  button.textContent = "Creating…";
  try {
    if (kind === "project") {
      const name = value("name");
      if (name.length < 2) throw new Error("Project name needs 2-60 characters.");
      const data = await api("/api/host/projects", { method: "POST", body: { name } });
      state.owner.project = data.project.id;
      toast("Project created.");
    } else {
      if (kind === "volume" && !value("serviceId")) throw new Error("Add a service to this project first, then attach a volume.");
      const body = { kind };
      if (kind === "database") {
        body.database = value("database") || "postgres";
        if (value("name")) body.name = value("name");
      } else if (kind === "repo" || kind === "template") {
        body.repo = value("repo");
        body.branch = value("branch") || "main";
        if (value("name")) body.name = value("name");
      } else if (kind === "image") {
        body.image = value("image");
        if (value("name")) body.name = value("name");
      } else if (kind === "empty") {
        body.name = value("name");
      } else if (kind === "volume") {
        body.serviceId = value("serviceId");
        body.mountPath = value("mountPath") || "/data";
      } else if (kind === "bucket") {
        body.name = value("name");
        body.region = value("region") || "sjc";
      } else if (kind === "function") {
        body.name = value("name");
        body.code = $('[data-f="code"]', fields)?.value || "";
        body.http = Boolean($('[data-f="http"]', fields)?.checked);
        body.serverless = Boolean($('[data-f="serverless"]', fields)?.checked);
        const cron = body.http ? "" : value("cron");
        if (cron) body.cron = cron;
      }
      const data = await api(`/api/host/projects/${encodeURIComponent(state.owner.project)}/services`, {
        method: "POST",
        body,
      });
      if (kind === "function") {
        const made = data.created || {};
        toast(
          made.warning ||
            (made.domain ? `Function is live at ${made.domain}` : "Function created — the first deploy is starting."),
          Boolean(made.warning)
        );
      } else {
        toast("Service created — the first deploy starts on its own.");
      }
    }
    $("#create-modal").close();
    await loadWorkspace();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

/* -------- service sheet -------- */

function openService(svc) {
  const project = state.owner.projectData || {};
  state.owner.svc = {
    projectId: project.id,
    projectName: project.name || "",
    environmentId: project.environments?.[0]?.id || "",
    service: svc,
  };
  $("#svc-logo").textContent = SERVICE_ICON(svc.name);
  $("#svc-title").textContent = svc.name;
  const dep = (svc.deployments || [])[0];
  const stateText = dep ? friendlyDeployStatus(dep.status) : svc.publicUrl ? "live" : "offline";
  const badge = $("#svc-state");
  badge.textContent = stateText === "offline" ? "offline" : stateText;
  badge.className = `svc-state${/live|success/i.test(stateText) ? " live" : /fail|crash/i.test(stateText) ? " bad" : ""}`;
  $("#service-modal").showModal();
  renderServiceTab("deployments");
}

function renderServiceTab(tab) {
  if (!state.owner.svc) return;
  stopMetricsPoll();
  state.owner.svcTab = tab;
  $$("#svc-tabs [data-svc-tab]").forEach((btn) =>
    btn.classList.toggle("is-active", btn.dataset.svcTab === tab)
  );
  const body = $("#svc-body");
  const { service, projectId, environmentId } = state.owner.svc;
  body.innerHTML = `<p class="sheet-note">Loading…</p>`;

  if (tab === "deployments") {
    api(
      `/api/host/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(service.id)}/deployments?environmentId=${encodeURIComponent(environmentId)}&limit=12`
    )
      .then((data) => {
        if (state.owner.svcTab !== "deployments") return;
        const rows = data.deployments || [];
        body.innerHTML = rows.length
          ? rows
              .map((dep) => {
                const status = friendlyDeployStatus(dep.status);
                const cls = /live|success/i.test(status) ? "ok" : /fail|crash|remove/i.test(status) ? "bad" : "run";
                return `<div class="dep-row" data-dep="${esc(dep.id)}">
                  <div class="dep-main"><b>${esc(dep.status || "UNKNOWN")}</b><span>${esc(dep.id.slice(0, 18))}… · ${esc(timeAgo(dep.createdAt))}</span></div>
                  <span class="dep-badge ${cls}">${esc(status)}</span>
                  <button class="btn btn-quiet btn-sm" data-logs type="button">View logs</button>
                </div>`;
              })
              .join("")
          : `<p class="sheet-note">No deployments yet. The first one starts when the service is created.</p>`;
        $$("[data-logs]", body).forEach((btn) =>
          btn.addEventListener("click", () => {
            const id = btn.closest("[data-dep]").dataset.dep;
            const dep = rows.find((d) => d.id === id);
            openDeplog(dep);
          })
        );
      })
      .catch((err) => {
        if (state.owner.svcTab !== "deployments") return;
        body.innerHTML = `<p class="sheet-note">${esc(err.message)}</p>`;
      });
  } else if (tab === "variables") {
    body.innerHTML = `<p class="sheet-note">Variables apply to this service and are injected at runtime. Secrets stay hidden from visitors.</p>
      <div class="svc-actions"><button class="btn btn-primary btn-sm" id="svc-vars-open" type="button">Edit variables</button></div>`;
    $("#svc-vars-open").addEventListener("click", () =>
      openVariables(projectId, service.id, environmentId, state.owner.svc.projectName, service.name)
    );
  } else if (tab === "metrics") {
    body.innerHTML = `<div class="metric-live"><span class="metric-pulse"></span>Live metrics<span id="metric-stamp">connecting…</span></div>
      <div class="metrics-grid" id="metrics-grid">
        ${["CPU", "Memory", "Network in", "Network out"]
          .map((label) => `<div class="metric-card"><div class="metric-head"><span>${label}</span></div><div class="metric-value">—</div><div class="metric-plot">Loading…</div></div>`)
          .join("")}
      </div>
      <p class="sheet-note" id="metrics-note" style="margin-top:12px">Reading CPU, memory and network samples from the running service.</p>`;
    loadMetrics();
  } else if (tab === "console") {
    body.innerHTML = `<p class="sheet-note">Open the running app, or read its live output in Deploy Logs.</p>
      <div class="svc-actions">
        ${service.publicUrl ? `<a class="btn btn-primary btn-sm" href="${esc(service.publicUrl)}" target="_blank" rel="noopener">Open app</a>` : ""}
        <button class="btn btn-quiet btn-sm" id="svc-console-logs" type="button">Deploy Logs</button>
      </div>`;
    $("#svc-console-logs").addEventListener("click", () => openDeplog((service.deployments || [])[0], "deploy"));
  } else {
    body.innerHTML = `<div class="dep-row"><div class="dep-main"><b>Service ID</b><span>${esc(service.id)}</span></div></div>
      <div class="dep-row"><div class="dep-main"><b>Project</b><span>${esc(state.owner.svc.projectName)}</span></div></div>
      <div class="dep-row"><div class="dep-main"><b>Environment</b><span>${esc(environmentId || "production")}</span></div></div>
      <div class="dep-row"><div class="dep-main"><b>Public domain</b><span>${esc(service.publicUrl || "not assigned yet")}</span></div>
        ${service.publicUrl ? `<a class="btn btn-quiet btn-sm" href="${esc(service.publicUrl)}" target="_blank" rel="noopener">Open</a>` : ""}</div>
      <div class="dep-row"><div class="dep-main"><b>Latest deployment</b><span>${esc((service.deployments || [])[0]?.status || "none")}</span></div>
        <button class="btn btn-quiet btn-sm" id="svc-settings-vars" type="button">Variables</button></div>
      <div id="fn-editor" class="fn-editor"></div>`;
    $("#svc-settings-vars").addEventListener("click", () =>
      openVariables(projectId, service.id, environmentId, state.owner.svc.projectName, service.name)
    );
    loadFunctionEditor(projectId, service.id, environmentId);
  }
}

/* -------- live metrics -------- */

const METRIC_CARDS = [
  { key: "CPU_USAGE", label: "CPU", color: "#8b5cf6", unit: "vCPU", kind: "cpu" },
  { key: "MEMORY_USAGE_GB", label: "Memory", color: "#3ecf8e", unit: "GB", kind: "size" },
  { key: "NETWORK_RX_GB", label: "Network in", color: "#38bdf8", unit: "GB", kind: "size" },
  { key: "NETWORK_TX_GB", label: "Network out", color: "#f5a524", unit: "GB", kind: "size" },
];

function stopMetricsPoll() {
  if (state.owner.metricsTimer) {
    clearTimeout(state.owner.metricsTimer);
    state.owner.metricsTimer = null;
  }
}

function formatMetricValue(value, card) {
  const n = Number(value) || 0;
  if (card.kind === "cpu") return { text: n.toFixed(3), unit: "vCPU" };
  if (n >= 1) return { text: n.toFixed(2), unit: "GB" };
  if (n === 0) return { text: "0", unit: "GB" };
  return { text: (n * 1024).toFixed(1), unit: "MB" };
}

function sparkSvg(values, color) {
  if (!values.length) return `<span class="metric-empty">No samples yet</span>`;
  const w = 240;
  const h = 64;
  const max = Math.max(...values, 0.000001);
  const step = values.length > 1 ? w / (values.length - 1) : w;
  const points = values
    .map((value, index) => `${(index * step).toFixed(1)},${(h - 3 - (Math.max(0, value) / max) * (h - 8)).toFixed(1)}`)
    .join(" ");
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <polygon points="0,${h} ${points} ${w},${h}" fill="${color}" opacity="0.14"></polygon>
    <polyline points="${points}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round"></polyline>
  </svg>`;
}

function renderMetricCards(series) {
  const grid = $("#metrics-grid");
  if (!grid) return;
  grid.innerHTML = METRIC_CARDS.map((card) => {
    const points = Array.isArray(series[card.key]) ? series[card.key] : [];
    const values = points.map((point) => Number(point.value) || 0);
    const last = values.length ? values[values.length - 1] : null;
    const peak = values.length ? Math.max(...values) : null;
    const now = last === null ? { text: "—", unit: "" } : formatMetricValue(last, card);
    const top = peak === null ? "—" : `${formatMetricValue(peak, card).text} ${formatMetricValue(peak, card).unit}`;
    return `<div class="metric-card">
      <div class="metric-head"><span>${card.label}</span><span class="metric-live-tag"><i></i>live</span></div>
      <div class="metric-value">${esc(now.text)}<small>${esc(now.unit)}</small></div>
      <div class="metric-plot">${sparkSvg(values, card.color)}</div>
      <div class="metric-foot"><span>peak ${esc(top)}</span><span>${values.length} pts</span></div>
    </div>`;
  }).join("");
}

async function loadMetrics() {
  const ctx = state.owner.svc;
  if (!ctx || state.owner.svcTab !== "metrics") return;
  const grid = $("#metrics-grid");
  const note = $("#metrics-note");
  if (!grid) return;
  try {
    const query = new URLSearchParams({ environmentId: ctx.environmentId || "", minutes: "60" });
    const data = await api(
      `/api/host/projects/${encodeURIComponent(ctx.projectId)}/services/${encodeURIComponent(ctx.service.id)}/metrics?${query}`
    );
    if (!grid.isConnected || state.owner.svcTab !== "metrics") return;
    const series = data.series || {};
    renderMetricCards(series);
    const stamp = $("#metric-stamp");
    if (stamp) stamp.textContent = `updated ${new Date().toLocaleTimeString()}`;
    const total = Object.values(series).reduce((sum, points) => sum + (points?.length || 0), 0);
    if (note) {
      note.textContent = total
        ? `Sampled every ${data.sampleRateSeconds || 60}s across the last ${data.windowMinutes || 60} minutes.`
        : "No samples in this window yet — values appear within a minute of a live deployment.";
    }
  } catch (err) {
    if (note) note.textContent = `${err.message} Retrying shortly.`;
  }
  if (state.owner.svcTab === "metrics" && $("#metrics-grid")?.isConnected) {
    state.owner.metricsTimer = setTimeout(loadMetrics, 60000);
  }
}

/* -------- function source -------- */

async function loadFunctionEditor(projectId, serviceId, environmentId) {
  const box = $("#fn-editor");
  if (!box) return;
  let data = null;
  try {
    const query = new URLSearchParams({ environmentId: environmentId || "" });
    data = await api(
      `/api/host/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/source?${query}`
    );
  } catch {
    return;
  }
  if (!data?.function || !box.isConnected) return;
  box.innerHTML = `<div class="fn-head"><h4>Function source</h4><span class="ws-card-tag">Bun</span></div>
    <p class="sheet-note">Edit the deployed TypeScript and push a new version. One file, up to 96 KB.</p>
    <textarea class="code-area" id="fn-code" spellcheck="false" autocomplete="off">${esc(data.code || "")}</textarea>
    <div class="create-grid" style="margin-top:10px">
      <label class="field"><span>Cron schedule</span>
        <input id="fn-cron" value="${esc(data.cronSchedule || "")}" placeholder="optional — e.g. 0 2 * * *" />
      </label>
    </div>
    <div class="svc-actions" style="margin-top:10px">
      <button class="btn btn-primary btn-sm" id="fn-save" type="button">Save &amp; redeploy</button>
    </div>
    <p class="field-error" id="fn-error"></p>`;
  $("#fn-save").addEventListener("click", async () => {
    const error = $("#fn-error");
    const button = $("#fn-save");
    const code = $("#fn-code").value;
    error.textContent = "";
    if (!code.trim()) {
      error.textContent = "Function source cannot be empty.";
      return;
    }
    button.disabled = true;
    button.textContent = "Deploying…";
    try {
      await api(
        `/api/host/projects/${encodeURIComponent(projectId)}/services/${encodeURIComponent(serviceId)}/source`,
        {
          method: "POST",
          body: { environmentId, code, cron: $("#fn-cron").value.trim() },
        }
      );
      toast("Function saved — a new deployment is starting.");
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
      button.textContent = "Save & redeploy";
    }
  });
}

/* -------- deployment logs -------- */

function openDeplog(deployment, tab = "details") {
  const svc = state.owner.svc;
  if (!svc) return;
  if (state.owner.deplog) clearTimeout(state.owner.deplog.timer);
  state.owner.deplog = {
    projectId: svc.projectId,
    projectName: svc.projectName,
    environmentId: svc.environmentId,
    service: svc.service,
    deployment: deployment || null,
    tab: "details",
    rows: [],
  };
  $("#deplog-title").textContent = svc.service.name;
  $("#deplog-sub").textContent = deployment
    ? `${deployment.status || "unknown"} · ${deployment.id.slice(0, 18)}…`
    : "no deployment yet";
  $("#deplog-search").value = "";
  if (!$("#deplog-modal").open) $("#deplog-modal").showModal();
  renderDeplogTab(tab);
}

function renderDeplogTab(tab) {
  const ctx = state.owner.deplog;
  if (!ctx) return;
  ctx.tab = tab;
  clearTimeout(ctx.timer);
  $$("#deplog-tabs [data-deplog]").forEach((btn) =>
    btn.classList.toggle("is-active", btn.dataset.deplog === tab)
  );
  const body = $("#deplog-body");
  if (tab === "details") {
    const dep = ctx.deployment;
    body.innerHTML = dep
      ? `<div class="log-line"><time>status</time><span class="msg">${esc(dep.status || "unknown")}</span></div>
         <div class="log-line"><time>deployment</time><span class="msg">${esc(dep.id)}</span></div>
         <div class="log-line"><time>created</time><span class="msg">${esc(timeAgo(dep.createdAt))} · ${esc(dep.createdAt || "")}</span></div>
         <div class="log-line"><time>url</time><span class="msg">${esc(dep.url || dep.staticUrl || "not assigned")}</span></div>
         ${dep.url ? `<div class="log-line"><time>open</time><span class="msg"><a href="${esc(dep.url)}" target="_blank" rel="noopener">Open app</a></span></div>` : ""}`
      : `<div class="log-empty">This service has no deployment yet. Build and deploy logs appear here once it runs.</div>`;
    return;
  }
  body.innerHTML = `<div class="log-empty">Loading ${esc(tab)} logs…</div>`;
  const query = new URLSearchParams({
    kind: tab,
    projectId: ctx.projectId,
    serviceId: ctx.service.id,
    environmentId: ctx.environmentId || "",
    lines: "400",
  });
  if (ctx.deployment?.id) query.set("deploymentId", ctx.deployment.id);
  api(`/api/host/logs?${query.toString()}`)
    .then((data) => {
      ctx.rows = data.logs || [];
      renderDeplogRows();
      const building = /BUILD|QUEUE|WAIT|INIT|DEPLOY/i.test(String(ctx.deployment?.status || ""));
      if (building && $("#deplog-modal").open && ctx.tab === tab) {
        ctx.timer = setTimeout(() => renderDeplogTab(tab), 6000);
      }
    })
    .catch((err) => {
      body.innerHTML = `<div class="log-empty">${esc(err.message)}</div>`;
    });
}

const LOG_EMPTY = {
  build: "No build lines returned. Build output is kept while a build is running — after it finishes, open Deploy Logs.",
  deploy: "No deploy lines returned for this deployment yet.",
  http: "No network requests have reached this service yet.",
  network: "No network flow lines returned yet.",
  dns: "No DNS queries returned yet.",
};

function renderDeplogRows() {
  const ctx = state.owner.deplog;
  const body = $("#deplog-body");
  const rows = ctx.rows;
  if (!rows.length) {
    body.innerHTML = `<div class="log-empty">${esc(LOG_EMPTY[ctx.tab] || "No lines returned.")}</div>`;
    return;
  }
  body.innerHTML = rows
    .map((row) => {
      const level = String(row.level || "").toLowerCase();
      const cls = /error|fatal/.test(level) ? " error" : /warn/.test(level) ? " warn" : "";
      return `<div class="log-line${cls}" data-msg="${esc(`${row.t || ""} ${row.message || ""}`.toLowerCase())}">
        <time>${esc(row.t ? logTime(row.t) : "")}</time><span class="msg">${esc(row.message || "")}</span>
      </div>`;
    })
    .join("");
  filterDeplog();
  body.scrollTop = body.scrollHeight;
}

function filterDeplog() {
  const q = $("#deplog-search").value.trim().toLowerCase();
  $$("#deplog-body .log-line").forEach((line) => {
    line.hidden = Boolean(q) && !String(line.dataset.msg || "").includes(q);
  });
}

function friendlyDeployStatus(status) {
  const map = {
    SUCCESS: "live",
    BUILDING: "building",
    DEPLOYING: "starting",
    QUEUED: "queued",
    WAITING: "waiting",
    FAILED: "build failed",
    CRASHED: "crashed",
    SLEEPING: "sleeping",
    REMOVED: "removed",
    INITIALIZING: "initializing",
  };
  return map[String(status || "").toUpperCase()] || String(status || "unknown").toLowerCase();
}

let varsCtx = null;

async function openVariables(projectId, serviceId, environmentId, projectName, serviceName) {
  const modal = $("#vars-modal");
  varsCtx = { projectId, serviceId, environmentId };
  $("#vars-title").textContent = `Variables · ${serviceName || projectName}`;
  $("#vars-sub").textContent = `${projectName} — shared across the service`;
  $("#vars-error").textContent = "";
  $("#vars-text").value = "";
  $("#vars-service").innerHTML = `<option>${esc(serviceName || "service")}</option>`;
  $("#vars-service").disabled = true;
  modal.showModal();
  try {
    const data = await api(`/api/host/projects/${projectId}/variables?serviceId=${encodeURIComponent(serviceId)}`);
    varsCtx.environmentId = data.environmentId || environmentId;
    const entries = Object.entries(data.variables || {});
    const internalPrefix = "RAIL" + "WAY_";
    $("#vars-sub").textContent = `${projectName} — variables apply to this service`;
    $("#vars-text").value = entries
      .filter(([key]) => !key.startsWith(internalPrefix))
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");
  } catch (err) {
    $("#vars-error").textContent = err.message;
  }
}

async function saveVars() {
  if (!varsCtx) return;
  const error = $("#vars-error");
  error.textContent = "";
  const button = $("#vars-save");
  button.disabled = true;
  button.textContent = "Saving…";
  try {
    const variables = {};
    for (const raw of $("#vars-text").value.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq < 1) continue;
      const key = line.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) {
        throw new Error(`Invalid variable name: ${key}`);
      }
      variables[key] = line.slice(eq + 1).trim();
    }
    const data = await api(`/api/host/projects/${varsCtx.projectId}/variables`, {
      method: "POST",
      body: { serviceId: varsCtx.serviceId, environmentId: varsCtx.environmentId, variables },
    });
    toast(`${data.count} variable(s) saved — redeploying service.`);
    $("#vars-modal").close();
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = "Save & redeploy";
  }
}

/* ---------------- owner: database ---------------- */

const DB_URL_KEY = "ghost.dbUrl";

async function healDatabase() {
  try {
    const saved = localStorage.getItem(DB_URL_KEY);
    if (!saved) return false;
    const data = await api("/api/db/status");
    if ((data.urls || []).length) return false;
    await api("/api/db/urls", { method: "POST", body: { label: "Auto-restore", url: saved } });
    toast("Database reconnected automatically.");
    if (state.owner.view === "console" && state.owner.tab === "database") loadDb();
    else loadPublic();
    return true;
  } catch {
    return false;
  }
}

async function loadDb() {
  try {
    const data = await api("/api/db/status");
    state.owner.db = data;
    const banner = $("#db-mode");
    if (data.mode === "mongo") {
      banner.className = "banner";
      banner.textContent = "Connected to MongoDB. Deployments, tokens and users are stored in the database.";
    } else {
      banner.className = "banner error";
      banner.textContent = data.lastError
        ? `MongoDB unavailable — using the local JSON snapshot. (${data.lastError})`
        : "No MongoDB configured — using the local JSON snapshot.";
    }
    renderDbUrls(data.urls);
    if ((data.urls || []).length && !localStorage.getItem(DB_URL_KEY)) {
      api("/api/db/active-url")
        .then((row) => row?.url && localStorage.setItem(DB_URL_KEY, row.url))
        .catch(() => {});
    }
  } catch (err) {
    toast(err.message, true);
  }
}

function renderDbUrls(urls) {
  const list = $("#db-list");
  const empty = $("#db-empty");
  if (!urls.length) {
    list.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  list.innerHTML = urls
    .map(
      (row) => `
      <div class="db-row">
        <div>
          <b>${row.active ? '<span class="dot-live"></span>' : ""}${esc(row.label)}</b>
          <span>${esc(row.host)}</span>
        </div>
        <div class="db-actions">
          <button class="btn btn-quiet btn-sm" data-id="${esc(row.id)}" data-act="test">Test</button>
          <button class="btn btn-quiet btn-sm" data-id="${esc(row.id)}" data-act="activate" ${row.active ? "disabled" : ""}>Use</button>
          ${
            row.fromEnv
              ? `<span class="badge-you">env</span>`
              : `<button class="btn btn-danger btn-sm" data-id="${esc(row.id)}" data-act="remove">Remove</button>`
          }
        </div>
      </div>`
    )
    .join("");

  $$("#db-list [data-id]").forEach((btn) =>
    btn.addEventListener("click", () => dbAction(btn.dataset.id, btn.dataset.act))
  );
}

async function addDbUrl(event) {
  event.preventDefault();
  const error = $("#db-error");
  error.textContent = "";
  const url = $("#db-url").value.trim();
  if (!url) {
    error.textContent = "Paste a MongoDB connection string.";
    return;
  }
  try {
    await api("/api/db/urls", { method: "POST", body: { label: $("#db-label").value.trim(), url } });
    localStorage.setItem(DB_URL_KEY, url);
    $("#db-url").value = "";
    $("#db-label").value = "";
    toast("MongoDB saved.");
    loadDb();
  } catch (err) {
    error.textContent = err.message;
  }
}

async function dbAction(id, action) {
  try {
    if (action === "test") {
      const data = await api(`/api/db/urls/${id}/test`, { method: "POST" });
      toast(data.ok ? "Connection successful." : data.message, !data.ok);
    } else if (action === "activate") {
      await api(`/api/db/urls/${id}/activate`, { method: "POST" });
      toast("Switched database.");
      loadDb();
    } else if (action === "remove") {
      if (!confirm("Remove this MongoDB URL?")) return;
      await api(`/api/db/urls/${id}`, { method: "DELETE" });
      try {
        const st = await api("/api/db/status");
        if (!(st.urls || []).length) localStorage.removeItem(DB_URL_KEY);
      } catch {
        /* ignore */
      }
      loadDb();
    }
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------------- login ---------------- */

function showLogin(message = "") {
  const modal = $("#login-modal");
  $("#login-error").textContent = message;
  $("#login-password").value = "";
  if (!modal.open) modal.showModal();
  setTimeout(() => $("#login-password").focus(), 60);
}

function wireLogin() {
  $("#login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("#login-error");
    error.textContent = "";
    const button = $("#btn-login-submit");
    button.disabled = true;
    try {
      await api("/api/login", { method: "POST", body: { password: $("#login-password").value } });
      state.session = { authed: true };
      $("#login-modal").close();
      openConsole();
      toast("Console unlocked.");
      healDatabase();
    } catch (err) {
      error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  });
  $("#btn-login-cancel").addEventListener("click", () => $("#login-modal").close());
}

/* ---------------- boot ---------------- */

async function boot() {
  wirePublic();
  wireConsole();
  wireLogin();

  $("#footer-ver").textContent = "";
  try {
    const [session, meta] = await Promise.all([api("/api/session"), api("/api/meta")]);
    state.session = session;
    state.meta = meta;
    $("#footer-ver").textContent = `v${meta.version}`;
    $("#c-version").textContent = `v${meta.version}`;
    $("#zip-limit").textContent = meta.maxZipMB;
  } catch {
    /* offline */
  }

  await loadPublic();
  await refreshMyJobs();
  if (state.session?.authed) healDatabase();

  const uptimeTick = () => {
    if (!state.meta || !state.session) return;
    const started = Date.now() - (state.session.uptimeSec || 0) * 1000;
    const mins = Math.max(0, Math.floor((Date.now() - started) / 60000));
    $("#c-uptime").textContent = mins >= 60 ? `up ${Math.floor(mins / 60)}h ${mins % 60}m` : `up ${mins}m`;
  };
  uptimeTick();
  setInterval(uptimeTick, 60000);
  setInterval(loadPublic, 60000);

  window.addEventListener("hashchange", () => {
    if (location.hash === "#/console") {
      if (state.session?.authed) openConsole();
      else showLogin();
    } else if (state.owner.view === "console") {
      setView("site");
    }
  });

  if (location.hash === "#/console") {
    if (state.session?.authed) openConsole();
    else showLogin();
  }
}

boot();
