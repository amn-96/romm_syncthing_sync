let state;

const $ = (sel) => document.querySelector(sel);
const helpIcon = (text, label = "Help") => `<span class="help" role="img" aria-label="${label}" ${tip(text)}>${HELP_ICON}</span>`;
const tipEl = Object.assign(document.createElement("div"), { id: "tooltip", role: "tooltip" });
document.body.append(tipEl);
let tipTarget = null;
function hideTip() {
  tipTarget?.removeAttribute("aria-describedby");
  tipTarget = null;
  tipEl.classList.remove("show");
}
function showTip(target) {
  if (target === tipTarget) return;
  hideTip();
  tipTarget = target;
  tipEl.innerHTML = esc(target.dataset.tip).replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  tipEl.classList.add("show");
  target.setAttribute("aria-describedby", tipEl.id);
  const anchor = target.getBoundingClientRect(), box = tipEl.getBoundingClientRect(), gap = 8;
  const above = anchor.top - box.height - gap >= gap;
  tipEl.style.left = `${Math.min(Math.max(gap, anchor.left + anchor.width / 2 - box.width / 2), innerWidth - box.width - gap)}px`;
  tipEl.style.top = `${above ? anchor.top - box.height - gap : anchor.bottom + gap}px`;
}
const tipOf = (e) => e.target.closest?.("[data-tip]");
document.addEventListener("pointerover", (e) => {
  if (e.pointerType !== "mouse" || tipEl.contains(e.target)) return;
  const target = tipOf(e);
  target ? showTip(target) : hideTip();
});
document.addEventListener("focusin", (e) => { const target = tipOf(e); if (target && e.target.matches(":focus-visible")) showTip(target); });
document.addEventListener("focusout", hideTip);
document.addEventListener("click", (e) => {
  const target = tipOf(e);
  if (e.target.closest?.('[aria-disabled="true"]')) {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!matchMedia("(hover: hover)").matches) target === tipTarget ? hideTip() : showTip(target);
    return;
  }
  if (!target?.hasAttribute("tabindex") || matchMedia("(hover: hover)").matches) return hideTip();
  e.preventDefault();  // a tip inside a label must not also toggle its control
  target === tipTarget ? hideTip() : showTip(target);
}, true);
document.addEventListener("keydown", (e) => e.key === "Escape" && hideTip());
addEventListener("scroll", hideTip, true);
addEventListener("resize", hideTip);

const asset = (path) => `/romm/${path.replace(/^\//, "")}`;
const cover = (path) => (path ? asset(path) : "");
// RomM ships a few legacy platforms (e.g. pico) as .ico only
const platIcon = (slug, lazy = false) => img("plat-icon", asset(`assets/platforms/${slug}.svg`), lazy, asset(`assets/platforms/${slug}.ico`));
const PUSH_ONLY_REASON = "Push-only mode is on, so RomM copies are never written to disk.";

const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const SYNC_MODE_NAMES = { watch: "Incremental", periodic: "Periodic (deprecated)" };
const syncErrors = () => state.last_sync?.errors ?? 0;

const isOpen = (f) => f.status === "conflict" || f.status === "differs";
const ofKind = (issues, kind) => issues.filter((issue) => issue.kind === kind);
const needCount = () => state.issues.filter((issue) => issue.counts).length;

function byPlatform() {
  const groups = new Map();
  for (const g of state.games) {
    if (!groups.has(g.platform_slug)) groups.set(g.platform_slug, { name: g.platform_name, slug: g.platform_slug, games: [] });
    groups.get(g.platform_slug).games.push(g);
  }
  return [...groups.values()];
}

function renderHero() {
  const count = needCount();
  const ls = state.last_sync;
  const tone = count ? "critical" : "ok";
  $("#ambient").className = `ambient ${tone}`;
  const headline = count ? plural(count, "issue") : "In sync";
  const errors = syncErrors();
  const listed = ls ? [...ls.pushed.map((f) => [f, "pushed to RomM"]), ...ls.pulled.map((f) => [f, "pulled from RomM"])] : [];
  $("#hero").innerHTML = `
    <div class="hero ${tone}"><div class="hero-card">
      <h1>${headline}</h1>
      ${errors ? `<h1 class="sync-errors">${plural(errors, "Sync Error")}</h1>` : ""}
      <div class="hero-sub">
        ${ls ? `<span>Last sync <strong>${clock(ls.finished_at)}</strong> (${ago(ls.finished_at)})</span>
          ${errors ? "" : `<span class="errors-ok">0 Sync Errors</span>`}` : "<span>No sync has finished yet</span>"}
        ${state.push_only ? `<span><strong>Push-only</strong>: nothing is written to the sync folders${state.push_only_because ? ` (${esc(state.push_only_because)})` : ""}</span>` : ""}
      </div>
      ${listed.length ? `<details class="hero-toggle">
        <summary class="pill">${plural(listed.length, "change")}<span class="chev">▶</span></summary>
        <ul class="hero-files">
          ${listed.map(([f, dir]) => `<li>${esc(f.file_name)}${f.game ? ` <span style="color:var(--text-dim)">${esc(f.game)}</span>` : ""}<span class="dir">${dir}</span></li>`).join("")}
        </ul></details>` : ""}
    </div></div>`;
}

// One entry per game with something in Needs You, newest problem first.
function needsGroups() {
  const tracked = new Map(state.games.map((g) => [g.rom_id, g]));
  const groups = new Map();
  for (const issue of state.issues.filter((i) => i.counts)) {
    const { rom_id, name, folder } = issue.game;
    // an issue no tracked game owns groups with the others about the same local name
    const key = String(rom_id ?? `${folder}/${name}`);
    if (!groups.has(key)) groups.set(key, { key, name, folder, game: tracked.get(rom_id), issues: [] });
    const group = groups.get(key);
    // an ambiguous match has no RomM game yet, so its details stand in for one
    if (issue.kind === "ambiguous") {
      const { platform_slug, platform_name, cover } = issue.details;
      group.game = { name, platform_slug, platform_name, cover };
    }
    group.issues.push(issue);
  }
  const count = (g, kind) => ofKind(g.issues, kind).length;
  return [...groups.values()].sort((a, b) => count(b, "ambiguous") - count(a, "ambiguous") || count(b, "conflict") - count(a, "conflict")
    || b.issues.length - a.issues.length || a.name.localeCompare(b.name));
}

function groupCard(g) {
  const chips = Object.entries(ISSUE_VIEWS).filter(([, view]) => view.chip).sort(([, a], [, b]) => a.chip.at - b.chip.at)
    .map(([kind, { chip }]) => [ofKind(g.issues, kind), chip]).filter(([issues]) => issues.length)
    .map(([issues, chip]) => `<span class="why ${chip.loud ? "" : "soft"}">${chip.label(issues)}</span>`).join("");
  const sub = g.game ? `${platIcon(g.game.platform_slug)}${esc(g.game.platform_name)}` : `Folder /${esc(g.folder)}`;
  return `<button class="conflict-card ${g.game ? "" : "plain"}" data-group="${esc(g.key)}">
      ${g.game ? img("cover", cover(g.game.cover), true) : ""}
      <div>
        <div class="title">${esc(g.name)}</div>
        <div class="meta">${sub}</div>
        <div class="chips">${chips}</div>
      </div>
      <span class="count-badge">${g.issues.length}</span>
    </button>`;
}

// The title and body of each FEATURE_NOTICES entry in src/webui/views.py
const FEATURE_NOTICES = {
  "snapshots-2.7.0": {
    title: "New in 2.7.0: RomM Snapshots",
    body: `<p>Support for <a href="https://github.com/rommapp/romm/releases#release-5.5.0" target="_blank" rel="noopener">RomM snapshots in 5.5.x</a>.
      This brings more robust save and state tracking on both sides of the sync service. It is a <b>recommended</b> but <b>permanent</b> migration,
      so it wasn't automatically applied.</p>
      <p>Set <code>ROMM_SNAPSHOTS=True</code> in your <code>.env</code> to migrate to this sync strategy and optionally, label your channel with
      <code>ROMM_SYNC_CHANNEL_NAME="{your_awesome_name}"</code>.</p>`,
  },
  "external-emu-3.1.0": {
    title: "New in 3.1.0: Switch saves from Peanuts Native",
    body: `<p>Support for syncing Switch saves from <a href="https://github.com/igawa6/peanuts-native" target="_blank" rel="noopener">Peanuts Native</a>.
      Create a new directory on your server for "standalone emulators" (more to come!), set <code>STANDALONE_EMU_SYNC_FOLDER</code> in your <code>.env</code>
      to it, and add this bind mount to your compose file to use this feature:</p>
      <p><code>- \${STANDALONE_EMU_SYNC_FOLDER}:/external_emu</code></p>`,
  },
  "arcade-platforms-3.2.0": {
    title: "RomM 5.5 split arcade platforms",
    body: `<p><code>mame</code>, <code>fbneo</code> and <code>fba</code> split from <code>arcade</code>; <code>cps1</code>-<code>cps3</code> merged into it. Check where RomM lists your games.</p>`,
  },
};
const SHARE_WIZARD_NOTICE = "share-wizard-3.0.0";  // a FEATURE_NOTICES entry shown as the Tools coachmark, not as a card
// A dismissable card atop Needs You: the title shares its line with Dismiss, so the body gets the full width
const noticeCard = (cls, title, body, dismiss) => `<div class="notice ${cls}">
  <div class="notice-head"><span>${title}</span>${dismiss ? `<button class="pill" ${dismiss}>Dismiss</button>` : ""}</div>${body}</div>`;
const warningDismissed = (id) => state.dismissed_warnings.includes(id);

const LAYOUT_TIP = "Recommended: saves per platform (saves/gba/Game.srm), states per platform and core (states/gba/mGBA/Game.state1).";
function renderNeedsYou() {
  const orphans = ofKind(state.issues, "orphan");
  const groups = needsGroups();
  const head = `<div class="section-head"><h2>Needs You</h2>${groups.length ? `<span class="count">${plural(needCount(), "issue")} in ${plural(groups.length, "game")}</span>` : ""}</div>`;
  const orphanList = orphans.length ? ISSUE_VIEWS.orphan.render(orphans) : "";
  const structureNotes = ofKind(state.issues, "library_structure");
  const structureList = () => ISSUE_VIEWS.library_structure.render(structureNotes);
  const structureSummary = `<summary><span class="chev">▶</span>Library Structure<span class="n">${structureNotes.length}</span>${helpIcon(LAYOUT_TIP)}</summary>`;
  const structure = structureNotes.length
    ? tree("structure", "structure", false, structureSummary, structureList, treeOpen.get("structure") ?? true) : "";
  if (state.library_empty) {
    const onPurpose = state.library_vanished
      ? `<p>If this was on purpose, please restart the app and use the “Get Started” onboarding steps to re-baseline your library. This will also reset the sync history.</p>
        <p><strong>Before taking any further action</strong>, STOP THIS APP (<code>docker compose down</code> or <code>docker stop</code>). Restart it when ready.</p>`
      : `<p>If this was on purpose, use “Get started” below to re-baseline your library from the contents of your RomM instance. This will also reset the sync history.</p>`;
    const gone = state.remembered_files ? noticeCard("auth-warning", `${HAZARD}Your sync library folders are empty, but RomM-Syncthing-Sync remembers ${plural(state.remembered_files, "file")}.`,
      `<p>Everything in your library is no longer visible to the app. Nothing has been deleted from RomM, and nothing will be overwritten.</p>
      <p>If this was a mistake, check your file mounts in <code>compose.yaml</code> or the source folder itself. You may need to restart your Syncthing too.</p>${onPurpose}`) : "";
    if (state.library_vanished) {
      $("#needs-you").innerHTML = `<div class="section-head"><h2>Empty Library</h2></div>${gone}`;
      return;
    }
    $("#needs-you").innerHTML = `<div class="section-head"><h2>Empty Library</h2></div>${gone}
      <div class="onboard-empty"><div><b>Your sync folders are empty.</b><p>Pick your platforms and a layout. Saves and states already in RomM are filled in,
        then the same setup shares the library with your devices through Syncthing.</p></div>
      <button class="pill use" data-onboard>Get started</button></div>`;
    return;
  }
  const authWarning = state.unauthenticated && !warningDismissed("unauthenticated") ? noticeCard("auth-warning", `${HAZARD}The dashboard is unauthenticated!`,
    "<p>Fill <code>WEBUI_USERNAME</code>, <code>WEBUI_PASSWORD</code> and <code>WEBUI_API_KEY</code> in <code>.env</code>.</p>", `data-dismiss-warning="unauthenticated"`) : "";
  const periodicWarning = state.sync_mode === "periodic" && !warningDismissed("periodic_deprecated") ? noticeCard("auth-warning", `${HAZARD}Periodic sync is deprecated`,
    "<p>It will be removed in a future release. Set <code>SYNC_MODE=watch</code> (the default) in <code>.env</code> for incremental sync.</p>", `data-dismiss-warning="periodic_deprecated"`) : "";
  const notices = state.feature_notices.filter((id) => id !== SHARE_WIZARD_NOTICE).map((id) => noticeCard("", FEATURE_NOTICES[id].title, FEATURE_NOTICES[id].body, `data-dismiss-notice="${id}"`)).join("");
  $("#needs-you").innerHTML = head + notices + authWarning + periodicWarning +
    (groups.length ? `<div class="conflict-grid">${groups.map(groupCard).join("")}</div>` : "") +
    (groups.length ? "" : `<div class="empty-ok"><span class="pulse-dot"></span>Nothing to resolve. Both sides agree.</div>`) +
    structure + orphanList;
}

// One file of a game: the Syncthing copy beside the RomM copy, under the folder it sits in. An open conflict opens its card.
function fileRow(g, f, hit) {
  const attrs = isOpen(f) ? `data-rom="${g.rom_id}" data-file="${esc(f.file_name)}" data-emu="${esc(f.emulator)}" data-kind="${f.kind}"` : `data-hist="${g.rom_id}"`;
  // a side's own modified time is when the device wrote or RomM received it, which differ for identical content
  const syncedAt = f.status === "synced" && f.last_synced;
  const copy = (c, missing) => (c ? `<span class="when">${ago(syncedAt || c.modified_at)}<small>${esc(c.device)}</small></span>` : `<span class="when missing">${missing}</span>`);
  const echo = echoOf(g, f), disk = f.local ? f : echo;
  return `<button class="file-row ${isOpen(f) ? "conflict" : ""} ${hit ? "hit" : ""}" ${attrs}>
    <span class="kind">${f.kind}</span><span class="fname"><span>${markQuery(f.file_name)}</span>${disk ? `<small>${esc(g.fs_folder)}/${disk.core ? `${esc(disk.core)}/` : ""}</small>` : ""}</span>
    ${echo ? `<span class="when" ${tip("RomM holds a copy of this sync-folder file")}>Same as<small>${esc(echo.file_name)}</small></span>` : copy(f.local, "Not on disk")}<span class="pair">${isOpen(f) ? STATUS_ICONS.crit : SWAP}</span>${copy(f.romm, "Not in RomM")}</button>`;
}

const treeOpen = new Map();  // data-tree key -> open, so the periodic re-render keeps what the user opened or closed
const lazyBodies = new Map();  // data-tree key -> builder of the body of a tree that was rendered closed and not opened yet

// Closed trees get an empty body that fillTree() builds on first open; only trees the user opened are built now. `hit` just marks open issues.
function tree(cls, key, hit, summary, body, open = treeOpen.get(key) ?? false) {
  // an open tree still fires its toggle event, which must not fill it again from a builder left over from an earlier render
  if (open) lazyBodies.delete(key);
  else lazyBodies.set(key, body);
  return `<details class="tree ${cls} ${hit ? "has-conflict" : ""}" data-tree="${esc(key)}" ${open ? "open" : ""}>${summary}<div class="tree-body">${open ? body() : ""}</div></details>`;
}

function fillTree(details) {
  const body = lazyBodies.get(details.dataset.tree);
  if (!body) return;
  lazyBodies.delete(details.dataset.tree);
  details.querySelector(":scope > .tree-body").innerHTML = body();
}

const treesOf = () => [...document.querySelectorAll("#ov-list details.tree")];
function syncFolds() {
  const pill = $("[data-fold]"), trees = treesOf();
  const allOpen = trees.length > 0 && trees.every((d) => d.open);
  const label = allOpen ? "Collapse all" : "Expand all";
  pill.classList.toggle("open", allOpen);
  pill.dataset.tip = label;
  pill.setAttribute("aria-label", label);
}

// The games whose files moved most recently: cover, when, how many files, and whether the game needs you. A click opens the game card.
const RECENT_ON_PHONE = 3;
// "now", "14m", "3h", "2d": the strip is too narrow for "14 min ago"
function agoShort(iso) {
  const min = Math.round((Date.now() - new Date(iso)) / 60000);
  return min < 1 ? "now" : min < 60 ? `${min}m` : min < 1440 ? `${Math.round(min / 60)}h` : `${Math.round(min / 1440)}d`;
}
function renderRecent() {
  const byId = new Map(state.games.map((g) => [g.rom_id, g]));
  const cards = state.recent.filter((r) => byId.has(r.rom_id)).map(({ rom_id, ts }) => {
    const g = byId.get(rom_id);
    const [tone, label] = g.files.some(isOpen) ? ["crit", "Conflicts"] : ["ok", "In Sync"];
    return `<button type="button" class="recent-card" data-hist="${rom_id}" ${tip(g.name, false)} aria-label="${esc(g.name)}, synced ${ago(ts)}, ${plural(g.files.length, "file")}, ${label}">
      ${img("cover", cover(g.cover), true)}
      <div class="recent-text"><span class="recent-when">${CLOCK}${agoShort(ts)}</span><span class="recent-files">${plural(g.files.length, "file")}</span></div>
      <span class="status-chip ${tone}" aria-hidden="true">${STATUS_ICONS[tone]}</span></button>`;
  });
  const box = $("#recent");
  box.hidden = !cards.length;
  box.innerHTML = cards.length ? `<div class="sub-head">Last Synced</div><div class="recent-grid">${cards.join("")}</div>` : "";
  fitRecent();
}
// always one row: as many cards as fit the width, at most 3 on a phone (2 when 3 would be cramped)
function fitRecent() {
  const grid = $(".recent-grid");
  if (!grid) return;
  const columns = getComputedStyle(grid).gridTemplateColumns.split(" ").length;
  const fit = sheetLayout.matches ? Math.min(columns, RECENT_ON_PHONE) : columns;
  [...grid.children].forEach((card, i) => { card.hidden = i >= fit; });
}
new ResizeObserver(fitRecent).observe($("#recent"));

// --- Sync overview: every game once, both sides in one row, grouped by platform; a search box and filters narrow it ---
const overview = { q: "", status: "all", plats: new Set(), group: "platform", sort: "name", dir: 1, platsOpen: true };
const GROUPS = [["platform", "Platform"], ["status", "Status"], ["none", "None"]];
const SORTS = [["name", "Name"], ["synced", "Synced"]];
const TONE_GROUPS = [["crit", "Conflicts"], ["one", "One Side"], ["ok", "In Sync"]];
const gameTone = (g) => (g.files.some(isOpen) ? "crit" : g.files.some((f) => !onDisk(g, f) || !f.romm) ? "one" : "ok");
const TONES = { ok: ["ok", "In Sync", () => STATUS_ICONS.ok], crit: ["crit", "Conflict", () => STATUS_ICONS.crit], one: ["held", "One Side", () => SWAP] };
const queryWords = () => overview.q.toLowerCase().split(/\s+/).filter(Boolean);
// Everything a platform answers to: RomM's name and slug, its folder, and every folder name the platform mapping gives the slug, so "gba", "mame" or "ps1" find it.
const platformTerms = (g) => [g.platform_name, g.platform_slug, g.fs_folder, ...(state.platform_map[g.platform_slug] ?? [])].map((t) => t.toLowerCase());
// Each word must hit the start of a platform term, or the game or a file name anywhere. Returns the files the words hit, or null for no match.
function matchOf(g) {
  const terms = platformTerms(g), name = g.name.toLowerCase(), files = new Set();
  for (const w of queryWords()) {
    const hits = g.files.filter((f) => f.file_name.toLowerCase().includes(w));
    if (!terms.some((t) => t.startsWith(w)) && !name.includes(w) && !hits.length) return null;
    hits.forEach((f) => files.add(f.file_name));
  }
  return files;
}
function markQuery(text) {
  const lower = text.toLowerCase(), on = new Array(text.length).fill(false);
  for (const w of queryWords()) for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + 1)) on.fill(true, i, i + w.length);
  return [...text].map((c, i) => (on[i] && !on[i - 1] ? "<mark>" : "") + esc(c) + (on[i] && !on[i + 1] ? "</mark>" : "")).join("");
}
function sideCell(g, side) {
  const have = g.files.filter((f) => (side === "local" ? onDisk(g, f) : f.romm)).length;
  const tone = !have ? "none" : g.files.some(isOpen) ? "crit" : have < g.files.length ? "part" : "ok";
  const mark = side === "romm" && g.files.some((f) => f.romm?.snapshot_id) ? `<span class="in-snapshot" ${tip("RomM Snapshot", false)}>${STACK}</span>` : `<span class="ov-dot"></span>`;
  return `<span class="ov-side ${tone}">${mark}${have}/${g.files.length}</span>`;
}
// A search folds under its own keys, so the folders it opens close again once it is cleared.
const foldKey = (path) => `${queryWords().length ? "ov-search" : "ov"}:${path}`;
const lastSynced = (g) => g.files.map((f) => f.last_synced).filter(Boolean).sort().at(-1) ?? "";
function gameTree(g, files) {
  const [chip, label, icon] = TONES[gameTone(g)], last = lastSynced(g);
  const platform = overview.group === "platform" ? "" : `<span class="ov-plat-tag">${esc(g.platform_name)}</span>`;
  const summary = `<summary><span class="chev">▶</span><span class="game-line game-link" data-hist="${g.rom_id}">${img("mini-cover", cover(g.cover), true)}<span class="gname">${markQuery(g.name)}</span>${platform}</span>
    ${sideCell(g, "local")}${sideCell(g, "romm")}<span class="ov-when">${last ? agoShort(last) : ""}</span>
    <span class="ov-cell"><span class="status-chip ${chip}" data-label="${label}">${icon()}<span class="chip-label">${label}</span></span></span></summary>`;
  return tree("sub", foldKey(`${g.platform_slug}/${g.rom_id}`), g.files.some(isOpen), summary, () => g.files.map((f) => fileRow(g, f, files.has(f.file_name))).join(""), files.size > 0 || undefined);
}

// "Never synced" sorts as the oldest
const sortGames = (games) => games.sort(([a], [b]) => overview.dir * (overview.sort === "synced" ? lastSynced(a).localeCompare(lastSynced(b)) : a.name.localeCompare(b.name)));
function overviewGroups(matched) {
  if (overview.group === "none") return [[null, matched]];
  if (overview.group === "status") return TONE_GROUPS.map(([tone, name]) => [{ key: `status:${tone}`, name, icon: "" }, matched.filter(([g]) => gameTone(g) === tone)]);
  return byPlatform().map((p) => [{ key: p.slug, name: p.name, icon: platIcon(p.slug, true) }, matched.filter(([g]) => g.platform_slug === p.slug)]);
}

function renderOverview() {
  const box = $("#overview");
  if (!box.firstChild) buildOverview(box);
  const searching = queryWords().length > 0, counts = { all: 0, crit: 0, one: 0, ok: 0 };
  const matched = state.games.map((g) => [g, searching ? matchOf(g) : new Set()]).filter(([g, files]) => files && (!overview.plats.size || overview.plats.has(g.platform_slug)));
  matched.forEach(([g]) => { counts.all++; counts[gameTone(g)]++; });
  const shown = sortGames(matched.filter(([g]) => overview.status === "all" || gameTone(g) === overview.status));
  box.querySelectorAll("[data-ov-status]").forEach((b) => { b.classList.toggle("on", b.dataset.ovStatus === overview.status); b.querySelector(".n").textContent = counts[b.dataset.ovStatus]; });
  box.querySelectorAll("[data-ov-group]").forEach((b) => b.classList.toggle("on", b.dataset.ovGroup === overview.group));
  box.querySelectorAll("[data-ov-sort]").forEach((b) => b.classList.toggle("on", b.dataset.ovSort === overview.sort));
  $("#ov-dir").textContent = overview.dir > 0 ? "↑" : "↓";
  $("#ov-dir").dataset.tip = overview.sort === "synced" ? (overview.dir > 0 ? "Oldest first" : "Newest first") : overview.dir > 0 ? "A to Z" : "Z to A";
  $("#ov-synced-head").classList.toggle("on", overview.sort === "synced");
  $("#ov-synced-head .arr").textContent = overview.sort === "synced" ? (overview.dir > 0 ? "▲" : "▼") : "▲▼";
  const active = overview.plats.size + (overview.status !== "all");
  $("#ov-fcount").textContent = active || "";
  $("[data-ov-filter]").classList.toggle("active", active > 0);
  $("[data-ov-reset-filters]").hidden = !active;
  $("#ov-plat-count").textContent = overview.plats.size ? `${overview.plats.size} of ${byPlatform().length}` : "All";
  $("#ov-chips").innerHTML = byPlatform().map((p) => `<button class="pill ov-chip ${overview.plats.has(p.slug) ? "on" : ""}" data-ov-plat="${p.slug}">${platIcon(p.slug, true)}${esc(p.name)}<span class="n">${p.games.length}</span></button>`).join("");
  const groups = overviewGroups(shown).filter(([, games]) => games.length);
  $("#ov-list").innerHTML = groups.map(([grp, games]) => !grp ? games.map(([g, files]) => gameTree(g, files)).join("")
    : tree(overview.group === "status" ? "by-status" : "", foldKey(grp.key), games.some(([g]) => g.files.some(isOpen)),
      `<summary><span class="chev">▶</span>${grp.icon}${esc(grp.name)}<span class="n">${plural(games.length, "game")}</span></summary>`,
      () => games.map(([g, files]) => gameTree(g, files)).join(""), searching || undefined)).join("")
    || `<div class="ov-empty">${!state.games.length ? "No games tracked yet. They show here once a sync matches saves or states to RomM."
      : `No games match${overview.q ? ` <b>${esc(overview.q)}</b>` : ""} with these filters. <button class="pill" data-ov-reset>Reset search and filters</button>`}</div>`;
  $("#ov-foot").textContent = `${plural(shown.length, "game")} of ${state.games.length}`;
  syncFolds();
}

const ovSeg = (attr, options) => `<div class="ov-seg">${options.map(([k, t]) => `<button data-${attr}="${k}">${t}</button>`).join("")}</div>`;
function buildOverview(box) {
  box.innerHTML = `
    <div class="ov-top" id="ov-top">
      <label class="ov-search">${glyph("M10 10m-7 0a7 7 0 1 0 14 0a7 7 0 1 0 -14 0", "M21 21l-6 -6")}
        <input id="ov-q" type="search" placeholder="Search games, files, or platforms" aria-label="Search games, files, or platforms" autocomplete="off" spellcheck="false" />
        <button class="ov-clear" data-ov-clear aria-label="Clear search">${glyph("M6 6l12 12", "M18 6l-12 12")}</button><kbd>/</kbd></label>
      <div class="ov-arrange">
        <span class="ov-ctl">Group ${ovSeg("ov-group", GROUPS)}</span>
        <span class="ov-ctl">Sort ${ovSeg("ov-sort", SORTS)}<button class="ov-dir" id="ov-dir" data-ov-dir></button></span>
      </div>
      <div class="ov-filter-box">
        <div class="ov-fhead">
          <div class="ov-fstatus">${ovSeg("ov-status", [["all", "All"], ["crit", "Conflicts"], ["one", "One Side"]].map(([k, t]) => [k, `${t}<span class="n"></span>`]))}
            <button class="pill ov-fclear" data-ov-reset-filters hidden>Clear</button></div>
          <button class="ov-filter-pill" data-ov-filter aria-expanded="false" aria-label="Filter" data-tip="Filter">${glyph("M4 4h16v2.172a2 2 0 0 1 -.586 1.414l-4.414 4.414v7l-6 2v-8.5l-4.48 -4.928a2 2 0 0 1 -.52 -1.345v-2.227z")/* Tabler "filter" (MIT) */}<span class="fcount" id="ov-fcount"></span></button>
        </div>
        <div class="ov-plats ${overview.platsOpen ? "open" : ""}">
          <button class="pill ov-plat-toggle" data-ov-plats aria-expanded="${overview.platsOpen}">Platforms<span class="n" id="ov-plat-count"></span></button>
          <div class="ov-chips-wrap"><div class="ov-chips" id="ov-chips"></div></div></div>
      </div>
    </div>
    <div class="panel ov-panel">
      <div class="ov-head"><span class="ov-game-col"><button class="pill fold" data-fold><span class="chev">▶</span></button></span>
        <span><i class="ov-badge st"></i>Syncthing</span><span><i class="ov-badge rm"></i>RomM</span>
        <span><button class="ov-sort-head" id="ov-synced-head" data-ov-sort="synced">Synced<span class="arr"></span></button></span><span>Status</span></div>
      <div id="ov-list"></div>
      <div class="ov-foot" id="ov-foot"></div>
    </div>`;
  const input = $("#ov-q");
  const search = (q) => { input.value = overview.q = q; box.classList.toggle("searching", !!q); renderOverview(); };
  input.addEventListener("input", () => search(input.value.trim()));
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); search(""); input.blur(); } });
  box.addEventListener("click", (e) => {
    const t = e.target.closest("[data-ov-status],[data-ov-plat],[data-ov-clear],[data-ov-reset],[data-ov-reset-filters],[data-ov-filter],[data-ov-plats],[data-ov-group],[data-ov-sort],[data-ov-dir]");
    if (!t) return;
    if (t.hasAttribute("data-ov-filter")) return toggleFilter(t);
    if (t.hasAttribute("data-ov-plats")) {
      overview.platsOpen = !overview.platsOpen;
      t.parentElement.classList.toggle("open", overview.platsOpen);
      return t.setAttribute("aria-expanded", overview.platsOpen);
    }
    if (t.dataset.ovGroup) overview.group = t.dataset.ovGroup;
    if (t.dataset.ovSort) {
      // a second click on the active sort flips it; Synced starts newest first
      overview.dir = overview.sort === t.dataset.ovSort ? -overview.dir : t.dataset.ovSort === "synced" ? -1 : 1;
      overview.sort = t.dataset.ovSort;
    }
    if (t.hasAttribute("data-ov-dir")) overview.dir = -overview.dir;
    if (t.hasAttribute("data-ov-reset-filters")) { overview.status = "all"; overview.plats.clear(); }
    if (t.dataset.ovStatus) overview.status = t.dataset.ovStatus;
    if (t.dataset.ovPlat) overview.plats.has(t.dataset.ovPlat) ? overview.plats.delete(t.dataset.ovPlat) : overview.plats.add(t.dataset.ovPlat);
    if (t.hasAttribute("data-ov-reset")) { overview.status = "all"; overview.plats.clear(); }
    search(t.hasAttribute("data-ov-clear") || t.hasAttribute("data-ov-reset") ? "" : overview.q);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !e.target.closest("input, textarea, select") && !$("#modal-root").innerHTML) { e.preventDefault(); input.focus(); }
  });
}

// the open box's size depends on the grid, so animate from the measured old size to the new one rather than in CSS
function toggleFilter(pill) {
  const box = pill.closest(".ov-filter-box"), before = box.getBoundingClientRect();
  const open = $("#ov-top").classList.toggle("open");
  pill.setAttribute("aria-expanded", open);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const after = box.getBoundingClientRect();
  box.animate([{ width: `${before.width}px`, height: `${before.height}px` }, { width: `${after.width}px`, height: `${after.height}px` }],
    { duration: 380, easing: "cubic-bezier(0.32, 0.72, 0, 1)" });
}

function renderUnmatched() {
  $("#unmatched").hidden = !state.unmatched.length;
  $("#unmatched-count").textContent = plural(state.unmatched.length, "game");
  $("#unmatched-body").innerHTML = state.unmatched.map((u) => `<li><strong>${esc(u.name)}</strong> in ${esc(u.local_platform)} · ${plural(u.files.length, "file")}.
    No RomM game with this file name on this platform. Check platform_mapping.yaml and the ROM's file name.</li>`).join("");
}

function renderBottom() {
  const files = state.games.flatMap((g) => g.files);
  const count = needCount();
  const ls = state.last_sync;
  const issues = $("#bar-issues");
  const tone = (n) => (n ? "critical" : "ok");
  issues.innerHTML = `<span class="${tone(count)}">${plural(count, "Issue")}</span><span class="${tone(syncErrors())}">${plural(syncErrors(), "Sync Error")}</span>`;
  $("#bar-last").textContent = ls ? `Last: ${ago(ls.finished_at)}` : "No sync yet";
  const figure = (n, noun, tail = "") => `<strong>${n}</strong> ${n === 1 ? noun : `${noun}s`}${tail}`;
  const ofKind = (kind) => files.filter((f) => f.kind === kind).length;
  $("#bar-stats").innerHTML = `
    <span class="stat-line"><span class="s-games">${figure(state.games.length, "game", `<span class="wide"> tracked</span>`)}</span>
    <span class="s-plats">${figure(byPlatform().length, "platform")}</span></span>
    <span class="stat-line"><span class="s-saves">${figure(ofKind("save"), "save")}</span>
    <span class="s-states">${figure(ofKind("state"), "state")}</span></span>`;
}

// Once the hero card has scrolled away the bar becomes the action bar: the issue readout joins it.
// The maintenance panel stays outside the bar (a backdrop-filter inside the sticky/fixed bar cannot blur the page) and is placed beside the button.
let lastAction = false;
function setActionBar(action) {
  lastAction = action;
  const bar = $("#bottombar");
  if (bar.classList.contains("action") === action) return;
  bar.classList.toggle("action", action);
  for (const [name, toggle] of Object.entries(PANELS)) placeMenuPanel($(`#${name}-panel`), $(toggle));
}
function placeMenuPanel(panel = $("#menu-panel"), toggle = $("#menu-toggle")) {
  panel.removeAttribute("style");
  const button = toggle.getBoundingClientRect();
  Object.assign(panel.style, sheetLayout.matches
    ? { bottom: `${$("#bottombar").getBoundingClientRect().height}px` }
    : { top: `${button.bottom + 10}px`, right: `${document.documentElement.clientWidth - button.right}px` });
}
const STICKY_TOP_PX = 12;  // keep in sync with .bottombar { top } in styles.css
// Land just past the point where the bar sticks, so "Needs you" sits right under it (desktop) without the bar reverting to its resting state,
// or at the top of the page under a bottom bar (mobile).
const PAST_STICK_PX = 16;
$("#bar-issues").addEventListener("click", (e) => {
  e.preventDefault();
  const bar = $("#bottombar");
  const barStyle = getComputedStyle(bar);
  const covered = barStyle.position === "sticky" ? STICKY_TOP_PX + bar.offsetHeight + parseFloat(barStyle.marginBottom) - PAST_STICK_PX : STICKY_TOP_PX;
  scrollTo({ top: $("#needs-you").getBoundingClientRect().top + scrollY - covered, behavior: "smooth" });
});
new IntersectionObserver(([sentinel]) => setActionBar(!sentinel.isIntersecting && sentinel.boundingClientRect.top < STICKY_TOP_PX * 2),
  { rootMargin: `-${STICKY_TOP_PX}px 0px 0px 0px` }).observe($("#bar-sentinel"));

function modal(inner, cls = "") {
  $("#modal-root").innerHTML = `<div class="scrim"><div class="modal ${cls}" role="dialog" aria-modal="true">${inner}</div></div>`;
}

function gameHead(game, subtitle) {
  const art = img("cover", cover(game.cover));
  // an ambiguous match has no RomM game yet, so nothing to link to
  return `<div class="modal-head">
    ${game.rom_id ? `<a href="${state.romm_url}/rom/${game.rom_id}" target="_blank" rel="noopener" ${tip("Open in RomM", false)}>${art}</a>` : art}
    <div><h3>${esc(game.name)}</h3>
      <div class="meta">${platIcon(game.platform_slug)}${esc(game.platform_name)}${subtitle}</div>
      ${game.rom_id ? `<div class="rom-meta"><span>RomM ID <b>${game.rom_id}</b></span>${game.sha1 ? `<span ${tip(game.sha1)}>SHA-1 <span class="mono">${esc(game.sha1.slice(0, 10))}</span></span>` : ""}</div>` : ""}</div>
    <button class="pill close">Close</button></div>`;
}

const HELP_ICON = glyph("M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0", "M12 17v.01", "M12 13.5a1.5 1.5 0 0 1 1 -1.5a2.6 2.6 0 1 0 -3 -4");
const HAZARD = glyph("M12 9v4", "M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.871l-8.106 -13.534a1.914 1.914 0 0 0 -3.274 0z", "M12 16h.01");
const SWAP = glyph("M7 10h14l-4 -4", "M17 14h-14l4 4");
// on a phone the chip is icon-only; press-and-hold shows its label and a quick tap flashes it (wider screens print the label)
{
  let timer;
  const chipOf = (e) => e.target.closest?.(".status-chip");
  const show = (chip, on) => chip.classList.toggle("show", on);
  document.addEventListener("pointerdown", (e) => {
    const c = chipOf(e);
    if (!c || e.pointerType === "mouse") return;
    clearTimeout(timer);
    if (c.classList.contains("show")) return show(c, false);  // a second tap dismisses the label
    show(c, true);
    const release = () => { timer = setTimeout(() => show(c, false), 1400); };
    c.addEventListener("pointerup", release, { once: true });
    c.addEventListener("pointercancel", release, { once: true });
  });
  document.addEventListener("contextmenu", (e) => { if (chipOf(e)) e.preventDefault(); });  // Android long-press menu
}

// Ask what the button's view says to, then POST the chosen action's `body` as listed
function settle(button, issues, after, game) {
  const issue = issues.find((i) => i.id === button.dataset.resolve);
  const { options } = viewOf(issue);
  const action = actionOf(issue, button.dataset.option, button.dataset.target ?? null);
  const entry = options[action.option];
  if (entry.dialog) return entry.dialog(issue);
  const send = (chosen) => () => post("/api/issues/resolve", chosen.body, options[chosen.option].done?.(issue, chosen), after);
  if (!entry.confirm) return send(action)();
  const choices = entry.choices?.(issue)?.map(({ option, cls, label = options[option].label }) => {
    const chosen = option && actionOf(issue, option);
    return { label, cls, run: chosen && send(chosen), reason: chosen && refusal(chosen) };
  });
  confirmAction(entry.confirm(issue, action, game), send(action), choices);
}

function openGroup(key) {
  const g = needsGroups().find((x) => x.key === key);
  if (!g) return closeModal();
  const head = g.game ? gameHead(g.game, ` · ${plural(g.issues.length, "issue")}`)
    : `<div class="modal-head" style="grid-template-columns:1fr auto"><div><h3>${esc(g.name)}</h3>
        <div class="meta">Folder /${esc(g.folder)} · ${plural(g.issues.length, "issue")}</div></div><button class="pill close">Close</button></div>`;
  const sections = Object.entries(ISSUE_VIEWS).map(([kind, view]) => {
    const issues = ofKind(g.issues, kind);
    return issues.length ? view.render(issues, g.game) : "";
  }).join("");
  const copies = [...ofKind(g.issues, "syncthing_conflict"), ...ofKind(g.issues, "duplicate")].map((issue) => issue.details.file_name);
  const settled = (g.game?.files ?? []).filter((f) => !isOpen(f) && f.status !== "blocked" && !copies.includes(f.file_name));
  modal(head + sections + (settled.length ? issueSection("No Conflict", settled.map((f) => `<div class="issue">${fileHead(f)}${statusRow(g.game.rom_id, f)}</div>`)) : ""), "wide");
  const reopen = () => openGroup(key);
  $(".scrim").onclick = (e) => {
    if (e.target.classList.contains("scrim") || e.target.classList.contains("close")) return closeModal();
    const bulk = e.target.closest("[data-bulk]")?.dataset.bulk;
    if (bulk) {
      const slot = e.target.closest(".bulk-slot");
      const scoped = ofKind(g.issues, "syncthing_conflict").filter((issue) => !slot.dataset.scope || issue.details.file_name === slot.dataset.scope);
      if (bulk === "ask") slot.innerHTML = bulkConfirm(scoped);
      if (bulk === "cancel") slot.innerHTML = `<button class="pill" data-bulk="ask">${esc(slot.dataset.label)}</button>`;
      if (bulk === "yes") post("/api/issues/resolve-many", scoped.map((issue) => actionOf(issue, "keep_original").body),
        `Backed up and removed ${plural(scoped.length, "sync-conflict file")}.`, reopen);
      return;
    }
    const button = e.target.closest("[data-resolve]");
    if (button) settle(button, g.issues, reopen, g.game);
  };
}

const ACTIONS = {
  push: "Pushed to RomM", pull: "Pulled from RomM", conflict: "Detected a conflict",
  resolve_local: "Kept the Syncthing copy", resolve_romm: "Kept the RomM copy",
  match: "Confirmed both sides are identical",
  romm_echo: "Kept the Syncthing copy over a RomM client copy",
  delete_romm: "Deleted from RomM and backed up",
  migrate: "Moved between the platform folder and a core folder",
};

async function openHistory(romId) {
  const game = state.games.find((g) => g.rom_id === romId);
  // Replace RomM's copies is listed on the game, not among the issues
  const [events, { replace }] = await Promise.all(["/history", ""].map(async (path) => (await fetch(`/api/games/${romId}${path}`)).json()));
  const eventRow = (e) => `<li><span class="when">${stamp(e.ts)} · ${ago(e.ts)}</span>
      <span>${e.success ? ACTIONS[e.action] : `Failed to ${e.action.split("_")[0]}`}
        <span class="detail">${e.success ? `${e.device ? esc(e.device) : ""}${e.backup_path ? ` · previous copy backed up` : ""}` : esc(e.error)}</span></span></li>`;
  const card = (file) => {
    const own = events.filter((e) => e.kind === file.kind && e.file_name === file.file_name && e.emulator === file.emulator);
    const open = isOpen(file) ? `<button class="pill" data-group="${game.rom_id}">Resolve</button>` : "";
    return `<div class="issue">${fileHead(file)}${statusRow(game.rom_id, file)}
      ${own.length || open ? `<div class="card-foot">${own.length ? `<details class="file-history"><summary>${plural(own.length, "sync event")}</summary>
        <ul class="history">${own.map(eventRow).join("")}</ul></details>` : ""}${open}</div>` : ""}</div>`;
  };
  modal(`${gameHead(game, "")}<div class="issues">${game.files.map(card).join("")}</div>${replace ? viewOf(replace).render([replace]) : ""}`);
  $(".scrim").onclick = (e) => {
    if (e.target.classList.contains("scrim") || e.target.classList.contains("close")) return closeModal();
    const button = e.target.closest("[data-resolve]");
    if (button) return settle(button, [replace], () => openHistory(romId), game);
    const group = e.target.closest("[data-group]");
    if (group) openGroup(group.dataset.group);
  };
}

// `choices` replaces the default No/Yes buttons: { label, cls, run, reason }, where a reason disables the button.
function confirmAction(message, onYes, choices = [{ label: "No", cls: "no" }, { label: "Yes", cls: "yes", run: onYes }]) {
  const box = document.createElement("div");
  box.className = "scrim";
  box.innerHTML = `<div class="modal confirm" role="alertdialog" aria-modal="true"><p>${message}</p>
    <div class="confirm-actions">${choices.map((c, i) => `<button class="${c.cls}" data-choice="${i}" ${blockedBy(c.reason)}>${c.label}</button>`).join("")}</div></div>`;
  box.onclick = (e) => {
    e.stopPropagation();
    const choice = e.target.closest("[data-choice]");
    if (choice?.disabled) return;
    if (choice) choices[choice.dataset.choice].run?.();
    if (e.target === box || choice) box.remove();
  };
  $("#modal-root").append(box);
}

// the periodic reload pauses while a dialog is open, so catch up as it closes
function closeModal() { $("#modal-root").innerHTML = ""; load(); }

// POSTs JSON and returns the reply, or throws an Error worded for the user: the server's detail, else the HTTP status.
async function call(url, body) {
  let response;
  try {
    response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  } catch { throw new Error("Network error: can't reach the server."); }
  const reply = await response.json().catch(() => ({}));
  if (response.ok) return reply;
  const { detail } = reply;
  const message = Array.isArray(detail) ? detail.map((d) => `${d.loc.at(-1)}: ${d.msg}`).join("; ") : detail || `${response.status} ${response.statusText}`;
  throw Object.assign(new Error(message), { status: response.status });
}

// `message` is the page's wording; without one the server's reply is shown.
async function post(url, body, message, after = closeModal) {
  let reply, failed;
  try { reply = await call(url, body); } catch (error) { failed = error; }
  // a 404 or 409 means the page is behind the server, so it reloads to show what is there now
  if (failed && ![404, 409].includes(failed.status)) return toast(failed.message);
  await load();
  after();  // the group modal re-opens on what is left, or closes when the game is clear
  toast(failed?.message ?? message ?? reply.message);
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  setTimeout(() => t.classList.remove("show"), 3200);
}

function sizeOf(files) {
  const bytes = files.reduce((sum, f) => sum + (f.local?.size_bytes || 0), 0);
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(2)} GB` : kb(bytes);
}

const ROMM_CHECK_MS = 30 * 60 * 1000;
let configOpen = false;  // survives renderMenu(), which rebuilds the panel after every action
const configValue = (name, value) => (name.endsWith("_SECONDS") ? `${value} s` : name.endsWith("_DAYS") ? `${value} d` : String(value));

const stat = (label, value, cls = "") => `<div class="menu-stat ${cls}"><span>${label}</span><span>${value}</span></div>`;
let rommStatus = { version: "Checking…" };  // from /api/romm-status, refreshed on its own so an unreachable RomM never blocks the page
const rommRow = () => (rommStatus.error
  ? stat("RomM Version", `<span class="hazard">⚠ Unreachable</span>`, "error") + `<div class="menu-note">${esc(rommStatus.error)}</div>`
  : rommStatus.outdated
    ? stat("RomM Version", `<span class="hazard">⚠ ${esc(rommStatus.version)}</span>`, "error") + `<div class="menu-note">RomM 5.5 or later is recommended.</div>`
    : stat("RomM Version", esc(rommStatus.version)));

async function checkRomm() {
  rommStatus = await (await fetch("/api/romm-status")).json();
  $("#menu-toggle").classList.toggle("warn", !!rommStatus.error);
  $("#romm-row").innerHTML = rommRow();
}

let update = {};  // from /api/update-status
let poppedVersion;  // the update popup shows once per version per page load
const updateLine = () => `${HAZARD}New RomM Syncthing Sync Version Available: ${esc(update.latest)}`;
async function checkUpdate() {
  update = await (await fetch("/api/update-status")).json();
  if (!update.newer || poppedVersion === update.latest) return;
  poppedVersion = update.latest;
  renderMenu();
  const pop = $("#update-pop");
  pop.innerHTML = updateLine();
  pop.hidden = false;
  placeMenuPanel(pop);
}
$("#update-pop").addEventListener("animationend", (e) => (e.target.hidden = true));
$("#update-pop").addEventListener("click", (e) => { e.currentTarget.hidden = true; setMenuOpen(true); });

// The RomM account the sync runs as: its avatar from RomM, or its initial when it has none or the image fails.
function userChip() {
  const u = state.user;
  const photo = u.avatar_path ? img("", asset(`assets/romm/assets/${u.avatar_path}`), false).replace("<img", '<img onerror="this.remove()"') : "";
  return `<span class="user-chip" ${tip(`Signed in to RomM as ${u.username}`)}><span class="avatar">${esc(u.username[0].toUpperCase())}${photo}</span>${esc(u.username)}<span class="role">${esc(u.role)}</span></span>`;
}

function renderMenu() {
  const files = state.games.flatMap((g) => g.files.filter((f) => f.local));
  const saves = files.filter((f) => f.kind === "save");
  const states = files.filter((f) => f.kind === "state");
  const b = state.backups;
  const lib = state.romm_library;
  const info = state.server_info;
  const configRows = Object.entries(info.config).map(([name, value]) => stat(`<span class="mono">${name}</span>`, esc(configValue(name, value)))).join("");
  $("#menu-panel").innerHTML = `
    <button class="menu-close" data-action="close" aria-label="Close"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
    <div class="menu-head"><div class="menu-label">Server info</div>${userChip()}</div>
    ${stat("RomM_Syncthing_Sync Version", esc(info.sync_version))}
    <div id="romm-row">${rommRow()}</div>
    ${stat("Sync Mode", SYNC_MODE_NAMES[state.sync_mode])}
    <details class="menu-config" ${configOpen ? "open" : ""}>
      <summary class="menu-stat"><span>Sync Configuration</span><span class="chev">▶</span></summary>
      ${configRows}
    </details>
    <div class="menu-label">Server stats</div>
    ${stat(plural(saves.length, "save file"), sizeOf(saves))}
    ${stat(plural(states.length, "state file"), sizeOf(states))}
    ${stat(plural(b.count, "backup"), kb(b.size_bytes))}
    ${stat(`Total tracked files: ${files.length}`, sizeOf(files), "separated total")}
    ${stat(`RomM library: ${lib.roms.toLocaleString()} ROMs`, `${(lib.size_bytes / 2 ** 30).toFixed(0)} GB`, "separated")}
    <div class="menu-label">Maintenance</div>
    ${update.newer ? `<a class="menu-note update-note" href="${esc(update.release_url)}" target="_blank" rel="noopener">${updateLine()}</a>` : ""}
    <button class="pill menu-action" data-action="rebuild-library">Rebuild romm_syncthing_sync library</button>
    <div id="reset-slot"><button class="pill menu-action" data-action="confirm-reset-history">Re-baseline Sync DB</button></div>
    <button class="pill menu-action" data-action="reset-ui-messages">Reset UI Messages</button>
    ${state.push_only ? `<div class="menu-note">Push-only: nothing is written to the sync folders.</div>` : ""}
    ${state.unauthenticated && warningDismissed("unauthenticated") ? `<div class="menu-note auth-note">${HAZARD}WebUI is unauthenticated.</div>` : ""}
    <div class="menu-disclaimer">Unofficial. Not affiliated with RomM.</div>`;
}

async function runAction(button, action) {
  document.querySelectorAll(".menu-action").forEach((b) => (b.disabled = true));
  button.classList.add("busy");
  const label = button.querySelector("small") || button;
  const poll = ["rebuild-library", "pull"].includes(action) && setInterval(async () => {
    const { phase, done, total } = await (await fetch("/api/actions/rebuild-library/progress")).json();
    if (!total) return;
    button.style.setProperty("--progress", `${Math.round((100 * done) / total)}%`);
    label.textContent = `${phase} ${done}/${total}`;
  }, 400);
  let message;
  try { message = (await call(`/api/actions/${action}`)).message; } catch (error) { message = error.message; } finally {
    clearInterval(poll);
    button.classList.remove("busy");
    document.querySelectorAll(".menu-action").forEach((b) => (b.disabled = false));
  }
  await load();
  renderMenu();
  renderTools();
  toast(message);
}

// Tools and Maintenance share the panel behaviour; opening one closes the other
const PANELS = { menu: "#menu-toggle", tools: "#tools-toggle" };  // each panel is #<name>-panel
function setPanelOpen(name, open) {
  if (open) Object.keys(PANELS).filter((other) => other !== name).forEach((other) => setPanelOpen(other, false));
  $(`#${name}-panel`).hidden = !open;
  $(PANELS[name]).setAttribute("aria-expanded", String(open));
  document.body.classList.toggle("menu-open", Object.keys(PANELS).some((n) => !$(`#${n}-panel`).hidden));
  if (open) {
    $("#update-pop").hidden = $("#coach").hidden = true;
    placeMenuPanel($(`#${name}-panel`), $(PANELS[name]));
  }
}
function setMenuOpen(open) {
  setPanelOpen("menu", open);
  if (open) checkRomm();
}
const closePanels = () => Object.keys(PANELS).forEach((name) => setPanelOpen(name, false));
$("#menu-toggle").addEventListener("click", () => setMenuOpen($("#menu-panel").hidden));
$("#tools-toggle").addEventListener("click", () => setPanelOpen("tools", $("#tools-panel").hidden));
$("#menu-panel").addEventListener("toggle", (e) => (configOpen = e.target.open), true);

const TOOL_GLYPHS = {
  // Tabler Icons (MIT): "share", "cloud-download", "trash"
  share: glyph("M3 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", "M15 6a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", "M15 18a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", "M8.7 10.7l6.6 -3.4", "M8.7 13.3l6.6 3.4"),
  pull: glyph("M19 18a3.5 3.5 0 0 0 0 -7h-1a5 4.5 0 0 0 -11 -2a4.6 4.4 0 0 0 -2.1 8.4", "M12 13l0 9", "M9 19l3 3l3 -3"),
  prune: glyph("M4 7l16 0", "M10 11l0 6", "M14 11l0 6", "M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12", "M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3"),
};
const SHARE_WIZARD_PITCH = "Share your library with your handhelds. The wizard creates the Syncthing shares each device needs.";
const toolRow = (attrs, icon, title, sub, extra = "") => `<button class="tool-row ${attrs.includes("data-action") ? "menu-action" : ""}" ${attrs}>
  <span class="tool-ico ${icon === TOOL_GLYPHS.share ? "st" : ""}">${icon}</span><span>${title}<small>${sub}</small></span>${extra}</button>`;
function renderTools() {
  const isNew = state.feature_notices.includes(SHARE_WIZARD_NOTICE);
  const b = state.backups;
  const coach = $("#coach");
  $("#tools-toggle").classList.toggle("new", isNew || !!coach.dataset.shown);
  $("#tools-panel").innerHTML = `
    <button class="menu-close" data-action="close" aria-label="Close"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg></button>
    ${toolRow(`data-open="syncthing-setup"`, TOOL_GLYPHS.share, "Syncthing Share Wizard", "Automatically create Syncthing shares for your devices.", `<span class="new-badge">NEW</span>`)}
    <a class="tool-row" href="${esc(state.romm_url)}" target="_blank" rel="noopener"><span class="tool-ico"><img src="${asset("assets/isotipo.svg")}" onerror="this.onerror=null;this.src='isotipo.svg'" alt="" /></span><span>Open RomM<small>Your RomM instance ↗</small></span></a>
    ${toolRow(`data-action="pull" ${state.push_only ? "disabled" : ""}`, TOOL_GLYPHS.pull, "Pull from RomM", state.push_only ? "Off in push-only mode" : "Pull all changes from RomM now.")}
    <div id="prune-slot">${toolRow(`data-action="prune"`, TOOL_GLYPHS.prune, "Prune backups", `${plural(b.count, "backup")}, ${kb(b.size_bytes)}`)}</div>`;
  if (!isNew || coach.dataset.shown) return;
  // the coachmark and the dot are for the first launch only: dismissed as soon as shown, the dot stays until the page reloads
  coach.dataset.shown = "1";
  call(`/api/feature-notices/${SHARE_WIZARD_NOTICE}/dismiss`, {});
  coach.innerHTML = `<b><span class="new-badge">NEW</span>Syncthing Share Wizard</b>${SHARE_WIZARD_PITCH}<br><button class="pill">Got it</button>`;
  coach.hidden = false;
  placeMenuPanel(coach, $("#tools-toggle"));
}
$("#coach").addEventListener("click", (e) => { e.currentTarget.hidden = true; if (!e.target.closest("button")) setPanelOpen("tools", true); });

function panelClick(e) {
  const button = e.target.closest("button");
  if (!button) return;
  if (button.dataset.open === "syncthing-setup") {
    closePanels();
    openSetup();
    // with Syncthing set in .env there is nothing to fill in on Connect, so it runs straight away and stays only on a path error
    if (state.syncthing_env_credentials) {
      setup.skippedConnect = true;
      setupNext();
    }
  } else if (button.dataset.action === "prune") {
    const b = state.backups;
    $("#prune-slot").innerHTML = `<div class="menu-confirm">Delete all ${plural(b.count, "backup")} (${kb(b.size_bytes)})? This cannot be undone.
      <div class="confirm-actions"><button class="no">No</button><button class="yes" data-action="prune-backups">Yes</button></div></div>`;
  } else if (button.dataset.action === "confirm-reset-history") {
    $("#reset-slot").innerHTML = `<div class="menu-confirm">Forget the sync history and re-learn it from the files on disk? Files that differ from RomM's copy will need your decision.
      <div class="confirm-actions"><button class="no">No</button><button class="yes" data-action="reset-history">Yes</button></div></div>`;
  } else if (button.classList.contains("no")) {
    renderMenu();
    renderTools();
  } else if (button.dataset.action === "close") {
    closePanels();
  } else if (button.dataset.action) {
    if (button.dataset.action === "reset-ui-messages") delete $("#coach").dataset.shown;
    runAction(button, button.dataset.action);
  }
}
$("#menu-panel").addEventListener("click", panelClick);
$("#tools-panel").addEventListener("click", panelClick);
sheetLayout.addEventListener("change", () => setActionBar(lastAction));
for (const type of ["touchmove", "wheel"]) {
  document.addEventListener(type, (e) => {
    if ((e.type === "wheel" && !sheetLayout.matches) || e.touches?.length > 1) return;  // two fingers are a pinch-zoom, never a page drag
    const card = e.target.closest?.(".modal, .menu-panel");
    if (card) {  // a swipe is let through only when a box under it (the card, a sheet, a step pane) can scroll; otherwise it would drag the page behind
      const scrolls = (el) => el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY);
      let el = e.target;
      while (el !== card && !scrolls(el)) el = el.parentElement;
      if (!scrolls(el)) e.preventDefault();
    } else if ($("#modal-root").firstChild || document.body.classList.contains("menu-open")) e.preventDefault();
  }, { passive: false });
}
document.addEventListener("click", (e) => {
  const path = e.composedPath();  // the clicked button may already be replaced
  if (!["#menu-panel", "#menu-toggle", "#tools-panel", "#tools-toggle", "#update-pop", "#coach"].some((id) => path.includes($(id)))) closePanels();
});

function render() {
  state.issues.forEach(viewOf);
  lazyBodies.clear();
  for (const chip of [$("#push-only-chip"), $("#bar-push-only")]) {
    chip.hidden = !state.push_only;
    chip.textContent = "Push-only";
    chip.dataset.tip = state.push_only_because ? `On because ${state.push_only_because}. ${PUSH_ONLY_REASON}` : PUSH_ONLY_REASON;
    chip.tabIndex = 0;
  }
  renderHero();
  renderNeedsYou();
  renderRecent();
  renderOverview();
  renderUnmatched();
  renderBottom();
  renderMenu();
  renderTools();
}

let foldSync;
document.addEventListener("toggle", (e) => {
  if (!e.target.dataset.tree) return;
  treeOpen.set(e.target.dataset.tree, e.target.open);
  if (e.target.open) fillTree(e.target);
  // toggle events arrive one task per <details>, so a fold-all would otherwise run syncFolds once per tree
  foldSync ??= requestAnimationFrame(() => { foldSync = null; syncFolds(); });
}, true);

document.addEventListener("click", (e) => {
  if (e.target.closest(".modal")) return;
  if (e.target.closest("[data-onboard]")) return openOnboarding();
  if (e.target.closest("[data-clear-orphans]")) {
    const orphans = ofKind(state.issues, "orphan");
    return post("/api/issues/resolve-many", orphans.map((issue) => actionOf(issue, "dismiss").body), `Cleared ${plural(orphans.length, "file")}.`, () => {});
  }
  const resolveButton = e.target.closest("[data-resolve]");
  if (resolveButton) return settle(resolveButton, state.issues, () => {});
  const notice = e.target.closest("[data-dismiss-notice]");
  if (notice) return post(`/api/feature-notices/${notice.dataset.dismissNotice}/dismiss`, {}, "Notice dismissed", () => {});
  const warning = e.target.closest("[data-dismiss-warning]");
  if (warning) return post(`/api/warnings/${encodeURIComponent(warning.dataset.dismissWarning)}/dismiss`, {}, "Warning dismissed", () => {});
  const fold = e.target.closest("[data-fold]");
  if (fold) {
    const open = !fold.classList.contains("open");
    // building a body adds the nested trees, so expanding repeats until none are left closed
    let trees;
    do {
      trees = treesOf();
      trees.forEach((d) => { if (open) fillTree(d); d.open = open; });
    } while (open && trees.length < treesOf().length);
    return;
  }
  if (e.target.closest("summary .help")) return e.preventDefault();  // reading the tip must not fold the section
  const hist = e.target.closest("[data-hist]");
  const group = e.target.closest("[data-group]");
  const row = e.target.closest(".file-row.conflict");
  if (hist) {
    e.preventDefault();  // a game name inside a <summary> would otherwise also toggle the tree
    openHistory(Number(hist.dataset.hist));
  } else if (group) {
    openGroup(group.dataset.group);
  } else if (row) {
    openGroup(row.dataset.rom);
  }
});
document.addEventListener("keydown", (e) => e.key === "Escape" && ($(".confirm") ? $(".confirm").parentElement.remove() : $(".wizard") ? exitSetup() : closeModal()));

const mark = $(".brand-mark");
// the maintenance button: the mark's cog, without the controller
const barMark = mark.cloneNode(true);
barMark.setAttribute("class", "bar-mark");
barMark.setAttribute("aria-hidden", "true");
barMark.removeAttribute("role");
barMark.querySelector("title").remove();  // it would replace the button's "Maintenance" tooltip
const GEAR_LOOP = `<g class="mark-loop"><g class="mark-sync"><path transform="rotate(0 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(225 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(270 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(315 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/></g><g class="mark-romm"><path transform="rotate(45 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(90 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(135 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(180 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/></g><g class="mark-tooth"><path transform="rotate(0 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(45 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(90 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(135 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(180 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(225 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(270 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(315 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/></g></g>`;
barMark.querySelector(".mark-loop").outerHTML = GEAR_LOOP;
barMark.querySelector(".mark-ink").remove();  // the cog alone, so it reads as settings beside the Tools icon
$("#menu-toggle").append(barMark);
// desktop: the same mark leads the bar as the app's logo and scrolls to the top
const brandMark = mark.cloneNode(true);
brandMark.setAttribute("class", "bar-brand-mark");
brandMark.setAttribute("aria-hidden", "true");
brandMark.removeAttribute("role");
brandMark.querySelector("title").remove();
$("#bar-brand").append(brandMark);
$("#bar-brand").addEventListener("click", (e) => { e.preventDefault(); scrollTo({ top: 0, behavior: "smooth" }); });
// a touch enters on press and leaves on release, so these cover both hover and touch-and-hold
for (const el of [mark, $("#bar-brand")]) {
  for (const [type, spinning] of [["pointerenter", true], ["pointerleave", false], ["pointercancel", false]]) {
    el.addEventListener(type, () => el.classList.toggle("spinning", spinning));
  }
}
mark.addEventListener("contextmenu", (e) => e.preventDefault());  // Android long-press menu

// the same sun/moon switch sits in the top row on a phone and in the bar on desktop
const THEME_SWITCH = `<span class="sw-thumb"></span><span class="sw-opt">${glyph("M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0", "M3 12h1m8 -9v1m8 8h1m-9 8v1m-6.4 -15.4l.7 .7m12.1 -.7l-.7 .7m0 11.4l.7 .7m-12.1 -.7l-.7 .7")}</span>
  <span class="sw-opt">${glyph("M12 3c.132 0 .263 0 .393 0a7.5 7.5 0 0 0 7.92 12.446a9 9 0 1 1 -8.313 -12.454z")}</span>`;
const THEME_BUTTONS = [$("#theme-toggle"), $("#bar-theme")];
for (const button of THEME_BUTTONS) button.innerHTML = THEME_SWITCH;
function showTheme() {
  const dark = document.documentElement.dataset.theme === "dark";
  for (const button of THEME_BUTTONS) button.setAttribute("aria-checked", String(dark));
}
for (const button of THEME_BUTTONS) {
  button.addEventListener("click", () => {
    document.documentElement.dataset.theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    showTheme();
  });
}
showTheme();

const LOG_LINES = 500;
// loguru's terminal colors, as SGR code -> CSS class
const ANSI_CLASSES = { 1: "a-bold", 2: "a-dim", 31: "a-red", 32: "a-green", 33: "a-yellow", 34: "a-blue", 35: "a-magenta", 91: "a-red", 94: "a-blue", 95: "a-magenta" };
function ansiToHtml(line) {
  let classes = [];
  return line.split(/\x1b\[([\d;]*)m/).map((part, i) => {
    if (i % 2) {
      classes = Number(part) ? [...classes, ANSI_CLASSES[part]].filter(Boolean) : [];
      return "";
    }
    return classes.length ? `<span class="${classes.join(" ")}">${esc(part)}</span>` : esc(part);
  }).join("");
}
async function loadLogs() {
  const pre = $("#applog-body");
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
  pre.innerHTML = (await (await fetch("/api/logs")).json()).slice(-LOG_LINES).map(ansiToHtml).join("");
  if (atBottom) pre.scrollTop = pre.scrollHeight;
}
$("#applog").addEventListener("toggle", (e) => e.target.open && loadLogs());

let lastStateText;  // the periodic reload skips render() when the server state did not change
async function load() {
  const stateText = await (await fetch("/api/state")).text();
  if (stateText === lastStateText) {
    renderHero();  // only these two show relative times
    renderBottom();
    return;
  }
  lastStateText = stateText;
  state = JSON.parse(stateText);
  render();
  if ($("#applog").open) loadLogs();
}

load().then(() => { checkRomm(); checkUpdate(); });
setInterval(checkRomm, ROMM_CHECK_MS);
setInterval(checkUpdate, ROMM_CHECK_MS);
const refresh = () => !document.hidden && !$("#modal-root").innerHTML && $("#menu-panel").hidden && load();
setInterval(refresh, 30000);
document.addEventListener("visibilitychange", refresh);

const merge = { slug: "", folders: [], keep: "", preview: null, busy: false, error: "", access: {} };
const MERGE_TAGS = { replace: ["warn", "Replaces"], discard: ["info", "Older"] };

const mergeReady = () => merge.preview?.files.length && !merge.busy
  && merge.preview.devices.every((d) => merge.access[d.id].url && (merge.access[d.id].api_key || d.saved_key));

// Shares on a folder being emptied: removed, then added back on the kept one, which takes each device's own Syncthing.
function shareMoveSteps() {
  const { shares, devices } = merge.preview;
  return `<ol class="steps"><li>Remove these shares</li><li>Move files into /${esc(merge.keep)}</li><li>Share /${esc(merge.keep)} again</li></ol>
    ${shares.map((s) => `<div class="share-row"><strong>${esc(s.label)}</strong><span class="dim">/${esc(s.from)} · ${esc(s.devices.join(", ") || "server only")}</span><span class="tag warn">Remove</span></div>`).join("")}
    ${devices.map((d) => `<div class="setup-grid dev-creds">
      <label>${esc(d.name)} Syncthing URL<input data-merge-cred="url" data-for="${d.id}" value="${esc(merge.access[d.id].url)}" placeholder="http://192.168.1.20:8384" /></label>
      <label>API key<input type="password" data-merge-cred="api_key" data-for="${d.id}" value="${esc(merge.access[d.id].api_key)}" placeholder="${d.saved_key ? "Saved" : ""}" /></label></div>`).join("")}`;
}

const fixHead = (title, what) => `<div class="modal-head plain"><h3>${title}</h3><button class="pill close">Close</button></div>
  <p class="fix-what">${what}</p>`;
// One file of a bulk move; the overview line above its list says where it goes
const moveRow = (path, notes, action) => `<div class="file-row move">
  <span class="fname"><span>${esc(path.split("/").pop())}</span>${notes.length ? `<small>${esc(notes.join(" · "))}</small>` : ""}</span>${action}</div>`;
const moveSection = (overview, rows) => `<section class="issue-section"><div class="sub-head">${overview}</div><div class="move-list">${rows.join("")}</div></section>`;
const folderOf = (path) => path.slice(0, path.lastIndexOf("/") + 1);

function renderConsolidate() {
  const { preview } = merge;
  const files = preview?.files ?? [];
  const rows = files.map((f) => moveRow(f.source, [folderOf(f.source)],
    MERGE_TAGS[f.action] ? `<span class="tag ${MERGE_TAGS[f.action][0]}">${MERGE_TAGS[f.action][1]}</span>` : ""));
  const problems = preview ? [preview.blocked, ...preview.warnings].filter(Boolean) : [];
  modal(`<div class="setup layout-fix consolidate">${fixHead("Consolidate platform folders", preview ? `Newest file wins. Others are backed up for ${preview.backup_days} days.` : "")}
    <label class="dim">Folder to keep <select data-merge-keep>${merge.folders.map((f) => `<option ${f === merge.keep ? "selected" : ""}>${esc(f)}</option>`).join("")}</select></label>
    ${preview?.shares.length ? shareMoveSteps() : ""}
    ${problems.map((p) => `<p class="hazard">${esc(p)}</p>`).join("")}
    ${!preview ? `<p class="dim">Building the preview…</p>` : files.length ? moveSection(`All files will move into ${esc(merge.keep)}`, rows) : ""}
    ${merge.error ? `<p class="hazard">${esc(merge.error)}</p>` : ""}
    <button class="keep apply" data-merge-apply ${mergeReady() ? "" : "disabled"}>${merge.busy ? "Consolidating…" : `Consolidate ${plural(files.length, "file")}`}</button></div>`, "wide");
}

async function previewConsolidate() {
  merge.preview = null; merge.error = ""; renderConsolidate();
  try {
    merge.preview = await call("/api/library-structure/consolidate/preview", { slug: merge.slug, keep: merge.keep });
    merge.access = Object.fromEntries(merge.preview.devices.map((d) => [d.id, { url: d.url, api_key: "" }]));
  } catch (error) { merge.error = error.message; }
  if ($(".consolidate")) renderConsolidate();
}

async function applyConsolidate() {
  merge.busy = true; renderConsolidate();
  let reply;
  try { reply = await call("/api/library-structure/consolidate", { slug: merge.slug, keep: merge.keep, devices: merge.access }); } catch (error) { merge.error = error.message; } finally { merge.busy = false; }
  if (!reply) return renderConsolidate();
  closeModal();
  toast(reply.message);
}

function openConsolidate(note) {
  const folders = note.folders.includes(note.slug) ? [note.slug] : note.folders;
  Object.assign(merge, { slug: note.slug, folders, keep: folders[0], preview: null, busy: false, error: "" });
  const root = $("#modal-root");
  root.onclick = (e) => {
    if (!$(".consolidate")) return;
    if (e.target.classList.contains("scrim") || e.target.classList.contains("close")) { root.onclick = root.onchange = root.oninput = null; return closeModal(); }
    if (e.target.closest("[data-merge-apply]")) {
      confirmAction(`Move everything into /${esc(merge.keep)}?`, applyConsolidate);
    }
  };
  root.oninput = (e) => {  // a re-render here would drop the caret
    if (!$(".consolidate") || !e.target.dataset.mergeCred) return;
    merge.access[e.target.dataset.for][e.target.dataset.mergeCred] = e.target.value.trim();
    $("[data-merge-apply]").disabled = !mergeReady();
  };
  root.onchange = (e) => {
    if (!$(".consolidate") || !e.target.matches("[data-merge-keep]")) return;
    merge.keep = e.target.value;
    previewConsolidate();
  };
  previewConsolidate();
}

// --- Library structure fix: move a mixed platform's files to one layout, previewed first ---
// A file blocked by its twin in the platform or core folder is settled on its Needs You card, not here
const twinOf = (source) => ofKind(state.issues, "duplicate").find((issue) => issue.details.copies.some((c) => c.path.endsWith(`/${fix.note.platform}/${source}`)));
const fix = { note: null, layout: "core", core: "", moves: null, contents: [], busy: false, error: "" };

const FOLDER_ICON = glyph("M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2");
const FILE_ICON = glyph("M14 3v4a1 1 0 0 0 1 1h4", "M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z");

// `paths` are relative to the folder being listed; a trailing slash marks a folder
function folderListing(paths, key) {
  const folders = paths.filter((p) => p.indexOf("/") === p.length - 1).map((folder) => {
    const inside = paths.filter((p) => p.startsWith(folder) && p !== folder).map((p) => p.slice(folder.length));
    const summary = `<summary><span class="chev">▶</span>${FOLDER_ICON}${esc(folder.slice(0, -1))}<span class="n">${plural(inside.filter((p) => !p.endsWith("/")).length, "file")}</span></summary>`;
    return tree("", key + folder, false, summary, () => folderListing(inside, key + folder));
  });
  const files = paths.filter((p) => !p.includes("/")).map((name) => `<div class="fv-file">${FILE_ICON}<span>${esc(name)}</span></div>`);
  return folders.join("") + files.join("");
}

function renderLayoutFix() {
  const { note } = fix, saves = note.kind === "save";
  const layouts = saves ? [["content", "Content Dir"], ["core", "Content Dir + Core"]] : [["core", "Content Dir + Core"]];
  const seg = layouts.length < 2 ? "" : `<div class="seg">${layouts.map(([k, label]) => `<button class="${k === fix.layout ? "on" : ""}" data-layout="${k}">${label}</button>`).join("")}</div>`;
  const picker = fix.layout === "core" ? `<label class="dim" ${saves ? "" : tip("Used for any state file whose core couldn't be read", false)}>${saves ? "Core Destination" : "Fallback Core Destination"}
      <select data-fix-core>${note.cores.map((c) => `<option ${c === fix.core ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></label>` : "";
  const what = `Resolve mixed ${note.kind}s by picking an organization scheme. During the migration, files will be backed up, moved and then re-synced to RomM and the sync database.${saves ? "" : " The core a save state belongs to will be read from the file."}`;
  const moves = fix.moves ?? [];
  const moving = moves.filter((m) => m.target);
  // files held back by a twin are settled by keeping one of the copies, right here
  const twins = new Map(moves.filter((m) => !m.target && twinOf(m.source)).map((m) => [twinOf(m.source), m.why]));
  const deleteButton = (cls, m) => `<button class="${cls}" data-fix-delete="${esc(m.source)}">Delete</button>`;
  const card = (m) => `<div class="issue"><div class="issue-head"><span class="kind">${note.kind}</span><span class="fname">${esc(m.source)}</span></div>
      ${m.why ? `<div class="why soft">${esc(`Stays: ${m.why}`)}</div>` : ""}
      ${deleteButton("keep danger", m)}</div>`;
  const held = [...[...twins].map(([issue, why]) => duplicateCard(issue, `Stays: ${why}`)),
    ...moves.filter((m) => !m.target && !twinOf(m.source)).map(card)];
  const destinations = [...Map.groupBy(moving, (m) => `${note.platform}/${folderOf(m.target)}`.slice(0, -1))];
  const overview = (folder, count) => `${destinations.length === 1 && count === moves.length ? `All ${note.kind}s` : plural(count, note.kind)} will move into ${esc(folder)}`;
  const sections = (held.length ? `<section class="issue-section"><div class="sub-head">Needs a decision</div><div class="issues">${held.join("")}</div></section>` : "")
    + destinations.map(([folder, group]) => moveSection(overview(folder, group.length), group.map((m) => {
      const from = folderOf(m.source) && `${note.platform}/${folderOf(m.source)}`;
      return moveRow(m.source, [from, m.why].filter(Boolean), deleteButton("pill", m));
    }))).join("");
  const key = `fix:${note.kind}/${note.platform}/`;
  const folderView = fix.contents.length ? tree("folder-view", key, false, `<summary><span class="chev">▶</span>Folder View<span class="n">/${esc(note.platform)}</span></summary>`, () => folderListing(fix.contents, key)) : "";
  modal(`<div class="setup layout-fix">${fixHead(`Fix /${esc(note.platform)} ${note.kind}s`, what)}
    ${seg}${picker}
    ${fix.moves ? sections || `<p class="dim">Nothing to move.</p>` : `<p class="dim">Building the preview…</p>`}
    ${folderView}
    ${fix.error ? `<p class="hazard">${esc(fix.error)}</p>` : ""}
    ${moving.length ? `<button class="keep apply" data-fix-apply ${fix.busy ? "disabled" : ""}>${fix.busy ? "Moving…" : `Move ${plural(moving.length, "file")}`}</button>` : ""}</div>`, "wide");
}

const fixBody = () => ({ kind: fix.note.kind, platform: fix.note.platform, layout: fix.layout, core_folder: fix.layout === "core" ? fix.core : "" });

async function previewLayoutFix() {
  fix.moves = null; fix.error = ""; renderLayoutFix();
  try { ({ moves: fix.moves, contents: fix.contents } = await call("/api/library-structure/preview", fixBody())); } catch (error) { fix.error = error.message; }
  if ($(".layout-fix")) renderLayoutFix();
}

function openLayoutFix(note) {
  Object.assign(fix, { note, layout: "core", core: note.cores[0], moves: null, contents: [], busy: false, error: "" });
  const root = $("#modal-root");
  root.onclick = async (e) => {
    if (!$(".layout-fix")) return;
    const t = e.target;
    if (t.classList.contains("scrim") || t.classList.contains("close")) { root.onclick = root.onchange = null; return closeModal(); }
    const keepCopy = t.closest("[data-resolve]");
    if (keepCopy) return settle(keepCopy, state.issues, previewLayoutFix);
    const doomed = t.closest("[data-fix-delete]")?.dataset.fixDelete;
    if (doomed) return confirmAction(`Delete <strong>${esc(doomed)}</strong>? It will be removed from every synced device, including any copies that are on your RomM server. A backup is kept.`, async () => {
      let reply;
      try { reply = await call("/api/library-structure/delete", { ...fixBody(), source: doomed }); } catch (error) { return toast(error.message); }
      toast(reply.message);
      await load();
      previewLayoutFix();
    });
    const layout = t.closest("[data-layout]");
    if (layout) { fix.layout = layout.dataset.layout; return previewLayoutFix(); }
    if (t.closest("[data-fix-apply]")) {
      fix.busy = true; renderLayoutFix();
      let reply;
      try { reply = await call("/api/library-structure/fix", fixBody()); } catch (error) { fix.error = error.message; } finally { fix.busy = false; }
      if (!reply) return renderLayoutFix();
      root.onclick = root.onchange = null;
      closeModal();
      toast(reply.message);
    }
  };
  root.onchange = (e) => {
    if (!$(".layout-fix") || !e.target.matches("[data-fix-core]")) return;
    fix.core = e.target.value;
    previewLayoutFix();
  };
  previewLayoutFix();
}
