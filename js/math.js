/** GE tax + flip math. Matches sheet: W/TAX = sell × (1 − taxRate); NET = qty × (wTax − bought). */
(function (global) {
  const DEFAULT_TAX = 0.02;
  const SLOT_COUNT = 8;

  function afterTax(sellPrice, taxRate = DEFAULT_TAX) {
    const p = Number(sellPrice) || 0;
    const t = Number(taxRate);
    return p * (1 - (Number.isFinite(t) ? t : DEFAULT_TAX));
  }

  function orgMargin(instaBuy, instaSell, taxRate = DEFAULT_TAX) {
    return afterTax(instaBuy, taxRate) - (Number(instaSell) || 0);
  }

  function totalCost(qty, boughtPrice) {
    return (Number(qty) || 0) * (Number(boughtPrice) || 0);
  }

  function netProfit(qty, boughtPrice, sellPrice, taxRate = DEFAULT_TAX) {
    const wTax = afterTax(sellPrice, taxRate);
    return (Number(qty) || 0) * (wTax - (Number(boughtPrice) || 0));
  }

  function marginPct(cost, profit) {
    const c = Number(cost) || 0;
    if (c === 0) return 0;
    return ((Number(profit) || 0) / c) * 100;
  }

  function flipStats(flip, lots, taxRate = DEFAULT_TAX) {
    const mine = lots.filter((l) => l.flipId === flip.id);
    const buys = mine.filter((l) => l.side === "buy");
    const sells = mine.filter((l) => l.side === "sell");
    const boughtQty = buys.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const soldQty = sells.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const cost = buys.reduce((s, l) => s + totalCost(l.qty, l.price), 0);
    const avgBuy = boughtQty ? cost / boughtQty : 0;
    let proceeds = 0;
    let net = 0;
    for (const l of sells) {
      const w = afterTax(l.price, taxRate);
      proceeds += w * (Number(l.qty) || 0);
      net += (Number(l.qty) || 0) * (w - avgBuy);
    }
    const remainingQty = Math.max(0, boughtQty - soldQty);
    const capitalLocked = remainingQty * avgBuy;
    return {
      boughtQty,
      soldQty,
      remainingQty,
      cost,
      avgBuy,
      proceeds,
      net,
      capitalLocked,
      buys,
      sells,
    };
  }

  function formatGp(n, opts) {
    opts = opts || {};
    const signed = !!opts.signed;
    const compact = !!opts.compact;
    const v = Number(n) || 0;
    const abs = Math.abs(v);
    let body;
    if (compact) {
      if (abs >= 1e9) body = (abs / 1e9).toFixed(2) + "b";
      else if (abs >= 1e6) body = (abs / 1e6).toFixed(2) + "m";
      else if (abs >= 1e3) body = (abs / 1e3).toFixed(1) + "k";
      else body = String(Math.round(abs));
    } else {
      body = Math.round(abs).toLocaleString("en-US");
    }
    if (signed) {
      if (v > 0) return "+" + body;
      if (v < 0) return "−" + body;
      return body;
    }
    return v < 0 ? "−" + body : body;
  }

  /** Parse GP / qty: plain numbers, commas, and RS GE shorthand (100m, 1040k, 1.5b, optional gp). */
  function parseMoney(raw) {
    if (raw == null || raw === "") return null;
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    let s = String(raw).trim();
    if (!s || s === "-" || s === "—") return null;
    s = s.replace(/\$/g, "").replace(/,/g, "").replace(/\s/g, "").replace(/gp$/i, "");
    const m = s.match(/^(-?\d+(?:\.\d+)?)([kmb])$/i);
    if (m) {
      const mult = { k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()];
      return parseFloat(m[1]) * mult;
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  function parseDateLoose(raw) {
    if (!raw) return null;
    if (raw instanceof Date) return raw.toISOString();
    const s = String(raw).trim();
    const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      const mo = m[1], d = m[2], y = m[3], hh = m[4] || "0", mm = m[5] || "0", ss = m[6] || "0";
      const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mm), Number(ss));
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
    }
    const dt = new Date(s);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }

  function dayKey(iso) {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return y + "-" + mo + "-" + day;
  }

  function uid(prefix) {
    prefix = prefix || "id";
    return prefix + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
  }

  /** Compact duration from ms (e.g. 2d 4h, 3h 12m, 45m, 30s). */
  function formatDuration(ms) {
    if (ms == null || !Number.isFinite(Number(ms)) || Number(ms) < 0) return "—";
    let s = Math.floor(Number(ms) / 1000);
    if (s < 60) return s + "s";
    const days = Math.floor(s / 86400);
    s %= 86400;
    const hours = Math.floor(s / 3600);
    s %= 3600;
    const mins = Math.floor(s / 60);
    if (days > 0) return days + "d " + hours + "h";
    if (hours > 0) return hours + "h " + mins + "m";
    return mins + "m";
  }

  function msBetween(isoStart, isoEnd) {
    if (!isoStart || !isoEnd) return null;
    const a = new Date(isoStart).getTime();
    const b = new Date(isoEnd).getTime();
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return Math.max(0, b - a);
  }

  global.RS3FT = Object.assign(global.RS3FT || {}, {
    DEFAULT_TAX: DEFAULT_TAX,
    SLOT_COUNT: SLOT_COUNT,
    afterTax: afterTax,
    orgMargin: orgMargin,
    totalCost: totalCost,
    netProfit: netProfit,
    marginPct: marginPct,
    flipStats: flipStats,
    formatGp: formatGp,
    parseMoney: parseMoney,
    parseDateLoose: parseDateLoose,
    dayKey: dayKey,
    uid: uid,
    formatDuration: formatDuration,
    msBetween: msBetween
  });
})(window);
