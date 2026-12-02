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

function renderNeedsYou() {
  const orphans = state.orphans;
  const groups = needsGroups();
  const head = `<div class="section-head"><h2>Needs You</h2>${groups.length ? `<span class="count">${plural(needCount(), "issue")} in ${plural(groups.length, "game")}</span>` : ""}</div>`;
  const orphanList = orphans.length ? `<div class="sub-head with-action"><span>No longer in RomM (history only)</span><button class="pill" data-clear-orphans>Clear</button></div><ul class="info-list">
      ${orphans.map((o) => `<li><strong>${esc(o.file_name)}</strong> (ROM ${o.rom_id}), last synced ${ago(o.last_ts)}. The game was removed or re-added in RomM.</li>`).join("")}</ul>` : "";
  if (state.syncthing_configurator && state.library_empty) {
    $("#needs-you").innerHTML = `<div class="section-head"><h2>Empty Library</h2></div>
      <div class="onboard-empty"><p>The sync folders have no platform folders yet. Create them here, then share them with your devices through Syncthing.</p>
      <button class="pill use" data-onboard>Set up library</button></div>`;
    return;
  }
  $("#needs-you").innerHTML = head +
    (groups.length ? `<div class="conflict-grid">${groups.map(groupCard).join("")}</div>` : `<div class="empty-ok"><span class="pulse-dot"></span>Nothing to resolve. Both sides agree.</div>`) +
    orphanList;
}

function fileRow(game, file, side) {
  const copy = file[side];
  const isConflict = isOpen(file);
  const attrs = isConflict ? `data-rom="${game.rom_id}" data-file="${esc(file.file_name)}" data-emu="${esc(file.emulator)}" data-kind="${file.kind}"` : `data-hist="${game.rom_id}"`;
  return `<button class="file-row ${isConflict ? "conflict" : ""}" ${attrs}>
    <span class="kind">${file.kind}</span><span class="fname">${esc(file.file_name)}</span>
    <span class="when">${side === "local" ? esc(copy.device) + " · " : ""}${ago(copy.modified_at)}</span></button>`;
}

const treeOpen = new Map();  // data-tree key -> open, so the periodic re-render keeps what the user opened or closed
const lazyBodies = new Map();  // data-tree key -> builder of the body of a tree that was rendered closed and not opened yet

// Closed trees get an empty body that fillTree() builds on first open; only trees the user opened are built now. `hit` just marks open issues.
function tree(cls, key, hit, summary, body) {
  const open = treeOpen.get(key) ?? false;
  if (!open) lazyBodies.set(key, body);
  return `<details class="tree ${cls} ${hit ? "has-conflict" : ""}" data-tree="${esc(key)}" ${open ? "open" : ""}>${summary}<div class="tree-body">${open ? body() : ""}</div></details>`;
}

function fillTree(details) {
  const body = lazyBodies.get(details.dataset.tree);
  if (!body) return;
  lazyBodies.delete(details.dataset.tree);
  details.querySelector(":scope > .tree-body").innerHTML = body();
}

function platformSummary(p, count) {
  const hit = p.games.some((g) => g.files.some(isOpen));
  return [hit, `<summary>${platIcon(p.slug, true)}${esc(p.name)}<span class="n">${count}</span><span class="chev">▶</span></summary>`];
}

const foldPill = (side) => `<button class="pill fold" data-fold="${side}"><span class="chev">▶</span></button>`;
const treesOf = (side) => [...document.querySelectorAll(`#panel-${side} details.tree`)];
function syncFolds() {
  document.querySelectorAll("[data-fold]").forEach((pill) => {
    const allOpen = treesOf(pill.dataset.fold).every((d) => d.open);
    const label = allOpen ? "Collapse all platforms" : "Expand all platforms";
    pill.classList.toggle("open", allOpen);
    pill.title = label;
    pill.setAttribute("aria-label", label);
  });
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

function renderLocal() {
  const body = byPlatform().map((p) => {
    const files = p.games.flatMap((g) => g.files.filter((f) => f.local && f.status !== "blocked").map((f) => ({ g, f })));
    const [hit, summary] = platformSummary(p, plural(files.length, "file"));
    return tree("", `local:${p.slug}`, hit, summary, () => {
      const cores = new Map();
      for (const x of files) {
        const key = x.f.core || "";
        if (!cores.has(key)) cores.set(key, []);
        cores.get(key).push(x);
      }
      const flat = (cores.get("") || []).map(({ g, f }) => fileRow(g, f, "local")).join("");
      const nested = [...cores.entries()].filter(([k]) => k).map(([core, xs]) =>
        tree("sub", `local:${p.slug}/${core}`, xs.some(({ f }) => isOpen(f)),
          `<summary><span class="folder-glyph">▤</span>${esc(core)}<span class="n">${xs.length}</span><span class="chev">▶</span></summary>`,
          () => xs.map(({ g, f }) => fileRow(g, f, "local")).join(""))).join("");
      return `<div class="folder-glyph" style="padding:4px 10px">/${esc(p.games[0].fs_folder)}</div>${nested}${flat}`;
    });
  }).join("");
  $("#panel-local").innerHTML = `
    <div class="panel-head"><span class="side-badge"></span><h2>Syncthing</h2>${foldPill("local")}<span class="sub">${state.push_only ? "read-only" : "read/write"}</span></div>${body}`;
  syncFolds();
}

function renderRomm() {
  const u = state.user;
  const body = byPlatform().map((p) => {
    const [hit, summary] = platformSummary(p, plural(p.games.length, "game"));
    const games = () => p.games.map((g) => {
      const romm = g.files.filter((f) => f.romm);
      return tree("sub", `romm:${p.slug}/${g.rom_id}`, g.files.some(isOpen), `<summary><span class="game-line game-link" data-hist="${g.rom_id}">${img("mini-cover", cover(g.cover), true)}<span class="gname">${esc(g.name)}</span></span>
        <span class="n">${romm.length}</span><span class="chev">▶</span></summary>`,
        () => romm.map((f) => fileRow(g, f, "romm")).join(""));
    }).join("");
    return tree("", `romm:${p.slug}`, hit, summary, games);
  }).join("");
  $("#panel-romm").innerHTML = `
    <div class="panel-head"><span class="side-badge"></span><h2>RomM</h2>${foldPill("romm")}
      <span class="user-chip"><span class="avatar">${esc(u.username[0].toUpperCase())}</span>${esc(u.username)}<span class="role">${esc(u.role)}</span></span>
    </div>${body}`;
  syncFolds();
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
    <div class="menu-label">Server info</div>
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
  renderLocal();
  renderRomm();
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
  const fold = e.target.closest("[data-fold]");
  if (fold) {
    const open = !fold.classList.contains("open");
    // building a body adds the nested trees, so expanding repeats until none are left closed
    let trees;
    do {
      trees = treesOf(fold.dataset.fold);
      trees.forEach((d) => { if (open) fillTree(d); d.open = open; });
    } while (open && trees.length < treesOf(fold.dataset.fold).length);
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
document.addEventListener("keydown", (e) => e.key === "Escape" && closeModal());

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

// --- Syncthing auto-setup (prototype): a four-step wizard that plans the central Syncthing's export shares per device ---
// 1 connect, 2 devices + firmware, 3 platforms per device, 4 review (dry run) and apply. Done steps collapse to a one-line summary.
const ACTION_NAMES = { create: "New share", share: "Add device", ok: "Already set" };
const STEPS = ["Connect", "Devices", "Platforms", "Review Conflicts", "Confirmation"];
const setup = { step: 0, url: "", api_key: "", roots: { save: "", state: "" }, info: null, picks: {}, plan: null, remove: new Set(), error: "", busy: false };
const conflictKey = (c) => `${c.device}/${c.folder_id}`;

const chosen = () => Object.entries(setup.picks).filter(([, p]) => p.on && p.profile);
const profileOf = (key) => setup.info.profiles[key];
const sliced = (key) => profileOf(key).save !== "tree" || profileOf(key).state !== "tree";
const deviceName = (id) => setup.info.devices.find((d) => d.id === id)?.name ?? id.slice(0, 7);
const allPlatforms = () => [...new Set([...Object.keys(setup.info.platforms.save), ...Object.keys(setup.info.platforms.state)])].sort();

async function setupCall(path, body) {
  const response = await fetch(`/api/syncthing-setup/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await response.json();
  if (!response.ok) throw new Error(json.detail || response.statusText);
  return json;
}

const planBody = () => ({
  url: setup.url, api_key: setup.api_key, save_root: setup.roots.save, state_root: setup.roots.state,
  assignments: chosen().map(([device, p]) => ({ device, profile: p.profile, platforms: sliced(p.profile) ? [...p.platforms] : null, url: p.url, api_key: p.api_key, versioning: p.versioning })),
  remove: [...setup.remove],
});

function stepSummary(i) {
  if (i === 0) return `${esc(setup.url || "Syncthing from env")} · ${plural(setup.info.devices.length, "device")}`;
  if (i === 1) return chosen().map(([id, p]) => `<span class="chip-sum">${esc(deviceName(id))} · ${esc(profileOf(p.profile).short)}</span>`).join("");
  if (i === 2) return chosen().map(([id, p]) => `<span class="chip-sum">${esc(deviceName(id))}: ${sliced(p.profile) ? esc([...p.platforms].join(", ") || "none") : "whole folders"}</span>`).join("");
  if (i === 3) return setup.plan?.conflicts.length ? `<span class="chip-sum">${plural(setup.remove.size, "removal")}</span>` : `<span class="chip-sum">None</span>`;
  return "";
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
  const opts = (sel) => `<option value="">Firmware…</option>` + Object.entries(setup.info.profiles).map(([k, v]) => `<option value="${k}" ${k === sel ? "selected" : ""}>${esc(v.short)}</option>`).join("");
  return `<div class="dev-rows">${setup.info.devices.map((d) => {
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

function stepPlatforms() {
  return chosen().map(([id, p]) => {
    if (!sliced(p.profile)) return `<div class="plat-card"><b>${esc(deviceName(id))}</b><span class="dim"> · ${esc(profileOf(p.profile).label)}</span></div>`;
    const had = new Set(setup.info.devices.find((d) => d.id === id).current.platforms);
    return `<div class="plat-card"><div class="plat-head"><b>${esc(deviceName(id))}</b><span class="dim"> · ${esc(profileOf(p.profile).label)}</span>
        <span class="plat-bulk"><button class="link" data-bulk-dev="${id}" data-all="1">All</button><button class="link" data-bulk-dev="${id}" data-all="0">None</button></span></div>
      <div class="chips">${allPlatforms().map((plat) => `<button class="tog ${p.platforms.has(plat) ? "on" : ""}" data-plat="${esc(plat)}" data-for="${id}" title="${had.has(plat) ? "Already shared to this device" : ""}">${esc(plat)}${had.has(plat) ? `<span class="had">•</span>` : ""}</button>`).join("")}</div></div>`;
  }).join("") + `<p class="dim"><span class="had">•</span> Already shared to that device</p>`;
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
    nodes += node(X[1], NODE[1], uy, `${u.label} · ${u.parts.join("/") || "Whole Folder"}${u.slot ? ` #${u.slot + 1}` : ""}`, u.action + (u.warnings.length ? " warn" : ""));
  });
  kinds.forEach((k) => (nodes += node(X[0], NODE[0], kindY[k], setup.plan.root_shares[k] ?? `${setup.roots[k].split("/").pop()} (No Share)`, "root")));
  devices.forEach((d) => (nodes += node(X[2], NODE[2], devY[d], deviceName(d), `device ${mapClass(d)}`)));
  const head = ["Central import", "Export shares", "Devices"].map((t, i) => `<text class="fhead" x="${X[i]}" y="14">${t}</text>`).join("");
  return `<div class="flow-wrap"><svg class="flow" viewBox="0 0 ${W} ${rows * ROW + 44}" role="img" aria-label="Share flow">${head}${edges}${nodes}</svg></div>
    <div class="flow-legend"><span class="create">New share</span><span class="share">Device added</span><span class="ok">Unchanged</span><span class="warn">Overlap</span></div>`;
}

// Warnings as short tags; the full sentence stays in the tooltip.
function warnTag(w) {
  const short = w.startsWith("no core") ? "No Core Folders" : w;
  return `<span class="tag warn" title="${esc(w)}">${esc(short)}</span>`;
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

const REASONS = { "outside the RetroArch layout": "Off-Layout (Library)", "not in this plan": "Platform Not Picked", "whole root, but this firmware takes slices": "Whole Folder" };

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
      <span class="lbl">${esc(u.label)}${u.note ? `<span class="tag info">${esc(u.note)}</span>` : ""}${u.warnings.map(warnTag).join("")}</span></div><span class="arrow">→</span>
      <div class="r"><code class="${mapClass(id)}">${esc(u.targets[id] ?? "")}</code>${u.unconfirmed.includes(id) ? `<span class="tag warn" title="No MinUI tag or core ID found in the platform map or core list">Unconfirmed</span>` : ""}</div></div>`;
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
  const changes = units.filter((u) => u.action === "create" || u.action === "share").length + setup.remove.size;
  // never disabled: the plan only sees the server, so a device may still have shares to accept; re-applying sends nothing that is already set
  return setupFlow(units) + `<div class="review">${tabs}
      <div class="legend"><span><span class="dot create"></span>New</span><span><span class="dot share"></span>Device Added</span><span><span class="dot ok"></span>Unchanged</span></div>
      ${group("save", "Saves")}${group("state", "States")}${rm}${keep}${skip}</div>`
    + `<div class="step-actions"><button class="pill use" data-setup="apply">${changes ? `Apply ${plural(changes, "change")} to Syncthing` : "Apply to Syncthing"}</button></div>`;
}

const STEP_BODIES = [stepConnect, stepDevices, stepPlatforms, stepConflicts, stepReview];
function canNext(i) {
  if (i === 1) return chosen().length > 0 && Object.values(setup.picks).every((p) => !p.on || p.profile);
  if (i === 2) return chosen().every(([, p]) => !sliced(p.profile) || p.platforms.size);
  return true;
}

function renderSetup() {
  const steps = STEPS.map((name, i) => {
    if (i > setup.step) return `<div class="step future"><span class="num">${i + 1}</span><span>${name}</span></div>`;
    if (i < setup.step) return `<div class="step done"><span class="num">✓</span><span>${name}</span><span class="sum">${stepSummary(i)}</span><button class="link" data-goto="${i}">Edit</button></div>`;
    const next = i < 4 ? `<button class="pill use" data-setup="next" ${canNext(i) ? "" : "disabled"}>${i === 0 ? (setup.busy ? "Connecting…" : "Connect") : "Next"}</button>` : "";
    return `<div class="step current"><div class="step-title"><span class="num">${i + 1}</span><span>${name}</span></div>
      <div class="step-body">${STEP_BODIES[i]()}${setup.error ? `<p class="hazard">${esc(setup.error)}</p>` : ""}<div class="step-actions">${next}</div></div></div>`;
  }).join("");
  modal(`<div class="setup"><div class="modal-head" style="grid-template-columns:1fr auto"><div><h3>Automatic Central Syncthing Configuration</h3></div><button class="pill close">Close</button></div>${steps}</div>`, "wide");
}

function readInputs() {
  if ($("#st-url")) { setup.url = $("#st-url").value.trim(); setup.api_key = $("#st-key").value.trim(); }
  if ($("#st-save-root")) setup.roots = { save: $("#st-save-root").value.trim(), state: $("#st-state-root").value.trim() };
}

async function setupNext() {
  readInputs();
  setup.error = "";
  try {
    if (setup.step === 0) {
      setup.busy = true; renderSetup();
      setup.info = await setupCall("info", { url: setup.url, api_key: setup.api_key });
      if (!setup.roots.save) setup.roots = { ...setup.info.root_guess };
      for (const d of setup.info.devices) {
        const real = new Set(allPlatforms());  // existing off-layout shares (gba-mgba) are not platforms
        setup.picks[d.id] ??= { on: false, profile: "", url: "", api_key: "", versioning: true, platforms: setup.onboarded ? real : new Set(d.current.platforms.filter((p) => real.has(p))) };
      }
    }
    setup.step += 1;
    if (setup.step === 3) {
      setup.plan = null; renderSetup();
      setup.plan = await setupCall("plan", planBody());
      setup.remove = new Set(setup.plan.conflicts.map(conflictKey));  // resolving is the default; untick to keep a share
    }
  } catch (error) { setup.error = error.message; }
  setup.busy = false;
  renderSetup();
}

function openSetup() {
  renderSetup();
  const root = $("#modal-root");
  root.onclick = (e) => {
    const t = e.target;
    if (t.classList.contains("scrim") || t.classList.contains("close")) { root.onclick = root.onchange = root.oninput = null; return closeModal(); }
    if (t.closest("[data-setup=next]")) return setupNext();
    const go = t.closest("[data-goto]");
    if (go) { readInputs(); setup.step = Number(go.dataset.goto); setup.error = ""; return renderSetup(); }
    const tog = t.closest("[data-plat]");
    if (tog) { const set = setup.picks[tog.dataset.for].platforms; set.has(tog.dataset.plat) ? set.delete(tog.dataset.plat) : set.add(tog.dataset.plat); return renderSetup(); }
    const bulk = t.closest("[data-bulk-dev]");
    if (bulk) { setup.picks[bulk.dataset.bulkDev].platforms = new Set(bulk.dataset.all === "1" ? allPlatforms() : []); return renderSetup(); }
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
  root.oninput = (e) => {  // typed credentials go straight to the pick; a re-render here would drop the caret
    const t = e.target;
    if (t.dataset.cred) { setup.picks[t.dataset.for][t.dataset.cred] = t.value.trim(); delete setup.picks[t.dataset.for].check; }
  };
  root.onchange = (e) => {
    const t = e.target;
    if (t.dataset.dev) { setup.picks[t.dataset.dev].on = t.checked; return renderSetup(); }
    if (t.dataset.fw) { setup.picks[t.dataset.fw].profile = t.value; return renderSetup(); }
    if (t.dataset.devVersioning) setup.picks[t.dataset.devVersioning].versioning = t.checked;
  };
}

// --- Onboarding (prototype, same flag): an empty library picks its platform folders, creates them, then hands off to the Syncthing setup ---
const onboard = { lists: null, source: "romm", picked: new Set(), anchor: null, busy: false, error: "" };
const onboardList = () => onboard.lists[onboard.source];

function renderOnboarding() {
  if (!onboard.lists) return modal(`<div class="setup"><p class="dim">Loading platforms…</p></div>`, "wide");
  const list = onboardList();
  const tabs = `<div class="seg">${[["romm", `From RomM (${onboard.lists.romm.length})`], ["esde", "ES-DE folders"]]
    .map(([k, label]) => `<button class="${k === onboard.source ? "on" : ""}" data-source="${k}" ${k === "romm" && !onboard.lists.romm.length ? "disabled" : ""}>${label}</button>`).join("")}</div>`;
  const chips = list.map((p, i) => `<button class="tog ${onboard.picked.has(p.folder) ? "on" : ""}" data-i="${i}" title="${esc(p.folder)}/">${esc(p.name)}</button>`).join("");
  modal(`<div class="setup onboard"><div class="modal-head" style="grid-template-columns:1fr auto"><div><h3>Set Up Library</h3>
      <div class="meta">Pick the platforms to create folders for, in both the saves and states folders. Shift-click selects a range.</div></div>
      <button class="pill close">Close</button></div>
    ${tabs}<div class="plat-head"><span class="dim">${onboard.picked.size} of ${list.length} selected</span>
      <span class="plat-bulk"><button class="link" data-all="1">Select all</button><button class="link" data-all="0">None</button></span></div>
    <div class="chips">${chips}</div>
    ${onboard.error ? `<p class="hazard">${esc(onboard.error)}</p>` : ""}
    <div class="step-actions"><button class="pill use" data-create ${onboard.picked.size && !onboard.busy ? "" : "disabled"}>
      ${onboard.busy ? "Creating…" : `Create ${plural(onboard.picked.size, "folder")} and set up Syncthing`}</button></div></div>`, "wide");
}

async function openOnboarding() {
  renderOnboarding();
  const root = $("#modal-root");
  root.onclick = async (e) => {
    if (!$(".onboard")) return;  // a modal opened later (Escape closed this one) brings its own handler
    const t = e.target;
    if (t.classList.contains("scrim") || t.classList.contains("close")) { root.onclick = null; return closeModal(); }
    const source = t.closest("[data-source]");
    if (source) { onboard.source = source.dataset.source; onboard.picked.clear(); onboard.anchor = null; return renderOnboarding(); }
    if (t.dataset.all) { onboard.picked = new Set(t.dataset.all === "1" ? onboardList().map((p) => p.folder) : []); return renderOnboarding(); }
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
      return renderOnboarding();
    }
    if (t.closest("[data-create]")) {
      onboard.busy = true; onboard.error = ""; renderOnboarding();
      try {
        toast((await setupCall("init-library", { platforms: [...onboard.picked] })).message);
        root.onclick = null;
        await load();
        setup.onboarded = true;
        return openSetup();
      } catch (error) { onboard.error = error.message; }
      onboard.busy = false; renderOnboarding();
    }
  };
  if (!onboard.lists) {
    onboard.lists = await (await fetch("/api/syncthing-setup/platforms")).json();
    onboard.source = onboard.lists.romm.length ? "romm" : "esde";
    if (onboard.source === "romm") onboard.picked = new Set(onboard.lists.romm.map((p) => p.folder));
    renderOnboarding();
  }
}
