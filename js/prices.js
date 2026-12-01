/** RS3 Wiki Real-time Prices API client. */
(function (global) {
  const M = global.RS3FT;
  const db = M.db;
  const WIKI_BASE = "https://prices.runescape.wiki/api/v2/rs";
  const GE_PRICES_URL = "https://runescape.wiki/w/Module:GEPrices/data.json?action=raw";
  const MAPPING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const LATEST_TTL_MS = 60 * 1000;
  const GUIDE_TTL_MS = 60 * 60 * 1000;
  let guideCache = null; // { fetchedAt, byName: Map }

  async function apiUrl(path) {
    const settings = await db.getSettings();
    const proxy = (settings.pricesProxyUrl || "").replace(/\/$/, "");
    if (proxy) return proxy + (path.charAt(0) === "/" ? path : "/" + path);
    return WIKI_BASE + (path.charAt(0) === "/" ? path : "/" + path);
  }

  async function fetchJson(path) {
    const url = await apiUrl(path);
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error("Wiki API " + res.status + ": " + path);
    return res.json();
  }

  function normalizeName(name) {
    return String(name || "").toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  }

  async function ensureMapping(opts) {
    opts = opts || {};
    const force = !!opts.force;
    const meta = await db.get("meta", "mapping");
    const now = Date.now();
    if (!force && meta && meta.fetchedAt && now - meta.fetchedAt < MAPPING_TTL_MS) {
      const items = await db.getAll("items");
      if (items.filter(function (i) { return i.itemId != null; }).length > 100) {
        return { cached: true, count: items.length };
      }
    }
    const data = await fetchJson("/mapping");
    const list = Array.isArray(data) ? data : (data && data.data) || [];
    const records = list.map(function (it) {
      return {
        id: "wiki_" + it.id,
        wikiId: it.id,
        itemId: it.id,
        name: it.name,
        limit: it.limit != null ? it.limit : null,
        icon: it.icon || null,
        members: it.members != null ? it.members : null,
        notes: null,
        playbook: null,
        nameKey: normalizeName(it.name)
      };
    });
    const existing = await db.getAll("items");
    const playbookByKey = {};
    existing.forEach(function (e) {
      if (e.playbook) playbookByKey[normalizeName(e.name)] = e.playbook;
    });
    records.forEach(function (r) {
      if (playbookByKey[r.nameKey]) r.playbook = playbookByKey[r.nameKey];
    });
    const wikiKeys = {};
    records.forEach(function (r) { wikiKeys[r.nameKey] = true; });
    const orphans = existing.filter(function (e) {
      return e.playbook && !wikiKeys[normalizeName(e.name)] && String(e.id).indexOf("item_") === 0;
    });
    await db.putMany("items", records.concat(orphans));
    await db.put("meta", { id: "mapping", fetchedAt: now, count: records.length });
    return { cached: false, count: records.length };
  }

  async function searchItems(query, limit) {
    limit = limit || 12;
    const q = normalizeName(query);
    if (!q || q.length < 2) return [];
    const items = await db.getAll("items");
    const scored = [];
    items.forEach(function (it) {
      const key = it.nameKey || normalizeName(it.name);
      if (!key) return;
      let score = 0;
      if (key === q) score = 100;
      else if (key.indexOf(q) === 0) score = 80;
      else if (key.indexOf(q) >= 0) score = 50;
      else return;
      scored.push({ score: score, item: it });
    });
    scored.sort(function (a, b) {
      return b.score - a.score || a.item.name.localeCompare(b.item.name);
    });
    return scored.slice(0, limit).map(function (s) { return s.item; });
  }

  async function resolveItemName(name) {
    const key = normalizeName(name);
    const items = await db.getAll("items");
    let best = null, bestScore = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const k = it.nameKey || normalizeName(it.name);
      if (k === key) return it;
      if (k.indexOf(key) === 0 && 80 > bestScore) { best = it; bestScore = 80; }
      else if (k.indexOf(key) >= 0 && 50 > bestScore) { best = it; bestScore = 50; }
    }
    return best;
  }

  async function fetchLatest(ids) {
    const path = ids && ids.length === 1 ? "/latest?id=" + ids[0] : "/latest";
    const data = await fetchJson(path);
    const map = (data && data.data) || data || {};
    const now = Date.now();
    const snaps = [];
    Object.keys(map).forEach(function (id) {
      const v = map[id];
      if (!v || typeof v !== "object") return;
      snaps.push({
        id: "price_" + id,
        itemId: Number(id),
        high: v.high != null ? v.high : null,
        low: v.low != null ? v.low : null,
        highTime: v.highTime != null ? v.highTime : null,
        lowTime: v.lowTime != null ? v.lowTime : null,
        fetchedAt: now
      });
    });
    if (snaps.length) await db.putMany("prices", snaps);
    await db.put("meta", { id: "latest", fetchedAt: now, count: snaps.length });
    return snaps;
  }

  /** Window aggregate: /5m, /1h, or /24h → Map<itemId, {avgHigh, avgLow, highVol, lowVol, volume}> */
  async function fetchWindow(path) {
    path = path || "/24h";
    if (path.charAt(0) !== "/") path = "/" + path;
    const data = await fetchJson(path);
    const map = (data && data.data) || data || {};
    const out = new Map();
    Object.keys(map).forEach(function (id) {
      const v = map[id];
      if (!v || typeof v !== "object") return;
      const highVol = Number(v.highPriceVolume) || 0;
      const lowVol = Number(v.lowPriceVolume) || 0;
      out.set(Number(id), {
        avgHigh: v.avgHighPrice != null ? Number(v.avgHighPrice) : null,
        avgLow: v.avgLowPrice != null ? Number(v.avgLowPrice) : null,
        highVol: highVol,
        lowVol: lowVol,
        volume: highVol + lowVol
      });
    });
    await db.put("meta", {
      id: "window_" + path.replace(/\W+/g, ""),
      fetchedAt: Date.now(),
      count: out.size,
      path: path
    });
    return out;
  }

  async function fetchVolumes() {
    const data = await fetchJson("/volumes");
    const map = (data && data.data) || data || {};
    const out = new Map();
    Object.keys(map).forEach(function (id) {
      const n = Number(map[id]);
      if (Number.isFinite(n)) out.set(Number(id), n);
    });
    await db.put("meta", { id: "volumes", fetchedAt: Date.now(), count: out.size });
    return out;
  }

  /**
   * Official GE Market Watch / guide prices (RuneScape Wiki Module:GEPrices).
   * Returns Map<itemName, number>.
   */
  async function fetchGuidePrices(opts) {
    opts = opts || {};
    const force = !!opts.force;
    const now = Date.now();
    if (!force && guideCache && now - guideCache.fetchedAt < GUIDE_TTL_MS) {
      return guideCache.byName;
    }
    const meta = await db.get("meta", "geGuide");
    if (!force && meta && meta.fetchedAt && now - meta.fetchedAt < GUIDE_TTL_MS && meta.byName) {
      const byName = new Map();
      Object.keys(meta.byName).forEach(function (k) {
        byName.set(k, meta.byName[k]);
      });
      guideCache = { fetchedAt: meta.fetchedAt, byName: byName };
      return byName;
    }
    const res = await fetch(GE_PRICES_URL, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error("GEPrices " + res.status);
    const data = await res.json();
    const byName = new Map();
    const plain = {};
    Object.keys(data).forEach(function (k) {
      if (k.charAt(0) === "%") return;
      const n = Number(data[k]);
      if (!Number.isFinite(n)) return;
      byName.set(k, n);
      plain[k] = n;
    });
    guideCache = { fetchedAt: now, byName: byName };
    await db.put("meta", { id: "geGuide", fetchedAt: now, count: byName.size, byName: plain });
    return byName;
  }

  function recentTradeMid(win) {
    if (!win) return null;
    const ah = win.avgHigh;
    const al = win.avgLow;
    const hv = win.highVol || 0;
    const lv = win.lowVol || 0;
    if (ah != null && al != null && hv + lv > 0) {
      return (ah * hv + al * lv) / (hv + lv);
    }
    if (ah != null && al != null) return (ah + al) / 2;
    if (ah != null) return ah;
    if (al != null) return al;
    return null;
  }

  function guideDiscountPct(guide, low) {
    if (guide == null || low == null || !(guide > 0)) return null;
    return ((guide - low) / guide) * 100;
  }

  /**
   * Rank tradeable items by live post-tax margin + liquidity.
   * opts: { taxRate, minMargin, minVolume, maxCapital, minLimit, knownIds, sort, limit,
   *         membersOnly, saneOnly, maxSpreadRatio, maxAgeSec }
   */
  async function buildScoutRows(opts) {
    opts = opts || {};
    const taxRate = opts.taxRate != null ? opts.taxRate : 0.02;
    const minMargin = opts.minMargin != null ? opts.minMargin : 100000;
    const minVolume = opts.minVolume != null ? opts.minVolume : 200;
    const maxCapital = opts.maxCapital != null && opts.maxCapital > 0 ? opts.maxCapital : null;
    const minLimit = opts.minLimit != null ? opts.minLimit : 1;
    const sort = opts.sort || "score";
    const rowLimit = opts.limit || 150;
    const membersOnly = !!opts.membersOnly;
    const knownIds = opts.knownIds instanceof Set ? opts.knownIds : null;
    const knownOnly = !!opts.knownOnly;
    const saneOnly = opts.saneOnly !== false; // default on — drop stale/bogus spikes
    const maxSpreadRatio = opts.maxSpreadRatio != null ? opts.maxSpreadRatio : 2.5;
    const maxAgeSec = opts.maxAgeSec != null ? opts.maxAgeSec : 6 * 60 * 60; // 6h

    await ensureMapping();
    const items = await db.getAll("items");
    const byId = new Map();
    items.forEach(function (it) {
      if (it.itemId != null) byId.set(Number(it.itemId), it);
    });

    await fetchLatest();
    const prices = await getPriceMap();
    const windowMap = await fetchWindow("/24h");
    let guideByName = new Map();
    try {
      guideByName = await fetchGuidePrices();
    } catch (_) {}
    const nowSec = Math.floor(Date.now() / 1000);

    const rows = [];
    prices.forEach(function (p, itemId) {
      if (p.high == null || p.low == null) return;
      if (p.high <= 0 || p.low <= 0) return;
      if (p.high <= p.low) return;
      const it = byId.get(Number(itemId));
      if (!it) return;
      if (membersOnly && it.members === false) return;
      if (knownOnly && knownIds && !knownIds.has(Number(itemId))) return;

      const buyLimit = it.limit != null ? Number(it.limit) : null;
      if (buyLimit != null && buyLimit < minLimit) return;

      const win = windowMap.get(Number(itemId));
      const volume = win ? win.volume : 0;
      if (volume < minVolume) return;

      if (saneOnly) {
        const ratio = p.high / p.low;
        if (!Number.isFinite(ratio) || ratio > maxSpreadRatio) return;
        // Both sides traded in the 24h window (avoids one-sided phantom quotes)
        if (!win || win.highVol < 1 || win.lowVol < 1) return;
        if (p.highTime != null && nowSec - Number(p.highTime) > maxAgeSec) return;
        if (p.lowTime != null && nowSec - Number(p.lowTime) > maxAgeSec) return;
      }

      const margin = M.orgMargin(p.high, p.low, taxRate);
      if (!Number.isFinite(margin) || margin < minMargin) return;

      const avgHigh = win && win.avgHigh != null ? win.avgHigh : null;
      const avgLow = win && win.avgLow != null ? win.avgLow : null;
      const avgMargin =
        avgHigh != null && avgLow != null ? M.orgMargin(avgHigh, avgLow, taxRate) : null;
      const marginDelta = avgMargin != null ? margin - avgMargin : null;
      // Stretch: how fat is latest margin vs 24h-avg margin (+ = wider than usual).
      // Only when avg margin is meaningfully positive — avoids ÷~0 / negative-base fireworks.
      let stretchPct = null;
      if (avgMargin != null && avgMargin >= 10000) {
        stretchPct = ((margin - avgMargin) / avgMargin) * 100;
      }

      const capitalFull = buyLimit != null ? p.low * buyLimit : null;
      if (maxCapital != null && capitalFull != null && capitalFull > maxCapital) return;

      const limitEdge = buyLimit != null ? margin * buyLimit : margin;
      const score = margin * Math.log10(volume + 10);
      const guide = guideByName.has(it.name) ? guideByName.get(it.name) : null;
      const recent = recentTradeMid(win);
      const discPct = guideDiscountPct(guide, p.low);

      rows.push({
        itemId: Number(itemId),
        name: it.name,
        members: it.members,
        limit: buyLimit,
        low: p.low,
        high: p.high,
        margin: margin,
        avgHigh: avgHigh,
        avgLow: avgLow,
        avgMargin: avgMargin,
        marginDelta: marginDelta,
        stretchPct: stretchPct,
        guide: guide,
        recent: recent,
        discPct: discPct,
        volume24h: volume,
        highVol: win ? win.highVol : 0,
        lowVol: win ? win.lowVol : 0,
        capitalFull: capitalFull,
        limitEdge: limitEdge,
        score: score,
        known: knownIds ? knownIds.has(Number(itemId)) : false
      });
    });

    rows.sort(function (a, b) {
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
      if (sort === "name") return a.name.localeCompare(b.name);
      return b.score - a.score;
    });
    return { rows: rows.slice(0, rowLimit), window24: windowMap, guideByName: guideByName };
  }

  /** Post-tax margin context: latest vs 24h avg for one price snap + window row. */
  function marginContext(priceSnap, win, taxRate) {
    taxRate = taxRate != null ? taxRate : 0.02;
    if (!priceSnap || priceSnap.high == null || priceSnap.low == null) {
      return { margin: null, avgMargin: null, marginDelta: null, stretchPct: null, avgHigh: null, avgLow: null };
    }
    const margin = M.orgMargin(priceSnap.high, priceSnap.low, taxRate);
    const avgHigh = win && win.avgHigh != null ? win.avgHigh : null;
    const avgLow = win && win.avgLow != null ? win.avgLow : null;
    const avgMargin =
      avgHigh != null && avgLow != null ? M.orgMargin(avgHigh, avgLow, taxRate) : null;
    const marginDelta = avgMargin != null ? margin - avgMargin : null;
    let stretchPct = null;
    if (avgMargin != null && avgMargin >= 10000) {
      stretchPct = ((margin - avgMargin) / avgMargin) * 100;
    }
    return {
      margin: margin,
      avgHigh: avgHigh,
      avgLow: avgLow,
      avgMargin: avgMargin,
      marginDelta: marginDelta,
      stretchPct: stretchPct
    };
  }

  async function getPriceMap() {
    const prices = await db.getAll("prices");
    const map = new Map();
    prices.forEach(function (p) { map.set(Number(p.itemId), p); });
    return map;
  }

  async function refreshNeededPrices(itemIds, opts) {
    opts = opts || {};
    const force = !!opts.force;
    const meta = await db.get("meta", "latest");
    const now = Date.now();
    if (!force && meta && meta.fetchedAt && now - meta.fetchedAt < LATEST_TTL_MS) {
      return { cached: true, prices: await getPriceMap() };
    }
    await fetchLatest();
    return { cached: false, prices: await getPriceMap() };
  }

  function liveMargin(priceSnap, taxRate) {
    if (!priceSnap || priceSnap.high == null || priceSnap.low == null) return null;
    return M.orgMargin(priceSnap.high, priceSnap.low, taxRate);
  }

  /**
   * Wiki /timeseries for one item. lookback: 6h|24h|7d|30d|6m|1y
   * Returns { itemId, startTimestamp, endTimestamp, timestep, points: [...] }
   * Points are window averages (not individual GE ticks).
   */
  async function fetchTimeseries(itemId, lookback) {
    lookback = lookback || "24h";
    const id = Number(itemId);
    if (!Number.isFinite(id)) throw new Error("itemId required");
    const data = await fetchJson(
      "/timeseries?id=" + encodeURIComponent(id) + "&lookback=" + encodeURIComponent(lookback)
    );
    const raw = (data && data.data) || [];
    const points = (Array.isArray(raw) ? raw : []).map(function (p) {
      const highVol = Number(p.highPriceVolume) || 0;
      const lowVol = Number(p.lowPriceVolume) || 0;
      return {
        timestamp: p.timestamp != null ? Number(p.timestamp) : null,
        avgHigh: p.avgHighPrice != null ? Number(p.avgHighPrice) : null,
        avgLow: p.avgLowPrice != null ? Number(p.avgLowPrice) : null,
        highVol: highVol,
        lowVol: lowVol,
        volume: highVol + lowVol
      };
    });
    return {
      itemId: data.itemId != null ? Number(data.itemId) : id,
      startTimestamp: data.startTimestamp != null ? Number(data.startTimestamp) : null,
      endTimestamp: data.endTimestamp != null ? Number(data.endTimestamp) : null,
      timestep: data.timestep != null ? Number(data.timestep) : null,
      lookback: lookback,
      points: points
    };
  }

  global.RS3FT = Object.assign(global.RS3FT || {}, {
    WIKI_BASE: WIKI_BASE,
    ensureMapping: ensureMapping,
    normalizeName: normalizeName,
    searchItems: searchItems,
    resolveItemName: resolveItemName,
    fetchLatest: fetchLatest,
    fetchWindow: fetchWindow,
    fetchVolumes: fetchVolumes,
    fetchGuidePrices: fetchGuidePrices,
    fetchTimeseries: fetchTimeseries,
    recentTradeMid: recentTradeMid,
    guideDiscountPct: guideDiscountPct,
    buildScoutRows: buildScoutRows,
    marginContext: marginContext,
    getPriceMap: getPriceMap,
    refreshNeededPrices: refreshNeededPrices,
    liveMargin: liveMargin
  });
})(window);
