// Vanilla JS on purpose: this UI is meant to be readable in one file, same
// spirit as the rest of the project (no framework hiding what's going on).
// Routing is just `location.hash`: "#/" is the task list, "#/tasks/42" is one
// task's live log + diff.

const app = document.getElementById("app");
const headerActions = document.getElementById("header-actions");

let listPollTimer = null;
let stream = null; // the current task detail's EventSource, closed on navigation

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method ?? "GET",
    headers: opts.body ? { "content-type": "application/json" } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function stopPolling() {
  clearInterval(listPollTimer);
  listPollTimer = null;
}
function stopStream() {
  stream?.close();
  stream = null;
}
function navigateCleanup() {
  stopPolling();
  stopStream();
}

// ---- routing ----------------------------------------------------------------
window.addEventListener("hashchange", route);
window.addEventListener("DOMContentLoaded", route);

async function route() {
  const session = await api("/api/session").catch(() => ({ loggedIn: false }));
  if (!session.loggedIn) return renderLogin();

  renderHeader(true);
  navigateCleanup();
  const m = location.hash.match(/^#\/tasks\/(\d+)$/);
  const newTask = location.hash === "#/new";
  if (m) return renderTaskDetail(Number(m[1]));
  if (newTask) return renderNewTask();
  return renderTaskList();
}

// ---- header -------------------------------------------------------------------
function renderHeader(loggedIn) {
  headerActions.innerHTML = "";
  if (!loggedIn) return;
  const newBtn = el("button", { class: "primary", onclick: () => (location.hash = "#/new") }, "+ New task");
  const logoutBtn = el("button", {
    onclick: async () => {
      await api("/api/logout", { method: "POST" });
      route();
    },
  }, "Sign out");
  headerActions.append(newBtn, logoutBtn);
}

// ---- login --------------------------------------------------------------------
function renderLogin() {
  renderHeader(false);
  app.innerHTML = "";
  const password = el("input", { type: "password", placeholder: "Admin password (see the api process's console)" });
  const error = el("div", { class: "error-banner", style: "display:none" });
  const submit = async (e) => {
    e.preventDefault();
    error.style.display = "none";
    try {
      await api("/api/login", { method: "POST", body: { password: password.value } });
      route();
    } catch (err) {
      error.textContent = err.message;
      error.style.display = "block";
    }
  };
  const form = el("form", { class: "card", onsubmit: submit, style: "max-width:420px" }, [
    el("label", {}, "Sign in"),
    password,
    el("div", { style: "height:10px" }),
    el("button", { class: "primary", type: "submit" }, "Sign in"),
  ]);
  app.append(error, form);
}

// ---- task list ------------------------------------------------------------------
async function renderTaskList() {
  app.innerHTML = "";
  const table = el("table", {}, [
    el("thead", {}, el("tr", {}, [
      th("Repo"), th("Title"), th("Status"), th("PR"), th("Created"),
    ])),
  ]);
  const tbody = el("tbody");
  table.append(tbody);
  app.append(el("div", { class: "card" }, table));

  const paint = (tasks) => {
    tbody.innerHTML = "";
    if (!tasks.length) return tbody.append(el("tr", {}, el("td", { colspan: "5", class: "muted" }, "No tasks yet. Click “+ New task”.")));
    for (const t of tasks) {
      const row = el("tr", { class: "task-row", onclick: () => (location.hash = `#/tasks/${t.id}`) }, [
        el("td", {}, `${t.owner}/${t.repo}${t.issueNumber ? ` #${t.issueNumber}` : ""}`),
        el("td", {}, t.title),
        el("td", {}, el("span", { class: `badge ${t.status}` }, t.status)),
        el("td", {}, t.prUrl ? el("a", { href: t.prUrl, target: "_blank", onclick: (e) => e.stopPropagation() }, "PR ↗") : el("span", { class: "muted" }, "—")),
        el("td", { class: "muted" }, new Date(t.createdAt).toLocaleString()),
      ]);
      tbody.append(row);
    }
  };

  const refresh = () => api("/api/tasks").then(paint).catch(() => {});
  await refresh();
  listPollTimer = setInterval(refresh, 4000);
}

// ---- new task -------------------------------------------------------------------
async function renderNewTask() {
  app.innerHTML = "";
  const repos = await api("/api/repos").catch(() => []);
  const repoSelect = el("select", {}, repos.map((r) => el("option", { value: r.fullName }, r.fullName)));
  const title = el("input", { placeholder: "optional — defaults to the first line of your instructions" });
  const instructions = el("textarea", { placeholder: "What should the agent do? Be specific: which file, which behaviour, how to verify it." });
  const error = el("div", { class: "error-banner", style: "display:none" });
  const submitBtn = el("button", { class: "primary", type: "submit" }, "Start task");

  const submit = async (e) => {
    e.preventDefault();
    error.style.display = "none";
    submitBtn.disabled = true;
    try {
      if (!repos.length) throw new Error("The App isn't installed on any repository yet.");
      const task = await api("/api/tasks", { method: "POST", body: { repoFullName: repoSelect.value, title: title.value, instructions: instructions.value } });
      location.hash = `#/tasks/${task.id}`;
    } catch (err) {
      error.textContent = err.message;
      error.style.display = "block";
      submitBtn.disabled = false;
    }
  };

  const form = el("form", { class: "card", onsubmit: submit }, [
    el("label", {}, "Repository"),
    repoSelect,
    el("label", {}, "Title"),
    title,
    el("label", {}, "Instructions"),
    instructions,
    el("div", { style: "height:10px" }),
    submitBtn,
    el("button", { type: "button", onclick: () => (location.hash = "#/") }, "Cancel"),
  ]);
  app.append(error, form);
}

// ---- task detail: live log + diff ------------------------------------------------
async function renderTaskDetail(id) {
  app.innerHTML = "";
  const header = el("div", { class: "card" });
  const log = el("div", { id: "log" });
  const logCard = el("div", { class: "card" }, [el("label", {}, "Live log"), log]);
  const diffCard = el("div", { class: "card", style: "display:none" }, [el("label", {}, "Diff"), el("pre", { class: "diff" })]);
  app.append(el("div", { class: "toolbar" }, [el("button", { onclick: () => (location.hash = "#/") }, "← All tasks"), el("div", { class: "spacer" })]), header, logCard, diffCard);

  const paintHeader = (task) => {
    header.innerHTML = "";
    const cancelBtn = el("button", {
      onclick: async () => {
        cancelBtn.disabled = true;
        await api(`/api/tasks/${id}/cancel`, { method: "POST" }).catch(() => {});
      },
    }, "Cancel");
    cancelBtn.disabled = !["queued", "running"].includes(task.status);
    header.append(
      el("div", {}, [el("b", {}, `${task.owner}/${task.repo}${task.issueNumber ? ` #${task.issueNumber}` : ""}`), " — ", task.title]),
      el("div", { style: "margin-top:8px; display:flex; gap:10px; align-items:center" }, [
        el("span", { class: `badge ${task.status}` }, task.status),
        task.prUrl ? el("a", { href: task.prUrl, target: "_blank" }, "Pull request ↗") : el("span", { class: "muted" }, "no PR yet"),
        task.steps != null ? el("span", { class: "muted" }, `${task.steps} steps`) : "",
        task.costUsd != null ? el("span", { class: "muted" }, `$${task.costUsd.toFixed(4)}`) : "",
        el("div", { class: "spacer" }),
        cancelBtn,
      ]),
      task.error ? el("div", { class: "error-banner", style: "margin-top:10px" }, task.error) : "",
    );
    if (task.diff) {
      diffCard.style.display = "block";
      diffCard.querySelector("pre").innerHTML = renderDiff(task.diff);
    }
  };

  const task = await api(`/api/tasks/${id}`).catch(() => null);
  if (!task) {
    app.innerHTML = "";
    app.append(el("div", { class: "error-banner" }, "No such task."));
    return;
  }
  paintHeader(task);

  const addLine = (cls, html) => {
    const line = el("div", { class: cls }, []);
    line.innerHTML = html;
    log.append(line);
    log.scrollTop = log.scrollHeight;
  };
  let textBuf = "";
  const flushText = () => {
    if (textBuf.trim()) addLine("text", escapeHtml(textBuf));
    textBuf = "";
  };

  const render1 = (event) => {
    switch (event.type) {
      case "text_delta":
        textBuf += event.text;
        return;
      case "thinking_delta":
        return; // shown in the CLI, skipped here to keep the log short
      case "tool_call":
        flushText();
        return addLine("tool", `▶ ${escapeHtml(event.name)} ${escapeHtml(JSON.stringify(event.input).slice(0, 160))}`);
      case "tool_result":
        if (event.isError) addLine("err", `&nbsp;&nbsp;✗ ${escapeHtml(event.output.slice(0, 200))}`);
        return;
      case "retry":
        return addLine("retry", `↻ retrying: ${escapeHtml(event.reason)}`);
      case "done":
        flushText();
        return addLine("done", `■ ${event.result.status} in ${event.result.steps} steps`);
      default:
        return;
    }
  };

  let lastSeq = 0;
  let stopped = false;
  const openStream = () => {
    stream = new EventSource(`/api/tasks/${id}/stream?after=${lastSeq}`);
    stream.onmessage = (ev) => {
      lastSeq = Number(ev.lastEventId) || lastSeq;
      const event = JSON.parse(ev.data);
      render1(event);
      if (event.type === "done") {
        stopped = true;
        stream.close();
        api(`/api/tasks/${id}`).then(paintHeader).catch(() => {});
      }
    };
    stream.onerror = () => {
      stream.close();
      if (!stopped) setTimeout(openStream, 2000);
    };
  };
  openStream();
}

// ---- diff colouring (unified diff -> a few <span> classes, nothing fancier) -------
function renderDiff(diffText) {
  return diffText
    .split("\n")
    .map((line) => {
      const escaped = escapeHtml(line);
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) return `<span class="hunk">${escaped}</span>`;
      if (line.startsWith("@@")) return `<span class="hunk">${escaped}</span>`;
      if (line.startsWith("+")) return `<span class="add">${escaped}</span>`;
      if (line.startsWith("-")) return `<span class="del">${escaped}</span>`;
      return escaped;
    })
    .join("\n");
}

// ---- tiny DOM helper: el("div", {class:"x", onclick:fn}, ["a", node, ...]) --------
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined) node.setAttribute(k, v);
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === "" || child == null) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
function th(text) {
  return el("th", {}, text);
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
