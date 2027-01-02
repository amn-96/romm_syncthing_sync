// How each kind of "Needs you" issue looks. Loaded before app.js, and by Node without a DOM: nothing here may touch the page.

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
// Tooltips: any [data-tip] shows on hover and keyboard focus; ones with a tabindex also toggle on tap where there is no hover.
const tip = (text, tappable = true) => `data-tip="${esc(text)}"${tappable ? ` tabindex="0"` : ""}`;
// a blocked button keeps its events (a disabled one gets none), so its reason can show on hover and tap
const blockedBy = (reason) => (reason ? `aria-disabled="true" ${tip(reason, false)}` : "");
const img = (cls, src, lazy = false, fallback = "") =>
  `<img class="${cls}" src="${src}" alt="" decoding="async" ${lazy ? 'loading="lazy"' : ""} ${fallback ? `onerror="this.onerror=null;this.src='${fallback}'"` : ""} />`;
// Tabler Icons outline glyphs (MIT), inlined so they work offline and take currentColor
const glyph = (...paths) => `<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths.map((d) => `<path d="${d}" />`).join("")}</svg>`;
const CLOCK = glyph("M3 12a9 9 0 1 0 18 0a9 9 0 0 0 -18 0", "M12 7v5l3 3");
const STACK = glyph("M12 4l-8 4l8 4l8 -4l-8 -4", "M4 12l8 4l8 -4", "M4 16l8 4l8 -4");
const STATUS_ICONS = { crit: glyph("M12 5v8", "M12 18.5v.01"), ok: glyph("M5 12.5l4.5 4.5L19 7.5"), held: glyph("M9 6v12", "M15 6v12") };
const STATUS_PILLS = { synced: ["ok", "In Sync"], conflict: ["crit", "Conflicts"], differs: ["crit", "Conflicts"], blocked: ["held", "Not downloaded"] };

function ago(iso) {
  const min = Math.round((Date.now() - new Date(iso)) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} d ago`;
}
const stamp = (iso) => new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const conflictStamp = (iso) => { const at = new Date(iso);
  return `${at.toLocaleDateString([], { dateStyle: "medium" })} at ${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`; };
const sheetLayout = globalThis.matchMedia?.("(max-width: 640px)");  // Node has no matchMedia
// phones print 24h: the card row is tight next to a wide screenshot, and "00:07" is shorter than "12:07 AM"
const shortStamp = (iso) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...(sheetLayout?.matches && { hourCycle: "h23" }),
  year: new Date(iso).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
const kb = (b) => (b == null ? "unknown" : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
const plural = (n, word) => `${n} ${n === 1 ? word : word.replace(/y$/, "ie")}${n === 1 ? "" : "s"}`;

// A RomM client (Grout, the web player) uploads copies of synced saves under timestamped names. The sync keeps the
// sync-folder file and leaves the copy alone, so a RomM-only file with the bytes of one of the game's local files is on both sides.
const echoOf = (g, f) => (!f.local && f.romm?.hash ? g.files.find((o) => o.local?.hash === f.romm.hash) : undefined);
const onDisk = (g, f) => !!(f.local || echoOf(g, f));

function fileHead(file) {
  return `<div class="issue-head"><span class="kind">${file.kind}${file.core ? ` · ${esc(file.core)}` : ""}</span><span class="fname">${esc(file.file_name)}</span></div>`;
}

function statusRow(romId, file, status = file.status) {
  const [tone, label] = status === "synced" && !file.last_synced ? ["held", "Not synced"] : STATUS_PILLS[status];
  const query = new URLSearchParams({ file_name: file.file_name, emulator: file.emulator, v: file.local?.modified_at ?? "" });
  const shot = file.screenshot ? img("shot", `/api/games/${romId}/screenshot?${query}`, true, "/assets/photo-off.svg") : "";
  const when = file.last_synced ? `<span>${shortStamp(file.last_synced)}</span><span class="dim">${ago(file.last_synced)}</span>` : `<span>Never synced</span>`;
  return `<div class="status-row">${shot}
      <div class="status-when">${file.romm?.snapshot_id ? `<span class="in-snapshot" ${tip("RomM Snapshot")}>${STACK}</span>` : CLOCK}<div>${when}</div></div>
      <button type="button" class="status-chip ${tone}" data-label="${label}" aria-label="${label}">${STATUS_ICONS[tone]}<span class="chip-label">${label}</span></button>
    </div>`;
}

const modifiedWhen = (copy) => `${stamp(copy.modified_at)} <span class="dim">(${ago(copy.modified_at)})</span>`;

function copyLine(copy, badge, when = modifiedWhen(copy)) {
  return `<span class="copy-when">${when}${badge ? ` <span class="newer">${badge}</span>` : ""}</span>
    <span class="dim">${esc(copy.device)} · ${kb(copy.size_bytes)}${copy.hash ? ` · <span class="mono">${esc(copy.hash.slice(0, 10))}</span>` : ""}</span>`;
}

function issueSide(key, label, body, button) {
  return `<div class="side compact ${key}"><h4>${label}</h4><div class="copy">${body}</div>${button || ""}</div>`;
}

const actionOf = (issue, option, target = null) => issue.actions.find((a) => a.option === option && a.target === target);
// a web-only action carries its "finish in the web UI" note as unavailable, which is no refusal here
const refusal = (action) => (action.unavailable === action.web_only ? null : action.unavailable);

// The control for one of the server's actions: absent when it isn't listed, blocked with the server's reason when refused.
function actionButton(issue, option, cls, { target = null, label = ISSUE_VIEWS[issue.kind].options[option].label, hint = "" } = {}) {
  const action = actionOf(issue, option, target);
  if (!action) return "";
  return `<button class="${cls}" data-resolve="${esc(issue.id)}" data-option="${option}" ${target === null ? "" : `data-target="${esc(target)}"`} ${blockedBy(refusal(action)) || hint}>${label}</button>`;
}

const issueSection = (title, cards) => `<section class="issue-section"><div class="sub-head">${title}</div><div class="issues">${cards.join("")}</div></section>`;

// region cards
function conflictCard(issue, firstSeen) {
  const file = issue.details;
  // by content against the last sync, not by mtime: a device can report a stale mtime for a file it just wrote
  const changed = (side) => file.baseline?.[`${side}_hash`] && file[side].hash !== file.baseline[`${side}_hash`] ? "Changed since last sync" : "";
  return `<div class="issue">${fileHead(file)}${statusRow(issue.game.rom_id, file)}
      <div class="compare ${firstSeen ? "grouped" : ""}">
        ${issueSide("local", "Syncthing", copyLine(file.local, !firstSeen && changed("local")), actionButton(issue, "keep_local", "keep"))}
        ${issueSide("romm", "RomM", copyLine(file.romm, !firstSeen && changed("romm")), actionButton(issue, "keep_romm", "keep"))}
      </div></div>`;
}

const ADD_LOCAL = ["add_local_content", "add_local_core"];

function blockedCard(issue) {
  const file = issue.details;
  const adds = ADD_LOCAL.map((option) => actionOf(issue, option)).filter(Boolean);
  // one button asks which folder, so it is blocked only when no folder can take the file
  const noFolder = adds.every(refusal) ? [...new Set(adds.map(refusal))].join(" ") : "";
  const add = adds.length ? `<button class="keep" data-resolve="${esc(issue.id)}" data-option="${adds[0].option}" ${blockedBy(noFolder)}>Add to Local</button>` : "";
  const buttons = `<div class="keep-pair">${add}
    ${actionButton(issue, "delete_romm", "keep danger")}</div>`;
  return `<div class="issue held">${fileHead(file)}${statusRow(issue.game.rom_id, file)}
      <div class="why soft">Not downloaded: ${esc(file.note)}</div>
      <div class="compare">
        ${issueSide("local", "Existing file", file.local ? copyLine(file.local, false) : `<span class="dim">none</span>`)}
        ${issueSide("romm", `RomM copy · ${esc(file.emulator || "no emulator")}`, copyLine(file.romm, false), buttons)}
      </div></div>`;
}

// A "Keep ... current" button that swaps itself for an inline confirm; scope is one original file name, or "" for every file.
function bulkButton(issues, scope, label) {
  const keeps = issues.map((issue) => actionOf(issue, "keep_original")).filter(Boolean);
  if (!keeps.length) return "";
  return `<div class="bulk-slot" data-scope="${esc(scope)}" data-label="${esc(label)}"><button class="pill" data-bulk="ask" ${blockedBy(keeps.map(refusal).find(Boolean))}>${label}</button></div>`;
}

function bulkConfirm(issues) {
  const synced = issues.filter((issue) => issue.details.last_synced).length;
  return `<div class="menu-confirm">This will delete all ${issues.length} sync-conflict files${synced ? `, including ${plural(synced, "copy")} holding the content last synced with RomM` : ""}. They will be backed up.
    <div class="confirm-actions"><button class="no" data-bulk="cancel">No</button><button class="yes" data-bulk="yes">Yes</button></div></div>`;
}

// One copy's line, without its mtime: a device can report a stale one for a file it just overwrote, so it can't say which is newer.
// What can be trusted: when Syncthing made the conflict copy (from its name), size, md5, and whether it holds the last synced content.
function stCopyLine(copy, label) {
  return `<span class="copy-when">${esc(label)}${copy.identical ? ` <span class="newer">Identical to current file</span>` : copy.last_synced ? ` <span class="newer">Last synced</span>` : ""}</span>
    <span class="dim">${kb(copy.size_bytes)} · <span class="mono">${esc(copy.hash.slice(0, 10))}</span></span>`;
}

// One block per original file: its current copy, then every conflict copy Syncthing kept for it, most recently made first.
function syncthingFile(issues, game) {
  const { file_name, original } = issues[0].details;
  const rows = [...issues].sort((x, y) => y.details.conflict_at.localeCompare(x.details.conflict_at)).map((issue) => `
      <div class="st-copy">
        <div class="copy">${stCopyLine(issue.details, `${issue.details.device} · ${conflictStamp(issue.details.conflict_at)}`)}</div>
        <div class="st-actions">
          ${actionButton(issue, "keep_original", "pill")}
          ${actionButton(issue, "keep_conflict", "pill use")}
        </div>
      </div>`).join("");
  const file = game?.files.find((f) => f.file_name === file_name);
  return `<div class="issue">
      <div class="issue-head"><span class="kind">syncthing</span><span class="fname">${esc(file_name)}</span></div>
      ${file ? statusRow(game.rom_id, file, "conflict") : ""}
      <div class="st-group">
        <div class="side compact local"><h4>Current file</h4>
          <div class="st-copy first"><div class="copy">${stCopyLine(original, "Current file")}</div>${bulkButton(issues, file_name, "Keep current copy")}</div></div>
        <div class="side compact st"><h4>${plural(issues.length, "conflict copy")}</h4>${rows}</div>
      </div>
    </div>`;
}

function syncthingSection(issues, game) {
  const byFile = Map.groupBy(issues, (issue) => issue.details.file_name);
  return `<section class="issue-section">
    <div class="sub-head with-action"><span>Syncthing Conflicts</span>${byFile.size > 1 ? bulkButton(issues, "", "Keep All Current Copies") : ""}</div>
    <div class="issues">${[...byFile.values()].map((copies) => syncthingFile(copies, game)).join("")}</div></section>`;
}

const snapshotCounts = (c) => `${plural(c.saves, "save")}, ${plural(c.states, "state")}`;

// RomM's Syncthing history for the game has a snapshot this sync folder didn't make: keep one side's files.
function snapshotCard(issue) {
  const { sync_folder, romm } = issue.details;
  const rommSide = romm
    ? `<span class="copy-when">${stamp(romm.created_at)} <span class="dim">(${ago(romm.created_at)})</span></span><span class="dim">${snapshotCounts(romm)}</span>`
    : `<span class="dim">Can't read it from RomM right now</span>`;
  return `<div class="issue"><div class="issue-head"><span class="kind">snapshot</span><span class="fname">Syncthing channel</span></div>
      <div class="why soft">RomM's Syncthing history for this game has a snapshot this sync folder didn't make.</div>
      <div class="compare">
        ${issueSide("local", "Sync folder", `<span class="dim">${snapshotCounts(sync_folder)}</span>`, actionButton(issue, "keep_local", "keep"))}
        ${issueSide("romm", "RomM", rommSide, actionButton(issue, "keep_romm", "keep"))}
      </div></div>`;
}

// One block per duplicated file: every copy with its folder, newest first; keeping one backs up and removes the rest.
function duplicateCard(issue, why = issue.details.cross ? "Not syncing until you keep one." : "") {
  const d = issue.details;
  const newest = d.copies.reduce((a, c) => (new Date(c.modified_at) > new Date(a.modified_at) ? c : a));
  const rows = [...d.copies].sort((x, y) => new Date(y.modified_at) - new Date(x.modified_at)).map((c) => `
      <div class="st-copy">
        <div class="copy">${copyLine({ modified_at: c.modified_at, size_bytes: c.size_bytes, device: d.cross ? `/${c.folder}` : c.folder === d.platform ? "Platform folder" : `Core folder ${c.folder}` }, c === newest && "Newer")}</div>
        <div class="st-actions">${actionButton(issue, "keep_copy", "pill use", { target: c.path })}</div>
      </div>`).join("");
  return `<div class="issue">
      <div class="issue-head"><span class="kind">library</span><span class="fname">${esc(d.file_name)}</span></div>
      ${why ? `<div class="why soft">${esc(why)}</div>` : ""}
      <div class="side compact st">${rows}</div>
    </div>`;
}

// A game syncing as snapshots with more than one save file, often emulators that save in different formats: keep one, or keep them all.
function saveChoiceCard(issue) {
  const c = issue.details;
  const why = c.snapshot_save
    ? `RomM's snapshot holds <strong>${esc(c.snapshot_save)}</strong>; the other saves sync as separate files, so emulators reading different files don't share progress.`
    : "Not synced: there is no record of which save RomM's snapshot holds. Keep one to sync again.";
  const rows = [...c.saves].sort((x, y) => (y.last_synced ?? "").localeCompare(x.last_synced ?? "")).map((s) => `
      <div class="st-copy">
        <div class="copy">${copyLine({ ...s, device: s.device ? `${s.file_name} · ${s.device}` : s.file_name }, false,
          (s.last_synced ? `Synced ${shortStamp(s.last_synced)} <span class="dim">(${ago(s.last_synced)})</span>` : "Never synced")
            + (s.file_name === c.snapshot_save ? ` <span class="in-snapshot" aria-label="In snapshot" ${tip("In snapshot")}>${STACK}</span>` : ""))}</div>
        <div class="st-actions">${actionButton(issue, "keep_save", "pill use", { target: s.path })}</div>
      </div>`).join("");
  return `<div class="issue">
      <div class="issue-head"><span class="kind">saves</span><span class="fname">${plural(c.saves.length, "save file")}</span>${actionButton(issue, "keep_all", "pill")}</div>
      <div class="why soft">${why}</div>
      <div class="side compact st">${rows}</div>
    </div>`;
}

const ambiguousCard = ({ details }) => `<div class="issue held"><div class="why">Not synced. Saves for <strong>${esc(details.name)}</strong> could pair with either game below,
      so nothing is pushed or pulled until one is removed or renamed in RomM.</div>
      <ul class="info-list">${details.roms.map((r) => `<li><strong>${esc(r.fs_name)}</strong> · RomM ID ${r.id}${r.name ? ` · ${esc(r.name)}` : ""}</li>`).join("")}</ul></div>`;

const LAYOUT_FIX_TIP = "Moves every file of this kind in the platform at once. Move files by hand if you need more control.";

function structureNote(issue) {
  const n = issue.details;
  const fixButton = actionButton(issue, "fix", "note-fix", { hint: tip(LAYOUT_FIX_TIP, false) });
  const actions = actionButton(issue, "consolidate", "pill") + actionButton(issue, "dismiss", "pill");
  const text = `${n.platform ? `<strong>/${esc(n.platform)}</strong> ${n.kind}s: ` : ""}${esc(n.note)}`;
  return fixButton ? `<li class="fixable"><span>${text}</span>${fixButton}</li>` : `<li>${text}${actions && `<div class="note-actions">${actions}</div>`}</li>`;
}
// endregion

const conflictOptions = {
  keep_local: {
    label: "Keep Syncthing copy",
    confirm: () => "You are choosing <strong>Keep Syncthing copy</strong>. This will replace the copy on RomM. A backup will be made.",
    done: ({ details }) => `Kept the Syncthing copy of ${details.file_name}.`,
  },
  keep_romm: {
    label: "Keep RomM copy",
    confirm: () => "You are choosing <strong>Keep RomM copy</strong>. This will overwrite the file in the sync folder, and Syncthing will send it to every device. A backup will be made.",
    done: ({ details }) => `Kept the RomM copy of ${details.file_name}.`,
  },
};

const addLocalDone = ({ details }) => `Added ${details.file_name} to the sync folder.`;
const copyName = ({ details }) => details.path.split("/").pop();
const snapshotDone = (kept) => ({ game }) => `Kept ${kept} for ${game.name}.`;

// One entry per issue kind, in the order a game's popup shows them.
//   render(issues, game): the HTML for this kind's issues; `game` is the tracked game they belong to, if any
//   chip: this kind's label on a game card, placed by `at`; `loud` ones aren't dimmed
//   options: one per server option. `confirm` is the question asked first (without one it applies at once), `choices` replaces
//     Yes/No, `done` is the toast (else the server's reply) and `dialog` opens a multi-step fix instead of posting
const ISSUE_VIEWS = {
  ambiguous: {
    render: (issues) => issueSection("Matches more than one RomM game", issues.map(ambiguousCard)),
    chip: { at: 0, loud: true, label: ([{ details }]) => `Not synced: ${details.roms.length} RomM matches` },
    options: {},
  },
  held_save: {
    render: (issues) => issueSection("Not synced", issues.map(({ details }) => `<div class="issue held"><div class="why">${esc(details.reason)}</div></div>`)),
    chip: { at: 1, loud: true, label: () => "Not synced" },
    options: {},
  },
  conflict: {
    render: (issues) => issueSection("Changed on both sides", issues.map((issue) => conflictCard(issue, false))),
    chip: { at: 2, loud: true, label: (issues) => plural(issues.length, "conflict") },
    options: conflictOptions,
  },
  differs: {
    render: (issues) => issueSection("Differs, no sync history (a one-time pick, then they sync normally)", issues.map((issue) => conflictCard(issue, true))),
    chip: { at: 3, label: (issues) => plural(issues.length, "difference") },
    options: conflictOptions,
  },
  syncthing_conflict: {
    render: syncthingSection,
    chip: { at: 5, label: (issues) => plural(issues.length, "Syncthing copy") },
    options: {
      keep_original: {
        label: "Discard",
        confirm: () => "You are choosing <strong>Keep current file</strong>. The conflict copy will be moved to the backup folder.",
        done: (issue) => `Kept the current file of ${copyName(issue)}.`,
      },
      keep_conflict: {
        label: "Use this copy",
        confirm: () => "You are choosing <strong>Keep conflict copy</strong>. This will replace the current file. A backup will be made.",
        done: (issue) => `Kept the conflict copy of ${copyName(issue)}.`,
      },
    },
  },
  blocked: {
    render: (issues) => issueSection("RomM files not downloaded", issues.map(blockedCard)),
    chip: { at: 4, label: (issues) => `${issues.length} not downloaded` },
    options: {
      add_local_content: {
        label: "Content Dir Only",
        confirm: (issue) => `Add <strong>${esc(issue.details.file_name)}</strong> from RomM to the sync folder. Syncthing will send it to every device. Nothing is overwritten.${
          ADD_LOCAL.map((option) => actionOf(issue, option)?.unavailable).filter(Boolean).map((r) => `<br /><span class="dim">Unavailable: ${esc(r)}</span>`).join("")}`,
        choices: (issue) => [{ label: "Cancel", cls: "no" }, ...ADD_LOCAL.filter((option) => actionOf(issue, option)).map((option) => ({ option, cls: "yes" }))],
        done: addLocalDone,
      },
      add_local_core: { label: "Content Dir + Core", done: addLocalDone },
      delete_romm: {
        label: "Delete from RomM",
        confirm: () => "You are choosing <strong>Delete from RomM</strong>. This removes only RomM's copy; the sync-folder file is untouched. A backup will be made.",
        done: ({ details }) => `Deleted ${details.file_name} from RomM. A backup was made.`,
      },
    },
  },
  snapshot_conflict: {
    render: (issues) => issueSection("Snapshot conflict", issues.map(snapshotCard)),
    chip: { at: 7, label: (issues) => plural(issues.length, "snapshot conflict") },
    options: {
      keep_local: {
        label: "Keep sync folder",
        confirm: () => "You are choosing <strong>Keep sync folder</strong>. This will push this sync folder's files to RomM on top of its current snapshot.",
        done: snapshotDone("the sync folder"),
      },
      keep_romm: {
        label: "Keep RomM's",
        confirm: ({ details: { extra } }) => `You are choosing <strong>Keep RomM's</strong>. This will overwrite the files in the sync folder with RomM's snapshot, and Syncthing will send them to every device. A backup will be made.${
          extra.length ? `<br><br>RomM's snapshot doesn't have ${plural(extra.length, "file")} in the sync folder:
        <ul class="info-list">${extra.map((name) => `<li>${esc(name)}</li>`).join("")}</ul>Delete them too? They go to the backup folder.` : ""}`,
        choices: ({ details }) => (details.extra.length
          ? [{ label: "Cancel", cls: "no" }, { option: "keep_romm", label: "Keep them", cls: "yes" }, { option: "keep_romm_delete_extra", cls: "yes" }]
          : undefined),
        done: snapshotDone("RomM's snapshot"),
      },
      keep_romm_delete_extra: { label: "Delete them", done: snapshotDone("RomM's snapshot") },
    },
  },
  save_choice: {
    render: (issues) => issueSection("Several save files", issues.map(saveChoiceCard)),
    chip: { at: 8, label: () => "several save files" },
    options: {
      keep_save: {
        label: "Keep this save",
        confirm: (issue, { target }) => `You are choosing <strong>Keep this save</strong>. The other save files will be moved to the backup folder, and their copies in RomM deleted after a backup. RomM's snapshot will hold ${esc(target.split("/").pop())}.`,
        done: (issue, { target }) => `Kept ${target.split("/").pop()}.`,
      },
      keep_all: {
        label: "Keep all",
        confirm: () => "You are choosing <strong>Keep all</strong>. Each save keeps syncing as it does now, and this won't be asked again unless the save files change.",
        done: ({ game }) => `Keeping every save of ${game.name}.`,
      },
    },
  },
  duplicate: {
    render: (issues) => issueSection(issues.every((issue) => issue.details.cross) ? "Library Conflicts" : "Library Conflicts (same file in the platform folder and a core folder; only the newest copy syncs)",
      issues.map((issue) => duplicateCard(issue))),
    chip: { at: 6, label: (issues) => plural(issues.length, "library conflict") },
    options: {
      keep_copy: {
        label: "Keep this copy",
        confirm: () => "You are choosing <strong>Keep this copy</strong>. The other copies of this file will be deleted, including any that are on your RomM server. A backup is kept.",
        done: (issue, { target }) => `Kept ${target.split("/").slice(-2).join("/")}.`,
      },
    },
  },
  library_structure: {
    render: (issues) => `<ul class="info-list">${issues.map(structureNote).join("")}</ul>`,
    options: {
      fix: { label: "Fix", dialog: ({ details }) => openLayoutFix(details) },
      consolidate: { label: "Consolidate", dialog: ({ details }) => openConsolidate(details) },
      dismiss: { label: "Dismiss", done: () => "Warning dismissed" },
    },
  },
  orphan: {
    // cleared all at once
    render: (issues) => `<div class="sub-head with-action"><span>No longer in RomM (history only)</span><button class="pill" data-clear-orphans>${ISSUE_VIEWS.orphan.options.dismiss.label}</button></div><ul class="info-list">
      ${issues.map(({ details: o }) => `<li><strong>${esc(o.file_name)}</strong> (ROM ${o.rom_id}), last synced ${ago(o.last_ts)}. The game was removed or re-added in RomM.</li>`).join("")}</ul>`,
    options: { dismiss: { label: "Clear" } },
  },
  replace: {
    // with nothing on one side there is nothing to replace
    render: ([issue]) => (issue.details.local_files && issue.details.romm_files ? actionButton(issue, "replace", "keep replace-romm") : ""),
    options: {
      replace: {
        label: "Replace RomM's copies",
        confirm: ({ details, game: { name } }, action, tracked) => {
          const lost = tracked.files.filter((f) => f.romm && !onDisk(tracked, f)).length;
          return `Replace RomM's copies of <strong>${esc(name)}</strong> with the sync folder's? ${plural(details.romm_files, "RomM file")} will be backed up and deleted, then ${plural(details.local_files, "file")} uploaded.${lost ? ` <strong>${plural(lost, "file")} only in RomM won't come back.</strong>` : ""}`;
        },
      },
    },
  },
};

// A kind or option the server has and this file lacks must fail loudly, never render as nothing
function viewOf(issue) {
  const view = ISSUE_VIEWS[issue.kind];
  if (!view) throw new Error(`No view for the issue kind "${issue.kind}"`);
  const unknown = issue.actions.find((a) => !view.options[a.option]);
  if (unknown) throw new Error(`The "${issue.kind}" view has no option "${unknown.option}"`);
  return view;
}
