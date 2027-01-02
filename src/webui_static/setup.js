// Loaded after app.js, whose helpers it uses.
// --- Syncthing auto-setup (prototype): a stepped wizard that plans the central Syncthing's export shares per device ---
// A rail lists the steps (a progress bar on phones); the current step fills the main pane and a footer moves between them.
// An empty library starts at a Library step that creates its platform folders first.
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
const CHECK_ICON = glyph("M5 12l5 5l10 -10");
const SAVE_ICON = glyph("M6 4h10l4 4v10a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2", "M12 14m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0", "M14 4v4h-6v-4");
const guiPort = (profile) => profile.startsWith("muos") ? 7070 : 8384;  // muOS runs Syncthing's GUI on 7070
// Typed URL, else the device's LAN address (as the server sees it connect) on its firmware's GUI port.
const devUrl = (id) => {
  const p = setup.picks[id], host = setup.info.devices.find((d) => d.id === id).lan_host;
  return p.url || (host ? `http://${host}:${guiPort(p.profile)}` : "");
};
const SERVER_ONLY = "server-only";  // matches syncthing/setup.py SERVER_ONLY; extra rows are "server-only:2", ...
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
