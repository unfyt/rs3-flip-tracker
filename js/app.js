/** RS3 Flip Tracker UI */
(function () {
  const M = window.RS3FT;
  const db = M.db;
  const formatGp = M.formatGp;
  const flipStats = M.flipStats;
  const afterTax = M.afterTax;
  const orgMargin = M.orgMargin;
  const netProfit = M.netProfit;
  const totalCost = M.totalCost;
  const marginPct = M.marginPct;
  const dayKey = M.dayKey;
  const uid = M.uid;
  const formatDuration = M.formatDuration;
  const msBetween = M.msBetween;
  const SLOT_COUNT = M.SLOT_COUNT;
  const parseMoney = M.parseMoney;
  const importFile = M.importFile;
  const ensureMapping = M.ensureMapping;
  const searchItems = M.searchItems;
  const refreshNeededPrices = M.refreshNeededPrices;
  const getPriceMap = M.getPriceMap;
  const liveMargin = M.liveMargin;
  const resolveItemName = M.resolveItemName;
  const buildScoutRows = M.buildScoutRows;
  const fetchWindow = M.fetchWindow;
  const fetchGuidePrices = M.fetchGuidePrices;
  const fetchTimeseries = M.fetchTimeseries;
  const guideDiscountPct = M.guideDiscountPct;
  const marginContext = M.marginContext;
  const recentTradeMid = M.recentTradeMid;


const state = {
  view: "board",
  settings: null,
  flips: [],
  lots: [],
  queue: [],
  watch: [],
  items: [],
  prices: new Map(),
  mappingReady: false,
  logKind: "all",
  logSort: "opened-desc",
  scoutRows: [],
  scoutScannedAt: null,
  scoutBusy: false,
  window24: new Map(),
  guideByName: new Map(),
  watchSort: "added-desc",
  queueTab: "active",
};

function flipKind(f) {
  return f?.kind === "marginCheck" ? "marginCheck" : "flip";
}

function isMarginCheck(f) {
  return flipKind(f) === "marginCheck";
}

function isRealFlip(f) {
  return !isMarginCheck(f);
}

function $(sel, root = document) {
  return root.querySelector(sel);
}
function $$(sel, root = document) {
  return [...root.querySelectorAll(sel)];
}

function toast(msg, type = "") {
  const root = $("#toast-root");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function clsNum(n) {
  if (n > 0) return "pos";
  if (n < 0) return "neg";
  return "neutral";
}

async function loadAll() {
  state.settings = await db.getSettings();
  state.flips = await db.getAll("flips");
  state.lots = await db.getAll("lots");
  state.queue = await db.getAll("queue");
  state.watch = await db.getAll("watch");
  state.items = await db.getAll("items");
  state.prices = await getPriceMap();
}

function openFlips() {
  return state.flips.filter((f) => isRealFlip(f) && f.status === "open");
}

function lotsFor(flipId) {
  return state.lots.filter((l) => l.flipId === flipId);
}

function tax() {
  return state.settings?.geTaxRate ?? 0.02;
}

/** Remaining unfilled qty on a queue attempt (wanted − filled). */
function queueRemainingQty(q) {
  const wanted = Number(q.qtyWanted) || 0;
  return Math.max(0, wanted - queueQtyFilled(q));
}

/** Capital committed by an open queue bid: bidPrice × remaining qty. */
function queueCapitalLocked(q) {
  const bid = Number(q.bidPrice);
  if (!Number.isFinite(bid) || bid <= 0) return 0;
  return bid * queueRemainingQty(q);
}

function openQueueBids() {
  return state.queue.filter((q) => (q.status || "open") === "open");
}

/**
 * Capital strip:
 * - cash: manual cash on hand (flip buys/sells still adjust it; queue does not)
 * - locked: open-flip capitalLocked + open-queue (bid × remaining qty); margin checks excluded
 * - free (deployable): cash − open-queue lock (flip lock already left cash when lots were bought)
 */
function computeCapital() {
  let lockedFlips = 0;
  for (const f of openFlips()) {
    lockedFlips += flipStats(f, lotsFor(f.id), tax()).capitalLocked;
  }
  let lockedQueue = 0;
  for (const q of openQueueBids()) {
    lockedQueue += queueCapitalLocked(q);
  }
  const locked = lockedFlips + lockedQueue;
  const cash = Number(state.settings?.cashOnHand) || 0;
  const free = Math.max(0, cash - lockedQueue);
  return { locked, cash, free, lockedFlips, lockedQueue };
}

function computePnL(day = null) {
  let cost = 0;
  let profit = 0;
  const rows = [];
  for (const f of state.flips) {
    if (!isRealFlip(f)) continue;
    if (f.status !== "closed") continue;
    const st = flipStats(f, lotsFor(f.id), tax());
    const closeDay = dayKey(f.closedAt || f.openedAt);
    if (day && closeDay !== day) continue;
    cost += st.cost;
    profit += st.net;
    rows.push({ flip: f, ...st });
  }
  return { cost, profit, margin: marginPct(cost, profit), rows };
}

const VIEW_TITLES = {
  board: "Active board",
  queue: "Buy / overnight queue",
  watch: "Watch list",
  scout: "Scout",
  log: "Log",
  playbook: "Item playbook",
  pnl: "Daily P&L",
  settings: "Settings",
};

const NAV_COLLAPSE_KEY = "rs3ft-nav-collapsed";
const LOG_SORT_KEY = "rs3ft-log-sort";
const LOG_SORT_DEFAULT = "opened-desc";
const COL_PREFS_KEY = "rs3ft-col-prefs";
const SCOUT_LAST_KEY = "rs3ft-scout-last";
const SCOUT_PRESETS_KEY = "rs3ft-scout-presets";
const LOG_SORT_KEYS = new Set([
  "opened-desc",
  "opened-asc",
  "closed-desc",
  "closed-asc",
  "item-asc",
  "item-desc",
  "kind-asc",
  "kind-desc",
  "status-asc",
  "status-desc",
  "qty-desc",
  "qty-asc",
  "cost-desc",
  "cost-asc",
  "net-desc",
  "net-asc",
]);

/** Column defs per list view. Defaults = all visible (current tables). Board is fixed. */
const VIEW_COLUMNS = {
  queueActive: [
    { id: "item", label: "Item", locked: true },
    { id: "opened", label: "Opened" },
    { id: "avg", label: "Avg" },
    { id: "bid", label: "Bid" },
    { id: "diff", label: "Diff" },
    { id: "live", label: "Live low" },
    { id: "wanted", label: "Wanted" },
    { id: "filled", label: "Filled" },
    { id: "wait", label: "Wait" },
    { id: "status", label: "Status" },
    { id: "acts", label: "Actions", locked: true },
  ],
  queueHistory: [
    { id: "item", label: "Item", locked: true },
    { id: "opened", label: "Opened" },
    { id: "closed", label: "Closed" },
    { id: "wait", label: "Wait" },
    { id: "bid", label: "Bid" },
    { id: "filled", label: "Filled" },
    { id: "status", label: "Status" },
    { id: "acts", label: "Actions", locked: true },
  ],
  watch: [
    { id: "item", label: "Item", locked: true },
    { id: "added", label: "Added" },
    { id: "limit", label: "Limit" },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
    { id: "guide", label: "Guide" },
    { id: "disc", label: "Disc %" },
    { id: "margin", label: "Margin" },
    { id: "avg24", label: "Avg 24h" },
    { id: "delta", label: "Δ" },
    { id: "stretch", label: "Stretch" },
    { id: "vol", label: "24h vol" },
    { id: "edge", label: "Limit edge" },
    { id: "note", label: "Note" },
    { id: "acts", label: "Actions", locked: true },
  ],
  scout: [
    { id: "item", label: "Item", locked: true },
    { id: "limit", label: "Limit" },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
    { id: "guide", label: "Guide" },
    { id: "recent", label: "Recent" },
    { id: "disc", label: "Disc %" },
    { id: "margin", label: "Margin" },
    { id: "avg24", label: "Avg 24h" },
    { id: "delta", label: "Δ" },
    { id: "stretch", label: "Stretch" },
    { id: "vol", label: "24h vol" },
    { id: "cap", label: "Cap @ limit" },
    { id: "edge", label: "Limit edge" },
    { id: "score", label: "Score" },
    { id: "acts", label: "Actions", locked: true },
  ],
  log: [
    { id: "opened", label: "Opened" },
    { id: "item", label: "Item", locked: true },
    { id: "kind", label: "Kind" },
    { id: "status", label: "Status" },
    { id: "buy", label: "Buy / sell-low" },
    { id: "qty", label: "Qty" },
    { id: "sell", label: "Sell / buy-high" },
    { id: "cost", label: "Cost" },
    { id: "net", label: "Net / margin" },
    { id: "acts", label: "Actions", locked: true },
  ],
};

function queueColViewKey() {
  return (state.queueTab || "active") === "history" ? "queueHistory" : "queueActive";
}

function loadAllColPrefs() {
  try {
    const raw = localStorage.getItem(COL_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveAllColPrefs(all) {
  try {
    localStorage.setItem(COL_PREFS_KEY, JSON.stringify(all));
  } catch (_) {}
}

function getColPrefs(viewKey) {
  const cols = VIEW_COLUMNS[viewKey] || [];
  const saved = loadAllColPrefs()[viewKey] || {};
  const out = {};
  cols.forEach((c) => {
    out[c.id] = c.locked ? true : saved[c.id] !== false;
  });
  return out;
}

function setColVisible(viewKey, colId, visible) {
  const cols = VIEW_COLUMNS[viewKey] || [];
  const col = cols.find((c) => c.id === colId);
  if (!col || col.locked) return;
  const all = loadAllColPrefs();
  const prefs = { ...(all[viewKey] || {}) };
  prefs[colId] = !!visible;
  all[viewKey] = prefs;
  saveAllColPrefs(all);
}

function tableSelForColView(viewKey) {
  if (viewKey === "queueActive" || viewKey === "queueHistory") return "#queue-table";
  if (viewKey === "watch") return "#watch-table";
  if (viewKey === "scout") return "#scout-table";
  if (viewKey === "log") return "#log-table";
  return null;
}

function applyColVisibility(viewKey) {
  const tableSel = tableSelForColView(viewKey);
  const cols = VIEW_COLUMNS[viewKey];
  if (!tableSel || !cols) return;
  const prefs = getColPrefs(viewKey);
  const table = $(tableSel);
  if (!table) return;
  table.querySelectorAll("[data-col]").forEach((el) => {
    const id = el.getAttribute("data-col");
    const col = cols.find((c) => c.id === id);
    const show = col ? prefs[id] !== false : true;
    el.classList.toggle("col-hidden", !show);
  });
}

function closeAllColMenus() {
  $$(".col-menu-panel").forEach((p) => {
    p.hidden = true;
    p.innerHTML = "";
  });
}

function openColMenu(menuRoot) {
  const viewAttr = menuRoot.getAttribute("data-col-view");
  const viewKey = viewAttr === "queue" ? queueColViewKey() : viewAttr;
  const cols = VIEW_COLUMNS[viewKey];
  const panel = menuRoot.querySelector(".col-menu-panel");
  if (!cols || !panel) return;
  const wasOpen = !panel.hidden;
  closeAllColMenus();
  if (wasOpen) return;
  const prefs = getColPrefs(viewKey);
  panel.innerHTML = cols
    .map((c) => {
      const checked = prefs[c.id] !== false;
      const disabled = c.locked ? "disabled" : "";
      return `<label class="col-menu-item${c.locked ? " is-locked" : ""}">
        <input type="checkbox" data-col-id="${escapeAttr(c.id)}" ${checked ? "checked" : ""} ${disabled} />
        <span>${escapeHtml(c.label)}</span>
      </label>`;
    })
    .join("");
  panel.hidden = false;
  panel.querySelectorAll("input[data-col-id]").forEach((input) => {
    input.addEventListener("change", () => {
      setColVisible(viewKey, input.dataset.colId, input.checked);
      applyColVisibility(viewKey);
    });
  });
}

function loadLogSort() {
  try {
    const v = localStorage.getItem(LOG_SORT_KEY);
    if (v && LOG_SORT_KEYS.has(v)) return v;
  } catch (_) {}
  return LOG_SORT_DEFAULT;
}

function saveLogSort(sort) {
  try {
    localStorage.setItem(LOG_SORT_KEY, sort);
  } catch (_) {}
}

function setLogSort(sort) {
  const next = LOG_SORT_KEYS.has(sort) ? sort : LOG_SORT_DEFAULT;
  state.logSort = next;
  saveLogSort(next);
}

function logSortParts(sort) {
  const s = sort || LOG_SORT_DEFAULT;
  const i = s.lastIndexOf("-");
  if (i < 0) return { key: "opened", dir: "desc" };
  return { key: s.slice(0, i), dir: s.slice(i + 1) };
}

function toggleLogSortKey(key) {
  const cur = logSortParts(state.logSort);
  const dir = cur.key === key && cur.dir === "desc" ? "asc" : "desc";
  setLogSort(`${key}-${dir}`);
}

function logRowSortMeta(f) {
  const kind = flipKind(f);
  if (kind === "marginCheck") {
    const m = f.orgMargin;
    return {
      openedAt: f.openedAt || "",
      closedAt: f.closedAt || f.openedAt || "",
      item: String(f.itemName || "").toLowerCase(),
      kind: "marginCheck",
      status: "noted",
      qty: null,
      cost: null,
      net: m == null || !Number.isFinite(Number(m)) ? null : Number(m),
    };
  }
  const st = flipStats(f, lotsFor(f.id), tax());
  const badge =
    f.writeOff || f.status === "cancelled"
      ? "cancelled"
      : f.status === "open"
        ? "open"
        : "closed";
  const lockedOrCost =
    f.status === "open"
      ? st.capitalLocked || 0
      : st.cost || 0;
  return {
    openedAt: f.openedAt || "",
    closedAt: f.closedAt || "",
    item: String(f.itemName || "").toLowerCase(),
    kind: "flip",
    status: badge,
    qty: st.boughtQty || 0,
    cost: lockedOrCost,
    net: f.status === "closed" && Number.isFinite(Number(st.net)) ? Number(st.net) : null,
  };
}

function cmpNullableNum(a, b, dir) {
  const aNull = a == null || !Number.isFinite(a);
  const bNull = b == null || !Number.isFinite(b);
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  return dir === "asc" ? a - b : b - a;
}

function sortLogRows(rows) {
  const { key, dir } = logSortParts(state.logSort || LOG_SORT_DEFAULT);
  const list = [...rows];
  list.sort((a, b) => {
    const ma = logRowSortMeta(a);
    const mb = logRowSortMeta(b);
    if (key === "opened") {
      const c = String(ma.openedAt).localeCompare(String(mb.openedAt));
      return dir === "asc" ? c : -c;
    }
    if (key === "closed") {
      const aEmpty = !ma.closedAt;
      const bEmpty = !mb.closedAt;
      if (aEmpty && bEmpty) return String(mb.openedAt).localeCompare(String(ma.openedAt));
      if (aEmpty) return 1;
      if (bEmpty) return -1;
      const c = String(ma.closedAt).localeCompare(String(mb.closedAt));
      return dir === "asc" ? c : -c;
    }
    if (key === "item") {
      const c = ma.item.localeCompare(mb.item);
      return dir === "asc" ? c : -c;
    }
    if (key === "kind" || key === "status") {
      const c = String(ma[key]).localeCompare(String(mb[key]));
      return dir === "asc" ? c : -c;
    }
    if (key === "qty" || key === "cost" || key === "net") {
      return cmpNullableNum(ma[key], mb[key], dir);
    }
    const c = String(mb.openedAt).localeCompare(String(ma.openedAt));
    return c;
  });
  return list;
}

function syncLogSortUi() {
  const sort = state.logSort || LOG_SORT_DEFAULT;
  const sel = $("#log-sort");
  if (sel && sel.value !== sort) sel.value = sort;
  const { key, dir } = logSortParts(sort);
  $$("#log-table thead [data-log-sort]").forEach((btn) => {
    const k = btn.dataset.logSort;
    const active = k === key;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-sort", active ? (dir === "asc" ? "ascending" : "descending") : "none");
    const mark = btn.querySelector(".sort-ind");
    if (mark) mark.textContent = active ? (dir === "asc" ? " ↑" : " ↓") : "";
  });
}

function setNavCollapsed(on) {
  const app = $("#app");
  if (!app) return;
  app.classList.toggle("nav-collapsed", !!on);
  const btn = $("#btn-nav-toggle");
  if (btn) {
    btn.setAttribute("aria-expanded", String(!on));
    btn.title = on ? "Expand navigation" : "Collapse navigation";
  }
  try {
    localStorage.setItem(NAV_COLLAPSE_KEY, on ? "1" : "0");
  } catch (_) {}
}

function renderStrip() {
  const { locked, cash, free } = computeCapital();
  const today = computePnL(dayKey(new Date().toISOString()));
  const all = computePnL(null);
  const open = openFlips();
  const used = Math.min(open.length, SLOT_COUNT);

  $("#strip-cash").textContent = formatGp(cash, { compact: true });
  $("#strip-locked").textContent = formatGp(locked, { compact: true });
  $("#strip-free").textContent = formatGp(free, { compact: true });
  const tEl = $("#strip-today");
  tEl.textContent = formatGp(today.profit, { signed: true, compact: true });
  tEl.className = `strip-value ${clsNum(today.profit)}`;
  const aEl = $("#strip-alltime");
  if (aEl) {
    aEl.textContent = formatGp(all.profit, { signed: true, compact: true });
    aEl.className = clsNum(all.profit);
  }
  $("#strip-slots-label").textContent = `${used} / ${SLOT_COUNT}`;
  const sub = $("#strip-slots-sub");
  if (sub) sub.textContent = `Open ${used} · ${SLOT_COUNT - used} free`;
  const slots = $("#strip-slots");
  slots.innerHTML = "";
  for (let i = 0; i < SLOT_COUNT; i++) {
    const s = document.createElement("div");
    s.className = "slot" + (i < used ? " used" : "");
    slots.appendChild(s);
  }
}

function setView(name) {
  state.view = name;
  $$("#nav [data-view], .rail-settings[data-view]").forEach((b) =>
    b.classList.toggle("active", b.dataset.view === name)
  );
  $$(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
  const heading = $("#topbar-heading");
  if (heading) heading.textContent = VIEW_TITLES[name] || name;
  renderView();
}

function renderView() {
  renderStrip();
  switch (state.view) {
    case "board":
      renderBoard();
      break;
    case "queue":
      renderQueue();
      break;
    case "watch":
      renderWatch();
      if (!state.window24 || state.window24.size === 0) {
        fetchWindow("/24h")
          .then((m) => {
            state.window24 = m;
            if (state.view === "watch") renderWatch();
          })
          .catch(() => {});
      }
      if (!state.guideByName || state.guideByName.size === 0) {
        fetchGuidePrices()
          .then((m) => {
            state.guideByName = m;
            if (state.view === "watch") renderWatch();
          })
          .catch(() => {});
      }
      break;
    case "scout":
      renderScout();
      break;
    case "log":
      renderLog();
      break;
    case "playbook":
      renderPlaybook();
      break;
    case "pnl":
      renderPnL();
      break;
    case "settings":
      renderSettings();
      break;
  }
}

/** Personal edge on an open flip: after-tax live high − your avg buy (not market high−low). */
function flipLiveMargin(avgBuy, price, taxRate) {
  if (!price || price.high == null || avgBuy == null) return null;
  const buy = Number(avgBuy);
  if (!Number.isFinite(buy) || buy <= 0) return null;
  return afterTax(price.high, taxRate) - buy;
}

function positionStatus(lm, avgBuy) {
  if (lm != null && (lm < 50 || (avgBuy > 0 && lm / avgBuy < 0.01))) {
    return {
      cls: "thin",
      label: "THIN",
      title: "Thin vs your avg buy — watch before selling",
    };
  }
  return { cls: "holding", label: "HOLDING", title: "Bought; waiting to sell" };
}

function renderBoard() {
  const open = openFlips().sort((a, b) => (b.openedAt || "").localeCompare(a.openedAt || ""));
  const countEl = $("#board-count");
  if (countEl) countEl.textContent = open.length ? `${open.length} open` : "";
  const empty = $("#board-empty");
  const wrap = $("#board-table-wrap");
  const tbody = $("#board-table tbody");
  const meta = $("#board-prices-meta");
  if (meta) {
    const anyPrice = open.some((f) => f.itemId && state.prices.get(Number(f.itemId)));
    meta.hidden = !anyPrice;
    const txt = $("#board-prices-text");
    if (txt && anyPrice) txt.textContent = "Wiki prices · live";
  }

  if (!open.length) {
    empty.classList.remove("hidden");
    wrap?.classList.add("hidden");
    if (tbody) tbody.innerHTML = "";
  } else {
    empty.classList.add("hidden");
    wrap?.classList.remove("hidden");
    tbody.innerHTML = open
      .map((f, idx) => {
        const st = flipStats(f, lotsFor(f.id), tax());
        const price = f.itemId ? state.prices.get(Number(f.itemId)) : null;
        const lm = flipLiveMargin(st.avgBuy, price, tax());
        const status = positionStatus(lm, st.avgBuy);
        const marginCls = lm == null ? "" : lm < 50 ? "thin" : clsNum(lm);
        return `<tr data-id="${f.id}">
          <td>${String(idx + 1).padStart(2, "0")}</td>
          <td>${itemLinkHtml(f.itemName, f.itemId)}</td>
          <td><span class="badge badge-${status.cls}" title="${escapeAttr(status.title)}">${status.label}</span></td>
          <td class="num">${formatGp(st.avgBuy)}</td>
          <td class="num">${formatGp(st.remainingQty)}</td>
          <td class="num">${formatGp(st.capitalLocked, { compact: true })}</td>
          <td class="num">${price ? `${formatGp(price.low)} / ${formatGp(price.high)}` : "—"}</td>
          <td class="num ${marginCls}">${lm == null ? "—" : formatGp(lm, { signed: true })}</td>
          <td>${formatDuration(flipHoldMs(f))}${f.buyWaitMs != null ? ` <span class="hint">(+${formatDuration(f.buyWaitMs)})</span>` : ""}</td>
          <td>
            <div class="row-acts">
              <button type="button" class="btn btn-sm btn-primary" data-act="sell" title="Sell or close this flip">Sell / close</button>
              ${fillBtnHtml('data-act="fill"')}
              ${watchToggleBtnHtml({ itemId: f.itemId, itemName: f.itemName }, 'data-act="watch"')}
              ${writeOffBtnHtml('data-act="cancel"')}
            </div>
          </td>
        </tr>`;
      })
      .join("");

    tbody.querySelectorAll("tr[data-id]").forEach((row) => {
      row.querySelectorAll("button[data-act]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const flip = state.flips.find((f) => f.id === row.dataset.id);
          if (!flip) return;
          if (btn.dataset.act === "fill") openFillModal(flip);
          if (btn.dataset.act === "sell") openSellModal(flip);
        if (btn.dataset.act === "cancel") writeOffFlip(flip);
        if (btn.dataset.act === "watch") {
          await toggleWatchEntry({ itemId: flip.itemId, itemName: flip.itemName });
          await loadAll();
          renderView();
        }
        });
      });
    });
  }

  renderBoardPeeks();
}

function renderBoardPeeks() {
  const qBody = $("#board-queue-peek tbody");
  const sBody = $("#board-scout-peek tbody");
  if (qBody) {
    const active = state.queue
      .filter((q) => (q.status || "open") === "open")
      .sort((a, b) => String(queueOpenedAt(b) || "").localeCompare(String(queueOpenedAt(a) || "")))
      .slice(0, 5);
    if (!active.length) {
      qBody.innerHTML = `<tr><td colspan="6" class="peek-empty">No active bids — add from Queue</td></tr>`;
    } else {
      qBody.innerHTML = active
        .map((q) => {
          const diff = (q.avgPrice ?? 0) - (q.bidPrice ?? 0);
          return `<tr>
            <td>${itemLinkHtml(q.itemName, q.itemId)}</td>
            <td class="num">${q.bidPrice != null ? formatGp(q.bidPrice) : "—"}</td>
            <td class="num ${clsNum(diff)}">${formatGp(diff, { signed: true })}</td>
            <td>${formatDuration(queueWaitMs(q))}</td>
            <td>${queueBadge(q.status)}</td>
            <td>
              <div class="row-acts">
                <button type="button" class="btn btn-sm" data-qfill="${q.id}">Fill</button>
                <button type="button" class="btn btn-sm btn-primary" data-promote="${q.id}">→ Flip</button>
              </div>
            </td>
          </tr>`;
        })
        .join("");
      qBody.querySelectorAll("[data-promote]").forEach((b) =>
        b.addEventListener("click", () => promoteQueue(b.dataset.promote))
      );
      qBody.querySelectorAll("[data-qfill]").forEach((b) =>
        b.addEventListener("click", () => openQueueFillModal(b.dataset.qfill))
      );
    }
  }

  if (sBody) {
    const rows = [...(state.scoutRows || [])]
      .sort((a, b) => (b.stretchPct != null ? b.stretchPct : -1e99) - (a.stretchPct != null ? a.stretchPct : -1e99))
      .slice(0, 5);
    if (!rows.length) {
      sBody.innerHTML = `<tr><td colspan="5" class="peek-empty">Scan market from Scout to fill stretch picks</td></tr>`;
    } else {
      sBody.innerHTML = rows
        .map((r) => {
          const stretchCls =
            r.stretchPct == null ? "" : r.stretchPct < 0.05 ? "thin" : clsNum(r.stretchPct);
          return `<tr>
            <td>${itemLinkHtml(r.name, r.itemId)}</td>
            <td class="num ${clsNum(r.margin)}">${formatGp(r.margin, { signed: true })}</td>
            <td class="num ${stretchCls}">${fmtStretch(r.stretchPct)}</td>
            <td class="num">${formatGp(r.volume24h, { compact: true })}</td>
            <td>
              <div class="row-acts">
                ${watchToggleBtnHtml(
                  { itemId: r.itemId, itemName: r.name },
                  `data-scout-watch="${r.itemId}" data-name="${escapeAttr(r.name)}"`
                )}
                <button type="button" class="btn btn-sm btn-primary" data-scout-flip="${r.itemId}" data-name="${escapeAttr(r.name)}">Flip</button>
              </div>
            </td>
          </tr>`;
        })
        .join("");
      sBody.querySelectorAll("[data-scout-watch]").forEach((b) =>
        b.addEventListener("click", async () => {
          await toggleWatchEntry({
            itemId: Number(b.dataset.scoutWatch),
            itemName: b.dataset.name,
          });
          await loadAll();
          renderView();
        })
      );
      sBody.querySelectorAll("[data-scout-flip]").forEach((b) =>
        b.addEventListener("click", () =>
          openNewFlipModal({
            itemName: b.dataset.name,
            itemId: Number(b.dataset.scoutFlip),
          })
        )
      );
    }
  }

  $$("#board-peeks [data-goto]").forEach((b) => {
    b.onclick = () => setView(b.dataset.goto);
  });
}

function queueOpenedAt(q) {
  return q.openedAt || q.date || null;
}

function queueQtyFilled(q) {
  if (q.qtyFilled != null) return Number(q.qtyFilled) || 0;
  return Number(q.qtyBought) || 0;
}

function queueWaitMs(q, endIso) {
  const end = endIso || q.closedAt || (q.status === "open" ? new Date().toISOString() : null);
  return msBetween(queueOpenedAt(q), end);
}

function queueBadge(status) {
  const s = status || "open";
  if (s === "open") {
    return `<span class="badge badge-bid" title="Overnight / buy bid waiting">BIDDING</span>`;
  }
  const cls =
    s === "filled" ? "filled" : s === "promoted" ? "promoted" : s === "cancelled" ? "cancelled" : "open";
  return `<span class="badge badge-${cls}">${escapeHtml(s)}</span>`;
}

function flipHoldMs(f) {
  if (!f?.openedAt) return null;
  const end = f.closedAt || (f.status === "open" ? new Date().toISOString() : null);
  return msBetween(f.openedAt, end);
}

function flipLifecycleMs(f) {
  const hold = flipHoldMs(f);
  const wait = f.buyWaitMs != null ? Number(f.buyWaitMs) : 0;
  if (hold == null && !wait) return null;
  return (hold || 0) + (Number.isFinite(wait) ? wait : 0);
}

function renderQueue() {
  const tab = state.queueTab || "active";
  $$("#queue-tab .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.qtab === tab));

  const active = state.queue.filter((q) => (q.status || "open") === "open");
  const history = state.queue
    .filter((q) => (q.status || "open") !== "open")
    .sort((a, b) => String(b.closedAt || b.openedAt || "").localeCompare(String(a.closedAt || a.openedAt || "")));
  const rows =
    tab === "history"
      ? history
      : [...active].sort((a, b) => String(queueOpenedAt(b) || "").localeCompare(String(queueOpenedAt(a) || "")));

  const empty = $("#queue-empty");
  const wrap = $("#queue-table-wrap");
  const thead = $("#queue-thead");
  const colKey = queueColViewKey();
  if (tab === "active") {
    thead.innerHTML = `<tr>
      <th data-col="item">Item</th><th data-col="opened">Opened</th><th class="num" data-col="avg">Avg</th><th class="num" data-col="bid">Bid</th>
      <th class="num" data-col="diff">Diff</th><th class="num" data-col="live">Live low</th><th class="num" data-col="wanted">Wanted</th>
      <th class="num" data-col="filled">Filled</th><th data-col="wait">Wait</th><th data-col="status">Status</th><th data-col="acts"></th>
    </tr>`;
  } else {
    thead.innerHTML = `<tr>
      <th data-col="item">Item</th><th data-col="opened">Opened</th><th data-col="closed">Closed</th><th data-col="wait">Wait</th>
      <th class="num" data-col="bid">Bid</th><th class="num" data-col="filled">Filled</th><th data-col="status">Status</th><th data-col="acts"></th>
    </tr>`;
  }

  if (!rows.length) {
    empty.classList.remove("hidden");
    empty.querySelector("h2").textContent = tab === "history" ? "No queue history" : "Queue is empty";
    empty.querySelector("p").textContent =
      tab === "history"
        ? "Filled, cancelled, and promoted attempts will show here with wait duration."
        : "Plan overnight bids here. Import OVN_FLIP from Settings, or add a line manually.";
    wrap.classList.add("hidden");
    applyColVisibility(colKey);
    return;
  }
  empty.classList.add("hidden");
  wrap.classList.remove("hidden");
  const tbody = $("#queue-table tbody");

  if (tab === "history") {
    tbody.innerHTML = rows
      .map((q) => {
        const wait = queueWaitMs(q);
        return `<tr>
          <td data-col="item">${itemLinkHtml(q.itemName, q.itemId)}</td>
          <td data-col="opened">${fmtDate(queueOpenedAt(q))}</td>
          <td data-col="closed">${fmtDate(q.closedAt)}</td>
          <td data-col="wait">${formatDuration(wait)}</td>
          <td class="num" data-col="bid">${q.bidPrice != null ? formatGp(q.bidPrice) : "—"}</td>
          <td class="num" data-col="filled">${formatGp(queueQtyFilled(q))}</td>
          <td data-col="status">${queueBadge(q.status)}</td>
          <td data-col="acts">${
            q.status === "filled"
              ? `<button type="button" class="btn btn-sm" data-promote="${q.id}">→ Flip</button>`
              : ""
          }</td>
        </tr>`;
      })
      .join("");
  } else {
    tbody.innerHTML = rows
      .map((q) => {
        const diff = (q.avgPrice ?? 0) - (q.bidPrice ?? 0);
        const price = q.itemId ? state.prices.get(Number(q.itemId)) : null;
        const wait = queueWaitMs(q);
        return `<tr>
          <td data-col="item">${itemLinkHtml(q.itemName, q.itemId)}</td>
          <td data-col="opened">${fmtDate(queueOpenedAt(q))}</td>
          <td class="num" data-col="avg">${q.avgPrice != null ? formatGp(q.avgPrice) : "—"}</td>
          <td class="num" data-col="bid">${q.bidPrice != null ? formatGp(q.bidPrice) : "—"}</td>
          <td class="num ${clsNum(diff)}" data-col="diff">${formatGp(diff, { signed: true })}</td>
          <td class="num" data-col="live">${price?.low != null ? formatGp(price.low) : "—"}</td>
          <td class="num" data-col="wanted">${q.qtyWanted != null ? formatGp(q.qtyWanted) : "—"}</td>
          <td class="num" data-col="filled">${formatGp(queueQtyFilled(q))}</td>
          <td data-col="wait">${formatDuration(wait)}</td>
          <td data-col="status">${queueBadge(q.status)}</td>
          <td data-col="acts">
            <button type="button" class="btn btn-sm" data-qfill="${q.id}">Fill</button>
            <button type="button" class="btn btn-sm btn-primary" data-promote="${q.id}">→ Flip</button>
            <button type="button" class="btn btn-sm btn-ghost" data-qcancel="${q.id}">Cancel</button>
          </td>
        </tr>`;
      })
      .join("");
  }

  applyColVisibility(colKey);

  tbody.querySelectorAll("[data-promote]").forEach((b) =>
    b.addEventListener("click", () => promoteQueue(b.dataset.promote))
  );
  tbody.querySelectorAll("[data-qfill]").forEach((b) =>
    b.addEventListener("click", () => openQueueFillModal(b.dataset.qfill))
  );
  tbody.querySelectorAll("[data-qcancel]").forEach((b) =>
    b.addEventListener("click", async () => {
      const q = state.queue.find((x) => x.id === b.dataset.qcancel);
      if (!q) return;
      if (!confirm(`Cancel queue bid for ${q.itemName}?`)) return;
      q.status = "cancelled";
      q.closedAt = new Date().toISOString();
      q.qtyFilled = queueQtyFilled(q);
      await db.put("queue", q);
      await loadAll();
      renderView();
      toast("Queue bid cancelled", "ok");
    })
  );
}

function openQueueFillModal(id) {
  const q = state.queue.find((x) => x.id === id);
  if (!q) return;
  const current = queueQtyFilled(q);
  showModal({
    title: `Mark filled — ${escapeHtml(q.itemName)}`,
    bodyHtml: `
      <p class="hint" style="margin:0 0 8px">Opened ${fmtDate(queueOpenedAt(q))} · waited ${formatDuration(queueWaitMs(q))}</p>
      <div class="form-grid">
        <div class="form-row">
          <label>Qty filled</label>
          <input type="text" id="qf-qty" inputmode="decimal" autocomplete="off" placeholder="e.g. 10k" value="${current || q.qtyWanted || ""}" />
        </div>
        <div class="form-row">
          <label>Bid price (ref)</label>
          <input type="text" id="qf-bid" value="${q.bidPrice ?? ""}" disabled />
        </div>
      </div>
    `,
    footHtml: `
      <button type="button" class="btn" data-close>Cancel</button>
      <button type="button" class="btn btn-primary" id="qf-save">Settle filled</button>
    `,
  });
  $("#modal-root [data-close]")?.addEventListener("click", closeModal);
  $("#qf-save").addEventListener("click", async () => {
    const qty = parseMoney($("#qf-qty").value);
    if (qty == null || qty < 0) return toast("Qty required", "error");
    q.qtyFilled = qty;
    q.qtyBought = qty;
    q.status = "filled";
    q.closedAt = new Date().toISOString();
    await db.put("queue", q);
    closeModal();
    await loadAll();
    state.queueTab = "history";
    renderView();
    toast(`Filled ${formatGp(qty)} · wait ${formatDuration(queueWaitMs(q))}`, "ok");
  });
}

function itemLimit(itemId) {
  if (itemId == null) return null;
  const it = state.items.find((x) => Number(x.itemId) === Number(itemId));
  return it && it.limit != null ? Number(it.limit) : null;
}

function knownItemIds() {
  const ids = new Set();
  state.flips.forEach((f) => {
    if (f.itemId != null) ids.add(Number(f.itemId));
  });
  state.watch.forEach((w) => {
    if (w.itemId != null) ids.add(Number(w.itemId));
  });
  state.queue.forEach((q) => {
    if (q.itemId != null) ids.add(Number(q.itemId));
  });
  state.items.forEach((i) => {
    if (i.playbook && i.itemId != null) ids.add(Number(i.itemId));
  });
  return ids;
}

function findWatchEntry({ itemId, itemName }) {
  const key = (itemName || "").trim().toLowerCase();
  return (
    state.watch.find(
      (w) =>
        (itemId != null && w.itemId != null && Number(w.itemId) === Number(itemId)) ||
        (key && (w.itemName || "").toLowerCase() === key)
    ) || null
  );
}

function isWatched({ itemId, itemName }) {
  return !!findWatchEntry({ itemId, itemName });
}

function watchToggleBtnHtml({ itemId, itemName }, attrs = "") {
  const watching = isWatched({ itemId, itemName });
  const icon = watching ? "icon-eye-off" : "icon-eye";
  const title = watching ? "Unwatch" : "Watch";
  const cls = watching ? "btn btn-sm btn-icon is-watching" : "btn btn-sm btn-icon";
  return `<button type="button" class="${cls}" ${attrs} title="${title}" aria-label="${title}"><svg aria-hidden="true"><use href="#${icon}"/></svg></button>`;
}

function writeOffBtnHtml(attrs = "") {
  return `<button type="button" class="btn btn-sm btn-icon btn-ghost" ${attrs} title="Write off" aria-label="Write off"><svg aria-hidden="true"><use href="#icon-x"/></svg></button>`;
}

function fillBtnHtml(attrs = "") {
  return `<button type="button" class="btn btn-sm btn-icon" ${attrs} title="Update fill" aria-label="Update fill"><svg aria-hidden="true"><use href="#icon-pencil"/></svg></button>`;
}

async function addWatchEntry({ itemId, itemName, note, quiet }) {
  const name = (itemName || "").trim();
  if (!name) return false;
  if (findWatchEntry({ itemId, itemName: name })) {
    if (!quiet) toast(`${name} already on watch`, "");
    return false;
  }
  let id = itemId || null;
  if (!id) {
    const it = await resolveItemName(name);
    if (it) id = it.itemId;
  }
  const row = {
    id: uid("watch"),
    itemId: id,
    itemName: name,
    note: note || "",
    wikiUrl: null,
    tags: [],
    createdAt: new Date().toISOString(),
  };
  await db.put("watch", row);
  state.watch.push(row);
  return true;
}

async function removeWatchEntry({ itemId, itemName, quiet }) {
  const row = findWatchEntry({ itemId, itemName });
  if (!row) {
    if (!quiet) toast("Not on watch", "");
    return false;
  }
  await db.del("watch", row.id);
  state.watch = state.watch.filter((w) => w.id !== row.id);
  if (!quiet) toast(`Unwatched ${row.itemName}`, "ok");
  return true;
}

async function toggleWatchEntry({ itemId, itemName }) {
  if (isWatched({ itemId, itemName })) {
    return removeWatchEntry({ itemId, itemName });
  }
  const ok = await addWatchEntry({ itemId, itemName });
  if (ok) toast(`Watching ${itemName}`, "ok");
  return ok;
}

/** Item search with watched names boosted to the top of autofill. */
async function searchItemsPreferWatch(query, limit = 12) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  if (q.length < 2) return [];
  const hits = await searchItems(q, limit * 2);
  const byKey = new Map();
  for (const h of hits) {
    const key = (h.nameKey || h.name || "").toLowerCase();
    if (!key) continue;
    byKey.set(key, {
      name: h.name,
      itemId: h.itemId ?? null,
      limit: h.limit,
      watched: isWatched({ itemId: h.itemId, itemName: h.name }),
      score: 0,
    });
  }
  for (const w of state.watch) {
    const name = (w.itemName || "").trim();
    const key = name.toLowerCase();
    if (!key || !key.includes(q)) continue;
    const existing = byKey.get(key);
    if (existing) {
      existing.watched = true;
      if (w.itemId != null && existing.itemId == null) existing.itemId = w.itemId;
    } else {
      byKey.set(key, {
        name,
        itemId: w.itemId ?? null,
        limit: null,
        watched: true,
        score: 0,
      });
    }
  }
  const ranked = [...byKey.values()].map((row) => {
    const key = row.name.toLowerCase();
    let score = 0;
    if (key === q) score = 100;
    else if (key.startsWith(q)) score = 80;
    else if (key.includes(q)) score = 50;
    if (row.watched) score += 1000;
    return { ...row, score };
  });
  ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return ranked.slice(0, limit);
}

function bindItemSuggest(inputEl, suggestEl, { onPick } = {}) {
  if (!inputEl || !suggestEl) return;
  inputEl.addEventListener("input", async () => {
    const q = inputEl.value.trim();
    if (q.length < 2) {
      suggestEl.classList.add("hidden");
      return;
    }
    const hits = await searchItemsPreferWatch(q);
    if (!hits.length) {
      suggestEl.classList.add("hidden");
      return;
    }
    suggestEl.classList.remove("hidden");
    suggestEl.innerHTML = hits
      .map(
        (h) =>
          `<button type="button" data-id="${h.itemId || ""}" data-name="${escapeAttr(h.name)}">${escapeHtml(h.name)}${
            h.watched ? `<span class="suggest-hit-watch">watch</span>` : ""
          }${h.limit != null ? ` <span style="color:var(--text-mute)">lim ${h.limit}</span>` : ""}</button>`
      )
      .join("");
    suggestEl.querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", async () => {
        inputEl.value = b.dataset.name;
        suggestEl.classList.add("hidden");
        if (onPick) {
          await onPick({
            itemId: b.dataset.id ? Number(b.dataset.id) : null,
            name: b.dataset.name,
          });
        }
      })
    );
  });
}

function fmtStretch(pct) {
  if (pct == null || !Number.isFinite(pct)) return "—";
  const sign = pct > 0 ? "+" : pct < 0 ? "−" : "";
  return sign + Math.abs(pct).toFixed(0) + "%";
}

function watchAddedAt(w) {
  if (w.createdAt) return w.createdAt;
  // Legacy ids: watch_<base36ms>_…
  const m = String(w.id || "").match(/^watch_([a-z0-9]+)_/i);
  if (m) {
    const ms = parseInt(m[1], 36);
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return "";
}

function sortWatchRows(rows) {
  const sort = state.watchSort || "added-desc";
  const list = [...rows];
  list.sort((a, b) => {
    if (sort === "name-asc") return String(a.itemName || "").localeCompare(String(b.itemName || ""));
    if (sort === "name-desc") return String(b.itemName || "").localeCompare(String(a.itemName || ""));
    if (sort === "added-asc") return watchAddedAt(a).localeCompare(watchAddedAt(b));
    if (
      sort === "margin-desc" ||
      sort === "vol-desc" ||
      sort === "stretch-desc" ||
      sort === "guide-desc" ||
      sort === "disc-desc"
    ) {
      const pa = a.itemId ? state.prices.get(Number(a.itemId)) : null;
      const pb = b.itemId ? state.prices.get(Number(b.itemId)) : null;
      const wa = a.itemId ? state.window24.get(Number(a.itemId)) : null;
      const wb = b.itemId ? state.window24.get(Number(b.itemId)) : null;
      if (sort === "vol-desc") return (wb?.volume || 0) - (wa?.volume || 0);
      const ga = state.guideByName.get(a.itemName);
      const gb = state.guideByName.get(b.itemName);
      if (sort === "guide-desc") {
        return (gb != null ? gb : -1e99) - (ga != null ? ga : -1e99);
      }
      if (sort === "disc-desc") {
        const da = guideDiscountPct(ga, pa?.low);
        const db_ = guideDiscountPct(gb, pb?.low);
        return (db_ != null ? db_ : -1e99) - (da != null ? da : -1e99);
      }
      const ca = marginContext(pa, wa, tax());
      const cb = marginContext(pb, wb, tax());
      if (sort === "stretch-desc") {
        return (cb.stretchPct != null ? cb.stretchPct : -1e99) - (ca.stretchPct != null ? ca.stretchPct : -1e99);
      }
      return (cb.margin != null ? cb.margin : -1e99) - (ca.margin != null ? ca.margin : -1e99);
    }
    // added-desc default
    return watchAddedAt(b).localeCompare(watchAddedAt(a));
  });
  return list;
}

function renderWatch() {
  const sortSel = $("#watch-sort");
  if (sortSel && sortSel.value !== state.watchSort) sortSel.value = state.watchSort;

  const rows = sortWatchRows(state.watch);
  const empty = $("#watch-empty");
  const wrap = $("#watch-table-wrap");
  if (!rows.length) {
    empty.classList.remove("hidden");
    wrap.classList.add("hidden");
    applyColVisibility("watch");
    return;
  }
  empty.classList.add("hidden");
  wrap.classList.remove("hidden");
  const tbody = $("#watch-table tbody");
  tbody.innerHTML = rows
    .map((w) => {
      const price = w.itemId ? state.prices.get(Number(w.itemId)) : null;
      const win = w.itemId ? state.window24.get(Number(w.itemId)) : null;
      const ctx = marginContext(price, win, tax());
      const lm = ctx.margin;
      const lim = itemLimit(w.itemId);
      const edge = lm != null && lim != null ? lm * lim : null;
      const title =
        ctx.avgHigh != null && ctx.avgLow != null
          ? `24h avg high/low ${formatGp(ctx.avgHigh)} / ${formatGp(ctx.avgLow)}`
          : "";
      const added = watchAddedAt(w);
      const guide = state.guideByName.get(w.itemName);
      const disc = guideDiscountPct(guide, price?.low);
      return `<tr>
        <td data-col="item">${itemLinkHtml(w.itemName, w.itemId)}</td>
        <td data-col="added" title="${escapeAttr(added)}">${added ? fmtDate(added) : "—"}</td>
        <td class="num" data-col="limit">${lim != null ? formatGp(lim) : "—"}</td>
        <td class="num" data-col="low">${price?.low != null ? formatGp(price.low) : "—"}</td>
        <td class="num" data-col="high">${price?.high != null ? formatGp(price.high) : "—"}</td>
        <td class="num" data-col="guide" title="Wiki GE Market Watch / guide price">${guide != null ? formatGp(guide) : "—"}</td>
        <td class="num ${disc == null ? "" : clsNum(disc)}" data-col="disc" title="(guide − low) / guide">${fmtStretch(disc)}</td>
        <td class="num ${lm == null ? "" : clsNum(lm)}" data-col="margin" title="${escapeAttr(title)}">${lm == null ? "—" : formatGp(lm, { signed: true })}</td>
        <td class="num ${ctx.avgMargin == null ? "" : clsNum(ctx.avgMargin)}" data-col="avg24" title="${escapeAttr(title)}">${ctx.avgMargin == null ? "—" : formatGp(ctx.avgMargin, { signed: true, compact: true })}</td>
        <td class="num ${ctx.marginDelta == null ? "" : clsNum(ctx.marginDelta)}" data-col="delta">${ctx.marginDelta == null ? "—" : formatGp(ctx.marginDelta, { signed: true, compact: true })}</td>
        <td class="num ${ctx.stretchPct == null ? "" : clsNum(ctx.stretchPct)}" data-col="stretch" title="Latest margin vs 24h-avg margin">${fmtStretch(ctx.stretchPct)}</td>
        <td class="num" data-col="vol">${win && win.volume != null ? formatGp(win.volume, { compact: true }) : "—"}</td>
        <td class="num ${edge == null ? "" : clsNum(edge)}" data-col="edge">${edge == null ? "—" : formatGp(edge, { signed: true, compact: true })}</td>
        <td data-col="note">${escapeHtml(w.note || "")}</td>
        <td data-col="acts">
          <button type="button" class="btn btn-sm" data-wqueue="${w.id}" title="Add queue bid">Queue</button>
          <button type="button" class="btn btn-sm btn-ghost" data-delw="${w.id}">✕</button>
        </td>
      </tr>`;
    })
    .join("");
  applyColVisibility("watch");
  tbody.querySelectorAll("[data-delw]").forEach((b) =>
    b.addEventListener("click", async () => {
      await db.del("watch", b.dataset.delw);
      await loadAll();
      renderView();
    })
  );
  tbody.querySelectorAll("[data-wqueue]").forEach((b) =>
    b.addEventListener("click", () => {
      const w = state.watch.find((x) => x.id === b.dataset.wqueue);
      if (!w) return;
      openQueueModal({
        itemName: w.itemName,
        itemId: w.itemId,
      });
    })
  );
}

function scoutFilterRawValues() {
  return {
    minMargin: $("#scout-min-margin")?.value ?? "100k",
    minVol: $("#scout-min-vol")?.value ?? "200",
    maxCap: $("#scout-max-cap")?.value ?? "",
    minLimit: $("#scout-min-limit")?.value ?? "1",
    sort: $("#scout-sort")?.value || "score",
    knownOnly: !!$("#scout-known")?.checked,
    saneOnly: $("#scout-sane") ? !!$("#scout-sane").checked : true,
    search: $("#scout-search")?.value ?? "",
  };
}

function applyScoutFilterRaw(v, { skipPersist } = {}) {
  if (!v || typeof v !== "object") return;
  if ($("#scout-min-margin") && v.minMargin != null) $("#scout-min-margin").value = String(v.minMargin);
  if ($("#scout-min-vol") && v.minVol != null) $("#scout-min-vol").value = String(v.minVol);
  if ($("#scout-max-cap") && v.maxCap != null) $("#scout-max-cap").value = String(v.maxCap);
  if ($("#scout-min-limit") && v.minLimit != null) $("#scout-min-limit").value = String(v.minLimit);
  if ($("#scout-sort") && v.sort) $("#scout-sort").value = String(v.sort);
  if ($("#scout-known")) $("#scout-known").checked = !!v.knownOnly;
  if ($("#scout-sane")) $("#scout-sane").checked = v.saneOnly !== false;
  if ($("#scout-search") && v.search != null) $("#scout-search").value = String(v.search);
  if (!skipPersist) persistScoutLast();
}

function persistScoutLast() {
  try {
    localStorage.setItem(SCOUT_LAST_KEY, JSON.stringify(scoutFilterRawValues()));
  } catch (_) {}
}

function loadScoutLast() {
  try {
    const raw = localStorage.getItem(SCOUT_LAST_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function loadScoutPresets() {
  try {
    const raw = localStorage.getItem(SCOUT_PRESETS_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((p) => p && typeof p.name === "string" && p.config) : [];
  } catch (_) {
    return [];
  }
}

function saveScoutPresets(list) {
  try {
    localStorage.setItem(SCOUT_PRESETS_KEY, JSON.stringify(list));
  } catch (_) {}
}

function syncScoutPresetSelect(selectedName) {
  const sel = $("#scout-preset");
  if (!sel) return;
  const presets = loadScoutPresets().slice().sort((a, b) => a.name.localeCompare(b.name));
  const cur = selectedName != null ? selectedName : sel.value;
  sel.innerHTML =
    `<option value="">—</option>` +
    presets.map((p) => `<option value="${escapeAttr(p.name)}">${escapeHtml(p.name)}</option>`).join("");
  if (cur && presets.some((p) => p.name === cur)) sel.value = cur;
  else sel.value = "";
}

function scoutFilterValues() {
  return {
    minMargin: parseMoney($("#scout-min-margin")?.value) || 0,
    minVolume: parseMoney($("#scout-min-vol")?.value) || 0,
    maxCapital: parseMoney($("#scout-max-cap")?.value),
    minLimit: parseMoney($("#scout-min-limit")?.value) || 0,
    sort: $("#scout-sort")?.value || "score",
    knownOnly: !!$("#scout-known")?.checked,
    saneOnly: $("#scout-sane") ? !!$("#scout-sane").checked : true,
  };
}

async function runScoutScan() {
  if (state.scoutBusy) return;
  state.scoutBusy = true;
  persistScoutLast();
  const meta = $("#scout-meta");
  if (meta) meta.textContent = "Scanning Wiki /latest + /24h…";
  try {
    await ensureMapping();
    state.mappingReady = true;
    const f = scoutFilterValues();
    const result = await buildScoutRows({
      taxRate: tax(),
      minMargin: f.minMargin,
      minVolume: f.minVolume,
      maxCapital: f.maxCapital,
      minLimit: f.minLimit,
      sort: f.sort,
      knownOnly: f.knownOnly,
      saneOnly: f.saneOnly,
      knownIds: knownItemIds(),
      limit: 200,
    });
    const rows = result.rows || result;
    if (result.window24) state.window24 = result.window24;
    if (result.guideByName) state.guideByName = result.guideByName;
    state.prices = await getPriceMap();
    state.scoutRows = rows;
    state.scoutScannedAt = new Date().toISOString();
    if (meta) {
      meta.textContent = `${rows.length} hits · ${fmtDate(state.scoutScannedAt)}`;
    }
    toast(`Scout: ${rows.length} candidates`, "ok");
  } catch (e) {
    if (meta) meta.textContent = `Scan failed: ${e.message}`;
    toast(`Scout failed: ${e.message}`, "error");
  } finally {
    state.scoutBusy = false;
    renderScout();
  }
}

function renderScout() {
  const empty = $("#scout-empty");
  const wrap = $("#scout-table-wrap");
  const q = ($("#scout-search")?.value || "").toLowerCase().trim();
  let rows = state.scoutRows || [];
  if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q));

  // Re-sort locally when sort dropdown changes without rescan
  const sort = $("#scout-sort")?.value || "score";
  rows = [...rows].sort((a, b) => {
    if (sort === "margin") return b.margin - a.margin;
    if (sort === "volume") return b.volume24h - a.volume24h;
    if (sort === "limitEdge") return b.limitEdge - a.limitEdge;
    if (sort === "stretch") {
      return (b.stretchPct != null ? b.stretchPct : -1e99) - (a.stretchPct != null ? a.stretchPct : -1e99);
    }
    if (sort === "avgMargin") {
      return (b.avgMargin != null ? b.avgMargin : -1e99) - (a.avgMargin != null ? a.avgMargin : -1e99);
    }
    if (sort === "disc") {
      return (b.discPct != null ? b.discPct : -1e99) - (a.discPct != null ? a.discPct : -1e99);
    }
    if (sort === "guide") {
      return (b.guide != null ? b.guide : -1e99) - (a.guide != null ? a.guide : -1e99);
    }
    return b.score - a.score;
  });

  if (!state.scoutScannedAt) {
    empty.classList.remove("hidden");
    empty.innerHTML = `<h2>No scout results yet</h2>
      <p>Click <strong>Scan market</strong> to pull Wiki /latest + /24h volume and rank candidates.</p>
      <button type="button" class="btn btn-primary" id="btn-scout-run-empty">↻ Scan market</button>`;
    $("#btn-scout-run-empty")?.addEventListener("click", () => runScoutScan());
    wrap.classList.add("hidden");
    applyColVisibility("scout");
    return;
  }
  if (!rows.length) {
    empty.classList.remove("hidden");
    empty.innerHTML = `<h2>No matches</h2>
      <p>Loosen min margin / volume, clear Known only, or rescan.</p>
      <button type="button" class="btn btn-primary" id="btn-scout-run-empty">↻ Scan market</button>`;
    $("#btn-scout-run-empty")?.addEventListener("click", () => runScoutScan());
    wrap.classList.add("hidden");
    applyColVisibility("scout");
    return;
  }
  empty.classList.add("hidden");
  wrap.classList.remove("hidden");
  const tbody = $("#scout-table tbody");
  tbody.innerHTML = rows
    .map((r) => {
      const avgTitle =
        r.avgHigh != null && r.avgLow != null
          ? `24h avg high/low ${formatGp(r.avgHigh)} / ${formatGp(r.avgLow)}`
          : "";
      return `<tr>
        <td data-col="item">${itemLinkHtml(r.name, r.itemId)}${r.known ? ' <span class="badge badge-holding">known</span>' : ""}</td>
        <td class="num" data-col="limit">${r.limit != null ? formatGp(r.limit) : "—"}</td>
        <td class="num" data-col="low">${formatGp(r.low)}</td>
        <td class="num" data-col="high">${formatGp(r.high)}</td>
        <td class="num" data-col="guide" title="Wiki GE Market Watch / guide price">${r.guide != null ? formatGp(r.guide) : "—"}</td>
        <td class="num" data-col="recent" title="24h volume-weighted avg of high/low trades">${r.recent != null ? formatGp(Math.round(r.recent)) : "—"}</td>
        <td class="num ${r.discPct == null ? "" : clsNum(r.discPct)}" data-col="disc" title="(guide − low) / guide — + means insta-sell below guide">${fmtStretch(r.discPct)}</td>
        <td class="num ${clsNum(r.margin)}" data-col="margin">${formatGp(r.margin, { signed: true })}</td>
        <td class="num ${r.avgMargin == null ? "" : clsNum(r.avgMargin)}" data-col="avg24" title="${escapeAttr(avgTitle)}">${r.avgMargin == null ? "—" : formatGp(r.avgMargin, { signed: true, compact: true })}</td>
        <td class="num ${r.marginDelta == null ? "" : clsNum(r.marginDelta)}" data-col="delta" title="Latest − 24h avg margin">${r.marginDelta == null ? "—" : formatGp(r.marginDelta, { signed: true, compact: true })}</td>
        <td class="num ${r.stretchPct == null ? "" : clsNum(r.stretchPct)}" data-col="stretch" title="(latest − avg) / |avg|">${fmtStretch(r.stretchPct)}</td>
        <td class="num" data-col="vol">${formatGp(r.volume24h, { compact: true })}</td>
        <td class="num" data-col="cap">${r.capitalFull != null ? formatGp(r.capitalFull, { compact: true }) : "—"}</td>
        <td class="num ${clsNum(r.limitEdge)}" data-col="edge">${formatGp(r.limitEdge, { signed: true, compact: true })}</td>
        <td class="num" data-col="score">${formatGp(Math.round(r.score), { compact: true })}</td>
        <td data-col="acts">
          ${watchToggleBtnHtml(
            { itemId: r.itemId, itemName: r.name },
            `data-scout-watch="${r.itemId}" data-name="${escapeAttr(r.name)}"`
          )}
          <button type="button" class="btn btn-sm btn-primary" data-scout-flip="${r.itemId}" data-name="${escapeAttr(r.name)}">Flip</button>
          <button type="button" class="btn btn-sm" data-scout-queue="${r.itemId}" data-name="${escapeAttr(r.name)}" title="Add queue bid">Queue</button>
        </td>
      </tr>`;
    })
    .join("");

  applyColVisibility("scout");

  tbody.querySelectorAll("[data-scout-watch]").forEach((b) =>
    b.addEventListener("click", async () => {
      await toggleWatchEntry({
        itemId: Number(b.dataset.scoutWatch),
        itemName: b.dataset.name,
      });
      await loadAll();
      renderView();
    })
  );
  tbody.querySelectorAll("[data-scout-flip]").forEach((b) =>
    b.addEventListener("click", () =>
      openNewFlipModal({
        itemName: b.dataset.name,
        itemId: Number(b.dataset.scoutFlip),
      })
    )
  );
  tbody.querySelectorAll("[data-scout-queue]").forEach((b) =>
    b.addEventListener("click", () => {
      openQueueModal({
        itemName: b.dataset.name,
        itemId: Number(b.dataset.scoutQueue),
      });
    })
  );
}

async function seedWatchFromLog() {
  let added = 0;
  const seen = new Set(
    state.watch.map((w) => (w.itemName || "").toLowerCase())
  );
  for (const f of state.flips) {
    const key = (f.itemName || "").toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const ok = await addWatchEntry({
      itemId: f.itemId,
      itemName: f.itemName,
      note: isMarginCheck(f) ? "from margin check" : "from flip log",
      quiet: true,
    });
    if (ok) added++;
  }
  await loadAll();
  renderView();
  toast(added ? `Added ${added} to watch` : "Watch already has your log items", "ok");
}

function renderLog() {
  const q = ($("#log-search").value || "").toLowerCase().trim();
  const from = $("#log-from").value;
  const to = $("#log-to").value;
  const status = $("#log-status").value;
  const wl = $("#log-wl").value;
  const kindFilter = state.logKind || "all";

  $$("#log-kind .seg-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.kind === kindFilter)
  );

  let rows = [...state.flips];
  rows = rows.filter((f) => {
    const kind = flipKind(f);
    if (kindFilter === "flip" && kind !== "flip") return false;
    if (kindFilter === "marginCheck" && kind !== "marginCheck") return false;
    if (q && !f.itemName.toLowerCase().includes(q)) return false;
    if (kind === "marginCheck") {
      // Margin checks ignore status / win-loss filters (they are notes, not trades).
      if (status !== "all" && status !== "closed") return false;
      if (wl !== "all") return false;
    } else {
      if (status !== "all" && f.status !== status) return false;
      const st = flipStats(f, lotsFor(f.id), tax());
      if (wl === "win" && !(f.status === "closed" && st.net > 0)) return false;
      if (wl === "loss" && !(f.status === "closed" && st.net < 0)) return false;
    }
    const d = dayKey(f.openedAt);
    if (from && d && d < from) return false;
    if (to && d && d > to) return false;
    return true;
  });
  rows = sortLogRows(rows);
  syncLogSortUi();

  const empty = $("#log-empty");
  const wrap = $("#log-table-wrap");
  if (!state.flips.length) {
    empty.classList.remove("hidden");
    wrap.classList.add("hidden");
    applyColVisibility("log");
    return;
  }
  empty.classList.add("hidden");
  wrap.classList.remove("hidden");

  const tbody = $("#log-table tbody");
  tbody.innerHTML = rows
    .map((f) => {
      if (isMarginCheck(f)) {
        const m = f.orgMargin;
        return `<tr data-fid="${f.id}">
          <td data-col="opened">${fmtDate(f.openedAt)}</td>
          <td data-col="item">${itemLinkHtml(f.itemName, f.itemId)}</td>
          <td data-col="kind"><span class="badge badge-margin">check</span></td>
          <td data-col="status"><span class="badge badge-closed">noted</span></td>
          <td class="num" data-col="buy">${f.orgInstaSell != null ? formatGp(f.orgInstaSell) : "—"}</td>
          <td class="num" data-col="qty">—</td>
          <td class="num" data-col="sell">${f.orgInstaBuy != null ? formatGp(f.orgInstaBuy) : "—"}</td>
          <td class="num" data-col="cost">—</td>
          <td class="num ${m == null ? "" : clsNum(m)}" data-col="net">${m == null ? "—" : formatGp(m, { signed: true })}</td>
          <td data-col="acts">${watchToggleBtnHtml({ itemId: f.itemId, itemName: f.itemName }, `data-log-watch="${f.id}"`)}</td>
        </tr>`;
      }
      const st = flipStats(f, lotsFor(f.id), tax());
      const sell = st.sells[0]?.price;
      const badge =
        f.writeOff || f.status === "cancelled"
          ? "cancelled"
          : f.status === "open"
            ? "open"
            : "closed";
      const hold = flipHoldMs(f);
      const holdTip =
        hold != null
          ? ` title="Hold ${formatDuration(hold)}${f.buyWaitMs != null ? ` · buy wait ${formatDuration(f.buyWaitMs)} · lifecycle ${formatDuration(flipLifecycleMs(f))}` : ""}"`
          : "";
      return `<tr data-fid="${f.id}">
        <td data-col="opened"${holdTip}>${fmtDate(f.openedAt)}${hold != null ? ` <span style="color:var(--text-mute);font-size:11px">${formatDuration(hold)}</span>` : ""}</td>
        <td data-col="item">${itemLinkHtml(f.itemName, f.itemId)}</td>
        <td data-col="kind"><span class="badge badge-flip">flip</span></td>
        <td data-col="status"><span class="badge badge-${badge}">${f.writeOff ? "write-off" : f.status}</span></td>
        <td class="num" data-col="buy">${st.avgBuy ? formatGp(st.avgBuy) : "—"}</td>
        <td class="num" data-col="qty">${st.boughtQty ? formatGp(st.boughtQty) : "—"}</td>
        <td class="num" data-col="sell">${sell != null ? formatGp(sell) : "—"}</td>
        <td class="num" data-col="cost">${st.cost ? formatGp(st.cost) : "—"}</td>
        <td class="num ${f.status === "closed" ? clsNum(st.net) : ""}" data-col="net">${f.status === "closed" ? formatGp(st.net, { signed: true }) : "—"}</td>
        <td data-col="acts">${watchToggleBtnHtml({ itemId: f.itemId, itemName: f.itemName }, `data-log-watch="${f.id}"`)}</td>
      </tr>`;
    })
    .join("");

  applyColVisibility("log");

  tbody.querySelectorAll("[data-log-watch]").forEach((b) =>
    b.addEventListener("click", async () => {
      const f = state.flips.find((x) => x.id === b.dataset.logWatch);
      if (!f) return;
      await toggleWatchEntry({ itemId: f.itemId, itemName: f.itemName });
      await loadAll();
      renderView();
    })
  );
}

function renderPlaybook() {
  const withPb = state.items.filter((i) => i.playbook);
  const empty = $("#playbook-empty");
  const wrap = $("#playbook-table-wrap");
  if (!withPb.length) {
    empty.classList.remove("hidden");
    wrap.classList.add("hidden");
    return;
  }
  empty.classList.add("hidden");
  wrap.classList.remove("hidden");
  const tbody = $("#playbook-table tbody");
  tbody.innerHTML = withPb
    .map((i) => {
      const pb = i.playbook || {};
      return `<tr>
        <td>${itemLinkHtml(i.name, i.itemId)}</td>
        <td>${escapeHtml(pb.targetMarginText || pb.targetMarginMin || "—")}</td>
        <td>${escapeHtml(String(pb.updateMinutes ?? "—"))}</td>
        <td>${escapeHtml(String(pb.nudge ?? "—"))}</td>
        <td><button type="button" class="btn btn-sm btn-ghost" data-delpb="${i.id}">✕</button></td>
      </tr>`;
    })
    .join("");
  tbody.querySelectorAll("[data-delpb]").forEach((b) =>
    b.addEventListener("click", async () => {
      const it = state.items.find((x) => x.id === b.dataset.delpb);
      if (!it) return;
      if (String(it.id).startsWith("wiki_")) {
        it.playbook = null;
        await db.put("items", it);
      } else {
        await db.del("items", it.id);
      }
      await loadAll();
      renderView();
    })
  );
}

function renderPnL() {
  const input = $("#pnl-date");
  if (!input.value) input.value = dayKey(new Date().toISOString());
  const day = input.value;
  const { cost, profit, margin, rows } = computePnL(day);
  // Realized cost = cost of closed flips that day (same as cost for MVP)
  $("#pnl-cost").textContent = formatGp(cost);
  $("#pnl-realized").textContent = formatGp(cost);
  const p = $("#pnl-profit");
  p.textContent = formatGp(profit, { signed: true });
  p.className = `strip-value ${clsNum(profit)}`;
  $("#pnl-margin").textContent = margin.toFixed(2) + "%";
  const tbody = $("#pnl-table tbody");
  tbody.innerHTML = rows
    .map(
      (r) => `<tr>
      <td>${itemLinkHtml(r.flip.itemName, r.flip.itemId)}</td>
      <td class="num">${formatGp(r.cost)}</td>
      <td class="num ${clsNum(r.net)}">${formatGp(r.net, { signed: true })}</td>
      <td class="num">${marginPct(r.cost, r.net).toFixed(2)}%</td>
    </tr>`
    )
    .join("");
}

function renderSettings() {
  const s = state.settings;
  $("#set-cash").value = s.cashOnHand ?? 0;
  $("#set-tax").value = s.geTaxRate ?? 0.02;
  $("#set-proxy").value = s.pricesProxyUrl || "";
  $("#backup-meta").textContent = s.lastBackupAt
    ? `Last backup: ${fmtDate(s.lastBackupAt)}`
    : "No backup exported yet.";
}

/* —— Modals —— */
let modalKeyHandler = null;

function closeModal() {
  if (modalKeyHandler) {
    document.removeEventListener("keydown", modalKeyHandler);
    modalKeyHandler = null;
  }
  $("#modal-root").innerHTML = "";
}

function showModal({ title, bodyHtml, footHtml, large, xl }) {
  if (modalKeyHandler) {
    document.removeEventListener("keydown", modalKeyHandler);
    modalKeyHandler = null;
  }
  const root = $("#modal-root");
  const size = xl ? "modal-xl" : large ? "modal-lg" : "";
  root.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal ${size}" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>${title}</h2>
          <button type="button" class="btn btn-sm btn-ghost" data-close>✕</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
        <div class="modal-foot">${footHtml || ""}</div>
      </div>
    </div>`;
  root.querySelector("[data-close]").addEventListener("click", closeModal);
  root.querySelector(".modal-backdrop").addEventListener("click", (e) => {
    if (e.target.classList.contains("modal-backdrop")) closeModal();
  });
  modalKeyHandler = (e) => {
    if (!$("#modal-root .modal")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeModal();
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (t && t.tagName === "BUTTON") return;
    if (t && t.tagName === "SELECT") return;
    const primary = root.querySelector(".modal-foot .btn-primary");
    if (!primary || primary.disabled) return;
    e.preventDefault();
    primary.click();
  };
  document.addEventListener("keydown", modalKeyHandler);
  const focusEl =
    root.querySelector(
      ".modal-body input:not([disabled]):not([type=hidden]), .modal-body select:not([disabled]), .modal-body textarea:not([disabled])"
    ) || root.querySelector(".modal-foot .btn-primary");
  try {
    focusEl?.focus();
  } catch (_) {}
  return root.querySelector(".modal");
}

function itemLinkHtml(itemName, itemId) {
  const idAttr = itemId != null && itemId !== "" ? String(itemId) : "";
  return `<button type="button" class="item-link" data-action="item-detail" data-item-id="${escapeAttr(idAttr)}" data-item-name="${escapeAttr(itemName)}">${escapeHtml(itemName)}</button>`;
}

function fmtTsSec(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return "—";
  return fmtDate(new Date(Number(sec) * 1000).toISOString());
}

function itemMatch(row, itemName, itemId) {
  if (itemId != null && row.itemId != null && Number(row.itemId) === Number(itemId)) return true;
  if (itemName && row.itemName && String(row.itemName).toLowerCase() === String(itemName).toLowerCase())
    return true;
  return false;
}

function buildItemYourHistory(itemName, itemId) {
  const queues = state.queue
    .filter((q) => itemMatch(q, itemName, itemId))
    .sort((a, b) => String(queueOpenedAt(b) || "").localeCompare(String(queueOpenedAt(a) || "")));
  const flips = state.flips
    .filter((f) => itemMatch(f, itemName, itemId))
    .sort((a, b) => String(b.openedAt || "").localeCompare(String(a.openedAt || "")));

  const realFlips = flips.filter((f) => !isMarginCheck(f));
  const mcs = flips.filter((f) => isMarginCheck(f));
  let wins = 0;
  let losses = 0;
  let net = 0;
  const capitals = [];
  const holds = [];
  const waits = [];
  realFlips.forEach((f) => {
    const st = flipStats(f, lotsFor(f.id), tax());
    if (f.status === "closed" && !f.writeOff) {
      net += st.net || 0;
      if (st.net > 0) wins++;
      else if (st.net < 0) losses++;
    }
    if (st.capitalLocked != null && st.capitalLocked > 0) capitals.push(st.capitalLocked);
    else if (st.cost != null && st.cost > 0) capitals.push(st.cost);
    const h = flipHoldMs(f);
    if (h != null && f.status === "closed") holds.push(h);
    if (f.buyWaitMs != null && Number.isFinite(Number(f.buyWaitMs))) waits.push(Number(f.buyWaitMs));
  });
  queues.forEach((q) => {
    if (q.status !== "open") {
      const w = queueWaitMs(q);
      if (w != null) waits.push(w);
    }
  });

  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const max = (arr) => (arr.length ? Math.max(...arr) : null);

  const queueRowsHtml = queues.length
    ? `<div style="margin-top:8px">
        <div class="hint" style="margin:0 0 4px;font-weight:600">Queue attempts</div>
        <div class="detail-hist-wrap" style="max-height:160px">
          <table class="data">
            <thead><tr><th>Opened</th><th>Closed</th><th>Wait</th><th class="num">Bid</th><th class="num">Filled</th><th>Status</th></tr></thead>
            <tbody>${queues
              .map(
                (q) => `<tr>
              <td>${fmtDate(queueOpenedAt(q))}</td>
              <td>${fmtDate(q.closedAt)}</td>
              <td>${formatDuration(queueWaitMs(q))}</td>
              <td class="num">${q.bidPrice != null ? formatGp(q.bidPrice) : "—"}</td>
              <td class="num">${formatGp(queueQtyFilled(q))}</td>
              <td>${queueBadge(q.status)}</td>
            </tr>`
              )
              .join("")}</tbody>
          </table>
        </div>
      </div>`
    : `<p class="hint" style="margin:8px 0 0">No queue attempts for this item.</p>`;

  const flipRowsHtml = flips.length
    ? `<div style="margin-top:10px">
        <div class="hint" style="margin:0 0 4px;font-weight:600">Flips &amp; margin checks</div>
        <div class="detail-hist-wrap" style="max-height:200px">
          <table class="data">
            <thead><tr><th>When</th><th>Kind</th><th>Status</th><th class="num">Buy / notes</th><th class="num">Net / margin</th><th>Hold</th></tr></thead>
            <tbody>${flips
              .map((f) => {
                if (isMarginCheck(f)) {
                  return `<tr>
                    <td>${fmtDate(f.openedAt)}</td>
                    <td><span class="badge badge-margin">check</span></td>
                    <td><span class="badge badge-closed">noted</span></td>
                    <td class="num">${f.orgInstaSell != null ? formatGp(f.orgInstaSell) : "—"} / ${f.orgInstaBuy != null ? formatGp(f.orgInstaBuy) : "—"}</td>
                    <td class="num ${f.orgMargin == null ? "" : clsNum(f.orgMargin)}">${f.orgMargin == null ? "—" : formatGp(f.orgMargin, { signed: true })}</td>
                    <td>—</td>
                  </tr>`;
                }
                const st = flipStats(f, lotsFor(f.id), tax());
                const badge =
                  f.writeOff || f.status === "cancelled"
                    ? "cancelled"
                    : f.status === "open"
                      ? "open"
                      : "closed";
                return `<tr>
                  <td>${fmtDate(f.openedAt)}</td>
                  <td><span class="badge badge-flip">flip</span></td>
                  <td><span class="badge badge-${badge}">${f.writeOff ? "write-off" : f.status}</span></td>
                  <td class="num">${st.avgBuy ? formatGp(st.avgBuy) : "—"} × ${st.boughtQty ? formatGp(st.boughtQty) : "—"}</td>
                  <td class="num ${f.status === "closed" ? clsNum(st.net) : ""}">${f.status === "closed" ? formatGp(st.net, { signed: true }) : "—"}</td>
                  <td>${formatDuration(flipHoldMs(f))}${f.buyWaitMs != null ? ` <span style="color:var(--text-mute)">+${formatDuration(f.buyWaitMs)}</span>` : ""}</td>
                </tr>`;
              })
              .join("")}</tbody>
          </table>
        </div>
      </div>`
    : `<p class="hint" style="margin:8px 0 0">No flips or margin checks for this item.</p>`;

  return {
    flipCount: realFlips.length,
    mcCount: mcs.length,
    queueCount: queues.length,
    wins,
    losses,
    net,
    avgCapital: avg(capitals),
    maxCapital: max(capitals),
    avgHoldMs: avg(holds),
    avgBuyWaitMs: avg(waits),
    queueRowsHtml,
    flipRowsHtml,
  };
}

async function openItemDetail(prefill = {}) {
  let itemName = (prefill.itemName || "").trim();
  let itemId = prefill.itemId != null && prefill.itemId !== "" ? Number(prefill.itemId) : null;
  if (!itemName && !itemId) return toast("No item", "error");

  if (!itemId && itemName) {
    try {
      const it = await resolveItemName(itemName);
      if (it?.itemId) itemId = it.itemId;
      if (it?.name) itemName = it.name;
    } catch (_) {}
  }
  if (itemId && !itemName) {
    const it = state.items.find((x) => Number(x.itemId) === Number(itemId));
    if (it) itemName = it.name;
  }

  let lookback = "24h";
  const yours = buildItemYourHistory(itemName, itemId);
  showModal({
    title: escapeHtml(itemName || `Item ${itemId}`),
    xl: true,
    bodyHtml: `
      <div class="detail-section" style="margin-top:0;padding-top:0;border-top:0">
        <h3>Your history</h3>
        <p class="hint" style="margin:0 0 8px">Local flips, margin checks, and queue attempts for this item — not Wiki GE.</p>
        <div class="detail-quote" id="id-yours-summary">
          <div><div class="label">Flips</div><div class="value">${yours.flipCount}</div></div>
          <div><div class="label">Win / loss</div><div class="value">${yours.wins} / ${yours.losses}</div></div>
          <div><div class="label">Net P&amp;L</div><div class="value ${clsNum(yours.net)}">${formatGp(yours.net, { signed: true })}</div></div>
          <div><div class="label">Capital (avg / max)</div><div class="value">${yours.avgCapital != null ? formatGp(Math.round(yours.avgCapital)) : "—"} / ${yours.maxCapital != null ? formatGp(yours.maxCapital) : "—"}</div></div>
          <div><div class="label">Avg hold</div><div class="value">${formatDuration(yours.avgHoldMs)}</div></div>
          <div><div class="label">Avg buy-wait</div><div class="value">${formatDuration(yours.avgBuyWaitMs)}</div></div>
          <div><div class="label">Queue attempts</div><div class="value">${yours.queueCount}</div></div>
          <div><div class="label">Margin checks</div><div class="value">${yours.mcCount}</div></div>
        </div>
        ${yours.queueRowsHtml}
        ${yours.flipRowsHtml}
      </div>
      <div class="detail-section">
        <h3>Wiki GE</h3>
        <p class="hint" style="margin:0 0 10px">
          Market observations (insta high/low windows). Points are period averages from <code>/timeseries</code>, not your trades.
        </p>
        <div class="detail-quote" id="id-quote">
          <div><div class="label">Insta sell (low)</div><div class="value" id="id-low">…</div></div>
          <div><div class="label">Insta buy (high)</div><div class="value" id="id-high">…</div></div>
          <div><div class="label">Post-tax margin</div><div class="value" id="id-margin">…</div></div>
          <div><div class="label">Guide</div><div class="value" id="id-guide">…</div></div>
          <div><div class="label">Disc % vs guide</div><div class="value" id="id-disc">…</div></div>
          <div><div class="label">24h vol</div><div class="value" id="id-vol">…</div></div>
          <div><div class="label">Limit</div><div class="value" id="id-limit">…</div></div>
          <div><div class="label">Recent mid</div><div class="value" id="id-recent">…</div></div>
        </div>
        <div class="toolbar" style="margin-bottom:8px;align-items:center">
          <div class="seg" id="id-lookback" role="tablist" aria-label="Lookback">
            <button type="button" class="seg-btn" data-lb="6h">6h</button>
            <button type="button" class="seg-btn active" data-lb="24h">24h</button>
            <button type="button" class="seg-btn" data-lb="7d">7d</button>
            <button type="button" class="seg-btn" data-lb="30d">30d</button>
          </div>
          <span class="hint" id="id-hist-meta" style="color:var(--text-mute)"></span>
        </div>
        <div class="detail-hist-wrap">
          <table class="data" id="id-hist">
            <thead>
              <tr>
                <th>Window</th>
                <th class="num">Avg low</th>
                <th class="num">Avg high</th>
                <th class="num">Vol</th>
                <th class="num">Post-tax mid-margin*</th>
              </tr>
            </thead>
            <tbody><tr><td colspan="5">Loading…</td></tr></tbody>
          </table>
        </div>
        <p class="hint" style="margin:8px 0 0">* Margin = afterTax(avg high) − avg low for that window (when both sides exist).</p>
      </div>
    `,
    footHtml: `
      <button type="button" class="btn" data-close>Close</button>
      <span id="id-watch-wrap">${watchToggleBtnHtml({ itemId, itemName }, 'id="id-watch"')}</span>
      <button type="button" class="btn" id="id-mc">Margin check</button>
      <button type="button" class="btn btn-primary" id="id-flip">New flip</button>
    `,
  });
  $("#modal-root [data-close]")?.addEventListener("click", closeModal);

  async function loadQuote() {
    if (itemId) {
      try {
        await refreshNeededPrices([itemId], { force: true });
        state.prices = await getPriceMap();
      } catch (_) {}
      if (!state.window24 || !state.window24.has(Number(itemId))) {
        try {
          state.window24 = await fetchWindow("/24h");
        } catch (_) {}
      }
      if (!state.guideByName || state.guideByName.size === 0) {
        try {
          state.guideByName = await fetchGuidePrices();
        } catch (_) {}
      }
    }
    const p = itemId ? state.prices.get(Number(itemId)) : null;
    const win = itemId ? state.window24.get(Number(itemId)) : null;
    const guide = state.guideByName.get(itemName);
    const lm = p ? liveMargin(p, tax()) : null;
    const disc = guideDiscountPct(guide, p?.low);
    const recent = recentTradeMid(win);
    $("#id-low").textContent = p?.low != null ? formatGp(p.low) : "—";
    $("#id-high").textContent = p?.high != null ? formatGp(p.high) : "—";
    const mEl = $("#id-margin");
    mEl.textContent = lm == null ? "—" : formatGp(lm, { signed: true });
    mEl.className = "value " + (lm == null ? "" : clsNum(lm));
    $("#id-guide").textContent = guide != null ? formatGp(guide) : "—";
    const dEl = $("#id-disc");
    dEl.textContent = fmtStretch(disc);
    dEl.className = "value " + (disc == null ? "" : clsNum(disc));
    $("#id-vol").textContent = win?.volume != null ? formatGp(win.volume, { compact: true }) : "—";
    const lim = itemLimit(itemId);
    $("#id-limit").textContent = lim != null ? formatGp(lim) : "—";
    $("#id-recent").textContent = recent != null ? formatGp(Math.round(recent)) : "—";
  }

  async function loadHist() {
    const tbody = $("#id-hist tbody");
    const meta = $("#id-hist-meta");
    $$("#id-lookback .seg-btn").forEach((b) =>
      b.classList.toggle("active", b.dataset.lb === lookback)
    );
    if (!itemId) {
      tbody.innerHTML = `<tr><td colspan="5">No Wiki item id — resolve the name first.</td></tr>`;
      if (meta) meta.textContent = "";
      return;
    }
    tbody.innerHTML = `<tr><td colspan="5">Loading ${lookback}…</td></tr>`;
    try {
      const ts = await fetchTimeseries(itemId, lookback);
      const step = ts.timestep ? `${ts.timestep}s steps` : "";
      const points = [...ts.points].reverse().slice(0, 80);
      if (meta) {
        meta.textContent =
          points.length < ts.points.length
            ? `Showing ${points.length} of ${ts.points.length} windows · ${step} · newest first`
            : `${ts.points.length} windows · ${step} · newest first`;
      }
      if (!points.length) {
        tbody.innerHTML = `<tr><td colspan="5">No timeseries points for this lookback.</td></tr>`;
        return;
      }
      tbody.innerHTML = points
        .map((pt) => {
          let mm = null;
          if (pt.avgHigh != null && pt.avgLow != null) {
            mm = orgMargin(pt.avgHigh, pt.avgLow, tax());
          }
          return `<tr>
            <td>${fmtTsSec(pt.timestamp)}</td>
            <td class="num">${pt.avgLow != null ? formatGp(Math.round(pt.avgLow)) : "—"}</td>
            <td class="num">${pt.avgHigh != null ? formatGp(Math.round(pt.avgHigh)) : "—"}</td>
            <td class="num">${formatGp(pt.volume, { compact: true })}</td>
            <td class="num ${mm == null ? "" : clsNum(mm)}">${mm == null ? "—" : formatGp(mm, { signed: true, compact: true })}</td>
          </tr>`;
        })
        .join("");
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="5">Failed: ${escapeHtml(e.message)}</td></tr>`;
      if (meta) meta.textContent = "";
    }
  }

  $$("#id-lookback .seg-btn").forEach((b) =>
    b.addEventListener("click", () => {
      lookback = b.dataset.lb || "24h";
      loadHist();
    })
  );
  function bindIdWatch() {
    $("#id-watch")?.addEventListener("click", async () => {
      await toggleWatchEntry({ itemId, itemName });
      await loadAll();
      const wrap = $("#id-watch-wrap");
      if (wrap) {
        wrap.innerHTML = watchToggleBtnHtml({ itemId, itemName }, 'id="id-watch"');
        bindIdWatch();
      }
    });
  }
  bindIdWatch();
  $("#id-mc")?.addEventListener("click", () => {
    const p = itemId ? state.prices.get(Number(itemId)) : null;
    closeModal();
    openMarginCheckModal({
      itemName,
      itemId,
      orgInstaSell: p?.low,
      orgInstaBuy: p?.high,
    });
  });
  $("#id-flip")?.addEventListener("click", () => {
    closeModal();
    openNewFlipModal({ itemName, itemId });
  });

  await loadQuote();
  await loadHist();
}

function openNewFlipModal(prefill = {}) {
  const waitHint =
    prefill.buyWaitMs != null
      ? `<p class="hint" style="margin:0 0 8px">Promoting from queue · buy wait ${formatDuration(prefill.buyWaitMs)} (separate from flip hold)</p>`
      : "";
  showModal({
    title: prefill._queuePromote ? "Promote queue → flip" : "New flip",
    bodyHtml: `
      ${waitHint}
      <div class="form-row suggest">
        <label>Item</label>
        <input type="text" id="nf-item" autocomplete="off" value="${escapeAttr(prefill.itemName || "")}" />
        <div class="suggest-list hidden" id="nf-suggest"></div>
      </div>
      <div class="quote-box" id="nf-quote">
        <div><div class="label">Insta sell (low)</div><div id="nf-low">—</div></div>
        <div><div class="label">Insta buy (high)</div><div id="nf-high">—</div></div>
        <div><div class="label">Post-tax margin</div><div id="nf-margin">—</div></div>
      </div>
      <div class="form-grid">
        <div class="form-row">
          <label>Buy price</label>
          <input type="text" id="nf-buy" inputmode="decimal" autocomplete="off" placeholder="e.g. 1040k" value="${prefill.bidPrice ?? ""}" />
        </div>
        <div class="form-row">
          <label>Quantity</label>
          <input type="text" id="nf-qty" inputmode="decimal" autocomplete="off" placeholder="e.g. 10k" value="${prefill.qtyBought || prefill.qty || ""}" />
        </div>
      </div>
      <input type="hidden" id="nf-itemid" value="${prefill.itemId || ""}" />
    `,
    footHtml: `
      <button type="button" class="btn" data-close>Cancel</button>
      <button type="button" class="btn btn-primary" id="nf-save">Open flip</button>
    `,
  });
  $("#modal-root [data-close]")?.addEventListener("click", closeModal);

  const itemInput = $("#nf-item");
  const suggest = $("#nf-suggest");
  let selected = null;

  async function updateQuote(item) {
    selected = item;
    if (item?.itemId) {
      $("#nf-itemid").value = item.itemId;
      try {
        await refreshNeededPrices([item.itemId], { force: true });
        state.prices = await getPriceMap();
      } catch (_) {}
      const p = state.prices.get(Number(item.itemId));
      if (p) {
        $("#nf-low").textContent = formatGp(p.low);
        $("#nf-high").textContent = formatGp(p.high);
        const m = liveMargin(p, tax());
        const el = $("#nf-margin");
        el.textContent = m == null ? "—" : formatGp(m, { signed: true });
        el.className = m == null ? "" : clsNum(m);
        if (!parseMoney($("#nf-buy").value) && p.low != null) $("#nf-buy").value = p.low;
      }
    }
  }

  bindItemSuggest(itemInput, suggest, {
    onPick: (hit) => updateQuote({ itemId: hit.itemId, name: hit.name }),
  });

  if (prefill.itemName) {
    resolveItemName(prefill.itemName).then((it) => {
      if (it) updateQuote(it);
    });
  }

  $("#nf-save").addEventListener("click", async () => {
    const name = itemInput.value.trim();
    const buy = parseMoney($("#nf-buy").value);
    const qty = parseMoney($("#nf-qty").value);
    if (!name) return toast("Item required", "error");
    if (buy == null || buy <= 0 || qty == null || qty <= 0) return toast("Buy price and qty required", "error");
    if (openFlips().length >= SLOT_COUNT) return toast("All 8 GE slots in use", "error");

    let itemId = $("#nf-itemid").value ? Number($("#nf-itemid").value) : null;
    if (!itemId) {
      const it = await resolveItemName(name);
      if (it) itemId = it.itemId;
    }
    const price = itemId ? state.prices.get(Number(itemId)) : null;
    const flipId = uid("flip");
    const now = new Date().toISOString();
    const flip = {
      id: flipId,
      kind: "flip",
      itemId,
      itemName: name,
      status: "open",
      openedAt: now,
      closedAt: null,
      orgInstaSell: price?.low ?? null,
      orgInstaBuy: price?.high ?? null,
      orgMargin: price ? liveMargin(price, tax()) : null,
      orgAvg: null,
      endingAvg: null,
      notes: null,
      importHash: null,
      writeOff: false,
      queueId: prefill.queueId || null,
      buyWaitMs: prefill.buyWaitMs != null ? Number(prefill.buyWaitMs) : null,
      source: prefill._queuePromote ? "queue" : "manual",
    };
    const lot = {
      id: uid("lot"),
      flipId,
      side: "buy",
      price: buy,
      qty,
      at: now,
    };
    await db.put("flips", flip);
    await db.put("lots", lot);
    if (prefill._queuePromote && prefill.queueId) {
      const q = state.queue.find((x) => x.id === prefill.queueId);
      if (q) {
        q.status = "promoted";
        q.closedAt = q.closedAt || now;
        q.qtyFilled = queueQtyFilled(q) || qty;
        q.promotedFlipId = flipId;
        await db.put("queue", q);
      }
    }
    // Reduce cash on hand by cost
    const cost = totalCost(qty, buy);
    await db.saveSettings({ cashOnHand: Math.max(0, (state.settings.cashOnHand || 0) - cost) });
    closeModal();
    await loadAll();
    setView("board");
    toast(
      prefill._queuePromote
        ? `Promoted ${name} · wait ${formatDuration(prefill.buyWaitMs)} → flip opened`
        : `Opened ${name}`,
      "ok"
    );
  });
}

function openFillModal(flip) {
  const st = flipStats(flip, lotsFor(flip.id), tax());
  const minTotal = st.soldQty || 0;
  showModal({
    title: `Update fill — ${escapeHtml(flip.itemName)}`,
    bodyHtml: `
      <p class="hint" style="margin:0">Current: ${formatGp(st.boughtQty)} bought · ${formatGp(st.soldQty)} sold · ${formatGp(st.avgBuy)} avg</p>
      <div class="seg" id="ff-mode" role="tablist" aria-label="Fill mode" style="margin: 10px 0">
        <button type="button" class="seg-btn active" data-mode="add">Add qty</button>
        <button type="button" class="seg-btn" data-mode="total">Set total</button>
      </div>
      <div class="form-grid">
        <div class="form-row">
          <label id="ff-qty-label">Additional qty</label>
          <input type="text" id="ff-qty" inputmode="decimal" autocomplete="off" placeholder="e.g. 10k" />
          <div class="hint" id="ff-qty-hint"></div>
        </div>
        <div class="form-row">
          <label>Buy price</label>
          <input type="text" id="ff-price" inputmode="decimal" autocomplete="off" placeholder="e.g. 1040k" value="${Math.round(st.avgBuy) || ""}" />
          <div class="hint" id="ff-price-hint">Used when adding qty</div>
        </div>
      </div>
    `,
    footHtml: `
      <button type="button" class="btn" data-close>Cancel</button>
      <button type="button" class="btn btn-primary" id="ff-save">Add buy lot</button>
    `,
  });
  $("#modal-root [data-close]").addEventListener("click", closeModal);

  let mode = "add";
  function setMode(next) {
    mode = next;
    $$("#ff-mode .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
    const label = $("#ff-qty-label");
    const hint = $("#ff-qty-hint");
    const priceHint = $("#ff-price-hint");
    const save = $("#ff-save");
    const qtyInput = $("#ff-qty");
    if (mode === "total") {
      label.textContent = "Total bought qty";
      hint.textContent =
        minTotal > 0
          ? `Must be ≥ ${formatGp(minTotal)} (already sold). Current ${formatGp(st.boughtQty)}.`
          : `Current ${formatGp(st.boughtQty)}. Sets absolute filled qty.`;
      priceHint.textContent = "Applied to any newly added qty";
      save.textContent = "Set total fill";
      if (!qtyInput.value) qtyInput.value = st.boughtQty || "";
    } else {
      label.textContent = "Additional qty";
      hint.textContent = "";
      priceHint.textContent = "Used when adding qty";
      save.textContent = "Add buy lot";
      if (parseMoney(qtyInput.value) === st.boughtQty) qtyInput.value = "";
    }
  }
  $$("#ff-mode .seg-btn").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));

  $("#ff-save").addEventListener("click", async () => {
    const raw = parseMoney($("#ff-qty").value);
    const price = parseMoney($("#ff-price").value);
    if (raw == null || raw < 0) return toast("Qty required", "error");

    if (mode === "add") {
      const qty = raw;
      if (!qty || price == null || price <= 0) return toast("Qty and price required", "error");
      await db.put("lots", {
        id: uid("lot"),
        flipId: flip.id,
        side: "buy",
        price,
        qty,
        at: new Date().toISOString(),
      });
      const cost = totalCost(qty, price);
      await db.saveSettings({ cashOnHand: Math.max(0, (state.settings.cashOnHand || 0) - cost) });
      closeModal();
      await loadAll();
      renderView();
      toast("Fill updated", "ok");
      return;
    }

    // Set total bought qty
    const target = Math.floor(raw);
    if (target < minTotal) {
      return toast(`Total can't be below sold qty (${formatGp(minTotal)})`, "error");
    }
    const delta = target - st.boughtQty;
    if (delta === 0) return toast("Already at that total", "");

    if (delta > 0) {
      if (price == null || price <= 0) return toast("Buy price required to add qty", "error");
      await db.put("lots", {
        id: uid("lot"),
        flipId: flip.id,
        side: "buy",
        price,
        qty: delta,
        at: new Date().toISOString(),
      });
      const cost = totalCost(delta, price);
      await db.saveSettings({ cashOnHand: Math.max(0, (state.settings.cashOnHand || 0) - cost) });
      closeModal();
      await loadAll();
      renderView();
      toast(`Fill set to ${formatGp(target)} (+${formatGp(delta)})`, "ok");
      return;
    }

    // Reduce bought qty: trim buy lots newest-first; refund cash
    let need = -delta;
    const buys = [...st.buys].sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
    let refund = 0;
    for (const lot of buys) {
      if (need <= 0) break;
      const q = Number(lot.qty) || 0;
      if (q <= 0) continue;
      if (q <= need) {
        need -= q;
        refund += totalCost(q, lot.price);
        await db.del("lots", lot.id);
      } else {
        const keep = q - need;
        refund += totalCost(need, lot.price);
        lot.qty = keep;
        await db.put("lots", lot);
        need = 0;
      }
    }
    if (need > 0) return toast("Couldn't reduce fill that far", "error");
    await db.saveSettings({ cashOnHand: (state.settings.cashOnHand || 0) + refund });
    closeModal();
    await loadAll();
    renderView();
    toast(`Fill set to ${formatGp(target)} (−${formatGp(-delta)})`, "ok");
  });
}

function openSellModal(flip) {
  const st = flipStats(flip, lotsFor(flip.id), tax());
  const price = flip.itemId ? state.prices.get(Number(flip.itemId)) : null;
  showModal({
    title: `Sell — ${escapeHtml(flip.itemName)}`,
    bodyHtml: `
      <p class="hint" style="margin:0">Remaining ${formatGp(st.remainingQty)} · avg buy ${formatGp(st.avgBuy)}</p>
      <div class="form-grid">
        <div class="form-row">
          <label>Sell price (pre-tax)</label>
          <input type="text" id="sf-price" inputmode="decimal" autocomplete="off" placeholder="e.g. 1.1m" value="${price?.high ?? ""}" />
        </div>
        <div class="form-row">
          <label>Quantity</label>
          <input type="text" id="sf-qty" inputmode="decimal" autocomplete="off" placeholder="e.g. 10k" value="${st.remainingQty}" />
        </div>
      </div>
      <div class="quote-box">
        <div><div class="label">After tax /ea</div><div id="sf-wtax">—</div></div>
        <div><div class="label">Est. net</div><div id="sf-net">—</div></div>
        <div><div class="label">Tax rate</div><div>${(tax() * 100).toFixed(1)}%</div></div>
      </div>
    `,
    footHtml: `
      <button type="button" class="btn" data-close>Cancel</button>
      <button type="button" class="btn btn-primary" id="sf-save">Confirm sell</button>
    `,
  });
  $("#modal-root [data-close]").addEventListener("click", closeModal);

  function recalc() {
    const price = parseMoney($("#sf-price").value) || 0;
    const qty = parseMoney($("#sf-qty").value) || 0;
    const w = afterTax(price, tax());
    $("#sf-wtax").textContent = formatGp(w);
    const net = qty * (w - st.avgBuy);
    const el = $("#sf-net");
    el.textContent = formatGp(net, { signed: true });
    el.className = clsNum(net);
  }
  $("#sf-price").addEventListener("input", recalc);
  $("#sf-qty").addEventListener("input", recalc);
  recalc();

  $("#sf-save").addEventListener("click", async () => {
    const price = parseMoney($("#sf-price").value);
    const qty = parseMoney($("#sf-qty").value);
    if (price == null || price <= 0 || qty == null || qty <= 0) return toast("Sell price and qty required", "error");
    if (qty > st.remainingQty) return toast("Qty exceeds remaining", "error");
    const now = new Date().toISOString();
    await db.put("lots", {
      id: uid("lot"),
      flipId: flip.id,
      side: "sell",
      price,
      qty,
      at: now,
      priceAfterTax: afterTax(price, tax()),
    });
    const proceeds = afterTax(price, tax()) * qty;
    const newCash = (state.settings.cashOnHand || 0) + proceeds;
    await db.saveSettings({ cashOnHand: newCash });

    const remaining = st.remainingQty - qty;
    if (remaining <= 0) {
      flip.status = "closed";
      flip.closedAt = now;
      await db.put("flips", flip);
    }
    closeModal();
    await loadAll();
    renderView();
    toast(remaining <= 0 ? "Flip closed" : "Partial sell recorded", "ok");
  });
}

async function writeOffFlip(flip) {
  if (!confirm(`Write off ${flip.itemName}? Remaining capital stays locked until you adjust cash.`)) return;
  flip.status = "cancelled";
  flip.writeOff = true;
  flip.closedAt = new Date().toISOString();
  flip.notes = (flip.notes ? flip.notes + " · " : "") + "Manual write-off";
  await db.put("flips", flip);
  await loadAll();
  renderView();
  toast("Written off", "ok");
}

async function promoteQueue(id) {
  const q = state.queue.find((x) => x.id === id);
  if (!q) return;
  const now = new Date().toISOString();
  const waitMs = queueWaitMs(q, q.closedAt || now);
  openNewFlipModal({
    itemName: q.itemName,
    itemId: q.itemId,
    bidPrice: q.bidPrice,
    qtyBought: queueQtyFilled(q) || q.qtyWanted || undefined,
    queueId: q.id,
    buyWaitMs: waitMs,
    _queuePromote: true,
  });
}

function openMarginCheckModal(prefill = {}) {
  showModal({
    title: "Margin check",
    bodyHtml: `
      <p class="hint" style="margin:0 0 10px">Notes insta-buy high / insta-sell low and post-tax margin.
        Does not use a GE slot, lock capital, or count in P&amp;L.</p>
      <div class="form-row suggest">
        <label>Item</label>
        <input type="text" id="mc-item" autocomplete="off" value="${escapeAttr(prefill.itemName || "")}" />
        <div class="suggest-list hidden" id="mc-suggest"></div>
      </div>
      <div class="form-grid">
        <div class="form-row">
          <label>Insta sell (low)</label>
          <input type="text" id="mc-low" inputmode="decimal" autocomplete="off" placeholder="e.g. 1040k" value="${prefill.orgInstaSell ?? ""}" />
        </div>
        <div class="form-row">
          <label>Insta buy (high)</label>
          <input type="text" id="mc-high" inputmode="decimal" autocomplete="off" placeholder="e.g. 1.1m" value="${prefill.orgInstaBuy ?? ""}" />
        </div>
      </div>
      <div class="quote-box" id="mc-quote">
        <div><div class="label">Post-tax margin</div><div id="mc-margin">—</div></div>
        <div><div class="label">Tax rate</div><div>${((tax() || 0) * 100).toFixed(1)}%</div></div>
      </div>
      <div class="form-row">
        <label>Notes (optional)</label>
        <textarea id="mc-notes" rows="2">${escapeHtml(prefill.notes || "")}</textarea>
      </div>
      <input type="hidden" id="mc-itemid" value="${prefill.itemId || ""}" />
      <div class="toolbar" style="margin-top:4px">
        <button type="button" class="btn btn-sm" id="mc-pull">Pull live high / low</button>
      </div>
    `,
    footHtml: `
      <button type="button" class="btn" data-close>Cancel</button>
      <button type="button" class="btn btn-primary" id="mc-save">Save check</button>
    `,
  });
  $("#modal-root [data-close]")?.addEventListener("click", closeModal);

  const itemInput = $("#mc-item");
  const suggest = $("#mc-suggest");

  function recalcMargin() {
    const lowEl = $("#mc-low");
    const highEl = $("#mc-high");
    const el = $("#mc-margin");
    if (!lowEl || !highEl || !el) return null;
    const low = parseMoney(lowEl.value);
    const high = parseMoney(highEl.value);
    if (low == null || high == null) {
      el.textContent = "—";
      el.className = "";
      return null;
    }
    const m = orgMargin(high, low, tax());
    el.textContent = formatGp(m, { signed: true });
    el.className = clsNum(m);
    return m;
  }

  async function applyLive(itemId) {
    if (!itemId) return;
    try {
      await refreshNeededPrices([itemId], { force: true });
      state.prices = await getPriceMap();
    } catch (_) {}
    const p = state.prices.get(Number(itemId));
    if (!p) return toast("No live price for item", "error");
    if (p.low != null && $("#mc-low")) $("#mc-low").value = p.low;
    if (p.high != null && $("#mc-high")) $("#mc-high").value = p.high;
    recalcMargin();
  }

  if (!itemInput || !$("#mc-low") || !$("#mc-high") || !$("#mc-save")) {
    console.error("RS3FT margin-check modal DOM incomplete");
    toast("Margin check UI failed to open — hard-refresh", "error");
    return;
  }

  $("#mc-low").addEventListener("input", recalcMargin);
  $("#mc-high").addEventListener("input", recalcMargin);
  $("#mc-pull")?.addEventListener("click", async () => {
    let itemId = $("#mc-itemid").value ? Number($("#mc-itemid").value) : null;
    if (!itemId) {
      const it = await resolveItemName(itemInput.value.trim());
      if (it?.itemId) {
        itemId = it.itemId;
        $("#mc-itemid").value = itemId;
      }
    }
    if (!itemId) return toast("Pick an item first", "error");
    await applyLive(itemId);
  });

  bindItemSuggest(itemInput, suggest, {
    onPick: async (hit) => {
      $("#mc-itemid").value = hit.itemId || "";
      if (hit.itemId) await applyLive(hit.itemId);
    },
  });

  if (prefill.itemName || prefill.itemId) {
    resolveItemName(prefill.itemName || "").then(async (it) => {
      if (it?.itemId) {
        $("#mc-itemid").value = it.itemId;
        if (prefill.orgInstaSell == null && prefill.orgInstaBuy == null) await applyLive(it.itemId);
        else recalcMargin();
      } else {
        recalcMargin();
      }
    });
  } else {
    recalcMargin();
  }

  $("#mc-save").addEventListener("click", async () => {
    const name = itemInput.value.trim();
    const low = parseMoney($("#mc-low").value);
    const high = parseMoney($("#mc-high").value);
    if (!name) return toast("Item required", "error");
    if (low == null || high == null) return toast("Insta sell and insta buy required", "error");
    let itemId = $("#mc-itemid").value ? Number($("#mc-itemid").value) : null;
    if (!itemId) {
      const it = await resolveItemName(name);
      if (it) itemId = it.itemId;
    }
    const now = new Date().toISOString();
    const m = orgMargin(high, low, tax());
    const rec = {
      id: uid("mc"),
      kind: "marginCheck",
      itemId,
      itemName: name,
      status: "closed",
      openedAt: now,
      closedAt: now,
      orgInstaSell: low,
      orgInstaBuy: high,
      orgMargin: m,
      orgAvg: null,
      endingAvg: null,
      notes: ($("#mc-notes").value || "").trim() || null,
      importHash: null,
      writeOff: false,
    };
    await db.put("flips", rec);
    closeModal();
    await loadAll();
    state.logKind = "marginCheck";
    setView("log");
    toast(`Margin check saved · ${formatGp(m, { signed: true })}`, "ok");
  });
}

/* —— Import / backup —— */
async function handleImportFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const results = [];
  for (const f of files) {
    try {
      const r = await importFile(f, f.name, tax());
      results.push(`${f.name}: ${r.kind} → ${JSON.stringify(r)}`);
    } catch (e) {
      results.push(`${f.name}: ERROR ${e.message}`);
    }
  }
  // Resolve item ids for imported names
  try {
    if (!state.mappingReady) {
      await ensureMapping();
      state.mappingReady = true;
    }
  } catch (_) {}
  await linkItemIds();
  await loadAll();
  renderView();
  const el = $("#import-result");
  if (el) el.textContent = results.join("\n");
  toast("Import finished", "ok");
}

async function linkItemIds() {
  const items = await db.getAll("items");
  const byKey = new Map(items.map((i) => [i.nameKey || i.name?.toLowerCase(), i]));
  const flips = await db.getAll("flips");
  const queue = await db.getAll("queue");
  const watch = await db.getAll("watch");
  const norm = (n) =>
    String(n || "")
      .toLowerCase()
      .replace(/['’]/g, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  for (const f of flips) {
    if (f.itemId) continue;
    const it = byKey.get(norm(f.itemName));
    if (it?.itemId) {
      f.itemId = it.itemId;
      await db.put("flips", f);
    }
  }
  for (const q of queue) {
    if (q.itemId) continue;
    const it = byKey.get(norm(q.itemName));
    if (it?.itemId) {
      q.itemId = it.itemId;
      await db.put("queue", q);
    }
  }
  for (const w of watch) {
    if (w.itemId) continue;
    const it = byKey.get(norm(w.itemName));
    if (it?.itemId) {
      w.itemId = it.itemId;
      await db.put("watch", w);
    }
  }
}

function exportCsv() {
  const headers = [
    "openedAt",
    "item",
    "kind",
    "status",
    "avgBuy",
    "qty",
    "sell",
    "cost",
    "net",
    "orgInstaSell",
    "orgInstaBuy",
    "orgMargin",
  ];
  const lines = [headers.join(",")];
  for (const f of [...state.flips].sort((a, b) => (b.openedAt || "").localeCompare(a.openedAt || ""))) {
    const kind = flipKind(f);
    if (kind === "marginCheck") {
      lines.push(
        [
          f.openedAt,
          csvEsc(f.itemName),
          "marginCheck",
          "noted",
          "",
          "",
          "",
          "",
          "",
          f.orgInstaSell ?? "",
          f.orgInstaBuy ?? "",
          f.orgMargin ?? "",
        ].join(",")
      );
      continue;
    }
    const st = flipStats(f, lotsFor(f.id), tax());
    lines.push(
      [
        f.openedAt,
        csvEsc(f.itemName),
        "flip",
        f.writeOff ? "write-off" : f.status,
        st.avgBuy,
        st.boughtQty,
        st.sells[0]?.price ?? "",
        st.cost,
        f.status === "closed" ? st.net : "",
        f.orgInstaSell ?? "",
        f.orgInstaBuy ?? "",
        f.orgMargin ?? "",
      ].join(",")
    );
  }
  downloadBlob(lines.join("\n"), "flip-log.csv", "text/csv");
}

function csvEsc(s) {
  const t = String(s ?? "");
  if (/[",\n]/.test(t)) return `"${t.replace(/"/g, '""')}"`;
  return t;
}

function downloadBlob(text, filename, type) {
  const blob = new Blob([text], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* —— Utils —— */
function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, "&#39;");
}
function fmtDate(iso, dayOnly = false) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  if (dayOnly) return d.toLocaleDateString();
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function refreshPrices({ force = false } = {}) {
  try {
    await refreshNeededPrices(null, { force });
    state.prices = await getPriceMap();
    try {
      state.window24 = await fetchWindow("/24h");
    } catch (_) {}
    try {
      state.guideByName = await fetchGuidePrices({ force });
    } catch (_) {}
    toast("Prices updated", "ok");
    renderView();
  } catch (e) {
    toast(`Price fetch failed: ${e.message}. Set a CORS proxy in Settings if needed.`, "error");
  }
}

/* —— Boot —— */
function onClickAction(e) {
  const t = e.target.closest("[data-action]");
  if (!t) return;
  // Allow item detail from modal content too; other actions stay in #app
  const inApp = document.getElementById("app")?.contains(t);
  const inModal = document.getElementById("modal-root")?.contains(t);
  if (!inApp && !inModal) return;
  const act = t.getAttribute("data-action");
  if (act === "margin-check") {
    if (!inApp) return;
    e.preventDefault();
    openMarginCheckModal();
  }
  if (act === "item-detail") {
    e.preventDefault();
    e.stopPropagation();
    openItemDetail({
      itemName: t.getAttribute("data-item-name") || "",
      itemId: t.getAttribute("data-item-id") || null,
    });
  }
}

function wire() {
  // Delegated handler so Margin check works even if a later bind throws,
  // and after HTML/JS cache mismatch on hard-reload of index only.
  document.addEventListener("click", onClickAction);

  $$("#nav [data-view], .rail-settings[data-view]").forEach((b) =>
    b.addEventListener("click", () => setView(b.dataset.view))
  );
  $("#brand-home")?.addEventListener("click", (e) => {
    e.preventDefault();
    setView("board");
  });
  try {
    if (localStorage.getItem(NAV_COLLAPSE_KEY) === "1") setNavCollapsed(true);
  } catch (_) {}
  $("#btn-nav-toggle")?.addEventListener("click", () => setNavCollapsed(true));
  $("#btn-nav-expand")?.addEventListener("click", () => setNavCollapsed(false));
  $("#btn-new-flip")?.addEventListener("click", () => openNewFlipModal());
  $("#btn-margin-check")?.addEventListener("click", () => openMarginCheckModal());
  $("#board-cta-new")?.addEventListener("click", () => openNewFlipModal());
  $("#board-cta-import")?.addEventListener("click", () => {
    setView("settings");
    $("#import-file")?.click();
  });
  $("#btn-refresh-prices")?.addEventListener("click", () => refreshPrices({ force: true }));
  $("#btn-add-queue")?.addEventListener("click", () => openQueueModal());
  $$("#queue-tab .seg-btn").forEach((b) =>
    b.addEventListener("click", () => {
      state.queueTab = b.dataset.qtab || "active";
      closeAllColMenus();
      renderQueue();
    })
  );
  $("#btn-add-watch")?.addEventListener("click", () => openWatchModal());
  $("#btn-watch-seed")?.addEventListener("click", () => seedWatchFromLog());
  $("#watch-sort")?.addEventListener("change", (e) => {
    state.watchSort = e.target.value || "added-desc";
    renderWatch();
  });
  $("#btn-add-playbook")?.addEventListener("click", () => openPlaybookModal());
  $("#btn-export-csv")?.addEventListener("click", exportCsv);
  $("#btn-scout-run")?.addEventListener("click", () => runScoutScan());
  $("#btn-scout-run-empty")?.addEventListener("click", () => runScoutScan());
  ["scout-min-margin", "scout-min-vol", "scout-max-cap", "scout-min-limit"].forEach((id) => {
    $(`#${id}`)?.addEventListener("change", () => {
      persistScoutLast();
      if (state.scoutScannedAt) runScoutScan();
    });
  });
  $("#scout-sort")?.addEventListener("change", () => {
    persistScoutLast();
    renderScout();
  });
  $("#scout-known")?.addEventListener("change", () => {
    persistScoutLast();
    if (state.scoutScannedAt) runScoutScan();
  });
  $("#scout-sane")?.addEventListener("change", () => {
    persistScoutLast();
    if (state.scoutScannedAt) runScoutScan();
  });
  $("#scout-search")?.addEventListener("input", () => {
    persistScoutLast();
    renderScout();
  });
  syncScoutPresetSelect();
  $("#scout-preset")?.addEventListener("change", () => {
    const name = $("#scout-preset")?.value;
    if (!name) return;
    const preset = loadScoutPresets().find((p) => p.name === name);
    if (!preset) return;
    applyScoutFilterRaw(preset.config);
    if (state.scoutScannedAt) runScoutScan();
    else renderScout();
    toast(`Loaded preset “${name}”`, "ok");
  });
  $("#btn-scout-preset-save")?.addEventListener("click", () => {
    const existing = $("#scout-preset")?.value || "";
    const name = (prompt("Preset name", existing) || "").trim();
    if (!name) return;
    const list = loadScoutPresets();
    const config = scoutFilterRawValues();
    const idx = list.findIndex((p) => p.name.toLowerCase() === name.toLowerCase());
    if (idx >= 0) list[idx] = { name: list[idx].name, config };
    else list.push({ name, config });
    saveScoutPresets(list);
    syncScoutPresetSelect(idx >= 0 ? list[idx].name : name);
    persistScoutLast();
    toast(`Saved preset “${idx >= 0 ? list[idx].name : name}”`, "ok");
  });
  $("#btn-scout-preset-rename")?.addEventListener("click", () => {
    const cur = $("#scout-preset")?.value;
    if (!cur) return toast("Select a preset first", "error");
    const next = (prompt("Rename preset", cur) || "").trim();
    if (!next || next === cur) return;
    const list = loadScoutPresets();
    if (list.some((p) => p.name.toLowerCase() === next.toLowerCase() && p.name !== cur)) {
      return toast("A preset with that name already exists", "error");
    }
    const hit = list.find((p) => p.name === cur);
    if (!hit) return;
    hit.name = next;
    saveScoutPresets(list);
    syncScoutPresetSelect(next);
    toast(`Renamed to “${next}”`, "ok");
  });
  $("#btn-scout-preset-del")?.addEventListener("click", () => {
    const cur = $("#scout-preset")?.value;
    if (!cur) return toast("Select a preset first", "error");
    if (!confirm(`Delete preset “${cur}”?`)) return;
    saveScoutPresets(loadScoutPresets().filter((p) => p.name !== cur));
    syncScoutPresetSelect("");
    toast(`Deleted “${cur}”`, "ok");
  });
  document.addEventListener("click", (e) => {
    const toggle = e.target.closest("[data-col-toggle]");
    if (toggle) {
      e.preventDefault();
      const menu = toggle.closest(".col-menu");
      if (menu) openColMenu(menu);
      return;
    }
    if (!e.target.closest(".col-menu")) closeAllColMenus();
  });
  $$("#log-kind .seg-btn").forEach((b) =>
    b.addEventListener("click", () => {
      state.logKind = b.dataset.kind || "all";
      renderLog();
    })
  );
  ["log-search", "log-from", "log-to", "log-status", "log-wl"].forEach((id) => {
    $(`#${id}`)?.addEventListener("input", () => renderLog());
    $(`#${id}`)?.addEventListener("change", () => renderLog());
  });
  $("#log-sort")?.addEventListener("change", (e) => {
    setLogSort(e.target.value || LOG_SORT_DEFAULT);
    renderLog();
  });
  $("#log-table")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-log-sort]");
    if (!btn || !btn.closest("#log-table")) return;
    e.preventDefault();
    toggleLogSortKey(btn.dataset.logSort);
    renderLog();
  });
  $("#pnl-date")?.addEventListener("change", () => renderPnL());

  $("#btn-save-settings")?.addEventListener("click", async () => {
    const cash = parseMoney($("#set-cash").value) || 0;
    const geTaxRate = Number($("#set-tax").value);
    const pricesProxyUrl = $("#set-proxy").value.trim();
    if (!Number.isFinite(geTaxRate) || geTaxRate < 0 || geTaxRate > 0.2) {
      return toast("Tax rate must be between 0 and 0.2", "error");
    }
    await db.saveSettings({ cashOnHand: cash, geTaxRate, pricesProxyUrl, slotCount: SLOT_COUNT });
    await loadAll();
    renderView();
    toast("Settings saved", "ok");
  });

  $("#import-file")?.addEventListener("change", async (e) => {
    await handleImportFiles(e.target.files);
    e.target.value = "";
  });

  $("#btn-import-samples")?.addEventListener("click", async () => {
    const names = ["FLIP_LOG.html", "OVN_FLIP.html", "WATCH_LIST.html", "FLIPPING.html"];
    const results = [];
    for (const name of names) {
      try {
        const res = await fetch("samples/" + name);
        if (!res.ok) throw new Error("HTTP " + res.status);
        const text = await res.text();
        const blob = new Blob([text], { type: "text/html" });
        const file = new File([blob], name, { type: "text/html" });
        const r = await importFile(file, name, tax());
        results.push(name + ": " + r.kind + " → imported " + (r.imported || 0) +
          (r.writeOffs != null ? (" (write-offs " + r.writeOffs + ", closed " + r.closed + ")") : ""));
      } catch (e) {
        results.push(name + ": ERROR " + e.message);
      }
    }
    try { await ensureMapping(); } catch (_) {}
    await linkItemIds();
    await loadAll();
    renderView();
    const el = $("#import-result");
    if (el) el.textContent = results.join("\n");
    toast("Sample import finished", "ok");
    setView("log");
  });

  $("#btn-export-json")?.addEventListener("click", async () => {
    const data = await db.exportBackup();
    await db.saveSettings({ lastBackupAt: data.exportedAt });
    downloadBlob(JSON.stringify(data, null, 2), `rs3-flip-backup-${dayKey(data.exportedAt)}.json`, "application/json");
    await loadAll();
    renderSettings();
    toast("Backup exported", "ok");
  });

  $("#import-json")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      await db.importBackup(data, { replace: true });
      await loadAll();
      renderView();
      toast("Backup restored", "ok");
    } catch (err) {
      toast(`Import failed: ${err.message}`, "error");
    }
    e.target.value = "";
  });

  $("#btn-load-mapping")?.addEventListener("click", async () => {
    try {
      const r = await ensureMapping({ force: true });
      state.mappingReady = true;
      await linkItemIds();
      await loadAll();
      const meta = $("#prices-meta");
      if (meta) meta.textContent = `Mapping: ${r.count} items${r.cached ? " (cached)" : ""}`;
      toast("Mapping loaded", "ok");
    } catch (e) {
      const meta = $("#prices-meta");
      if (meta) meta.textContent = `Mapping failed: ${e.message}`;
      toast(e.message, "error");
    }
  });

  $("#btn-test-prices")?.addEventListener("click", async () => {
    try {
      await refreshPrices({ force: true });
      const meta = $("#prices-meta");
      if (meta) meta.textContent = `Latest OK — ${state.prices.size} prices cached`;
    } catch (e) {
      const meta = $("#prices-meta");
      if (meta) meta.textContent = String(e.message);
    }
  });
}

function openQueueModal(prefill = {}) {
  showModal({
    title: "Add queue bid",
    bodyHtml: `
      <div class="form-row suggest">
        <label>Item</label>
        <input type="text" id="q-item" autocomplete="off" value="${escapeAttr(prefill.itemName || "")}" />
        <div class="suggest-list hidden" id="q-suggest"></div>
      </div>
      <input type="hidden" id="q-itemid" value="${prefill.itemId || ""}" />
      <div class="form-grid">
        <div class="form-row"><label>Avg price</label><input type="text" id="q-avg" inputmode="decimal" autocomplete="off" placeholder="e.g. 1.1m" value="${prefill.avgPrice ?? ""}" /></div>
        <div class="form-row"><label>Bid price</label><input type="text" id="q-bid" inputmode="decimal" autocomplete="off" placeholder="e.g. 1040k" value="${prefill.bidPrice ?? ""}" /></div>
        <div class="form-row"><label>Qty wanted</label><input type="text" id="q-want" inputmode="decimal" autocomplete="off" placeholder="e.g. 10k" value="${prefill.qtyWanted ?? ""}" /></div>
        <div class="form-row"><label>Qty bought</label><input type="text" id="q-bought" inputmode="decimal" autocomplete="off" value="${prefill.qtyBought ?? 0}" /></div>
      </div>
      <div class="quote-box" id="q-quote">
        <div><div class="label">Insta sell (low)</div><div id="q-low">—</div></div>
        <div><div class="label">Insta buy (high)</div><div id="q-high">—</div></div>
        <div><div class="label">Post-tax margin</div><div id="q-margin">—</div></div>
      </div>
    `,
    footHtml: `<button type="button" class="btn" data-close>Cancel</button>
      <button type="button" class="btn btn-primary" id="q-save">Add</button>`,
  });
  $("#modal-root [data-close]").addEventListener("click", closeModal);

  async function applyQueueQuote(itemId) {
    if (!itemId) return;
    try {
      await refreshNeededPrices([itemId], { force: true });
      state.prices = await getPriceMap();
    } catch (_) {}
    const p = state.prices.get(Number(itemId));
    if (!p) return;
    $("#q-low").textContent = p.low != null ? formatGp(p.low) : "—";
    $("#q-high").textContent = p.high != null ? formatGp(p.high) : "—";
    const m = liveMargin(p, tax());
    const el = $("#q-margin");
    if (el) {
      el.textContent = m == null ? "—" : formatGp(m, { signed: true });
      el.className = m == null ? "" : clsNum(m);
    }
    if (!parseMoney($("#q-bid").value) && p.low != null) $("#q-bid").value = p.low;
    if (!parseMoney($("#q-avg").value) && p.high != null) $("#q-avg").value = p.high;
  }

  bindItemSuggest($("#q-item"), $("#q-suggest"), {
    onPick: async (hit) => {
      $("#q-itemid").value = hit.itemId || "";
      if (hit.itemId) await applyQueueQuote(hit.itemId);
    },
  });

  if (prefill.itemId) {
    applyQueueQuote(Number(prefill.itemId));
  } else if (prefill.itemName) {
    resolveItemName(prefill.itemName).then((it) => {
      if (!it?.itemId) return;
      $("#q-itemid").value = it.itemId;
      applyQueueQuote(it.itemId);
    });
  }

  $("#q-save").addEventListener("click", async () => {
    const itemName = $("#q-item").value.trim();
    if (!itemName) return toast("Item required", "error");
    let itemId = $("#q-itemid").value ? Number($("#q-itemid").value) : null;
    if (!itemId) {
      const it = await resolveItemName(itemName);
      itemId = it?.itemId ?? null;
    }
    const qtyBought = parseMoney($("#q-bought").value) || 0;
    const now = new Date().toISOString();
    const filled = qtyBought > 0;
    await db.put("queue", {
      id: uid("queue"),
      itemId,
      itemName,
      date: now,
      openedAt: now,
      closedAt: filled ? now : null,
      avgPrice: parseMoney($("#q-avg").value),
      bidPrice: parseMoney($("#q-bid").value),
      qtyWanted: parseMoney($("#q-want").value),
      qtyBought,
      qtyFilled: qtyBought,
      status: filled ? "filled" : "open",
    });
    closeModal();
    await loadAll();
    if (filled) state.queueTab = "history";
    renderView();
  });
}

function openWatchModal() {
  showModal({
    title: "Add watch",
    bodyHtml: `
      <div class="form-row suggest">
        <label>Item</label>
        <input type="text" id="w-item" autocomplete="off" />
        <div class="suggest-list hidden" id="w-suggest"></div>
      </div>
      <input type="hidden" id="w-itemid" value="" />
      <div class="form-row"><label>Note</label><textarea id="w-note" rows="2"></textarea></div>
      <div class="form-row"><label>Wiki URL</label><input type="text" id="w-wiki" /></div>
    `,
    footHtml: `<button type="button" class="btn" data-close>Cancel</button>
      <button type="button" class="btn btn-primary" id="w-save">Add</button>`,
  });
  $("#modal-root [data-close]").addEventListener("click", closeModal);
  bindItemSuggest($("#w-item"), $("#w-suggest"), {
    onPick: (hit) => {
      $("#w-itemid").value = hit.itemId || "";
    },
  });
  $("#w-save").addEventListener("click", async () => {
    const itemName = $("#w-item").value.trim();
    if (!itemName) return toast("Item required", "error");
    let itemId = $("#w-itemid").value ? Number($("#w-itemid").value) : null;
    if (!itemId) {
      const it = await resolveItemName(itemName);
      itemId = it?.itemId ?? null;
    }
    const ok = await addWatchEntry({ itemId, itemName, note: $("#w-note").value.trim() });
    if (!ok) return;
    const row = findWatchEntry({ itemId, itemName });
    if (row && $("#w-wiki").value.trim()) {
      row.wikiUrl = $("#w-wiki").value.trim();
      await db.put("watch", row);
    }
    closeModal();
    await loadAll();
    renderView();
  });
}

function openPlaybookModal() {
  showModal({
    title: "Add playbook entry",
    bodyHtml: `
      <div class="form-row"><label>Item</label><input type="text" id="p-item" /></div>
      <div class="form-row"><label>Target margin</label><input type="text" id="p-margin" placeholder="1.5m - 3m" /></div>
      <div class="form-row"><label>Update time (min)</label><input type="text" id="p-time" placeholder="60+" /></div>
      <div class="form-row"><label>Nudge</label><input type="text" id="p-nudge" placeholder="100k - 300k" /></div>
    `,
    footHtml: `<button type="button" class="btn" data-close>Cancel</button>
      <button type="button" class="btn btn-primary" id="p-save">Add</button>`,
  });
  $("#modal-root [data-close]").addEventListener("click", closeModal);
  $("#p-save").addEventListener("click", async () => {
    const name = $("#p-item").value.trim();
    if (!name) return toast("Item required", "error");
    const it = await resolveItemName(name);
    const playbook = {
      targetMarginText: $("#p-margin").value.trim(),
      updateMinutes: $("#p-time").value.trim(),
      nudge: $("#p-nudge").value.trim(),
    };
    if (it) {
      it.playbook = playbook;
      await db.put("items", it);
    } else {
      await db.put("items", {
        id: uid("item"),
        itemId: null,
        name,
        playbook,
      });
    }
    closeModal();
    await loadAll();
    renderView();
  });
}

async function boot() {
  state.logSort = loadLogSort();
  try {
    wire();
  } catch (e) {
    console.error("RS3FT wire failed", e);
    try {
      toast("UI wiring failed — hard-refresh (Ctrl+Shift+R)", "error");
    } catch (_) {}
  }
  try {
    const last = loadScoutLast();
    if (last) applyScoutFilterRaw(last, { skipPersist: true });
    syncScoutPresetSelect();
  } catch (_) {}
  try {
    await db.migrateFlipKinds();
  } catch (_) {}
  try {
    await db.migrateQueueLifecycle();
  } catch (_) {}
  try {
    await loadAll();
    renderView();
  } catch (e) {
    console.error("RS3FT load failed", e);
    try {
      toast(`Load failed: ${e.message}`, "error");
    } catch (_) {}
  }

  // Soft-load mapping + prices in background
  ensureMapping()
    .then(async () => {
      state.mappingReady = true;
      await linkItemIds();
      await loadAll();
      if (["board", "watch", "queue", "scout"].includes(state.view)) renderView();
    })
    .catch(() => {});
  refreshNeededPrices()
    .then(async () => {
      state.prices = await getPriceMap();
      renderStrip();
      if (["board", "watch", "queue", "scout"].includes(state.view)) renderView();
    })
    .catch(() => {});
}

// Expose for console / cache debugging
M.openMarginCheckModal = openMarginCheckModal;

boot();
})();
