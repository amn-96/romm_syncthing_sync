let state;

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const asset = (path) => `/romm/${path.replace(/^\//, "")}`;
const cover = (path) => (path ? asset(path) : "");
const img = (cls, src, lazy = false, fallback = "") =>
  `<img class="${cls}" src="${src}" alt="" decoding="async" ${lazy ? 'loading="lazy"' : ""} ${fallback ? `onerror="this.onerror=null;this.src='${fallback}'"` : ""} />`;
// RomM ships a few legacy platforms (e.g. pico) as .ico only
const platIcon = (slug, lazy = false) => img("plat-icon", asset(`assets/platforms/${slug}.svg`), lazy, asset(`assets/platforms/${slug}.ico`));
const PUSH_ONLY_REASON = "Push-only: the sync folders are read-only (or PUSH_ONLY is set), so RomM copies are never written to disk.";

function ago(iso) {
  const min = Math.round((Date.now() - new Date(iso)) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} d ago`;
}
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const stamp = (iso) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const conflictStamp = (iso) => { const at = new Date(iso);
  return `${at.toLocaleDateString([], { dateStyle: "medium" })} at ${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`; };
// phones print 24h: the card row is tight next to a wide screenshot, and "00:07" is shorter than "12:07 AM"
const shortStamp = (iso) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...(sheetLayout.matches && { hourCycle: "h23" }),
  year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
const kb = (b) => (b == null ? "unknown" : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
const SYNC_MODE_NAMES = { watch: "Incremental", periodic: "Periodic" };
const syncErrors = () => state.last_sync?.errors ?? 0;
const plural = (n, word) => `${n} ${n === 1 ? word : word.replace(/y$/, "ie")}${n === 1 ? "" : "s"}`;

const filesWith = (status) => state.games.flatMap((g) => g.files.filter((f) => f.status === status).map((f) => ({ game: g, file: f })));
const conflicts = () => filesWith("conflict");
const differs = () => filesWith("differs");  // different content on both sides and no sync history to say which is newer
const isOpen = (f) => f.status === "conflict" || f.status === "differs";
const blocked = () => filesWith("blocked");  // RomM-only files that can't be downloaded without overwriting or guessing a folder
const needCount = () => conflicts().length + differs().length + blocked().length + state.syncthing_conflicts.length + state.ambiguous.length + state.duplicates.length;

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
        ${state.push_only ? `<span><strong>Push-only</strong>: nothing is written to the sync folders</span>` : ""}
      </div>
      ${listed.length ? `<details class="hero-toggle">
        <summary class="pill">${plural(listed.length, "change")}<span class="chev">▶</span></summary>
        <ul class="hero-files">
          ${listed.map(([f, dir]) => `<li>${esc(f.file_name)}${f.game ? ` <span style="color:var(--text-dim)">${esc(f.game)}</span>` : ""}<span class="dir">${dir}</span></li>`).join("")}
        </ul></details>` : ""}
    </div></div>`;
}

// Strips save/state extensions so "X.state.auto.png" and "X.srm" group under the same game "X".
const stem = (name) => name.replace(/(\.(srm|sav|sa\d|state\d*|auto|png|rtc|eep|fla|sra|mpk|dsv|bak))+$/i, "");

// One entry per game: open conflicts, blocked downloads and Syncthing conflict copies, newest problem first.
function needsGroups() {
  const groups = new Map();
  const group = (key, init) => groups.get(key) || groups.set(key, { ...init, conflicts: [], differs: [], blocked: [], syncthing: [], library: [], ambiguous: null }).get(key);
  // Not synced until RomM has one game for the name; it stands in for the game, which has no RomM match of its own
  const ambiguousKey = (folder, name) => `amb:${folder}/${name}`;
  for (const a of state.ambiguous) {
    group(ambiguousKey(a.local_platform, a.name), { game: { name: a.name, platform_slug: a.platform_slug, platform_name: a.platform_name, cover: a.cover } }).ambiguous = a;
  }
  for (const { game, file } of conflicts()) group(game.rom_id, { game }).conflicts.push(file);
  for (const { game, file } of differs()) group(game.rom_id, { game }).differs.push(file);
  for (const { game, file } of blocked()) group(game.rom_id, { game }).blocked.push(file);
  const byFile = new Map();
  for (const g of state.games) for (const f of g.files) if (f.local) byFile.set(f.file_name, g);
  const byStem = new Map(state.games.flatMap((g) => g.files.map((f) => [stem(f.file_name), g])));
  for (const c of state.syncthing_conflicts) {
    const game = byFile.get(c.file_name) || byStem.get(stem(c.file_name));
    const folder = c.path.split("/").slice(-2, -1)[0];
    const held = !game && groups.get(ambiguousKey(folder, stem(c.file_name)));
    (held || group(game ? game.rom_id : `st:${folder}/${stem(c.file_name)}`, { game, name: stem(c.file_name), folder })).syncthing.push(c);
  }
  const byRom = new Map(state.games.map((g) => [g.rom_id, g]));
  for (const d of state.duplicates) {
    const game = byRom.get(d.rom_id);
    group(game ? game.rom_id : `dup:${d.platform}/${stem(d.file_name)}`, { game, name: stem(d.file_name), folder: d.platform }).library.push(d);
  }
  const total = (g) => g.conflicts.length + g.differs.length + g.blocked.length + g.syncthing.length + g.library.length + (g.ambiguous ? 1 : 0);
  return [...groups.entries()].map(([key, g]) => ({ key: String(key), total: total(g), ...g }))
    .sort((a, b) => !!b.ambiguous - !!a.ambiguous || b.conflicts.length - a.conflicts.length || b.total - a.total || groupName(a).localeCompare(groupName(b)));
}
const groupName = (g) => (g.game ? g.game.name : g.name);

function groupCard(g) {
  const chips = (g.ambiguous ? `<span class="why">Not synced: ${g.ambiguous.roms.length} RomM matches</span>` : "") +
    [[g.conflicts.length, plural(g.conflicts.length, "conflict")], [g.differs.length, plural(g.differs.length, "difference")], [g.blocked.length, `${g.blocked.length} not downloaded`], [g.syncthing.length, plural(g.syncthing.length, "Syncthing copy")], [g.library.length, plural(g.library.length, "library conflict")]]
    .filter(([n]) => n).map(([, label], i) => `<span class="why ${i || !g.conflicts.length ? "soft" : ""}">${label}</span>`).join("");
  const sub = g.game ? `${platIcon(g.game.platform_slug)}${esc(g.game.platform_name)}` : `Folder /${esc(g.folder)}`;
  return `<button class="conflict-card ${g.game ? "" : "plain"}" data-group="${esc(g.key)}">
      ${g.game ? img("cover", cover(g.game.cover), true) : ""}
      <div>
        <div class="title">${esc(groupName(g))}</div>
        <div class="meta">${sub}</div>
        <div class="chips">${chips}</div>
      </div>
      <span class="count-badge">${g.total}</span>
    </button>`;
}

const LAYOUT_TIP = "Recommended: saves per platform (saves/gba/Game.srm), states per platform and core (states/gba/mGBA/Game.state1).";
function renderNeedsYou() {
  const orphans = state.orphans;
  const groups = needsGroups();
  const head = `<div class="section-head"><h2>Needs You</h2>${groups.length ? `<span class="count">${plural(needCount(), "issue")} in ${plural(groups.length, "game")}</span>` : ""}</div>`;
  const orphanList = orphans.length ? `<div class="sub-head with-action"><span>No longer in RomM (history only)</span><button class="pill" data-clear-orphans>Clear</button></div><ul class="info-list">
      ${orphans.map((o) => `<li><strong>${esc(o.file_name)}</strong> (ROM ${o.rom_id}), last synced ${ago(o.last_ts)}. The game was removed or re-added in RomM.</li>`).join("")}</ul>` : "";
  const structure = state.library_structure.length ? `<div class="sub-head" title="${LAYOUT_TIP}">Library Structure</div><ul class="info-list">
      ${state.library_structure.map((n) => `<li>${n.platform ? `<strong>/${esc(n.platform)}</strong> ${n.kind}s: ` : ""}${esc(n.note)}${n.fix && !state.push_only ? ` <button class="pill" title="${LAYOUT_FIX_TIP}" data-fix-kind="${n.kind}" data-fix-platform="${esc(n.platform)}">Fix</button>` : ""}</li>`).join("")}</ul>` : "";
  if (state.syncthing_configurator && state.library_empty) {
    $("#needs-you").innerHTML = `<div class="section-head"><h2>Empty Library</h2></div>
      <div class="onboard-empty"><p>The sync folders have no platform folders yet. Create them here, then share them with your devices through Syncthing.
        Recommended: saves per platform, states per platform and core. In RetroArch, turn on "Sort Save Files into Folders by Content Directory", and both "Sort Save States into Folders by Content Directory" and "by Core Name".</p>
      <button class="pill use" data-onboard>Set up library</button></div>`;
    return;
  }
  $("#needs-you").innerHTML = head +
    (groups.length ? `<div class="conflict-grid">${groups.map(groupCard).join("")}</div>` : `<div class="empty-ok"><span class="pulse-dot"></span>Nothing to resolve. Both sides agree.</div>`) +
    structure + orphanList;
}

// A RomM client (Grout, the web player) uploads copies of synced saves under timestamped names. The sync keeps the
// sync-folder file and leaves the copy alone, so a RomM-only file with the bytes of one of the game's local files is on both sides.
const echoOf = (g, f) => (!f.local && f.romm?.hash ? g.files.find((o) => o.local?.hash === f.romm.hash) : undefined);
const onDisk = (g, f) => !!(f.local || echoOf(g, f));

// One file of a game: the Syncthing copy beside the RomM copy, under the folder it sits in. An open conflict opens its card.
function fileRow(g, f, hit) {
  const attrs = isOpen(f) ? `data-rom="${g.rom_id}" data-file="${esc(f.file_name)}" data-emu="${esc(f.emulator)}" data-kind="${f.kind}"` : `data-hist="${g.rom_id}"`;
  const copy = (c, missing) => (c ? `<span class="when">${ago(c.modified_at)}<small>${esc(c.device)}</small></span>` : `<span class="when missing">${missing}</span>`);
  const echo = echoOf(g, f), disk = f.local ? f : echo;
  return `<button class="file-row ${isOpen(f) ? "conflict" : ""} ${hit ? "hit" : ""}" ${attrs}>
    <span class="kind">${f.kind}</span><span class="fname"><span>${markQuery(f.file_name)}</span>${disk ? `<small>${esc(g.fs_folder)}/${disk.core ? `${esc(disk.core)}/` : ""}</small>` : ""}</span>
    ${echo ? `<span class="when" title="RomM holds a copy of this sync-folder file">Same as<small>${esc(echo.file_name)}</small></span>` : copy(f.local, "Not on disk")}<span class="pair">${isOpen(f) ? STATUS_ICONS.crit : SWAP}</span>${copy(f.romm, "Not in RomM")}</button>`;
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
  pill.title = label;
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
    return `<button type="button" class="recent-card" data-hist="${rom_id}" title="${esc(g.name)}" aria-label="${esc(g.name)}, synced ${ago(ts)}, ${plural(g.files.length, "file")}, ${label}">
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
const overview = { q: "", status: "all", plats: new Set() };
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
  return `<span class="ov-side ${tone}"><span class="ov-dot"></span>${have}/${g.files.length}</span>`;
}
// A search folds under its own keys, so the folders it opens close again once it is cleared.
const foldKey = (path) => `${queryWords().length ? "ov-search" : "ov"}:${path}`;
function gameTree(g, files) {
  const [chip, label, icon] = TONES[gameTone(g)], last = g.files.map((f) => f.last_synced).filter(Boolean).sort().at(-1);
  const summary = `<summary><span class="chev">▶</span><span class="game-line game-link" data-hist="${g.rom_id}">${img("mini-cover", cover(g.cover), true)}<span class="gname">${markQuery(g.name)}</span></span>
    ${sideCell(g, "local")}${sideCell(g, "romm")}<span class="ov-when">${last ? agoShort(last) : ""}</span>
    <span class="status-chip ${chip}" data-label="${label}">${icon()}<span class="chip-label">${label}</span></span></summary>`;
  return tree("sub", foldKey(`${g.platform_slug}/${g.rom_id}`), g.files.some(isOpen), summary, () => g.files.map((f) => fileRow(g, f, files.has(f.file_name))).join(""), files.size > 0 || undefined);
}

function renderOverview() {
  const box = $("#overview");
  if (!box.firstChild) buildOverview(box);
  const searching = queryWords().length > 0, counts = { all: 0, crit: 0, one: 0, ok: 0 };
  const groups = byPlatform().map((p) => {
    const matched = p.games.map((g) => [g, searching ? matchOf(g) : new Set()]).filter(([, files]) => files);
    if (!overview.plats.size || overview.plats.has(p.slug)) matched.forEach(([g]) => { counts.all++; counts[gameTone(g)]++; });
    return [p, matched.filter(([g]) => (!overview.plats.size || overview.plats.has(p.slug)) && (overview.status === "all" || gameTone(g) === overview.status))];
  });
  box.querySelectorAll("[data-ov-status]").forEach((b) => { b.classList.toggle("on", b.dataset.ovStatus === overview.status); b.querySelector(".n").textContent = counts[b.dataset.ovStatus]; });
  $("#ov-chips").innerHTML = byPlatform().map((p) => `<button class="pill ov-chip ${overview.plats.has(p.slug) ? "on" : ""}" data-ov-plat="${p.slug}">${platIcon(p.slug, true)}${esc(p.name)}<span class="n">${p.games.length}</span></button>`).join("");
  const shown = groups.filter(([, games]) => games.length);
  $("#ov-list").innerHTML = shown.map(([p, games]) => tree("", foldKey(p.slug), games.some(([g]) => g.files.some(isOpen)),
    `<summary><span class="chev">▶</span>${platIcon(p.slug, true)}${esc(p.name)}<span class="n">${plural(games.length, "game")}</span></summary>`,
    () => games.map(([g, files]) => gameTree(g, files)).join(""), searching || undefined)).join("")
    || `<div class="ov-empty">${!state.games.length ? "No games tracked yet. They show here once a sync matches saves or states to RomM."
      : `No games match${overview.q ? ` <b>${esc(overview.q)}</b>` : ""} with these filters. <button class="pill" data-ov-reset>Clear filters</button>`}</div>`;
  $("#ov-foot").textContent = `${plural(shown.reduce((n, [, games]) => n + games.length, 0), "game")} of ${state.games.length}`;
  syncFolds();
}

function buildOverview(box) {
  box.innerHTML = `
    <div class="ov-tools">
      <label class="ov-search">${glyph("M10 10m-7 0a7 7 0 1 0 14 0a7 7 0 1 0 -14 0", "M21 21l-6 -6")}
        <input id="ov-q" type="search" placeholder="Search games, files, or platforms" aria-label="Search games, files, or platforms" autocomplete="off" spellcheck="false" />
        <button class="ov-clear" data-ov-clear aria-label="Clear search">${glyph("M6 6l12 12", "M18 6l-12 12")}</button><kbd>/</kbd></label>
      <div class="ov-seg">${[["all", "All"], ["crit", "Conflicts"], ["one", "One Side"]].map(([k, t]) => `<button data-ov-status="${k}">${t}<span class="n"></span></button>`).join("")}</div>
    </div>
    <div class="ov-chips" id="ov-chips"></div>
    <div class="panel ov-panel">
      <div class="ov-head"><span class="ov-game-col"><button class="pill fold" data-fold><span class="chev">▶</span></button>Game</span>
        <span><i class="ov-badge st"></i>Syncthing</span><span><i class="ov-badge rm"></i>RomM</span><span>Synced</span><span>Status</span></div>
      <div id="ov-list"></div>
      <div class="ov-foot" id="ov-foot"></div>
    </div>`;
  const input = $("#ov-q");
  const search = (q) => { input.value = overview.q = q; box.classList.toggle("searching", !!q); renderOverview(); };
  input.addEventListener("input", () => search(input.value.trim()));
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); search(""); input.blur(); } });
  box.addEventListener("click", (e) => {
    const t = e.target.closest("[data-ov-status],[data-ov-plat],[data-ov-clear],[data-ov-reset]");
    if (!t) return;
    if (t.dataset.ovStatus) overview.status = t.dataset.ovStatus;
    if (t.dataset.ovPlat) overview.plats.has(t.dataset.ovPlat) ? overview.plats.delete(t.dataset.ovPlat) : overview.plats.add(t.dataset.ovPlat);
    if (t.hasAttribute("data-ov-reset")) { overview.status = "all"; overview.plats.clear(); }
    search(t.hasAttribute("data-ov-clear") || t.hasAttribute("data-ov-reset") ? "" : overview.q);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !e.target.closest("input, textarea, select") && !$("#modal-root").innerHTML) { e.preventDefault(); input.focus(); }
  });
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
  $("#bar-romm").href = state.romm_url;
  const rommIcon = $("#bar-romm img");
  rommIcon.onerror = () => { rommIcon.onerror = null; rommIcon.src = "isotipo.svg"; };  // RomM unreachable: the bundled copy
  rommIcon.src = asset("assets/isotipo.svg");
}

// Once the hero card has scrolled away the bar becomes the action bar: the issue readout joins it.
// The maintenance panel stays outside the bar (a backdrop-filter inside the sticky/fixed bar cannot blur the page) and is placed beside the button.
let lastAction = false;
function setActionBar(action) {
  lastAction = action;
  const bar = $("#bottombar");
  if (bar.classList.contains("action") === action) return;
  bar.classList.toggle("action", action);
  placeMenuPanel();
}
function placeMenuPanel() {
  const panel = $("#menu-panel");
  panel.removeAttribute("style");
  const button = $("#menu-toggle").getBoundingClientRect();
  Object.assign(panel.style, sheetLayout.matches
    ? { bottom: `${innerHeight - $("#bottombar").getBoundingClientRect().top}px` }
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
  return `<div class="modal-head">
    ${img("cover", cover(game.cover))}
    <div><h3>${esc(game.name)}</h3>
      <div class="meta">${platIcon(game.platform_slug)}${esc(game.platform_name)}${subtitle}</div>
      <div class="rom-meta"><span>RomM ID <b>${game.rom_id}</b></span>${game.sha1 ? `<span title="${esc(game.sha1)}">SHA-1 <span class="mono">${esc(game.sha1.slice(0, 10))}</span></span>` : ""}</div></div>
    <button class="pill close">Close</button></div>`;
}

// Tabler Icons outline glyphs (MIT), inlined so they work offline and take currentColor
const glyph = (...paths) => `<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths.map((d) => `<path d="${d}" />`).join("")}</svg>`;
const CLOCK = glyph("M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0", "M12 7v5l3 3");
const STATUS_PILLS = { synced: ["ok", "In Sync"], conflict: ["crit", "Conflicts"], differs: ["crit", "Conflicts"], blocked: ["held", "Not downloaded"] };

function fileHead(file) {
  return `<div class="issue-head"><span class="kind">${file.kind}${file.core ? ` · ${esc(file.core)}` : ""}</span><span class="fname">${esc(file.file_name)}</span></div>`;
}

const SWAP = glyph("M7 10h14l-4 -4", "M17 14h-14l4 4");
const STATUS_ICONS = { crit: glyph("M12 5v8", "M12 18.5v.01"), ok: glyph("M5 12.5l4.5 4.5L19 7.5"), held: glyph("M9 6v12", "M15 6v12") };

function statusRow(game, file, status = file.status) {
  const [tone, label] = status === "synced" && !file.last_synced ? ["held", "Not synced"] : STATUS_PILLS[status];
  const query = new URLSearchParams({ file_name: file.file_name, emulator: file.emulator, v: file.local?.modified_at ?? "" });
  const shot = file.screenshot ? img("shot", `/api/games/${game.rom_id}/screenshot?${query}`, true) : "";
  const when = file.last_synced ? `<span>${shortStamp(file.last_synced)}</span><span class="dim">${ago(file.last_synced)}</span>` : `<span>Never synced</span>`;
  return `<div class="status-row">${shot}
      <div class="status-when">${CLOCK}<div>${when}</div></div>
      <button type="button" class="status-chip ${tone}" data-label="${label}" aria-label="${label}">${STATUS_ICONS[tone]}<span class="chip-label">${label}</span></button>
    </div>`;
}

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

function copyLine(copy, badge) {
  return `<span class="copy-when">${stamp(copy.modified_at)} <span class="dim">(${ago(copy.modified_at)})</span>${badge ? ` <span class="newer">${badge}</span>` : ""}</span>
    <span class="dim">${esc(copy.device)} · ${kb(copy.size_bytes)}${copy.hash ? ` · <span class="mono">${esc(copy.hash.slice(0, 10))}</span>` : ""}</span>`;
}


function issueSide(key, label, body, button) {
  return `<div class="side compact ${key}"><h4>${label}</h4><div class="copy">${body}</div>${button || ""}</div>`;
}

function keepButton(key, label, attrs, reason) {
  return `<button class="keep" data-keep="${key}" ${attrs} ${reason ? `disabled title="${esc(reason)}"` : ""}>${label}</button>`;
}

function conflictIssue(game, file, firstSeen = false) {
  // by content against the last sync, not by mtime: a device can report a stale mtime for a file it just wrote
  const changed = (side) => file.baseline?.[`${side}_hash`] && file[side].hash !== file.baseline[`${side}_hash`] ? "Changed since last sync" : "";
  const attrs = `data-rom="${game.rom_id}" data-file="${esc(file.file_name)}" data-emu="${esc(file.emulator)}" data-kind="${file.kind}"`;
  return `<div class="issue">${fileHead(file)}${statusRow(game, file)}
      <div class="compare ${firstSeen ? "grouped" : ""}">
        ${issueSide("local", "Syncthing", copyLine(file.local, !firstSeen && changed("local")), keepButton("local", "Keep Syncthing copy", attrs))}
        ${issueSide("romm", "RomM", copyLine(file.romm, !firstSeen && changed("romm")), keepButton("romm", "Keep RomM copy", attrs, state.push_only ? PUSH_ONLY_REASON : ""))}
      </div></div>`;
}

function blockedIssue(game, file) {
  const attrs = `data-rom="${game.rom_id}" data-file="${esc(file.file_name)}" data-emu="${esc(file.emulator)}" data-kind="${file.kind}"`;
  const disabled = state.push_only ? `disabled title="${esc(PUSH_ONLY_REASON)}"` : "";
  const buttons = `<div class="keep-pair"><button class="keep" data-add-local ${attrs} ${disabled}>Add to Local</button>
    <button class="keep danger" data-delete-romm ${attrs} ${disabled}>Delete from RomM</button></div>`;
  return `<div class="issue held">${fileHead(file)}${statusRow(game, file)}
      <div class="why soft">Not downloaded: ${esc(file.note)}</div>
      <div class="compare">
        ${issueSide("local", "Existing file", file.local ? copyLine(file.local, false) : `<span class="dim">none</span>`)}
        ${issueSide("romm", `RomM copy · ${esc(file.emulator || "no emulator")}`, copyLine(file.romm, false), buttons)}
      </div></div>`;
}

// One block per original file: its current copy, then every conflict copy Syncthing kept for it, newest first.
// A "Keep ... current" button that swaps itself for an inline confirm; scope is one original file name, or "" for every file.
const bulkButton = (scope, label) =>
  state.push_only ? "" : `<div class="bulk-slot" data-scope="${esc(scope)}" data-label="${esc(label)}"><button class="pill" data-bulk="ask">${label}</button></div>`;

// One copy's line, without its mtime: a device can report a stale one for a file it just overwrote, so it can't say which is newer.
// What can be trusted: when Syncthing made the conflict copy (from its name), size, md5, and whether it holds the last synced content.
function stCopyLine(copy, label) {
  return `<span class="copy-when">${esc(label)}${copy.identical ? ` <span class="newer">Identical to current file</span>` : copy.last_synced ? ` <span class="newer">Last synced</span>` : ""}</span>
    <span class="dim">${kb(copy.size_bytes)} · <span class="mono">${esc(copy.hash.slice(0, 10))}</span></span>`;
}

// One block per original file: its current copy, then every conflict copy Syncthing kept for it, most recently made first.
function syncthingFile(copies, game) {
  const reason = state.push_only ? PUSH_ONLY_REASON : "";
  const rows = [...copies].sort((x, y) => y.conflict_at.localeCompare(x.conflict_at)).map((c) => `
      <div class="st-copy">
        <div class="copy">${stCopyLine(c, `${c.device} · ${conflictStamp(c.conflict_at)}`)}</div>
        <div class="st-actions">
          <button class="pill" data-keep="local" data-st="${esc(c.path)}" ${reason ? `disabled title="${esc(reason)}"` : ""}>Discard</button>
          <button class="pill use" data-keep="romm" data-st="${esc(c.path)}" ${reason ? `disabled title="${esc(reason)}"` : ""}>Use this copy</button>
        </div>
      </div>`).join("");
  const file = game?.files.find((f) => f.file_name === copies[0].file_name);
  return `<div class="issue">
      <div class="issue-head"><span class="kind">syncthing</span><span class="fname">${esc(copies[0].file_name)}</span></div>
      ${file ? statusRow(game, file, "conflict") : ""}
      <div class="st-group">
        <div class="side compact local"><h4>Current file</h4>
          <div class="st-copy first"><div class="copy">${stCopyLine(copies[0].original, "Current file")}</div>${bulkButton(copies[0].file_name, "Keep current copy")}</div></div>
        <div class="side compact st"><h4>${plural(copies.length, "conflict copy")}</h4>${rows}</div>
      </div>
    </div>`;
}

function syncthingSection(copies, game) {
  const byFile = new Map();
  for (const c of copies) byFile.set(c.file_name, [...(byFile.get(c.file_name) || []), c]);
  return `<section class="issue-section">
    <div class="sub-head with-action"><span>Syncthing Conflicts</span>${byFile.size > 1 ? bulkButton("", "Keep All Current Copies") : ""}</div>
    <div class="issues">${[...byFile.values()].map((c) => syncthingFile(c, game)).join("")}</div></section>`;
}

function bulkConfirm(copies) {
  const synced = copies.filter((c) => c.last_synced).length;
  return `<div class="menu-confirm">This will delete all ${copies.length} sync-conflict files${synced ? `, including ${plural(synced, "copy")} holding the content last synced with RomM` : ""}. They will be backed up.
    <div class="confirm-actions"><button class="no" data-bulk="cancel">No</button><button class="yes" data-bulk="yes">Yes</button></div></div>`;
}

// One block per duplicated file: every copy with its folder, newest first; keeping one backs up and removes the rest.
function libraryIssue(d) {
  const reason = state.push_only ? PUSH_ONLY_REASON : "";
  const newest = d.copies.reduce((a, c) => (new Date(c.modified_at) > new Date(a.modified_at) ? c : a));
  const rows = [...d.copies].sort((x, y) => new Date(y.modified_at) - new Date(x.modified_at)).map((c) => `
      <div class="st-copy">
        <div class="copy">${copyLine({ modified_at: c.modified_at, size_bytes: c.size_bytes, device: c.folder === d.platform ? "Platform folder" : `Core folder ${c.folder}` }, c === newest && "Newer")}</div>
        <div class="st-actions"><button class="pill use" data-keep-dup="${esc(c.path)}" ${reason ? `disabled title="${esc(reason)}"` : ""}>Keep this copy</button></div>
      </div>`).join("");
  return `<div class="issue">
      <div class="issue-head"><span class="kind">library</span><span class="fname">${esc(d.file_name)}</span></div>
      <div class="side compact st">${rows}</div>
    </div>`;
}

function openGroup(key) {
  const g = needsGroups().find((x) => x.key === key);
  if (!g) return closeModal();
  const head = g.game ? gameHead(g.game, ` · ${plural(g.total, "issue")}`)
    : `<div class="modal-head" style="grid-template-columns:1fr auto"><div><h3>${esc(g.name)}</h3>
        <div class="meta">Folder /${esc(g.folder)} · ${plural(g.total, "issue")}</div></div><button class="pill close">Close</button></div>`;
  const section = (title, items) => (items.length ? `<section class="issue-section"><div class="sub-head">${title}</div><div class="issues">${items.join("")}</div></section>` : "");
  const ambiguous = g.ambiguous ? `<section class="issue-section"><div class="sub-head">Matches more than one RomM game</div>
    <div class="issue held"><div class="why">Not synced. Saves for <strong>${esc(g.ambiguous.name)}</strong> could pair with either game below,
      so nothing is pushed or pulled until one is removed or renamed in RomM.</div>
      <ul class="info-list">${g.ambiguous.roms.map((r) => `<li><strong>${esc(r.fs_name)}</strong> · RomM ID ${r.id}${r.name ? ` · ${esc(r.name)}` : ""}</li>`).join("")}</ul></div></section>` : "";
  modal(head + ambiguous +
    section("Changed on both sides", g.conflicts.map((f) => conflictIssue(g.game, f))) +
    section("Differs, no sync history (a one-time pick, then they sync normally)", g.differs.map((f) => conflictIssue(g.game, f, true))) +
    (g.syncthing.length ? syncthingSection(g.syncthing, g.game) : "") +
    section("RomM files not downloaded", g.blocked.map((f) => blockedIssue(g.game, f))) +
    section("Library Conflicts (same file in the platform folder and a core folder; only the newest copy syncs)", g.library.map(libraryIssue)) +
    section("No Conflict", (g.game?.files ?? [])
      .filter((f) => !isOpen(f) && f.status !== "blocked" && ![...g.syncthing, ...g.library].some((c) => c.file_name === f.file_name))
      .map((f) => `<div class="issue">${fileHead(f)}${statusRow(g.game, f)}</div>`)), "wide");
  $(".scrim").onclick = (e) => {
    if (e.target.classList.contains("scrim") || e.target.classList.contains("close")) return closeModal();
    const bulk = e.target.closest("[data-bulk]")?.dataset.bulk;
    const slot = e.target.closest(".bulk-slot");
    const scoped = slot && g.syncthing.filter((c) => !slot.dataset.scope || c.file_name === slot.dataset.scope);
    if (bulk === "ask") slot.innerHTML = bulkConfirm(scoped);
    if (bulk === "cancel") slot.innerHTML = `<button class="pill" data-bulk="ask">${esc(slot.dataset.label)}</button>`;
    if (bulk === "yes") post("/api/syncthing-conflicts/keep-current", { paths: scoped.map((c) => c.path) },
      `Removed ${plural(scoped.length, "sync-conflict file")} (backed up)`, () => openGroup(key));
    if (bulk) return;
    const dup = e.target.closest("[data-keep-dup]");
    if (dup && !dup.disabled) {
      return confirmAction("You are choosing <strong>Keep this copy</strong>. The other copies of this file will be moved to the backup folder.",
        () => post("/api/library-duplicates/resolve", { keep: dup.dataset.keepDup }, `Kept ${dup.dataset.keepDup.split("/").slice(-2).join("/")}`, () => openGroup(key)));
    }
    const addButton = e.target.closest("[data-add-local]");
    if (addButton && !addButton.disabled) return addLocalDialog(g, addButton.dataset, () => openGroup(key));
    const deleteButton = e.target.closest("[data-delete-romm]");
    if (deleteButton && !deleteButton.disabled) {
      const { rom, kind, file, emu } = deleteButton.dataset;
      return confirmAction("You are choosing <strong>Delete from RomM</strong>. This removes only RomM's copy; the sync-folder file is untouched. A backup will be made.",
        () => post("/api/blocked/delete-romm", { rom_id: Number(rom), kind, file_name: file, emulator: emu }, `Deleted ${file} from RomM (backed up)`, () => openGroup(key)));
    }
    const btn = e.target.closest("[data-keep]");
    if (!btn || btn.disabled) return;
    const keep = btn.dataset.keep;
    const reopen = () => openGroup(key);
    if (btn.dataset.st) {
      const path = btn.dataset.st;
      const name = path.split("/").pop();
      confirmAction(keep === "local"
        ? "You are choosing <strong>Keep current file</strong>. The conflict copy will be moved to the backup folder."
        : "You are choosing <strong>Keep conflict copy</strong>. This will replace the current file. A backup will be made.",
        () => post("/api/syncthing-conflicts/resolve", { path, keep: keep === "local" ? "original" : "conflict" }, `Resolved ${name}`, reopen));
    } else {
      const { rom, kind, file, emu } = btn.dataset;
      confirmAction(keep === "local"
        ? "You are choosing <strong>Keep Syncthing copy</strong>. This will replace the copy on RomM. A backup will be made."
        : "You are choosing <strong>Keep RomM copy</strong>. This will overwrite the file in the sync folder, and Syncthing will send it to every device. A backup will be made.",
        () => post("/api/conflicts/resolve", { rom_id: Number(rom), kind, file_name: file, emulator: emu, keep },
          `Kept the ${keep === "local" ? "Syncthing" : "RomM"} copy of ${file}`, reopen));
    }
  };
}

const ACTIONS = {
  push: "Pushed to RomM", pull: "Pulled from RomM", conflict: "Conflict detected",
  resolve_local: "Resolved: kept the Syncthing copy", resolve_romm: "Resolved: kept the RomM copy",
  match: "Confirmed identical on both sides",
  romm_echo: "RomM client copy of a synced file, kept the Syncthing copy",
  delete_romm: "Deleted from RomM, Syncthing copy kept (backed up)",
  migrate: "Library structure migration: moved between the platform folder and a core folder",
};

async function openHistory(romId) {
  const game = state.games.find((g) => g.rom_id === romId);
  const events = await (await fetch(`/api/games/${romId}/history`)).json();
  const eventRow = (e) => `<li><span class="when">${stamp(e.ts)} · ${ago(e.ts)}</span>
      <span>${e.success ? ACTIONS[e.action] : `Failed ${e.action.replace("_", " ")}`}
        <span class="detail">${e.success ? `${e.device ? esc(e.device) : ""}${e.backup_path ? ` · previous copy backed up` : ""}` : esc(e.error)}</span></span></li>`;
  const card = (file) => {
    const own = events.filter((e) => e.kind === file.kind && e.file_name === file.file_name && e.emulator === file.emulator);
    const open = isOpen(file) ? `<button class="pill" data-group="${game.rom_id}">Resolve</button>` : "";
    return `<div class="issue">${fileHead(file)}${statusRow(game, file)}
      ${own.length || open ? `<div class="card-foot">${own.length ? `<details class="file-history"><summary>${plural(own.length, "sync event")}</summary>
        <ul class="history">${own.map(eventRow).join("")}</ul></details>` : ""}${open}</div>` : ""}</div>`;
  };
  modal(`${gameHead(game, "")}<div class="issues">${game.files.map(card).join("")}</div>`);
  $(".scrim").onclick = (e) => {
    if (e.target.classList.contains("scrim") || e.target.classList.contains("close")) return closeModal();
    const group = e.target.closest("[data-group]");
    if (group) openGroup(group.dataset.group);
  };
}

// `choices` replaces the default No/Yes buttons: { label, cls, run, reason }, where a reason disables the button.
function confirmAction(message, onYes, choices = [{ label: "No", cls: "no" }, { label: "Yes", cls: "yes", run: onYes }]) {
  const box = document.createElement("div");
  box.className = "scrim";
  box.innerHTML = `<div class="modal confirm" role="alertdialog" aria-modal="true"><p>${message}</p>
    <div class="confirm-actions">${choices.map((c, i) => `<button class="${c.cls}" data-choice="${i}" ${c.reason ? `disabled title="${esc(c.reason)}"` : ""}>${c.label}</button>`).join("")}</div></div>`;
  box.onclick = (e) => {
    e.stopPropagation();
    const choice = e.target.closest("[data-choice]");
    if (choice?.disabled) return;
    if (choice) choices[choice.dataset.choice].run?.();
    if (e.target === box || choice) box.remove();
  };
  $("#modal-root").append(box);
}

function addLocalDialog(g, { rom, kind, file, emu }, reopen) {
  const options = g.blocked.find((f) => f.kind === kind && f.file_name === file && f.emulator === emu).add_local;
  const add = (layout) => () => post("/api/blocked/add-local", { rom_id: Number(rom), kind, file_name: file, emulator: emu, layout }, `Added ${file} to the sync folder`, reopen);
  const choice = (layout, label) => ({ label, cls: "yes", run: add(layout), reason: options[layout] });
  confirmAction(`Add <strong>${esc(file)}</strong> from RomM to the sync folder. Syncthing will send it to every device. Nothing is overwritten.${Object.values(options).filter(Boolean).map((r) => `<br /><span class="dim">Unavailable: ${esc(r)}</span>`).join("")}`, null, [
    { label: "Cancel", cls: "no" },
    choice("content", "Content Dir Only"),
    ...(emu ? [choice("core", "Content Dir + Core")] : []),
  ]);
}

function closeModal() { $("#modal-root").innerHTML = ""; }

async function post(url, body, message, after = closeModal) {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) return toast((await response.json()).detail);
  await load();
  after();  // the group modal re-opens on what is left, or closes when the game is clear
  toast(message);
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
let rommStatus = { version: "checking…" };  // from /api/romm-status, refreshed on its own so an unreachable RomM never blocks the page
const rommRow = () => (rommStatus.error
  ? stat("RomM Version", `<span class="hazard">⚠ Unreachable</span>`, "error") + `<div class="menu-note">${esc(rommStatus.error)}</div>`
  : stat("RomM Version", esc(rommStatus.version)));

async function checkRomm() {
  rommStatus = await (await fetch("/api/romm-status")).json();
  $("#menu-toggle").classList.toggle("warn", !!rommStatus.error);
  $("#romm-row").innerHTML = rommRow();
}

// The RomM account the sync runs as: its avatar from RomM, or its initial when it has none or the image fails.
function userChip() {
  const u = state.user;
  const photo = u.avatar_path ? img("", asset(`assets/romm/assets/${u.avatar_path}`), false).replace("<img", '<img onerror="this.remove()"') : "";
  return `<span class="user-chip" title="Signed in to RomM as ${esc(u.username)}"><span class="avatar">${esc(u.username[0].toUpperCase())}${photo}</span>${esc(u.username)}<span class="role">${esc(u.role)}</span></span>`;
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
    <div id="prune-slot"><button class="pill menu-action" data-action="prune">Prune backups</button></div>
    <button class="pill menu-action" data-action="rebuild-library">Rebuild romm_syncthing_sync library</button>
    <button class="pill menu-action" data-action="pull" ${state.push_only ? "disabled" : ""}>Pull changes from RomM</button>
    ${state.syncthing_configurator ? `<button class="pill menu-action" data-open="syncthing-setup">Automatic Central Syncthing Configuration</button>` : ""}
    ${state.push_only ? `<div class="menu-note">Push-only: nothing is written to the sync folders.</div>` : ""}
    <div class="menu-disclaimer">Unofficial. Not affiliated with RomM.</div>`;
}

async function runAction(button, action) {
  document.querySelectorAll(".menu-action").forEach((b) => (b.disabled = true));
  button.classList.add("busy");
  const poll = ["rebuild-library", "pull"].includes(action) && setInterval(async () => {
    const { done, total } = await (await fetch("/api/actions/rebuild-library/progress")).json();
    if (total) button.style.setProperty("--progress", `${Math.round((100 * done) / total)}%`);
  }, 400);
  const response = await fetch(`/api/actions/${action}`, { method: "POST" });
  clearInterval(poll);
  const body = await response.json();
  await load();
  renderMenu();  // an unchanged state skips render(), which would otherwise re-enable the buttons
  toast(response.ok ? body.message : body.detail);
}

function setMenuOpen(open) {
  $("#menu-panel").hidden = !open;
  $("#menu-toggle").setAttribute("aria-expanded", String(open));
  document.body.classList.toggle("menu-open", open);
  if (open) {
    placeMenuPanel();
    checkRomm();
  }
}
$("#menu-toggle").addEventListener("click", () => setMenuOpen($("#menu-panel").hidden));
$("#menu-panel").addEventListener("toggle", (e) => (configOpen = e.target.open), true);
$("#menu-panel").addEventListener("click", (e) => {
  const button = e.target.closest("button");
  if (!button) return;
  if (button.dataset.open === "syncthing-setup") {
    setMenuOpen(false);
    openSetup();
  } else if (button.dataset.action === "prune") {
    const b = state.backups;
    $("#prune-slot").innerHTML = `<div class="menu-confirm">Delete all ${plural(b.count, "backup")} (${kb(b.size_bytes)})? This cannot be undone.
      <div class="confirm-actions"><button class="no">No</button><button class="yes" data-action="prune-backups">Yes</button></div></div>`;
  } else if (button.classList.contains("no")) {
    renderMenu();
  } else if (button.dataset.action === "close") {
    setMenuOpen(false);
  } else if (button.dataset.action) {
    runAction(button, button.dataset.action);
  }
});
const sheetLayout = matchMedia("(max-width: 640px)");
sheetLayout.addEventListener("change", () => setActionBar(lastAction));
for (const type of ["touchmove", "wheel"]) {
  document.addEventListener(type, (e) => {
    if (!sheetLayout.matches) return;
    const card = e.target.closest?.(".modal");
    if (card) {  // a card scrolls only when its content overflows; otherwise the swipe would drag the page behind
      if (card.scrollHeight <= card.clientHeight) e.preventDefault();
    } else if (($("#modal-root").firstChild || document.body.classList.contains("menu-open")) && !e.target.closest("#menu-panel")) e.preventDefault();
  }, { passive: false });
}
document.addEventListener("click", (e) => {
  const path = e.composedPath();  // the clicked button may already be replaced
  if (!path.includes($("#menu-panel")) && !path.includes($("#menu-toggle"))) setMenuOpen(false);
});

function render() {
  lazyBodies.clear();
  for (const chip of [$("#push-only-chip"), $("#bar-push-only")]) {
    chip.hidden = !state.push_only;
    chip.textContent = "Push-only";
    chip.title = PUSH_ONLY_REASON;
  }
  renderHero();
  renderNeedsYou();
  renderRecent();
  renderOverview();
  renderUnmatched();
  renderBottom();
  renderMenu();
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
  if (e.target.closest("[data-clear-orphans]")) return post("/api/orphans/dismiss", {}, "Cleared the list", () => {});
  const fixButton = e.target.closest("[data-fix-kind]");
  if (fixButton) return openLayoutFix(state.library_structure.find((n) => n.kind === fixButton.dataset.fixKind && n.platform === fixButton.dataset.fixPlatform));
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
// docked in the action bar, the maintenance button shows the mark in place of its tools icon
const barMark = mark.cloneNode(true);
barMark.setAttribute("class", "bar-mark");
barMark.setAttribute("aria-hidden", "true");
barMark.removeAttribute("role");
barMark.querySelector("title").remove();  // it would replace the button's "Maintenance" tooltip
// the button wears a gear in place of the sync loop, so it reads as settings and not as a second logo
const GEAR_LOOP = `<g class="mark-loop"><g class="mark-sync"><path transform="rotate(0 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(225 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(270 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(315 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/></g><g class="mark-romm"><path transform="rotate(45 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(90 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(135 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/><path transform="rotate(180 32 32)" d="M20.61 4.5H43.39L42.36 7H21.64Z"/></g><g class="mark-tooth"><path transform="rotate(0 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(45 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(90 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(135 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(180 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(225 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(270 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/><path transform="rotate(315 32 32)" d="M25.5 5.1L27.75 -1H36.25L38.5 5.1Z"/></g></g>`;
barMark.querySelector(".mark-loop").outerHTML = GEAR_LOOP;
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
for (const el of [mark, $("#menu-toggle"), $("#bar-brand")]) {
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

load().then(checkRomm);
setInterval(checkRomm, ROMM_CHECK_MS);
const refresh = () => !document.hidden && !$("#modal-root").innerHTML && $("#menu-panel").hidden && load();
setInterval(refresh, 30000);
document.addEventListener("visibilitychange", refresh);

// --- Syncthing auto-setup (prototype): a stepped wizard that plans the central Syncthing's export shares per device ---
// A rail lists the steps (a progress bar on phones); the current step fills the main pane and a footer moves between them.
// An empty library starts at a Library step that creates its platform folders first.
const ACTION_NAMES = { create: "New share", share: "Add device", ok: "Already set" };
const RECOMMENDED_LAYOUT = { save: "platform", state: "core" };
const freshSetup = () => ({ step: 0, onboarding: false, url: "", api_key: "", roots: { save: "", state: "" }, info: null, picks: {}, plan: null, remove: new Set(),
  layout: { ...RECOMMENDED_LAYOUT }, platDev: null, coreMenu: null, filter: "all", q: "", error: "", busy: false });
let setup = freshSetup();
const onboard = { lists: null, source: "romm", picked: new Set(), anchor: null };
const onboardList = () => onboard.lists[onboard.source];
const conflictKey = (c) => `${c.device}/${c.folder_id}`;

const chosen = () => Object.entries(setup.picks).filter(([, p]) => p.on && p.profile);
const profileOf = (key) => setup.info.profiles[key];
const sliced = (key) => profileOf(key).save !== "tree" || profileOf(key).state !== "tree";
const deviceName = (id) => setup.info.devices.find((d) => d.id === id)?.name ?? id.slice(0, 7);
const allPlatforms = () => [...new Set([...Object.keys(setup.info.platforms.save), ...Object.keys(setup.info.platforms.state)])].sort();
const coreOptions = (p, plat) => setup.info.cores[p.profile]?.[plat];
const picksOf = (p, plat) => p.cores[plat] ?? coreOptions(p, plat)?.default ?? [];
// Saves sorted by core: a picked core with no folder of its own gets the saves of the core folder named here, or ("") none.
// Untouched picks keep the strict match; a core ticked by hand starts fed from the first folder.
const ownFolder = (p, plat, core) => Object.values(coreOptions(p, plat)?.sources ?? {}).includes(core);
const sourceOf = (p, plat, core) => p.sources[plat]?.[core] ?? "";
function touchCores(p, plat) {  // the first change makes the shown defaults explicit, so what is sent stays what was shown
  if (p.cores[plat]) return;
  p.cores[plat] = [...picksOf(p, plat)];
  p.sources[plat] = {};
}
const hadShare = (id) => new Set(setup.onboarding ? [] : setup.info.devices.find((d) => d.id === id).current.platforms);
const slicedDevices = () => chosen().filter(([, p]) => sliced(p.profile)).map(([id]) => id);
const platDevice = () => {
  const ids = slicedDevices();
  if (!ids.includes(setup.platDev)) setup.platDev = ids[0] ?? null;
  return setup.platDev;
};

async function setupCall(path, body) {
  const response = await fetch(`/api/syncthing-setup/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await response.json();
  if (!response.ok) throw new Error(json.detail || response.statusText);
  return json;
}

const planBody = () => ({
  url: setup.url, api_key: setup.api_key, save_root: setup.roots.save, state_root: setup.roots.state, layout: setup.layout,
  assignments: chosen().map(([device, p]) => ({ device, profile: p.profile, platforms: sliced(p.profile) ? [...p.platforms] : null, cores: p.cores, sources: p.sources, url: p.url, api_key: p.api_key, versioning: p.versioning })),
  remove: [...setup.remove],
});

function stepLibrary() {
  if (!onboard.lists) return `<p class="dim">Loading platforms…</p>`;
  const list = onboardList();
  const tabs = `<div class="seg">${[["romm", `From RomM (${onboard.lists.romm.length})`], ["esde", "ES-DE folders"]]
    .map(([k, label]) => `<button class="${k === onboard.source ? "on" : ""}" data-source="${k}" ${k === "romm" && !onboard.lists.romm.length ? "disabled" : ""}>${label}</button>`).join("")}</div>`;
  const chips = list.map((p, i) => `<button class="tog ${onboard.picked.has(p.folder) ? "on" : ""}" data-i="${i}" title="${esc(p.folder)}/">${esc(p.name)}</button>`).join("");
  return `${tabs}<div class="plat-head"><span class="dim">${onboard.picked.size} of ${list.length} selected</span>
      <span class="plat-bulk"><button class="link" data-lib-all="1">Select all</button><button class="link" data-lib-all="0">None</button></span></div>
    <div class="chips">${chips}</div>`;
}

function stepConnect() {
  const r = setup.info?.local_roots;
  return `<div class="setup-grid">
      <label>Syncthing URL<input id="st-url" value="${esc(setup.url)}" placeholder="${setup.info?.env_credentials !== false ? "from SYNCTHING_URL" : "http://syncthing:8384"}" /></label>
      <label>API key<input id="st-key" type="password" value="${esc(setup.api_key)}" placeholder="from SYNCTHING_API_KEY" /></label></div>
    ${setup.info ? `<details class="st-adv"><summary>Syncthing Folder Paths</summary><div class="setup-grid">
      <label>Saves root<input id="st-save-root" value="${esc(setup.roots.save)}" /><span class="dim">This app sees ${esc(r.save)}</span></label>
      <label>States root<input id="st-state-root" value="${esc(setup.roots.state)}" /><span class="dim">This app sees ${esc(r.state)}</span></label></div></details>` : ""}`;
}

const DEVICE_CREDS_TIP = "(Optional) Provide your device's Syncthing access credentials to automatically accept and configure the share initiated from your central server.";
const DEVICE_VERSIONING_TIP = "Only takes effect when the device's Syncthing URL and API key are filled in. Every share this setup gives the device then keeps 14 days of staggered file versions there; shares that already have versioning keep their own.";
function stepDevices() {
  const single = setup.info.single_folder ? `<ul class="info-list"><li>${esc(setup.info.single_folder)}</li></ul>` : "";
  const opts = (sel) => `<option value="">Firmware…</option>` + Object.entries(setup.info.profiles).map(([k, v]) => `<option value="${k}" ${k === sel ? "selected" : ""}>${esc(v.short)}</option>`).join("");
  return single + `<div class="dev-rows">${setup.info.devices.map((d) => {
    const p = setup.picks[d.id];
    return `<div class="dev-row ${p.on ? "on" : ""}"><label class="dev-name"><input type="checkbox" data-dev="${d.id}" ${p.on ? "checked" : ""} />
        <span><b>${esc(d.name)}</b><span class="dim"> · ${d.shares.length ? plural(d.shares.length, "share") : "no shares"}</span></span></label>
      <select data-fw="${d.id}" ${p.on ? "" : "disabled"}>${opts(p.profile)}</select>
      ${p.on ? `<div class="setup-grid dev-creds" title="${DEVICE_CREDS_TIP}">
        <label>${esc(d.name)} Syncthing URL<input data-cred="url" data-for="${d.id}" value="${esc(p.url)}" placeholder="http://${esc(d.name.toLowerCase().replace(/\W+/g, "-"))}:8384" /></label>
        <label>${esc(d.name)} Syncthing API Key<input data-cred="api_key" data-for="${d.id}" type="password" value="${esc(p.api_key)}" /></label>
        <div class="dev-opts"><label class="dev-name" title="${DEVICE_VERSIONING_TIP}"><input type="checkbox" data-dev-versioning="${d.id}" ${p.versioning ? "checked" : ""} />
          14 Day File Versioning (Recommended)</label>
          <button class="pill" data-dev-check="${d.id}">Test connection</button>
          ${p.check ? `<span class="${p.check.ok ? "ok" : "bad"}">${esc(p.check.message)}</span>` : ""}</div></div>` : ""}</div>`;
  }).join("")}</div>`;
}

const LAYOUT_NAMES = { platform: "By platform", core: "By platform + core", mixed: "Mixed (see Library Structure)" };
const LAYOUT_PATH = { save: ["saves", "srm"], state: ["states", "state"] };
// A root that already holds files shows how it is kept; an empty one (or a new library) is picked here and must match RetroArch's own sorting.
function layoutCard() {
  const kinds = ["save", "state"].filter((k) => setup.info.local_roots[k]);
  const open = kinds.filter((k) => setup.onboarding || !setup.info.layout[k]);
  const KIND = { save: "Saves", state: "States" };
  if (!open.length) {
    return `<div class="lay-card lay-known"><b>Library layout</b><span class="lbl-tag">Detected</span>
      <span class="dim">${kinds.map((k) => `${KIND[k]} ${LAYOUT_NAMES[setup.info.layout[k]].toLowerCase()}`).join(" · ")}</span></div>`;
  }
  const option = (kind, value) => {
    const on = setup.layout[kind] === value, [dir, ext] = LAYOUT_PATH[kind];
    return `<button class="lay-opt ${on ? "on" : ""} ${RECOMMENDED_LAYOUT[kind] === value ? "rec" : ""}" role="radio" aria-checked="${on}" data-layout-kind="${kind}" data-layout-value="${value}">
      <span class="radio"></span><b>${LAYOUT_NAMES[value]}</b><code>${dir}/gba/${value === "core" ? "mGBA/" : ""}Game.${ext}</code></button>`;
  };
  const custom = open.some((k) => setup.layout[k] !== RECOMMENDED_LAYOUT[k]);
  return `<div class="lay-card"><div class="lay-head"><b>Library layout</b><span class="dim">Match how RetroArch sorts files on your devices.</span>
      <span class="lay-legend"><span class="swatch"></span>Recommended</span></div>
    <div class="lay-rows">${kinds.map((k) => open.includes(k)
      ? `<span class="lay-kind">${KIND[k]}</span><div class="lay-opts" role="radiogroup" aria-label="${KIND[k]} layout">${option(k, "platform")}${option(k, "core")}</div>`
      : `<span class="lay-kind">${KIND[k]}</span><span class="dim">${LAYOUT_NAMES[setup.info.layout[k]]} · detected</span>`).join("")}</div>
    ${custom ? `<p class="dim">Custom layout. <button class="link" data-layout-reset>Use recommended</button></p>` : ""}</div>`;
}

const CORE_PICK_TIP = "Select cores you want to create share folders for";
function platformTile(id, p, plat, had) {
  const on = p.platforms.has(plat), options = coreOptions(p, plat);
  let body = `<span class="ptile-sub">Platform folder only</span>`;
  if (options && !on) body = `<span class="ptile-sub">${plural(options.offered.length, "core")}</span>`;
  if (options && on) {
    const picks = picksOf(p, plat), key = `${id}|${plat}`;
    body = `<div class="core-pick"><button class="core-dd" data-core-menu="${esc(key)}" title="${CORE_PICK_TIP}" aria-expanded="${setup.coreMenu === key}">
        <span>${picks.length ? esc(picks[0]) + (picks.length > 1 ? ` +${picks.length - 1}` : "") : "No matching core"}</span><span class="chev">▾</span></button>
      ${setup.coreMenu === key ? `<div class="core-menu" role="menu"><div class="core-menu-head">${esc(plat)} cores</div>${options.offered.map((core, i) => {
        const fed = picks.includes(core) && Object.keys(options.sources).length && !ownFolder(p, plat, core);
        return `<button class="core-opt" role="menuitemcheckbox" aria-checked="${picks.includes(core)}" data-core-opt="${esc(key)}|${esc(core)}">
          <span class="chk ${picks.includes(core) ? "on" : ""}"></span><span>${esc(core)}</span>${i ? "" : `<span class="dim">default</span>`}</button>
          ${fed ? `<label class="core-src">Saves from<select data-core-src="${esc(key)}|${esc(core)}"><option value="">Not shared</option>
            ${Object.keys(options.sources).map((f) => `<option value="${esc(f)}" ${sourceOf(p, plat, core) === f ? "selected" : ""}>${esc(f)}</option>`).join("")}</select></label>` : ""}`;
      }).join("")}
        <p class="dim">${Object.keys(options.sources).length ? "Saves here are sorted by core. A core without its own folder shares the folder you pick, so both use the same saves." : "See Save Syncing and State Syncing for what each pick shares."}</p></div>` : ""}</div>`;
  }
  return `<div class="ptile ${on ? "on" : ""} ${setup.coreMenu === `${id}|${plat}` ? "menu-open" : ""}" role="checkbox" aria-checked="${on}" tabindex="0" data-plat="${esc(plat)}" data-for="${id}">
    <div class="ptile-head"><b>${esc(plat)}</b>${had ? `<span class="had-dot" title="Already shared to this device"></span>` : ""}<span class="chk ${on ? "on" : ""}"></span></div>${body}</div>`;
}

// Collapsible explanations of what this device gets, following the layout (detected or picked) and its firmware.
// Each card: [summary, rows, note]. A row is [server folder, device folder], "" to continue the row above, or a string label.
function syncCards(id, p) {
  const layoutOf = (k) => (setup.onboarding || !setup.info.layout[k] ? setup.layout[k] : setup.info.layout[k]);
  const fresh = (k) => setup.onboarding || !setup.info.layout[k];
  const pickles = p.profile === "muos";
  const saveTo = (core) => (pickles ? `pickles/sram/${core}/gba/` : `Saves/${core === "mgba" ? "MGBA" : "GBA"}/`);
  const flat = [["saves/gba/", saveTo("mgba")], ["", saveTo("gpsp")]];
  const strict = [["saves/gba/mGBA/", saveTo("mgba")], ["saves/gba/gpSP/", "not shared (gpsp not ticked)"]];
  const save = {
    platform: ["One folder per platform, shared into each core you tick", flat, "Both cores use the same saves."],
    core: fresh("save")
      ? ["A new empty folder for each core you tick", [["saves/gba/mGBA/ (new)", saveTo("mgba")]], "Set RetroArch on your other devices to sort saves by core too."]
      : ["Each core folder goes to the same core", strict, "To use these saves in another core, tick it and choose Saves from."],
    mixed: ["Depends on the platform", ["Saves in the platform folder", ...flat, "Saves in core folders", ...strict],
      "Needs You → Library Structure lists the platforms that mix both."],
  }[layoutOf("save")];
  const state = pickles ? ["Not synced", [], "Pickles states only load in Pickles. To sync states, use the muOS RetroArch firmware."]
    : layoutOf("state") === "platform" ? ["Not synced", [], "A state only loads in the core that made it, so states need a folder per core."]
    : ["Each core you tick gets its own folder", [["states/gba/mGBA/", ".userdata/shared/MGBA-mgba/"], ["states/gba/gpSP/ (new)", ".userdata/shared/GBA-gpsp/"]],
      "Loose states in states/gba/ are not synced."];
  const row = (r) => (typeof r === "string" ? `<span class="map-label">${r}</span>`
    : `${r[0] ? `<code class="from">${esc(r[0])}</code>` : `<span class="from"></span>`}<span class="arrow">→</span>${r[1].includes("/") ? `<code>${esc(r[1])}</code>` : `<span class="dim">${esc(r[1])}</span>`}`);
  const card = (key, title, [short, rows, note]) => `<details class="sync-info" ${setup.infoOpen?.has(key) ? "open" : ""}><summary data-info="${key}"><b>${title}</b><span class="dim">${short}</span></summary>
    <div class="sync-body">${rows.length ? `<div class="map">${rows.map(row).join("")}</div>` : ""}<p>${note}</p></div></details>`;
  return `<div class="sync-infos">${card("save", "Save Syncing", save)}${card("state", "State Syncing", state)}</div>`;
}

function stepPlatforms() {
  const id = platDevice();
  const tree = chosen().filter(([, p]) => !sliced(p.profile)).map(([d, p]) => `<li><b>${esc(deviceName(d))}</b> · ${esc(profileOf(p.profile).label)}</li>`).join("");
  const whole = tree ? `<ul class="info-list">${tree}</ul>` : "";
  if (!id) return layoutCard() + whole;
  const p = setup.picks[id], had = hadShare(id);
  const devs = slicedDevices();
  const tabs = devs.length > 1 ? `<div class="seg wz-devs">${devs.map((d) => `<button class="${d === id ? "on" : ""}" data-plat-dev="${d}">${esc(deviceName(d))}</button>`).join("")}</div>` : "";
  const filters = [["all", "All"], ["sel", "Selected"], ...(setup.onboarding ? [] : [["had", "Shared"]])];
  const shown = allPlatforms().filter((plat) => plat.toLowerCase().includes(setup.q.toLowerCase())
    && (setup.filter === "all" || (setup.filter === "sel" && p.platforms.has(plat)) || (setup.filter === "had" && had.has(plat))));
  return layoutCard() + tabs + syncCards(id, p) + `<div class="wz-tools"><input id="wz-q" value="${esc(setup.q)}" placeholder="Filter" aria-label="Filter platforms" />
      <div class="seg">${filters.map(([k, label]) => `<button class="${setup.filter === k ? "on" : ""}" data-filter="${k}">${label}</button>`).join("")}</div>
      <span class="plat-bulk"><span class="dim">${p.platforms.size} of ${allPlatforms().length}</span><button class="link" data-bulk-dev="${id}" data-all="1">All</button><button class="link" data-bulk-dev="${id}" data-all="0">None</button></span></div>
    <div class="ptiles">${shown.map((plat) => platformTile(id, p, plat, had.has(plat))).join("") || `<p class="dim">No platforms match.</p>`}</div>` + whole;
}

function platformsFooter() {
  const id = platDevice(), empty = slicedDevices().filter((d) => !setup.picks[d].platforms.size);
  if (empty.length) return `<span class="warn">Pick at least one platform for ${esc(empty.map(deviceName).join(", "))}</span>`;
  if (!id) return "";
  const p = setup.picks[id], had = hadShare(id), shared = [...p.platforms].filter((x) => had.has(x)).length;
  const folders = [...p.platforms].reduce((n, plat) => n + (coreOptions(p, plat) ? picksOf(p, plat).length : 0), 0);
  return `${plural(p.platforms.size, "platform")}${setup.onboarding ? "" : ` · <span class="ok">${shared} already shared</span>`} · ${p.platforms.size - shared} new · ${plural(folders, "core folder")}`;
}

function setupFlow(units) {
  if (!units.length) return "";
  const devices = [...new Set(units.flatMap((u) => u.devices))];
  const kinds = [...new Set(units.map((u) => u.kind))];
  const ROW = 30, W = 760, X = [8, 250, 560], NODE = [170, 260, 190];
  const rows = Math.max(units.length, devices.length, kinds.length);
  const y = (i, n) => 34 + i * ROW + ((rows - n) * ROW) / 2;
  const fit = (label, w) => (label.length > w / 6.6 ? label.slice(0, Math.floor(w / 6.6) - 1) + "…" : label);
  const node = (x, w, cy, label, cls) => `<g class="fnode ${cls}"><rect x="${x}" y="${cy - 11}" width="${w}" height="22" rx="7" /><text x="${x + 9}" y="${cy + 4}">${esc(fit(label, w))}</text><title>${esc(label)}</title></g>`;
  const curve = (x1, y1, x2, y2, cls) => `<path class="fedge ${cls}" d="M${x1} ${y1} C${(x1 + x2) / 2} ${y1} ${(x1 + x2) / 2} ${y2} ${x2} ${y2}" />`;
  const kindY = Object.fromEntries(kinds.map((k, i) => [k, y(i, kinds.length)]));
  const devY = Object.fromEntries(devices.map((d, i) => [d, y(i, devices.length)]));
  let edges = "", nodes = "";
  units.forEach((u, i) => {
    const uy = y(i, units.length);
    edges += curve(X[0] + NODE[0], kindY[u.kind], X[1], uy, u.action);
    for (const d of u.devices) edges += curve(X[1] + NODE[1], uy, X[2], devY[d], `${mapClass(d)} ${u.add_devices.includes(d) && u.action === "create" ? "new" : ""}`);
    nodes += node(X[1], NODE[1], uy, `${u.label} · ${u.parts.join("/") || "Whole Folder"}${u.slot ? ` #${u.slot + 1}` : ""}`, u.action);
  });
  kinds.forEach((k) => (nodes += node(X[0], NODE[0], kindY[k], setup.plan.root_shares[k] ?? `${setup.roots[k].split("/").pop()} (No Share)`, "root")));
  devices.forEach((d) => (nodes += node(X[2], NODE[2], devY[d], deviceName(d), `device ${mapClass(d)}`)));
  const head = ["Central import", "Export shares", "Devices"].map((t, i) => `<text class="fhead" x="${X[i]}" y="14">${t}</text>`).join("");
  return `<div class="flow-wrap"><svg class="flow" viewBox="0 0 ${W} ${rows * ROW + 44}" role="img" aria-label="Share flow">${head}${edges}${nodes}</svg></div>
    <div class="flow-legend"><span class="create">New share</span><span class="share">Device added</span><span class="ok">Unchanged</span></div>`;
}

function stepConflicts() {
  if (!setup.plan) return `<p class="dim">Building the preview…</p>`;
  const { conflicts } = setup.plan;
  if (!conflicts.length) return `<p class="dim">No conflicts</p>`;
  return `<div class="conflicts">${conflicts.map((c) => `<label class="conflict"><input type="checkbox" data-conflict="${esc(conflictKey(c))}" ${setup.remove.has(conflictKey(c)) ? "checked" : ""} />
      <span class="c-body"><span>Remove <b class="${mapClass(c.device)}-text">${esc(c.device_name)}</b> from <b>${esc(c.label)}</b></span>
      <code>${esc(c.path.replace(setup.plan.server_base + "/", ""))}/</code>
      <span class="lbl" title="${esc(c.overlaps.join(", "))}">Overlaps ${plural(c.overlaps.length, "new share")}</span></span></label>`).join("")}</div>`;
}

const REASONS = { "outside the RetroArch layout": "Off-Layout (Library)", "not in this plan": "Platform Not Picked", "whole root, but this firmware takes slices": "Whole Folder", "no matching core on this firmware": "No Matching Core",
  "states not sorted by core": "Flat States", "no RetroArch folder name known for this core": "Unknown Core Folder" };

// One color per mapping: devices on the same firmware profile share it.
const mapClass = (id) => `map${Object.keys(setup.info.profiles).indexOf(setup.picks[id].profile) % 4}`;

function stepReview() {
  if (!setup.plan) return `<p class="dim">Building the preview…</p>`;
  const { units, unmatched, server_dirs, device_bases } = setup.plan;
  const devices = chosen().map(([id]) => id);
  if (!devices.includes(setup.reviewDev)) setup.reviewDev = devices[0];
  const id = setup.reviewDev;
  const changed = (d) => units.filter((u) => u.devices.includes(d) && (u.action === "create" || u.add_devices.includes(d))).length;
  const tabs = `<div class="seg">${devices.map((d) => `<button class="${mapClass(d)} ${d === id ? "on" : ""}" data-review-dev="${d}">${esc(deviceName(d))}${changed(d) ? `<span class="n">${changed(d)}</span>` : ""}</button>`).join("")}</div>`;
  const status = (u) => (u.action === "create" ? "create" : u.add_devices.includes(id) ? "share" : "ok");
  const row = (u) => `<div class="maprow"><div class="l"><code><span class="dot ${status(u)}"></span>${esc([server_dirs[u.kind], ...u.parts].join("/"))}/</code>
      <span class="lbl">${esc(u.label)}${u.note ? `<span class="tag info">${esc(u.note)}</span>` : ""}${u.create ? `<span class="tag info" title="The server folder does not exist yet; applying creates it">Will Create</span>` : ""}</span></div><span class="arrow">→</span>
      <div class="r"><code class="${mapClass(id)}">${esc(u.targets[id] ?? "")}</code>${u.unconfirmed.includes(id) ? `<span class="tag warn" title="No folder name known for this platform on this firmware">Unconfirmed</span>` : ""}</div></div>`;
  const mine = units.filter((u) => u.devices.includes(id));
  const group = (kind, title) => {
    const list = mine.filter((u) => u.kind === kind);
    return list.length ? `<div class="grp">${title}<code>${esc(device_bases[id]?.[kind] ?? `RetroArch ${kind}s folder`)}</code></div>${list.map(row).join("")}` : "";
  };
  const skipped = unmatched.filter((m) => m.device === id);
  const skip = skipped.length ? `<div class="grp">Skipped</div>${skipped.map((m) => `<div class="maprow"><div class="l"><code>${esc(m.path.replace(setup.plan.server_base + "/", ""))}/</code>
      <span class="lbl">${esc(m.label)}<span class="tag warn">${esc(REASONS[m.reason] ?? m.reason)}</span></span></div></div>`).join("")}` : "";
  const removed = setup.plan.conflicts.filter((c) => c.device === id && setup.remove.has(conflictKey(c)));
  const rm = removed.length ? `<div class="grp">Removed</div>${removed.map((c) => `<div class="maprow"><div class="l"><code><span class="dot gone"></span>${esc(c.path.replace(setup.plan.server_base + "/", ""))}/</code>
      <span class="lbl">${esc(c.label)}</span></div></div>`).join("")}` : "";
  const kept = setup.plan.conflicts.filter((c) => c.device === id && !setup.remove.has(conflictKey(c)));
  const keep = kept.length ? `<div class="grp">Kept</div>${kept.map((c) => `<div class="maprow"><div class="l"><code><span class="dot kept"></span>${esc(c.path.replace(setup.plan.server_base + "/", ""))}/</code>
      <span class="lbl">${esc(c.label)}<span class="tag warn" title="${esc(c.overlaps.join(", "))}">Overlaps ${plural(c.overlaps.length, "new share")}</span></span></div></div>`).join("")}` : "";
  return setupFlow(units) + `<div class="review">${tabs}
      <div class="legend"><span><span class="dot create"></span>New</span><span><span class="dot share"></span>Device Added</span><span><span class="dot ok"></span>Unchanged</span></div>
      ${group("save", "Saves")}${group("state", "States")}${rm}${keep}${skip}</div>`;
}

const applyLabel = () => {
  const changes = setup.plan ? setup.plan.units.filter((u) => u.action === "create" || u.action === "share").length + setup.remove.size : 0;
  // never disabled: the plan only sees the server, so a device may still have shares to accept; re-applying sends nothing that is already set
  return changes ? `Apply ${plural(changes, "change")} to Syncthing` : "Apply to Syncthing";
};

// key, rail name, rail hint (done steps summarize what was picked), main-pane title and subtitle, body
const STEPS = {
  library: { name: "Library", hint: () => (setup.step > 0 ? plural(onboard.picked.size, "platform") : "Pick platforms"), title: () => "Pick your platforms",
    sub: () => "A folder is created for each in both the saves and states folders. Shift-click selects a range.", body: stepLibrary },
  connect: { name: "Connect", hint: () => (setup.info ? setup.url || "Syncthing from env" : "Central Syncthing"), title: () => "Connect to your central Syncthing",
    sub: () => "Blank fields use SYNCTHING_URL and SYNCTHING_API_KEY.", body: stepConnect },
  devices: { name: "Devices", hint: () => chosen().map(([id]) => deviceName(id)).join(", ") || "Pick devices", title: () => "Pick devices and their firmware",
    sub: () => "Each firmware takes the library in its own shape.", body: stepDevices },
  platforms: { name: "Platforms", hint: () => "Layout, systems, cores", title: () => (platDevice() ? `Choose platforms to sync to ${deviceName(platDevice())}` : "Platforms"),
    sub: () => {
      const id = platDevice();
      if (!id) return "These devices take whole folders.";
      return `Syncthing shares will be sent to ${esc(deviceName(id))} from your library${setup.picks[id].check?.ok ? " and automatically created and accepted on it" : ""}.`;
    }, body: stepPlatforms },
  conflicts: { name: "Conflicts", hint: () => (setup.plan?.conflicts.length ? plural(setup.remove.size, "removal") : "Shares and overlaps"), title: () => "Review conflicts",
    sub: () => "Existing shares that would hand a device the same files twice. Removing a device from a share deletes no files.", body: stepConflicts },
  review: { name: "Apply", hint: () => "Send to Syncthing", title: () => "Review and apply", sub: () => "Nothing changes until you apply.", body: stepReview },
};
const stepKeys = () => [...(setup.onboarding ? ["library"] : []), "connect", "devices", "platforms", "conflicts", "review"];
const stepKey = () => stepKeys()[setup.step];

function canNext(key) {
  if (key === "library") return onboard.picked.size > 0 && !setup.busy;
  if (key === "devices") return chosen().length > 0 && Object.values(setup.picks).every((p) => !p.on || p.profile);
  if (key === "platforms") return chosen().every(([, p]) => !sliced(p.profile) || p.platforms.size);
  return !setup.busy;
}

function renderSetup() {
  const keys = stepKeys(), key = stepKey(), cur = STEPS[key];
  const scroll = $(".wz-modal")?.scrollTop ?? 0;
  const rail = keys.map((k, i) => `<button class="wz-step ${i < setup.step ? "done" : i === setup.step ? "current" : "future"}" ${i < setup.step ? `data-goto="${i}"` : "disabled"}>
      <span class="num">${i < setup.step ? "✓" : i + 1}</span><span class="wz-step-text"><b>${STEPS[k].name}</b><span>${esc(STEPS[k].hint())}</span></span></button>`).join("");
  const bars = keys.map((_, i) => `<span class="${i < setup.step ? "done" : i === setup.step ? "current" : ""}"></span>`).join("");
  const next = key === "review"
    ? `<button class="pill use" data-setup="apply">${applyLabel()}</button>`
    : `<button class="pill use" data-setup="next" ${canNext(key) ? "" : "disabled"}>${setup.busy ? (key === "library" ? "Creating…" : "Connecting…")
      : key === "library" ? `Create ${plural(onboard.picked.size, "folder")}` : key === "connect" ? "Connect" : "Continue"}</button>`;
  modal(`<div class="setup wizard"><div class="modal-head wz-head"><h3>${setup.onboarding ? "Set Up Library" : "Automatic Central Syncthing Configuration"}</h3><button class="pill close">Close</button></div>
    <div class="wz-progress" aria-hidden="true"><div class="wz-bars">${bars}</div><span>Step ${setup.step + 1} of ${keys.length} · <b>${cur.name}</b></span></div>
    <div class="wz-body"><nav class="wz-rail" aria-label="Setup steps">${rail}</nav>
      <section class="wz-main"><h4>${esc(cur.title())}</h4><p class="dim wz-sub">${cur.sub()}</p>${cur.body()}${setup.error ? `<p class="hazard">${esc(setup.error)}</p>` : ""}</section></div>
    <div class="wz-foot"><span class="wz-sum">${key === "platforms" ? platformsFooter() : ""}</span>
      ${setup.step ? `<button class="pill" data-setup="back">Back</button>` : ""}${next}</div></div>`, "wide wz-modal");
  $(".wz-modal").scrollTop = scroll;
}

function readInputs() {
  if ($("#st-url")) { setup.url = $("#st-url").value.trim(); setup.api_key = $("#st-key").value.trim(); }
  if ($("#st-save-root")) setup.roots = { save: $("#st-save-root").value.trim(), state: $("#st-state-root").value.trim() };
}

async function setupNext() {
  readInputs();
  setup.error = "";
  const key = stepKey();
  try {
    if (key === "library") {
      setup.busy = true; renderSetup();
      toast((await setupCall("init-library", { platforms: [...onboard.picked] })).message);
      await load();
    }
    if (key === "connect") {
      setup.busy = true; renderSetup();
      setup.info = await setupCall("info", { url: setup.url, api_key: setup.api_key });
      if (!setup.roots.save) setup.roots = { ...setup.info.root_guess };
      for (const d of setup.info.devices) {
        const real = new Set(allPlatforms());  // existing off-layout shares (gba-mgba) are not platforms
        setup.picks[d.id] ??= { on: false, profile: "", url: "", api_key: "", versioning: true, cores: {}, sources: {}, platforms: setup.onboarding ? real : new Set(d.current.platforms.filter((p) => real.has(p))) };
      }
    }
    setup.step += 1;
    setup.coreMenu = null;
    if (stepKey() === "conflicts") {
      setup.plan = null; renderSetup();
      setup.plan = await setupCall("plan", planBody());
      setup.remove = new Set(setup.plan.conflicts.map(conflictKey));  // resolving is the default; untick to keep a share
    }
  } catch (error) { setup.error = error.message; }
  setup.busy = false;
  renderSetup();
}

function exitSetup() {
  const root = $("#modal-root");
  const leave = () => {
    root.onclick = root.onchange = root.oninput = root.onkeydown = null;
    setup = freshSetup();
    Object.assign(onboard, { lists: null, picked: new Set(), anchor: null });  // reopening reloads the list with its default picks
    closeModal();
  };
  if (!setup.step && !setup.onboarding) return leave();
  if (!$(".confirm")) confirmAction("Are you sure you want to exit? All selections will be lost.", leave);
}

function toggleCore(id, plat, core) {
  const p = setup.picks[id];
  touchCores(p, plat);
  const picks = p.cores[plat];
  if (picks.includes(core) && picks.length === 1) return;  // a picked platform always has a core to share it per
  p.cores[plat] = picks.includes(core) ? picks.filter((c) => c !== core) : coreOptions(p, plat).offered.filter((c) => c === core || picks.includes(c));
  if (!picks.includes(core) && !ownFolder(p, plat, core)) p.sources[plat][core] ??= Object.keys(coreOptions(p, plat).sources)[0] ?? "";
}

function openSetup() {
  renderSetup();
  const root = $("#modal-root");
  root.onclick = (e) => {
    const t = e.target;
    if (t.classList.contains("scrim") || t.classList.contains("close")) return exitSetup();
    const coreOpt = t.closest("[data-core-opt]");
    if (coreOpt) { const [id, plat, core] = coreOpt.dataset.coreOpt.split("|"); toggleCore(id, plat, core); return renderSetup(); }
    if (t.closest(".core-menu")) return;
    const info = t.closest("[data-info]");
    if (info) {  // re-rendering would close a native <details>, so its open state lives in setup
      e.preventDefault();
      setup.infoOpen ??= new Set();
      setup.infoOpen[setup.infoOpen.has(info.dataset.info) ? "delete" : "add"](info.dataset.info);
      return renderSetup();
    }
    const coreMenu = t.closest("[data-core-menu]");
    if (coreMenu) { setup.coreMenu = setup.coreMenu === coreMenu.dataset.coreMenu ? null : coreMenu.dataset.coreMenu; return renderSetup(); }
    if (setup.coreMenu && !t.closest(".core-menu")) { setup.coreMenu = null; return renderSetup(); }  // a click outside only closes the menu
    if (t.closest("[data-setup=next]")) return setupNext();
    if (t.closest("[data-setup=back]")) { readInputs(); setup.step -= 1; setup.error = ""; return renderSetup(); }
    const go = t.closest("[data-goto]");
    if (go) { readInputs(); setup.step = Number(go.dataset.goto); setup.error = ""; return renderSetup(); }
    const source = t.closest("[data-source]");
    if (source) { onboard.source = source.dataset.source; onboard.picked.clear(); onboard.anchor = null; return renderSetup(); }
    if (t.dataset.libAll) { onboard.picked = new Set(t.dataset.libAll === "1" ? onboardList().map((p) => p.folder) : []); return renderSetup(); }
    const chip = t.closest("[data-i]");
    if (chip) {
      const i = Number(chip.dataset.i), list = onboardList();
      if (e.shiftKey && onboard.anchor != null) {  // range takes the anchor's on/off state, like a file manager
        const on = onboard.picked.has(list[onboard.anchor].folder);
        for (let j = Math.min(i, onboard.anchor); j <= Math.max(i, onboard.anchor); j++) onboard.picked[on ? "add" : "delete"](list[j].folder);
      } else {
        onboard.picked.has(list[i].folder) ? onboard.picked.delete(list[i].folder) : onboard.picked.add(list[i].folder);
        onboard.anchor = i;
      }
      return renderSetup();
    }
    const layout = t.closest("[data-layout-kind]");
    if (layout) { setup.layout[layout.dataset.layoutKind] = layout.dataset.layoutValue; return renderSetup(); }
    if (t.closest("[data-layout-reset]")) { setup.layout = { ...RECOMMENDED_LAYOUT }; return renderSetup(); }
    const tile = t.closest("[data-plat]");
    if (tile) { const set = setup.picks[tile.dataset.for].platforms; set.has(tile.dataset.plat) ? set.delete(tile.dataset.plat) : set.add(tile.dataset.plat); return renderSetup(); }
    const bulk = t.closest("[data-bulk-dev]");
    if (bulk) { setup.picks[bulk.dataset.bulkDev].platforms = new Set(bulk.dataset.all === "1" ? allPlatforms() : []); return renderSetup(); }
    const filter = t.closest("[data-filter]");
    if (filter) { setup.filter = filter.dataset.filter; return renderSetup(); }
    const platDev = t.closest("[data-plat-dev]");
    if (platDev) { setup.platDev = platDev.dataset.platDev; return renderSetup(); }
    if (t.dataset.conflict) { setup.remove[t.checked ? "add" : "delete"](t.dataset.conflict); return renderSetup(); }
    if (t.dataset.reviewDev) { setup.reviewDev = t.dataset.reviewDev; return renderSetup(); }
    if (t.dataset.devCheck) {
      const p = setup.picks[t.dataset.devCheck];
      p.check = { ok: false, message: "checking…" }; renderSetup();
      setupCall("device-check", { device: t.dataset.devCheck, url: p.url, api_key: p.api_key })
        .then((check) => { p.check = check; }, (error) => { p.check = { ok: false, message: error.message }; })
        .finally(renderSetup);
      return;
    }
    if (t.closest("[data-setup=apply]")) {
      return confirmAction(`Send these changes to the central Syncthing? New folders are created and devices are added.${setup.remove.size ? ` ${plural(setup.remove.size, "device")} taken off a folder; no files are deleted.` : ""}`, async () => {
        try {
          const applied = await setupCall("apply", planBody());
          toast(applied.message);
          setup.error = applied.problems.join("\n");
          setup.plan = await setupCall("plan", planBody());
        } catch (error) { setup.error = error.message; }
        renderSetup();
      });
    }
  };
  root.onkeydown = (e) => {  // tiles are role=checkbox: Space and Enter toggle them like a click
    if ((e.key === " " || e.key === "Enter") && e.target.matches?.(".ptile")) { e.preventDefault(); e.target.click(); }
  };
  root.oninput = (e) => {  // typed credentials go straight to the pick; a re-render here would drop the caret
    const t = e.target;
    if (t.dataset.cred) { setup.picks[t.dataset.for][t.dataset.cred] = t.value.trim(); delete setup.picks[t.dataset.for].check; }
    if (t.id === "wz-q") {
      setup.q = t.value; renderSetup();
      const q = $("#wz-q");
      q.focus(); q.setSelectionRange(q.value.length, q.value.length);
    }
  };
  root.onchange = (e) => {
    const t = e.target;
    if (t.dataset.dev) { setup.picks[t.dataset.dev].on = t.checked; return renderSetup(); }
    if (t.dataset.fw) { setup.picks[t.dataset.fw].profile = t.value; return renderSetup(); }
    if (t.dataset.devVersioning) setup.picks[t.dataset.devVersioning].versioning = t.checked;
    if (t.dataset.coreSrc) {
      const [id, plat, core] = t.dataset.coreSrc.split("|"), p = setup.picks[id];
      touchCores(p, plat);
      p.sources[plat] = { ...p.sources[plat], [core]: t.value };
      renderSetup();
    }
  };
}

// --- Onboarding (prototype, same flag): an empty library starts the setup at its Library step ---
async function openOnboarding() {
  setup = freshSetup();
  setup.onboarding = true;
  openSetup();
  if (!onboard.lists) {
    onboard.lists = await (await fetch("/api/syncthing-setup/platforms")).json();
    onboard.source = onboard.lists.romm.length ? "romm" : "esde";
    if (onboard.source === "romm") onboard.picked = new Set(onboard.lists.romm.map((p) => p.folder));
    if ($(".wizard")) renderSetup();
  }
}

// --- Library structure fix: move a mixed platform's files to one layout, previewed first ---
// A file blocked by its twin in the platform or core folder is settled on its Needs You card, not here
const twinOf = (source) => state.duplicates.find((d) => d.copies.some((c) => c.path.endsWith(`/${fix.note.platform}/${source}`)));
const LAYOUT_FIX_TIP = "Moves every file of this kind in the platform at once. Move files by hand if you need more control.";
const fix = { note: null, layout: "core", core: "", moves: null, busy: false, error: "" };

function renderLayoutFix() {
  const { note } = fix, saves = note.kind === "save";
  const layouts = saves ? [["content", "Content Dir"], ["core", "Content Dir + Core"]] : [["core", "Content Dir + Core"]];
  const seg = layouts.length < 2 ? "" : `<div class="seg">${layouts.map(([k, label]) => `<button class="${k === fix.layout ? "on" : ""}" data-layout="${k}">${label}</button>`).join("")}</div>`;
  const picker = fix.layout === "core" ? `<label class="dim" ${saves ? "" : `title="Used for any state file whose core couldn't be read"`}>${saves ? "Core Destination" : "Fallback Core Destination"}
      <select data-fix-core>${note.cores.map((c) => `<option ${c === fix.core ? "selected" : ""}>${esc(c)}</option>`).join("")}</select></label>` : "";
  const what = `Resolve mixed ${note.kind}s by picking an organization scheme. During the migration, files will be backed up, moved and then re-synced to RomM and the sync database.${saves ? "" : " The core a save state belongs to will be read from the file."}`;
  const moving = fix.moves?.filter((m) => m.target) ?? [];
  const rows = (fix.moves ?? []).map((m) => `<div class="maprow"><div class="l"><span>${esc(m.source)}</span></div><span class="arrow">${m.target ? "→" : ""}</span>
      <div class="r">${m.target ? `<span>${esc(m.target)}</span>` : ""}${m.why ? `<span class="tag ${m.target ? "info" : "warn"}">${esc(m.target ? m.why : `Stays: ${m.why}`)}</span>` : ""}${!m.target && twinOf(m.source) ? `<button class="pill" data-fix-twin="${esc(m.source)}">Choose which to keep</button>` : ""}</div></div>`).join("");
  modal(`<div class="setup layout-fix"><div class="modal-head" style="grid-template-columns:1fr auto"><div><h3>Fix /${esc(note.platform)} ${note.kind}s</h3>
      <div class="meta">${what}</div></div>
      <button class="pill close">Close</button></div>
    ${seg}${picker}
    <div class="fix-moves">${fix.moves ? rows || `<p class="dim">Nothing to move</p>` : `<p class="dim">Building the preview…</p>`}</div>
    ${fix.error ? `<p class="hazard">${esc(fix.error)}</p>` : ""}
    <div class="step-actions"><button class="pill use" data-fix-apply ${moving.length && !fix.busy ? "" : "disabled"}>${fix.busy ? "Moving…" : `Move ${plural(moving.length, "file")}`}</button></div></div>`, "wide");
}

const fixBody = () => ({ kind: fix.note.kind, platform: fix.note.platform, layout: fix.layout, core_folder: fix.layout === "core" ? fix.core : "" });

async function previewLayoutFix() {
  fix.moves = null; fix.error = ""; renderLayoutFix();
  const response = await fetch("/api/library-structure/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fixBody()) });
  const json = await response.json();
  if (response.ok) fix.moves = json.moves; else fix.error = json.detail;
  if ($(".layout-fix")) renderLayoutFix();
}

function openLayoutFix(note) {
  Object.assign(fix, { note, layout: "core", core: note.cores[0], moves: null, busy: false, error: "" });
  const root = $("#modal-root");
  root.onclick = async (e) => {
    if (!$(".layout-fix")) return;
    const t = e.target;
    if (t.classList.contains("scrim") || t.classList.contains("close")) { root.onclick = root.onchange = null; return closeModal(); }
    const twin = t.closest("[data-fix-twin]");
    if (twin) {
      const duplicate = twinOf(twin.dataset.fixTwin);
      root.onclick = root.onchange = null;
      return openGroup(needsGroups().find((g) => g.library.includes(duplicate)).key);
    }
    const layout = t.closest("[data-layout]");
    if (layout) { fix.layout = layout.dataset.layout; return previewLayoutFix(); }
    if (t.closest("[data-fix-apply]")) {
      fix.busy = true; renderLayoutFix();
      const response = await fetch("/api/library-structure/fix", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fixBody()) });
      const json = await response.json();
      fix.busy = false;
      if (!response.ok) { fix.error = json.detail; return renderLayoutFix(); }
      root.onclick = root.onchange = null;
      closeModal();
      await load();
      toast(json.message);
    }
  };
  root.onchange = (e) => {
    if (!$(".layout-fix") || !e.target.matches("[data-fix-core]")) return;
    fix.core = e.target.value;
    previewLayoutFix();
  };
  previewLayoutFix();
}
