let state;

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
// Tooltips: any [data-tip] shows on hover and keyboard focus; ones with a tabindex also toggle on tap where there is no hover.
const tip = (text, tappable = true) => `data-tip="${esc(text)}"${tappable ? ` tabindex="0"` : ""}`;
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
// a blocked button keeps its events (a disabled one gets none), so its reason can show on hover and tap
const blockedBy = (reason) => (reason ? `aria-disabled="true" ${tip(reason, false)}` : "");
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
const img = (cls, src, lazy = false, fallback = "") =>
  `<img class="${cls}" src="${src}" alt="" decoding="async" ${lazy ? 'loading="lazy"' : ""} ${fallback ? `onerror="this.onerror=null;this.src='${fallback}'"` : ""} />`;
// RomM ships a few legacy platforms (e.g. pico) as .ico only
const platIcon = (slug, lazy = false) => img("plat-icon", asset(`assets/platforms/${slug}.svg`), lazy, asset(`assets/platforms/${slug}.ico`));
const PUSH_ONLY_REASON = "Push-only mode is on, so RomM copies are never written to disk.";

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
const SYNC_MODE_NAMES = { watch: "Incremental", periodic: "Periodic (deprecated)" };
const syncErrors = () => state.last_sync?.errors ?? 0;
const plural = (n, word) => `${n} ${n === 1 ? word : word.replace(/y$/, "ie")}${n === 1 ? "" : "s"}`;

const filesWith = (status) => state.games.flatMap((g) => g.files.filter((f) => f.status === status).map((f) => ({ game: g, file: f })));
const conflicts = () => filesWith("conflict");
const differs = () => filesWith("differs");  // different content on both sides and no sync history to say which is newer
const isOpen = (f) => f.status === "conflict" || f.status === "differs";
const blocked = () => filesWith("blocked");  // RomM-only files that can't be downloaded without overwriting or guessing a folder
const needCount = () => conflicts().length + differs().length + blocked().length + state.syncthing_conflicts.length + state.ambiguous.length + state.duplicates.length + state.snapshot_conflicts.length + state.save_choices.length;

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

// Strips save/state extensions so "X.state.auto.png" and "X.srm" group under the same game "X".
const stem = (name) => name.replace(/(\.(srm|sav|sa\d|state\d*|auto|png|rtc|eep|fla|sra|mpk|dsv|bak))+$/i, "");

// One entry per game: open conflicts, blocked downloads and Syncthing conflict copies, newest problem first.
function needsGroups() {
  const groups = new Map();
  const group = (key, init) => groups.get(key) || groups.set(key, { ...init, conflicts: [], differs: [], blocked: [], syncthing: [], library: [], snapshots: [], saves: [], ambiguous: null }).get(key);
  // Not synced until RomM has one game for the name; it stands in for the game, which has no RomM match of its own
  const ambiguousKey = (folder, name) => `amb:${folder}/${name}`;
  for (const a of state.ambiguous) {
    group(ambiguousKey(a.local_platform, a.name), { game: { name: a.name, platform_slug: a.platform_slug, platform_name: a.platform_name, cover: a.cover } }).ambiguous = a;
  }
  for (const { game, file } of conflicts()) group(game.rom_id, { game }).conflicts.push(file);
  for (const { game, file } of differs()) group(game.rom_id, { game }).differs.push(file);
  for (const { game, file } of blocked()) group(game.rom_id, { game }).blocked.push(file);
  const byRom = new Map(state.games.map((g) => [g.rom_id, g]));
  for (const s of state.snapshot_conflicts) group(s.rom_id, { game: byRom.get(s.rom_id) }).snapshots.push(s);
  for (const c of state.save_choices) group(c.rom_id, { game: byRom.get(c.rom_id) }).saves.push(c);
  const byFile = new Map();
  for (const g of state.games) for (const f of g.files) if (f.local) byFile.set(f.file_name, g);
  const byStem = new Map(state.games.flatMap((g) => g.files.map((f) => [stem(f.file_name), g])));
  for (const c of state.syncthing_conflicts) {
    const game = byFile.get(c.file_name) || byStem.get(stem(c.file_name));
    const folder = c.path.split("/").slice(-2, -1)[0];
    const held = !game && groups.get(ambiguousKey(folder, stem(c.file_name)));
    (held || group(game ? game.rom_id : `st:${folder}/${stem(c.file_name)}`, { game, name: stem(c.file_name), folder })).syncthing.push(c);
  }
  for (const d of state.duplicates) {
    const game = byRom.get(d.rom_id);
    group(game ? game.rom_id : `dup:${d.platform}/${stem(d.file_name)}`, { game, name: stem(d.file_name), folder: d.platform }).library.push(d);
  }
  const total = (g) => g.conflicts.length + g.differs.length + g.blocked.length + g.syncthing.length + g.library.length + g.snapshots.length + g.saves.length + (g.ambiguous ? 1 : 0);
  return [...groups.entries()].map(([key, g]) => ({ key: String(key), total: total(g), ...g }))
    .sort((a, b) => !!b.ambiguous - !!a.ambiguous || b.conflicts.length - a.conflicts.length || b.total - a.total || groupName(a).localeCompare(groupName(b)));
}
const groupName = (g) => (g.game ? g.game.name : g.name);

function groupCard(g) {
  const chips = (g.ambiguous ? `<span class="why">Not synced: ${g.ambiguous.roms.length} RomM matches</span>` : "") +
    [[g.conflicts.length, plural(g.conflicts.length, "conflict")], [g.differs.length, plural(g.differs.length, "difference")], [g.blocked.length, `${g.blocked.length} not downloaded`], [g.syncthing.length, plural(g.syncthing.length, "Syncthing copy")], [g.library.length, plural(g.library.length, "library conflict")], [g.snapshots.length, plural(g.snapshots.length, "snapshot conflict")], [g.saves.length, "several save files"]]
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
  const orphans = state.orphans;
  const groups = needsGroups();
  const head = `<div class="section-head"><h2>Needs You</h2>${groups.length ? `<span class="count">${plural(needCount(), "issue")} in ${plural(groups.length, "game")}</span>` : ""}</div>`;
  const orphanList = orphans.length ? `<div class="sub-head with-action"><span>No longer in RomM (history only)</span><button class="pill" data-clear-orphans>Clear</button></div><ul class="info-list">
      ${orphans.map((o) => `<li><strong>${esc(o.file_name)}</strong> (ROM ${o.rom_id}), last synced ${ago(o.last_ts)}. The game was removed or re-added in RomM.</li>`).join("")}</ul>` : "";
  const structureNotes = state.library_structure.filter((n) => !warningDismissed(n.id));
  const structureList = () => `<ul class="info-list">
      ${structureNotes.map((n) => {
        const fix = n.fix && !state.push_only ? `<button class="note-fix" ${tip(LAYOUT_FIX_TIP, false)} data-fix-kind="${n.kind}" data-fix-platform="${esc(n.platform)}">Fix</button>` : "";
        const actions = [
          n.folders && !state.push_only ? `<button class="pill" data-consolidate="${esc(n.slug)}">Consolidate</button>` : "",
          n.id ? `<button class="pill" data-dismiss-warning="${esc(n.id)}">Dismiss</button>` : "",
        ].join("");
        const text = `${n.platform ? `<strong>/${esc(n.platform)}</strong> ${n.kind}s: ` : ""}${esc(n.note)}`;
        return fix ? `<li class="fixable"><span>${text}</span>${fix}</li>` : `<li>${text}${actions && `<div class="note-actions">${actions}</div>`}</li>`;
      }).join("")}</ul>`;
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

// A RomM client (Grout, the web player) uploads copies of synced saves under timestamped names. The sync keeps the
// sync-folder file and leaves the copy alone, so a RomM-only file with the bytes of one of the game's local files is on both sides.
const echoOf = (g, f) => (!f.local && f.romm?.hash ? g.files.find((o) => o.local?.hash === f.romm.hash) : undefined);
const onDisk = (g, f) => !!(f.local || echoOf(g, f));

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
      <div class="rom-meta"><span>RomM ID <b>${game.rom_id}</b></span>${game.sha1 ? `<span ${tip(game.sha1)}>SHA-1 <span class="mono">${esc(game.sha1.slice(0, 10))}</span></span>` : ""}</div></div>
    <button class="pill close">Close</button></div>`;
}

// Tabler Icons outline glyphs (MIT), inlined so they work offline and take currentColor
const glyph = (...paths) => `<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths.map((d) => `<path d="${d}" />`).join("")}</svg>`;
const HAZARD = glyph("M12 9v4", "M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.871l-8.106 -13.534a1.914 1.914 0 0 0 -3.274 0z", "M12 16h.01");
const CLOCK =glyph("M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0", "M12 7v5l3 3");
const STACK = glyph("M12 4l-8 4l8 4l8 -4l-8 -4", "M4 12l8 4l8 -4", "M4 16l8 4l8 -4");
const STATUS_PILLS = { synced: ["ok", "In Sync"], conflict: ["crit", "Conflicts"], differs: ["crit", "Conflicts"], blocked: ["held", "Not downloaded"] };

function fileHead(file) {
  return `<div class="issue-head"><span class="kind">${file.kind}${file.core ? ` · ${esc(file.core)}` : ""}</span><span class="fname">${esc(file.file_name)}</span></div>`;
}

const SWAP = glyph("M7 10h14l-4 -4", "M17 14h-14l4 4");
const STATUS_ICONS = { crit: glyph("M12 5v8", "M12 18.5v.01"), ok: glyph("M5 12.5l4.5 4.5L19 7.5"), held: glyph("M9 6v12", "M15 6v12") };

function statusRow(game, file, status = file.status) {
  const [tone, label] = status === "synced" && !file.last_synced ? ["held", "Not synced"] : STATUS_PILLS[status];
  const query = new URLSearchParams({ file_name: file.file_name, emulator: file.emulator, v: file.local?.modified_at ?? "" });
  const shot = file.screenshot ? img("shot", `/api/games/${game.rom_id}/screenshot?${query}`, true, "/assets/photo-off.svg") : "";
  const when = file.last_synced ? `<span>${shortStamp(file.last_synced)}</span><span class="dim">${ago(file.last_synced)}</span>` : `<span>Never synced</span>`;
  return `<div class="status-row">${shot}
      <div class="status-when">${file.romm?.snapshot_id ? `<span class="in-snapshot" ${tip("RomM Snapshot")}>${STACK}</span>` : CLOCK}<div>${when}</div></div>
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

const modifiedWhen = (copy) => `${stamp(copy.modified_at)} <span class="dim">(${ago(copy.modified_at)})</span>`;

function copyLine(copy, badge, when = modifiedWhen(copy)) {
  return `<span class="copy-when">${when}${badge ? ` <span class="newer">${badge}</span>` : ""}</span>
    <span class="dim">${esc(copy.device)} · ${kb(copy.size_bytes)}${copy.hash ? ` · <span class="mono">${esc(copy.hash.slice(0, 10))}</span>` : ""}</span>`;
}


function issueSide(key, label, body, button) {
  return `<div class="side compact ${key}"><h4>${label}</h4><div class="copy">${body}</div>${button || ""}</div>`;
}

function keepButton(key, label, attrs, reason) {
  return `<button class="keep" data-keep="${key}" ${attrs} ${blockedBy(reason)}>${label}</button>`;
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
  const disabled = blockedBy(state.push_only && PUSH_ONLY_REASON);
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
          <button class="pill" data-keep="local" data-st="${esc(c.path)}" ${blockedBy(reason)}>Discard</button>
          <button class="pill use" data-keep="romm" data-st="${esc(c.path)}" ${blockedBy(reason)}>Use this copy</button>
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
function libraryIssue(d, why = d.cross ? "Not syncing until you keep one." : "") {
  const reason = state.push_only ? PUSH_ONLY_REASON : "";
  const newest = d.copies.reduce((a, c) => (new Date(c.modified_at) > new Date(a.modified_at) ? c : a));
  const rows = [...d.copies].sort((x, y) => new Date(y.modified_at) - new Date(x.modified_at)).map((c) => `
      <div class="st-copy">
        <div class="copy">${copyLine({ modified_at: c.modified_at, size_bytes: c.size_bytes, device: d.cross ? `/${c.folder}` : c.folder === d.platform ? "Platform folder" : `Core folder ${c.folder}` }, c === newest && "Newer")}</div>
        <div class="st-actions"><button class="pill use" data-keep-dup="${esc(c.path)}" ${blockedBy(reason)}>Keep this copy</button></div>
      </div>`).join("");
  return `<div class="issue">
      <div class="issue-head"><span class="kind">library</span><span class="fname">${esc(d.file_name)}</span></div>
      ${why ? `<div class="why soft">${esc(why)}</div>` : ""}
      <div class="side compact st">${rows}</div>
    </div>`;
}

const keepDuplicate = (path, after) => confirmAction("You are choosing <strong>Keep this copy</strong>. The other copies of this file will be deleted, including any that are on your RomM server. A backup is kept.",
  () => post("/api/library-duplicates/resolve", { keep: path }, `Kept ${path.split("/").slice(-2).join("/")}.`, after));

const snapshotCounts = (c) => `${plural(c.saves, "save")}, ${plural(c.states, "state")}`;

// RomM's Syncthing history for the game has a snapshot this sync folder didn't make: keep one side's files.
function snapshotIssue(s) {
  const attrs = `data-rom="${s.rom_id}"`;
  const romm = s.romm
    ? `<span class="copy-when">${stamp(s.romm.created_at)} <span class="dim">(${ago(s.romm.created_at)})</span></span><span class="dim">${snapshotCounts(s.romm)}</span>`
    : `<span class="dim">Can't read it from RomM right now</span>`;
  return `<div class="issue"><div class="issue-head"><span class="kind">snapshot</span><span class="fname">Syncthing channel</span></div>
      <div class="why soft">RomM's Syncthing history for this game has a snapshot this sync folder didn't make.</div>
      <div class="compare">
        ${issueSide("local", "Sync folder", `<span class="dim">${snapshotCounts(s.sync_folder)}</span>`,
          `<button class="keep" data-keep-snap="local" ${attrs}>Keep sync folder</button>`)}
        ${issueSide("romm", "RomM", romm,
          `<button class="keep" data-keep-snap="romm" ${attrs} ${blockedBy(state.push_only && PUSH_ONLY_REASON)}>Keep RomM's</button>`)}
      </div></div>`;
}

// A game syncing as snapshots with more than one save file, often emulators that save in different formats: keep one, or keep them all.
function saveChoiceIssue(c) {
  const reason = state.push_only ? PUSH_ONLY_REASON : "";
  const why = c.snapshot_save
    ? `RomM's snapshot holds <strong>${esc(c.snapshot_save)}</strong>; the other saves sync as separate files, so emulators reading different files don't share progress.`
    : "Not synced: there is no record of which save RomM's snapshot holds. Keep one to sync again.";
  const rows = [...c.saves].sort((x, y) => (y.last_synced ?? "").localeCompare(x.last_synced ?? "")).map((s) => `
      <div class="st-copy">
        <div class="copy">${copyLine({ ...s, device: s.device ? `${s.file_name} · ${s.device}` : s.file_name }, false,
          (s.last_synced ? `Synced ${shortStamp(s.last_synced)} <span class="dim">(${ago(s.last_synced)})</span>` : "Never synced")
            + (s.file_name === c.snapshot_save ? ` <span class="in-snapshot" aria-label="In snapshot" ${tip("In snapshot")}>${STACK}</span>` : ""))}</div>
        <div class="st-actions"><button class="pill use" data-keep-save="${esc(s.path)}" data-rom="${c.rom_id}" ${blockedBy(reason)}>Keep this save</button></div>
      </div>`).join("");
  const keepAll = c.snapshot_save ? `<button class="pill" data-keep-save="" data-rom="${c.rom_id}">Keep all</button>` : "";
  return `<div class="issue">
      <div class="issue-head"><span class="kind">saves</span><span class="fname">${plural(c.saves.length, "save file")}</span>${keepAll}</div>
      <div class="why soft">${why}</div>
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
    section("Snapshot conflict", g.snapshots.map(snapshotIssue)) +
    section("Several save files", g.saves.map(saveChoiceIssue)) +
    section(g.library.every((d) => d.cross) ? "Library Conflicts" : "Library Conflicts (same file in the platform folder and a core folder; only the newest copy syncs)", g.library.map(libraryIssue)) +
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
      null, () => openGroup(key));
    if (bulk) return;
    const dup = e.target.closest("[data-keep-dup]");
    if (dup && !dup.disabled) return keepDuplicate(dup.dataset.keepDup, () => openGroup(key));
    const saveButton = e.target.closest("[data-keep-save]");
    if (saveButton && !saveButton.disabled) {
      const keep = saveButton.dataset.keepSave || null;
      const rom_id = Number(saveButton.dataset.rom);
      const send = () => post("/api/save-choices/resolve", { rom_id, keep },
        keep ? `Kept ${keep.split("/").pop()}.` : `Keeping every save of ${groupName(g)}.`, () => openGroup(key));
      return confirmAction(keep
        ? `You are choosing <strong>Keep this save</strong>. The other save files will be moved to the backup folder, and their copies in RomM deleted after a backup. RomM's snapshot will hold ${esc(keep.split("/").pop())}.`
        : "You are choosing <strong>Keep all</strong>. Each save keeps syncing as it does now, and this won't be asked again unless the save files change.", send);
    }
    const snap = e.target.closest("[data-keep-snap]");
    if (snap && !snap.disabled) {
      const keep = snap.dataset.keepSnap;
      const rom_id = Number(snap.dataset.rom);
      const resolve = (delete_extra) => post("/api/snapshot-conflicts/resolve", { rom_id, keep, delete_extra },
        `Kept ${keep === "local" ? "the sync folder" : "RomM's snapshot"} for ${groupName(g)}.`, () => openGroup(key));
      if (keep === "local") {
        return confirmAction("You are choosing <strong>Keep sync folder</strong>. This will push this sync folder's files to RomM on top of its current snapshot.",
          () => resolve(false));
      }
      const message = "You are choosing <strong>Keep RomM's</strong>. This will overwrite the files in the sync folder with RomM's snapshot, and Syncthing will send them to every device. A backup will be made.";
      const extra = g.snapshots.find((s) => s.rom_id === rom_id).extra;
      if (!extra.length) return confirmAction(message, () => resolve(false));
      return confirmAction(`${message}<br><br>RomM's snapshot doesn't have ${plural(extra.length, "file")} in the sync folder:
        <ul class="info-list">${extra.map((name) => `<li>${esc(name)}</li>`).join("")}</ul>Delete them too? They go to the backup folder.`, null,
        [{ label: "Cancel", cls: "no" }, { label: "Keep them", cls: "yes", run: () => resolve(false) },
         { label: "Delete them", cls: "yes", run: () => resolve(true) }]);
    }
    const addButton = e.target.closest("[data-add-local]");
    if (addButton && !addButton.disabled) return addLocalDialog(g, addButton.dataset, () => openGroup(key));
    const deleteButton = e.target.closest("[data-delete-romm]");
    if (deleteButton && !deleteButton.disabled) {
      const { rom, kind, file, emu } = deleteButton.dataset;
      return confirmAction("You are choosing <strong>Delete from RomM</strong>. This removes only RomM's copy; the sync-folder file is untouched. A backup will be made.",
        () => post("/api/blocked/delete-romm", { rom_id: Number(rom), kind, file_name: file, emulator: emu }, `Deleted ${file} from RomM. A backup was made.`, () => openGroup(key)));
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
        () => post("/api/syncthing-conflicts/resolve", { path, keep: keep === "local" ? "original" : "conflict" }, `Kept the ${keep === "local" ? "current file" : "conflict copy"} of ${name}.`, reopen));
    } else {
      const { rom, kind, file, emu } = btn.dataset;
      confirmAction(keep === "local"
        ? "You are choosing <strong>Keep Syncthing copy</strong>. This will replace the copy on RomM. A backup will be made."
        : "You are choosing <strong>Keep RomM copy</strong>. This will overwrite the file in the sync folder, and Syncthing will send it to every device. A backup will be made.",
        () => post("/api/conflicts/resolve", { rom_id: Number(rom), kind, file_name: file, emulator: emu, keep },
          `Kept the ${keep === "local" ? "Syncthing" : "RomM"} copy of ${file}.`, reopen));
    }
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
  const events = await (await fetch(`/api/games/${romId}/history`)).json();
  const eventRow = (e) => `<li><span class="when">${stamp(e.ts)} · ${ago(e.ts)}</span>
      <span>${e.success ? ACTIONS[e.action] : `Failed to ${e.action.split("_")[0]}`}
        <span class="detail">${e.success ? `${e.device ? esc(e.device) : ""}${e.backup_path ? ` · previous copy backed up` : ""}` : esc(e.error)}</span></span></li>`;
  const card = (file) => {
    const own = events.filter((e) => e.kind === file.kind && e.file_name === file.file_name && e.emulator === file.emulator);
    const open = isOpen(file) ? `<button class="pill" data-group="${game.rom_id}">Resolve</button>` : "";
    return `<div class="issue">${fileHead(file)}${statusRow(game, file)}
      ${own.length || open ? `<div class="card-foot">${own.length ? `<details class="file-history"><summary>${plural(own.length, "sync event")}</summary>
        <ul class="history">${own.map(eventRow).join("")}</ul></details>` : ""}${open}</div>` : ""}</div>`;
  };
  const local = game.files.filter((f) => f.local && f.status !== "blocked").length;
  const romm = game.files.filter((f) => f.romm);
  // a snapshot's history holds its files, so they can't be deleted and re-uploaded
  const replace = local && romm.length && !romm.some((f) => f.romm.snapshot_id)
    ? `<button class="keep replace-romm" data-replace ${blockedBy(state.push_only && PUSH_ONLY_REASON)}>Replace RomM's copies</button>` : "";
  modal(`${gameHead(game, "")}<div class="issues">${game.files.map(card).join("")}</div>${replace}`);
  $(".scrim").onclick = (e) => {
    if (e.target.classList.contains("scrim") || e.target.classList.contains("close")) return closeModal();
    if (e.target.closest("[data-replace]:not(:disabled)")) {
      const lost = romm.filter((f) => !onDisk(game, f)).length;
      return confirmAction(`Replace RomM's copies of <strong>${esc(game.name)}</strong> with the sync folder's? ${plural(romm.length, "RomM file")} will be backed up and deleted, then ${plural(local, "file")} uploaded.${lost ? ` <strong>${plural(lost, "file")} only in RomM won't come back.</strong>` : ""}`,
        () => post(`/api/games/${romId}/replace-romm`, undefined, "", () => openHistory(romId)));
    }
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

function addLocalDialog(g, { rom, kind, file, emu }, reopen) {
  const options = g.blocked.find((f) => f.kind === kind && f.file_name === file && f.emulator === emu).add_local;
  const add = (layout) => () => post("/api/blocked/add-local", { rom_id: Number(rom), kind, file_name: file, emulator: emu, layout }, `Added ${file} to the sync folder.`, reopen);
  const choice = (layout, label) => ({ label, cls: "yes", run: add(layout), reason: options[layout] });
  confirmAction(`Add <strong>${esc(file)}</strong> from RomM to the sync folder. Syncthing will send it to every device. Nothing is overwritten.${Object.values(options).filter(Boolean).map((r) => `<br /><span class="dim">Unavailable: ${esc(r)}</span>`).join("")}`, null, [
    { label: "Cancel", cls: "no" },
    choice("content", "Content Dir Only"),
    ...(emu ? [choice("core", "Content Dir + Core")] : []),
  ]);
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
  throw new Error(Array.isArray(detail) ? detail.map((d) => `${d.loc.at(-1)}: ${d.msg}`).join("; ") : detail || `${response.status} ${response.statusText}`);
}

// `message` is for routes that reply with no wording of their own.
async function post(url, body, message, after = closeModal) {
  let reply;
  try { reply = await call(url, body); } catch (error) { return toast(error.message); }
  await load();
  after();  // the group modal re-opens on what is left, or closes when the game is clear
  toast(reply.message ?? message);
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
  const poll = ["rebuild-library", "pull"].includes(action) && setInterval(async () => {
    const { done, total } = await (await fetch("/api/actions/rebuild-library/progress")).json();
    if (total) button.style.setProperty("--progress", `${Math.round((100 * done) / total)}%`);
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
const sheetLayout = matchMedia("(max-width: 640px)");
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
  if (e.target.closest("[data-clear-orphans]")) return post("/api/orphans/dismiss", {}, null, () => {});
  const notice = e.target.closest("[data-dismiss-notice]");
  if (notice) return post(`/api/feature-notices/${notice.dataset.dismissNotice}/dismiss`, {}, "Notice dismissed", () => {});
  const warning = e.target.closest("[data-dismiss-warning]");
  if (warning) return post(`/api/warnings/${encodeURIComponent(warning.dataset.dismissWarning)}/dismiss`, {}, "Warning dismissed", () => {});
  const fixButton = e.target.closest("[data-fix-kind]");
  if (fixButton) return openLayoutFix(state.library_structure.find((n) => n.kind === fixButton.dataset.fixKind && n.platform === fixButton.dataset.fixPlatform));
  const consolidateButton = e.target.closest("[data-consolidate]");
  if (consolidateButton) return openConsolidate(state.library_structure.find((n) => n.slug === consolidateButton.dataset.consolidate));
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

// --- Syncthing auto-setup (prototype): a stepped wizard that plans the central Syncthing's export shares per device ---
// A rail lists the steps (a progress bar on phones); the current step fills the main pane and a footer moves between them.
// An empty library starts at a Library step that creates its platform folders first.
const ACTION_NAMES = { create: "New share", share: "Add device", ok: "Already set" };
const RECOMMENDED_LAYOUT = { save: "platform", state: "core" };
const freshSetup = () => ({ fillOpen: new Set(), step: 0, onboarding: false, url: "", api_key: "", roots: { save: "", state: "" }, info: null, picks: {}, plan: null, remove: new Set(),
  layout: { ...RECOMMENDED_LAYOUT }, platDev: null, coreMenu: null, filter: "all", q: "", error: "", problems: [], notes: [], busy: false });
let setup = freshSetup();
const onboard = { lists: null, source: "romm", picked: new Set(), pickedBy: {}, anchor: null, filled: false, fillShown: false };
const onboardList = () => onboard.lists[onboard.source];
// RomM's saves and states for the picked platforms: what the Layout step fills the new folders with
const fillFiles = () => (onboard.source === "romm" ? onboard.lists.romm.filter((p) => onboard.picked.has(p.folder)).flatMap((p) => p.files.map((f) => ({ ...f, folder: p.folder, platform: p.name }))) : []);
const rommHasFiles = () => onboard.lists.romm.some((p) => p.files.length);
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

const setupCall = (path, body) => call(`/api/syncthing-setup/${path}`, body);

const planBody = () => ({
  url: setup.url, api_key: setup.api_key, save_root: setup.roots.save, state_root: setup.roots.state, layout: setup.layout,
  assignments: chosen().map(([device, p]) => ({ device, profile: p.profile, platforms: sliced(p.profile) ? [...p.platforms] : null, cores: p.cores, sources: p.sources, url: devUrl(device), api_key: p.api_key, versioning: p.versioning, folders: p.profile === "retroarch_tree" ? p.folders : {} })),
  remove: [...setup.remove],
});

function stepLibrary() {
  if (!onboard.lists) return `<p class="dim">Loading platforms…</p>`;
  const list = onboardList();
  const rec = rommHasFiles();
  const tabs = `<div class="seg">${[["romm", `From RomM (${onboard.lists.romm.length})`], ["esde", "ES-DE folders"]]
    .map(([k, label]) => `<button class="${k === onboard.source ? "on" : ""} ${k === "romm" && rec ? "rec" : ""}" data-source="${k}" ${k === "romm" && !onboard.lists.romm.length ? "disabled" : ""}>${label}${k === "romm" && rec ? `<span class="rec-tag">Your saves</span>` : ""}</button>`).join("")}</div>`;
  const chips = list.map((p, i) => `<button class="tog ${onboard.picked.has(p.folder) ? "on" : ""}" style="--i:${Math.min(i, 40)}" data-i="${i}" ${tip(`${p.folder}/`, false)}>${esc(p.name)}${p.files?.length ? `<span class="tog-n">${p.files.length}</span>` : ""}</button>`).join("");
  return `${tabs}<div class="plat-head"><span class="dim">${onboard.picked.size} of ${list.length} selected</span>
      <span class="plat-bulk"><button class="link" data-lib-all="1">Select all</button><button class="link" data-lib-all="0">None</button></span></div>
    <div class="chips">${chips}</div>`;
}

const ROOT_STATUS = { found: ` · <span class="ok">✓ found by Syncthing</span>`, unverified: ` · <span class="warn">not confirmed</span>`, missing: ` · <span class="warn">not found</span>` };
function stepConnect() {
  const r = setup.info?.local_roots;
  return `<div class="setup-grid">
      <label>Syncthing URL<input id="st-url" value="${esc(setup.url)}" placeholder="${setup.info?.env_credentials !== false ? "from SYNCTHING_URL" : "http://syncthing:8384"}" /></label>
      <label>API key<input id="st-key" type="password" value="${esc(setup.api_key)}" placeholder="from SYNCTHING_API_KEY" /></label></div>
    ${setup.info ? `<details class="st-adv" ${setup.rootsOpen ? "open" : ""}><summary>Syncthing Folder Paths</summary><div class="setup-grid">
      ${["save", "state"].filter((k) => r[k]).map((k) => `<label>${k === "save" ? "Saves" : "States"} root as Syncthing sees it<input id="st-${k}-root" value="${esc(setup.roots[k])}" placeholder="e.g. /data/saves" />
        <span class="dim">This app sees ${esc(r[k])}${ROOT_STATUS[setup.info.root_status[k]] ?? ""}</span></label>`).join("")}</div></details>` : ""}`;
}

const DEVICE_CREDS_TIP = "(Optional) Provide your device's Syncthing access credentials to automatically accept and configure the share initiated from your central server.";
const RA_FOLDER_TIP = "From RetroArch's Settings → Directory. Leave blank to accept on the device.";
const DEVICE_VERSIONING_TIP = "Turns on 14-day staggered [file versioning](https://docs.syncthing.net/users/versioning.html) in Syncthing if file versioning is disabled on the share. This has no effect without Syncthing credentials.";
const API_KEY_TIP = 'In Syncthing, click "Actions" in the top right, then Settings. Copy the string in the "API Key" box and paste it here.';
const HELP_ICON = glyph("M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0", "M12 17v.01", "M12 13.5a1.5 1.5 0 0 1 1 -1.5a2.6 2.6 0 1 0 -3 -4");
const CHECK_ICON = glyph("M5 12l5 5l10 -10");
const SAVE_ICON = glyph("M6 4h10l4 4v10a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2", "M12 14m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", "M14 4v4h-6v-4");
const guiPort = (profile) => profile.startsWith("muos") ? 7070 : 8384;  // muOS runs Syncthing's GUI on 7070
// Typed URL, else the device's LAN address (as the server sees it connect) on its firmware's GUI port.
const devUrl = (id) => {
  const p = setup.picks[id], host = setup.info.devices.find((d) => d.id === id).lan_host;
  return p.url || (host ? `http://${host}:${guiPort(p.profile)}` : "");
};
const SERVER_ONLY = "server-only";  // matches syncthing_setup.SERVER_ONLY; extra rows are "server-only:2", ...
const isServerOnly = (id) => id.split(":")[0] === SERVER_ONLY;
const SERVER_ONLY_NOTE = "No devices are paired with this Syncthing instance.";
const SERVER_SHARES_TIP = "Set up one share for saves and one for states by default. If you know you’ll be adding more devices, use the button below to make additional firmware-specific shares ahead of time.";
function stepDevices() {
  const single = (setup.info.single_folder ? `<ul class="info-list"><li>${esc(setup.info.single_folder)}</li></ul>` : "")
    + (setup.picks[SERVER_ONLY] ? `<p class="dim">${SERVER_ONLY_NOTE} ${helpIcon(SERVER_SHARES_TIP)}</p>` : "");
  const opts = (sel) => `<option value="">Firmware…</option>` + Object.entries(setup.info.profiles).map(([k, v]) => `<option value="${k}" ${k === sel ? "selected" : ""}>${esc(v.short)}</option>`).join("");
  return single + `<div class="dev-rows ${setup.picks[SERVER_ONLY] ? "server-sets" : ""}">${setup.info.devices.map((d) => {
    const p = setup.picks[d.id];
    const remove = isServerOnly(d.id) && d.id !== SERVER_ONLY ? `<button class="dev-remove" data-rm-server="${d.id}" aria-label="Remove ${esc(d.name)}" ${tip("Remove this set", false)}>×</button>` : "<span></span>";
    return `<div class="dev-item"><div class="dev-row ${p.on ? "on" : ""}"><label class="dev-name"><input type="checkbox" data-dev="${d.id}" ${p.on ? "checked" : ""} />
        <span><b>${esc(d.name)}</b><span class="dim"> · ${d.shares.length ? plural(d.shares.length, "share") : "no shares"}</span></span></label>
      <select data-fw="${d.id}" ${p.on ? "" : "disabled"}>${opts(p.profile)}</select>
      ${p.on && !isServerOnly(d.id) ? `<div class="setup-grid dev-creds">
        <label><span>${esc(d.name)} Syncthing URL ${helpIcon(DEVICE_CREDS_TIP)}</span><input data-cred="url" data-for="${d.id}" value="${esc(devUrl(d.id))}" placeholder="http://${esc(d.name.toLowerCase().replace(/\W+/g, "-"))}:${guiPort(p.profile)}" /></label>
        <label><span>${esc(d.name)} Syncthing API Key ${helpIcon(API_KEY_TIP)}</span>
          <span class="key-row"><input data-cred="api_key" data-for="${d.id}" type="password" value="${esc(p.api_key)}" placeholder="${d.saved_key ? "Saved" : ""}" />
          <button type="button" class="pill icon ${p.saved ? "saved" : ""}" data-save-key="${d.id}" aria-label="Save URL and key" ${tip("Remember this device's URL and key", false)} ${p.api_key ? "" : "disabled"}>${p.saved ? CHECK_ICON : SAVE_ICON}</button></span></label>
        ${p.profile === "retroarch_tree" ? `<div class="setup-grid dev-folders">${["save", "state"].map((k) => `<label><span>${k === "save" ? "Saves" : "States"} folder on ${esc(d.name)} ${helpIcon(RA_FOLDER_TIP)}</span><input data-folder="${k}" data-for="${d.id}" value="${esc(p.folders[k] ?? "")}" placeholder="e.g. /storage/emulated/0/RetroArch/${k}s" /></label>`).join("")}</div>` : ""}
        <div class="dev-opts"><label class="dev-name"><input type="checkbox" data-dev-versioning="${d.id}" ${p.versioning ? "checked" : ""} />
          File Versioning (Recommended)</label>${helpIcon(DEVICE_VERSIONING_TIP)}
          <button class="pill" data-dev-check="${d.id}">Test connection</button>
          ${p.check ? `<span class="${p.check.ok ? "ok" : "bad"}">${esc(p.check.message)}</span>` : ""}</div></div>` : ""}</div>${setup.picks[SERVER_ONLY] ? remove : ""}</div>`;
  }).join("")}</div>` + (setup.picks[SERVER_ONLY] ? `<button class="dev-add" data-add-server>+ Additional Shares</button>` : "");
}

function stepLayout() {
  const files = fillFiles(), changed = setup.layoutChanged;
  setup.layoutChanged = null;
  const justFilled = onboard.filled && !onboard.fillShown;
  onboard.fillShown = onboard.filled;
  const rowState = setup.busy ? "busy" : onboard.filled ? `done ${justFilled ? "just" : ""}` : "";
  if (!files.length) {
    const folders = [...onboard.picked].map((f, i) => `<li class="fill-row ${rowState}" style="--i:${Math.min(i, 40)}"><span class="fill-tick"></span><code>${esc(f)}/</code></li>`).join("");
    return layoutCard(!onboard.filled) + `<div class="fill-card"><div class="fill-head"><b>New platform folders</b><span class="dim">${plural(onboard.picked.size, "folder")} in saves and states</span></div>
      <ul class="fill-list">${folders}</ul></div>`;
  }
  const count = (kind) => files.filter((f) => f.kind === kind).length;
  const counts = (list) => ["save", "state"].map((k) => [k, list.filter((f) => f.kind === k).length]).filter(([, n]) => n).map(([k, n]) => plural(n, k)).join(" · ");
  const group = (list, key) => [...Map.groupBy(list, key)];
  let i = 0;  // one running index across games, so the fill cascades down the whole list
  const fileRow = (f) => {
    const core = setup.layout[f.kind] === "core" && f.core;
    return `<div class="fill-row fill-file ${rowState} ${changed === f.kind ? "moved" : ""}" style="--i:${Math.min(i++, 40)}"><span class="kind">${f.kind}</span>
      <span class="fname"><span>${esc(f.name)}</span><small><span class="seg-dir">${LAYOUT_PATH[f.kind][0]}/${esc(f.folder)}/</span>${core ? `<span class="seg-core">${esc(f.core)}/</span>` : ""}</small></span>
      <span class="fill-tick"></span></div>`;
  };
  const platforms = group(files, (f) => f.folder);
  const rows = platforms.map(([folder, platFiles], p) => {
    const open = setup.fillOpen.has(folder), games = group(platFiles, (f) => f.rom_id);
    // a closed platform still shows the fill: its own tick spins, then lands with the rest
    const head = `<summary data-fill-plat="${esc(folder)}"><span class="chev">▶</span>${platIcon(folder, true)}<span class="plat-txt"><b>${esc(platFiles[0].platform)}</b>
      <span class="n">${plural(games.length, "game")} · ${counts(platFiles)}</span></span><span class="fill-row ${rowState}" style="--i:${p}"><span class="fill-tick"></span></span></summary>`;
    return `<details class="tree fill-plat-tree" ${open ? "open" : ""}>${head}<div class="tree-body">${open ? games.map(([, gameFiles]) => `<div class="fill-game"><div class="game-line">${img("mini-cover", cover(gameFiles[0].cover), true)}
        <span class="gname">${esc(gameFiles[0].game)}</span><span class="n">${counts(gameFiles)}</span></div>
      <div class="fill-files">${gameFiles.map(fileRow).join("")}</div></div>`).join("") : ""}</div></details>`;
  }).join("");
  const allOpen = platforms.every(([folder]) => setup.fillOpen.has(folder));
  const fold = `<button class="link" data-fill-fold="${allOpen ? 0 : 1}">${allOpen ? "Collapse all" : "Expand all"}</button>`;
  const banner = onboard.filled ? `<div class="fill-done ${justFilled ? "just" : ""}"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M7 12.5l3.2 3.2L17 9" /></svg>
      <span><b>Library ready.</b> ${plural(files.length, "file")} from RomM are in place. Next, share them with your devices.</span></div>` : "";
  return layoutCard(!onboard.filled) + banner + `<div class="fill-card"><div class="fill-head"><b>From RomM</b>
      <span class="dim">${plural(new Set(files.map((f) => f.rom_id)).size, "game")} · ${plural(count("save"), "save")} · ${plural(count("state"), "state")}</span>${fold}</div><div class="fill-list">${rows}</div></div>`;
}

const LAYOUT_NAMES = { platform: "By platform", core: "By platform + core", mixed: "Mixed (see Library Structure)" };
const LAYOUT_PATH = { save: ["saves", "srm"], state: ["states", "state"] };
// A root that already holds files shows how it is kept; an empty one (or a new library) is picked here and must match RetroArch's own sorting.
function layoutCard(picking = !setup.onboarding) {
  const kinds = ["save", "state"].filter((k) => (setup.info?.local_roots ?? onboard.lists.roots)[k]);
  const open = picking ? kinds.filter((k) => setup.onboarding || !setup.info.layout[k]) : [];
  const KIND = { save: "Saves", state: "States" };
  if (!open.length) {
    const layoutOf = (k) => (setup.onboarding ? setup.layout[k] : setup.info.layout[k]);
    return `<div class="lay-card lay-known"><b>Library layout</b><span class="lbl-tag">${setup.onboarding ? "Chosen" : "Detected"}</span>
      <span class="dim">${kinds.map((k) => `${KIND[k]} ${LAYOUT_NAMES[layoutOf(k)].toLowerCase()}`).join(" · ")}</span></div>`;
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
    body = `<div class="core-pick"><button class="core-dd" data-core-menu="${esc(key)}" ${tip(CORE_PICK_TIP, false)} aria-expanded="${setup.coreMenu === key}">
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
    <div class="ptile-head"><b>${esc(plat)}</b>${had ? `<span class="had-dot" ${tip("Already shared to this device")}></span>` : ""}<span class="chk ${on ? "on" : ""}"></span></div>${body}</div>`;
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
  if (empty.length) return `<span class="warn">Pick at least one platform for ${esc(empty.map(deviceName).join(", "))}.</span>`;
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
      <span class="lbl" ${tip(c.overlaps.join(", "))}>Overlaps ${plural(c.overlaps.length, "new share")}</span></span></label>`).join("")}</div>`;
}

const REASONS = { "outside the RetroArch layout": "Off-Layout (Library)", "not in this plan": "Platform Not Picked", "whole root, but this firmware takes slices": "Whole Folder", "no matching core on this firmware": "No Matching Core",
  "states not sorted by core": "Flat States", "no RetroArch folder name known for this core": "Unknown Core Folder" };

// One color per mapping: devices on the same firmware profile share it.
const mapClass = (id) => `map${Object.keys(setup.info.profiles).indexOf(setup.picks[id].profile) % 4}`;

const SHARED_TWICE_TIP = (devices) => `${[...new Set(devices.map((d) => setup.info.profiles[setup.picks[d].profile].short))].join(" / ")} splits save files by core, but they are not core-specific and your layout doesn't sort saves by core. So, every save is synced to every core. Disable this by deselecting cores you don't want in \`Platforms\``;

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
      <span class="lbl">${esc(u.label)}${u.slot ? `<span class="tag info" ${tip(SHARED_TWICE_TIP(u.devices))}>Why is this shared twice?</span>` : u.note ? `<span class="tag info">${esc(u.note)}</span>` : ""}${u.create ? `<span class="tag info" ${tip("The server folder does not exist yet; applying creates it")}>Will Create</span>` : ""}</span></div><span class="arrow">→</span>
      <div class="r"><code class="${mapClass(id)}">${esc(u.targets[id] ?? "")}</code>${u.unconfirmed.includes(id) ? `<span class="tag warn" ${tip("No folder name known for this platform on this firmware")}>Unconfirmed</span>` : ""}</div></div>`;
  const mine = units.filter((u) => u.devices.includes(id));
  const group = (kind, title) => {
    const list = mine.filter((u) => u.kind === kind);
    return list.length ? `<div class="grp">${title}<code>${esc(device_bases[id]?.[kind] ?? `RetroArch ${kind}s folder`)}</code></div>${list.map(row).join("")}` : "";
  };
  const skipped = unmatched.filter((m) => m.device === id);
  const skip = skipped.length ? `<div class="grp">Skipped</div>${skipped.map((m) => `<div class="maprow"><div class="l"><code>${esc(m.path.replace(setup.plan.server_base + "/", ""))}/</code>
      <span class="lbl">${esc(m.label)}<span class="tag warn">${esc(REASONS[m.reason] ?? m.reason[0].toUpperCase() + m.reason.slice(1))}</span></span></div></div>`).join("")}` : "";
  const removed = setup.plan.conflicts.filter((c) => c.device === id && setup.remove.has(conflictKey(c)));
  const rm = removed.length ? `<div class="grp">Removed</div>${removed.map((c) => `<div class="maprow"><div class="l"><code><span class="dot gone"></span>${esc(c.path.replace(setup.plan.server_base + "/", ""))}/</code>
      <span class="lbl">${esc(c.label)}</span></div></div>`).join("")}` : "";
  const kept = setup.plan.conflicts.filter((c) => c.device === id && !setup.remove.has(conflictKey(c)));
  const keep = kept.length ? `<div class="grp">Kept</div>${kept.map((c) => `<div class="maprow"><div class="l"><code><span class="dot kept"></span>${esc(c.path.replace(setup.plan.server_base + "/", ""))}/</code>
      <span class="lbl">${esc(c.label)}<span class="tag warn" ${tip(c.overlaps.join(", "))}>Overlaps ${plural(c.overlaps.length, "new share")}</span></span></div></div>`).join("")}` : "";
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
    sub: () => (onboard.lists && rommHasFiles() ? "RomM already holds saves and states for some of these (counts on each). " : "") + "Each gets a folder in both the saves and states folders. Shift-click selects a range.", body: stepLibrary },
  layout: { name: "Layout", hint: () => (onboard.filled ? (fillFiles().length ? `${plural(fillFiles().length, "file")} filled` : "Folders created") : "Saves and states"),
    title: () => (onboard.filled ? "Your library is ready" : fillFiles().length ? "Choose a layout, then fill from RomM" : "Choose a layout"),
    sub: () => (onboard.filled ? "Folders are on disk. The layout below carries into the Syncthing setup."
      : fillFiles().length ? "Every file below lands where the layout puts it. Switch a layout to see the paths move." : "Platform folders are kept this way as they fill."), body: stepLayout },
  connect: { name: "Connect", hint: () => (setup.info ? setup.url || "Syncthing from env" : "Central Syncthing"), title: () => "Connect to your central Syncthing",
    sub: () => "Blank fields use SYNCTHING_URL and SYNCTHING_API_KEY.", body: stepConnect },
  devices: { name: "Devices", hint: () => chosen().map(([id]) => deviceName(id)).join(", ") || "Pick devices", title: () => "Pick devices and their firmware",
    sub: () => "Shares will be created in the correct shape for each supported firmware. Keep your devices awake and connected to Wi-Fi till this process is complete.", body: stepDevices },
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
const stepKeys = () => [...(setup.onboarding ? ["library", "layout"] : []), "connect", "devices", "platforms", "conflicts", "review"];
const stepKey = () => stepKeys()[setup.step];

function canNext(key) {
  if (key === "library") return onboard.picked.size > 0;
  if (key === "devices") return chosen().length > 0 && Object.values(setup.picks).every((p) => !p.on || p.profile);
  if (key === "platforms") return chosen().every(([, p]) => !sliced(p.profile) || p.platforms.size);
  return !setup.busy;
}

function renderSetup() {
  const keys = stepKeys(), key = stepKey(), cur = STEPS[key];
  const scroll = $(".wz-main")?.scrollTop ?? 0;
  const entering = setup.shown !== key;
  setup.shown = key;
  const locked = (i) => onboard.filled && i < stepKeys().indexOf("layout");  // filled folders are not undone by going back
  const rail = keys.map((k, i) => `<button class="wz-step ${i < setup.step ? "done" : i === setup.step ? "current" : "future"}" ${i < setup.step && !locked(i) ? `data-goto="${i}"` : "disabled"}>
      <span class="num">${i < setup.step ? "✓" : i + 1}</span><span class="wz-step-text"><b>${STEPS[k].name}</b><span>${esc(STEPS[k].hint())}</span></span></button>`).join("");
  const bars = keys.map((_, i) => `<span class="${i < setup.step ? "done" : i === setup.step ? "current" : ""}"></span>`).join("");
  const next = key === "review"
    ? `<button class="pill use" data-setup="apply">${applyLabel()}</button>`
    : `<button class="pill use ${key === "layout" && onboard.filled ? "glow" : ""}" data-setup="next" ${canNext(key) ? "" : "disabled"}>${setup.busy ? (key === "layout" ? (fillFiles().length ? "Pulling from RomM…" : "Creating…") : "Connecting…")
      : key === "layout" ? layoutLabel() : key === "connect" ? "Connect" : "Continue"}</button>`;
  modal(`<div class="setup wizard"><div class="modal-head wz-head"><h3>${setup.onboarding ? "Set Up Library" : "Automatic Central Syncthing Configuration"}</h3><button class="pill close">Close</button></div>
    <div class="wz-progress" aria-hidden="true"><div class="wz-bars">${bars}</div><span>Step ${setup.step + 1} of ${keys.length} · <b>${cur.name}</b></span></div>
    <div class="wz-body"><nav class="wz-rail" aria-label="Setup steps">${rail}</nav>
      <section class="wz-main ${entering ? `enter ${setup.dir ?? ""}` : ""}"><h4>${esc(cur.title())}</h4><p class="dim wz-sub">${cur.sub()}</p>${cur.body()}${setup.error ? `<p class="hazard">${esc(setup.error)}</p>` : ""}${setup.problems.length ? `<ul class="hazard">${setup.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}${setup.notes.length ? `<p>Syncthing is set up. Left to do:</p><ul class="info-list">${setup.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}</section></div>
    <div class="wz-foot"><span class="wz-sum">${key === "platforms" ? platformsFooter() : ""}</span>
      ${setup.step && !locked(setup.step - 1) ? `<button class="pill" data-setup="back">Back</button>` : ""}${next}</div></div>`, "wide wz-modal");
  if (!entering) $(".wz-main").scrollTop = scroll;
}

function layoutLabel() {
  if (onboard.filled) return "Set up Syncthing →";
  const n = fillFiles().length;
  return n ? `Fill ${plural(n, "file")} from RomM` : `Create ${plural(onboard.picked.size, "folder")}`;
}

function readInputs() {
  if ($("#st-url")) { setup.url = $("#st-url").value.trim(); setup.api_key = $("#st-key").value.trim(); }
  for (const k of ["save", "state"]) if ($(`#st-${k}-root`)) setup.roots[k] = $(`#st-${k}-root`).value.trim();
}

const serverRow = (id, name) => ({ id, name, shares: [], current: { platforms: [] } });
// With no paired device the first Server row starts on RetroArch 1:1; extra rows are firmware-specific shares made ahead of time.
const newPick = (d, real) => ({ on: isServerOnly(d.id), profile: d.id === SERVER_ONLY ? "retroarch_tree" : "", url: d.saved_url ?? "", api_key: "", versioning: true, folders: {}, cores: {}, sources: {},
  platforms: setup.onboarding ? real : new Set(d.current.platforms.filter((p) => real.has(p))) });
const serverSet = (id) => Number(id.split(":")[1] ?? 1);
const extraServerRow = (id) => serverRow(id, `Server (Set ${serverSet(id)})`);
function addServerRow() {
  const n = Math.max(...Object.keys(setup.picks).filter(isServerOnly).map(serverSet)) + 1, row = extraServerRow(`${SERVER_ONLY}:${n}`);
  setup.info.devices.push(row);
  setup.picks[row.id] = newPick(row, new Set(allPlatforms()));
}

async function setupNext() {
  readInputs();
  setup.error = ""; setup.problems = []; setup.notes = [];
  const key = stepKey();
  try {
    if (key === "layout" && !onboard.filled) {
      setup.busy = true; renderSetup();
      await setupCall("init-library", { platforms: [...onboard.picked], layout: onboard.source === "romm" ? setup.layout : null });
      onboard.filled = true;
      setup.busy = false; renderSetup();
      return load();  // stays on the step to show the filled library; Continue moves on
    }
    if (key === "connect") {
      setup.busy = true; renderSetup();
      setup.info = await setupCall("info", { url: setup.url, api_key: setup.api_key, save_root: setup.roots.save, state_root: setup.roots.state });
      setup.roots = { ...setup.roots, ...setup.info.root_guess };
      if (!setup.info.devices.length) setup.info.devices.push(serverRow(SERVER_ONLY, "Server"));
      const extras = Object.keys(setup.picks).filter((id) => isServerOnly(id) && id !== SERVER_ONLY);  // a fresh info forgets the sets added before going back
      if (setup.info.devices.some((d) => d.id === SERVER_ONLY)) setup.info.devices.push(...extras.map(extraServerRow));
      const status = Object.values(setup.info.root_status), key = JSON.stringify(setup.roots);
      if (status.includes("missing") || (status.includes("unverified") && setup.rootsWarned !== key)) {
        setup.rootsOpen = true;
        setup.rootsWarned = key;  // an unconfirmed path stops once; Connect again with the same paths goes on
        throw new Error(status.includes("missing") ? "Syncthing can't see this app's sync folders. Enter each path as Syncthing sees it, then connect again."
          : "Those paths aren't confirmed: Syncthing didn't find this app's marker folder there. Check them if needed, then click 'Connect' again to continue.");
      }
      for (const d of setup.info.devices) {
        const real = new Set(allPlatforms());  // existing off-layout shares (gba-mgba) are not platforms
        setup.picks[d.id] ??= newPick(d, real);
      }
    }
    setup.step += 1;
    setup.dir = "fwd";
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

function leaveSetup() {
  const root = $("#modal-root");
  root.onclick = root.onchange = root.oninput = root.onkeydown = null;
  setup = freshSetup();
  Object.assign(onboard, { lists: null, picked: new Set(), pickedBy: {}, anchor: null, filled: false, fillShown: false });  // reopening reloads the list with its default picks
  closeModal();
}

function exitSetup() {
  const leave = leaveSetup;
  if (!setup.onboarding && setup.step <= (setup.skippedConnect ? 1 : 0)) return leave();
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
    const fillPlat = t.closest("[data-fill-plat]");
    if (fillPlat) {
      e.preventDefault();
      setup.fillOpen[setup.fillOpen.has(fillPlat.dataset.fillPlat) ? "delete" : "add"](fillPlat.dataset.fillPlat);
      return renderSetup();
    }
    if (t.dataset.fillFold) { setup.fillOpen = new Set(t.dataset.fillFold === "1" ? fillFiles().map((f) => f.folder) : []); return renderSetup(); }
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
    if (t.closest("[data-setup=back]")) { readInputs(); setup.step -= 1; setup.dir = "back"; setup.error = ""; setup.problems = []; setup.notes = []; return renderSetup(); }
    const go = t.closest("[data-goto]");
    if (go) { readInputs(); setup.step = Number(go.dataset.goto); setup.dir = "back"; setup.error = ""; setup.problems = []; setup.notes = []; return renderSetup(); }
    const source = t.closest("[data-source]");
    if (source) {  // each tab keeps its own picks, so switching away and back changes nothing
      onboard.pickedBy[onboard.source] = onboard.picked;
      onboard.source = source.dataset.source;
      onboard.picked = onboard.pickedBy[onboard.source] ?? new Set();
      onboard.anchor = null;
      return renderSetup();
    }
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
    if (t.closest("[data-add-server]")) { addServerRow(); return renderSetup(); }
    const removeServer = t.closest("[data-rm-server]")?.dataset.rmServer;
    if (removeServer) {
      delete setup.picks[removeServer];
      setup.info.devices = setup.info.devices.filter((d) => d.id !== removeServer);
      if (setup.platDev === removeServer) setup.platDev = null;
      return renderSetup();
    }
    const layout = t.closest("[data-layout-kind]");
    if (layout) { setup.layout[layout.dataset.layoutKind] = layout.dataset.layoutValue; setup.layoutChanged = layout.dataset.layoutKind; return renderSetup(); }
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
      p.check = { ok: false, message: "Checking…" }; renderSetup();
      setupCall("device-check", { device: t.dataset.devCheck, name: deviceName(t.dataset.devCheck), url: devUrl(t.dataset.devCheck), api_key: p.api_key })
        .then((check) => { p.check = check; }, (error) => { p.check = { ok: false, message: error.message }; })
        .finally(renderSetup);
      return;
    }
    const saveKey = t.closest("[data-save-key]");
    if (saveKey) {
      const id = saveKey.dataset.saveKey, p = setup.picks[id];
      setupCall("device-credentials", { device: id, url: devUrl(id), api_key: p.api_key })
        .then(() => { setup.info.devices.find((d) => d.id === id).saved_key = true; p.check = { ok: true, message: "Key saved." }; p.saved = true; },
              (error) => { p.check = { ok: false, message: error.message }; })
        .finally(renderSetup);
      return;
    }
    if (t.closest("[data-setup=apply]")) {
      return confirmAction(`Send these changes to the central Syncthing? New folders are created and devices are added.${setup.remove.size ? ` ${plural(setup.remove.size, "device")} taken off a folder; no files are deleted.` : ""}`, async () => {
        try {
          const applied = await setupCall("apply", planBody());
          if (!applied.problems.length && !applied.notes.length) {  // done: close and say what changed; problems and notes keep the wizard open to show them
            leaveSetup();
            toast(applied.done.length ? "Syncthing set up" : "Nothing to change");
            return load();
          }
          setup.problems = applied.problems; setup.notes = applied.notes;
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
    if (t.dataset.cred) {
      const pick = setup.picks[t.dataset.for], saveButton = $(`[data-save-key="${t.dataset.for}"]`);
      pick[t.dataset.cred] = t.value.trim(); delete pick.check; delete pick.saved;
      saveButton.disabled = !pick.api_key;
      saveButton.classList.remove("saved");
      saveButton.innerHTML = SAVE_ICON;
    }
    if (t.dataset.folder) setup.picks[t.dataset.for].folders[t.dataset.folder] = t.value.trim();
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
    const response = await fetch("/api/syncthing-setup/platforms").catch(() => null);
    if (!response?.ok) return toast("Couldn't load the platform list. Close the wizard and try again.");
    onboard.lists = await response.json();
    onboard.source = onboard.lists.romm.length ? "romm" : "esde";
    if (onboard.source === "romm") onboard.picked = new Set(onboard.lists.romm.filter((p) => p.files.length || !rommHasFiles()).map((p) => p.folder));
    if ($(".wizard")) renderSetup();
  }
}

// --- Folders feeding one RomM platform: merge them into the picked one, previewed first ---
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
const twinOf = (source) => state.duplicates.find((d) => d.copies.some((c) => c.path.endsWith(`/${fix.note.platform}/${source}`)));
const LAYOUT_FIX_TIP = "Moves every file of this kind in the platform at once. Move files by hand if you need more control.";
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
  const held = [...[...twins].map(([duplicate, why]) => libraryIssue(duplicate, `Stays: ${why}`)),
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
    const dup = t.closest("[data-keep-dup]");
    if (dup && !dup.disabled) return keepDuplicate(dup.dataset.keepDup, previewLayoutFix);
    const doomed = t.closest("[data-fix-delete]")?.dataset.fixDelete;
    if (doomed) return confirmAction(`Delete <strong>${esc(doomed)}</strong>? It will be removed from every synced device, along with its RomM copy, if it has its own. A backup is kept.`, async () => {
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
