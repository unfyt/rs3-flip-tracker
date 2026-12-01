/** Parse Google Sheets HTML waffle exports + CSV. */
(function (global) {
  const M = global.RS3FT;
  const db = M.db;

  function parseHtmlTables(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const rows = [];
    doc.querySelectorAll("tr").forEach(function (tr) {
      const cells = Array.prototype.slice.call(tr.querySelectorAll("td, th")).map(function (td) {
        return (td.textContent || "").replace(/\u00a0/g, " ").trim();
      });
      if (cells.length) rows.push(cells);
    });
    return rows;
  }

  function parseCsv(text) {
    const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const rows = [];
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (!line.trim()) continue;
      const cells = [];
      let cur = "";
      let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (inQ) {
          if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (c === '"') inQ = false;
          else cur += c;
        } else if (c === '"') inQ = true;
        else if (c === ",") { cells.push(cur.trim()); cur = ""; }
        else cur += c;
      }
      cells.push(cur.trim());
      rows.push(cells);
    }
    return rows;
  }

  function detectKind(filename, rows) {
    const name = (filename || "").toLowerCase();
    if (name.indexOf("flip_log") >= 0 || name.indexOf("fliplog") >= 0) return "flip_log";
    if (name.indexOf("ovn") >= 0) return "ovn_flip";
    if (name.indexOf("watch") >= 0) return "watch_list";
    if (name.indexOf("flipping") >= 0) return "flipping";
    const flat = rows.slice(0, 5).map(function (r) { return r.join(" ").toUpperCase(); }).join(" ");
    if (flat.indexOf("SOLD PRICE") >= 0 && flat.indexOf("BOUGHT PRICE") >= 0) return "flip_log";
    if (flat.indexOf("BID PRICE") >= 0 && flat.indexOf("NUMBER BOUGHT") >= 0) return "ovn_flip";
    if (flat.indexOf("RUNESCAPE.WIKI") >= 0 || /ORGONE|DXP/i.test(flat)) return "watch_list";
    if (flat.indexOf("AVERAGE MARGIN") >= 0 && flat.indexOf("UPDATE TIME") >= 0) return "flipping";
    return "unknown";
  }

  function findFlipLogHeader(rows) {
    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const joined = rows[i].map(function (c) { return c.toUpperCase(); }).join("|");
      if (joined.indexOf("ITEM") >= 0 && joined.indexOf("SOLD PRICE") >= 0 && joined.indexOf("BOUGHT") >= 0) return i;
    }
    return -1;
  }

  function flipLogCells(row, headerRow) {
    const h = headerRow.map(function (c) { return c.toUpperCase(); });
    let itemIdx = h.indexOf("ITEM");
    if (itemIdx < 0) itemIdx = 1;
    function col(name) { return h.indexOf(name.toUpperCase()); }
    function get(name, fallbackIdx) {
      const i = col(name);
      const idx = i >= 0 ? i : fallbackIdx;
      return idx >= 0 && idx < row.length ? row[idx] : "";
    }
    return {
      item: get("ITEM", itemIdx),
      dateTime: get("DATE TIME", itemIdx + 1),
      lastUpdate: get("LAST UPDATE", itemIdx + 2),
      instaSell: M.parseMoney(get("ORG. INSTA SELL", itemIdx + 3)),
      instaBuy: M.parseMoney(get("ORG. INSTA BUY", itemIdx + 4)),
      orgMargin: M.parseMoney(get("ORG. MARGIN", itemIdx + 5)),
      bought: M.parseMoney(get("BOUGHT PRICE", itemIdx + 6)),
      qty: M.parseMoney(get("QUANTITY", itemIdx + 7)),
      sold: M.parseMoney(get("SOLD PRICE", itemIdx + 8)),
      wTax: M.parseMoney(get("W/ TAX", itemIdx + 9)),
      totalCost: M.parseMoney(get("TOTAL COST", itemIdx + 10)),
      net: M.parseMoney(get("NET", itemIdx + 11)),
      orgAvg: M.parseMoney(get("ORG AVERAGE PRICE", itemIdx + 12)),
      endingAvg: M.parseMoney(get("ENDING AVG PRICE", itemIdx + 13))
    };
  }

  function importHash(parts) {
    return parts.map(function (p) { return String(p == null ? "" : p); }).join("|").toLowerCase();
  }

  async function importFlipLog(rows, taxRate) {
    const hi = findFlipLogHeader(rows);
    if (hi < 0) throw new Error("FLIP_LOG header not found");
    const header = rows[hi];
    const flips = [];
    const lots = [];
    let imported = 0, skippedDup = 0, writeOffs = 0, closed = 0;

    for (let i = hi + 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || row.every(function (c) { return !c; })) continue;
      const c = flipLogCells(row, header);
      if (!c.item || c.item.toUpperCase() === "ITEM") continue;
      if (/^[A-Z]$/.test(c.item)) continue;

      const openedAt = M.parseDateLoose(c.dateTime) || new Date().toISOString();
      const hash = importHash([c.item, c.dateTime, c.bought, c.qty, c.sold]);
      const existing = await db.getByIndex("flips", "importHash", hash);
      if (existing && existing.length) { skippedDup++; continue; }

      const hasSold = c.sold != null && Number.isFinite(c.sold);
      const hasBuy = c.bought != null && c.qty != null && c.qty > 0;
      const isWriteOff = !hasSold;
      const flipId = M.uid("flip");
      const status = isWriteOff ? "cancelled" : "closed";
      if (isWriteOff) writeOffs++; else closed++;

      let orgM = c.orgMargin;
      if (orgM == null && c.instaBuy != null && c.instaSell != null) {
        orgM = M.orgMargin(c.instaBuy, c.instaSell, taxRate);
      }

      flips.push({
        id: flipId,
        kind: "flip",
        itemId: null,
        itemName: c.item,
        status: status,
        openedAt: openedAt,
        closedAt: openedAt,
        orgInstaSell: c.instaSell,
        orgInstaBuy: c.instaBuy,
        orgMargin: orgM,
        orgAvg: c.orgAvg,
        endingAvg: c.endingAvg,
        notes: isWriteOff ? "Write-off (no sold price on import)" : null,
        importHash: hash,
        writeOff: isWriteOff
      });

      if (hasBuy) {
        lots.push({ id: M.uid("lot"), flipId: flipId, side: "buy", price: c.bought, qty: c.qty, at: openedAt });
      }
      if (hasSold && hasBuy) {
        lots.push({
          id: M.uid("lot"), flipId: flipId, side: "sell", price: c.sold, qty: c.qty, at: openedAt,
          priceAfterTax: M.afterTax(c.sold, taxRate)
        });
      }
      imported++;
    }

    if (flips.length) await db.putMany("flips", flips);
    if (lots.length) await db.putMany("lots", lots);
    return { imported: imported, closed: closed, writeOffs: writeOffs, skippedDup: skippedDup, lots: lots.length };
  }

  async function importOvnFlip(rows) {
    let headerIdx = -1;
    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const j = rows[i].map(function (c) { return c.toUpperCase(); }).join("|");
      if (j.indexOf("BID PRICE") >= 0 && j.indexOf("ITEM") >= 0) { headerIdx = i; break; }
    }
    if (headerIdx < 0) throw new Error("OVN_FLIP header not found");
    const h = rows[headerIdx].map(function (c) { return c.toUpperCase(); });
    function col(n) { return h.indexOf(n); }
    const entries = [];
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      const itemIdx = col("ITEM") >= 0 ? col("ITEM") : 1;
      const item = r[itemIdx];
      if (!item || item.toUpperCase() === "ITEM" || /^[A-Z]$/.test(item)) continue;
      if (!r.some(function (c) { return c; })) continue;
      const dateIdx = col("DATE") >= 0 ? col("DATE") : itemIdx + 1;
      const avgIdx = col("AVG PRICE") >= 0 ? col("AVG PRICE") : itemIdx + 2;
      const bidIdx = col("BID PRICE") >= 0 ? col("BID PRICE") : itemIdx + 3;
      const boughtIdx = h.findIndex(function (x) { return x.indexOf("NUMBER BOUGHT") >= 0; });
      const qtyBought = M.parseMoney(boughtIdx >= 0 ? r[boughtIdx] : "") || 0;
      const openedAt = M.parseDateLoose(r[dateIdx]) || r[dateIdx] || new Date().toISOString();
      const status = qtyBought > 0 ? "filled" : "open";
      entries.push({
        id: M.uid("queue"),
        itemId: null,
        itemName: item,
        date: openedAt,
        openedAt: openedAt,
        closedAt: status === "filled" ? openedAt : null,
        avgPrice: M.parseMoney(r[avgIdx]),
        bidPrice: M.parseMoney(r[bidIdx]),
        qtyWanted: null,
        qtyBought: qtyBought,
        qtyFilled: qtyBought,
        status: status
      });
    }
    if (entries.length) await db.putMany("queue", entries);
    return { imported: entries.length };
  }

  async function importWatchList(rows) {
    const entries = [];
    const notes = [];
    rows.forEach(function (r) {
      r.forEach(function (cell) {
        if (!cell) return;
        const m = cell.match(/runescape\.wiki\/w\/([^\s?#]+)/i);
        if (m) {
          const slug = decodeURIComponent(m[1].replace(/_/g, " "));
          entries.push({
            id: M.uid("watch"),
            itemId: null,
            itemName: slug,
            note: "",
            wikiUrl: cell.indexOf("http") === 0 ? cell : "https://runescape.wiki/w/" + m[1],
            tags: [],
            createdAt: new Date().toISOString()
          });
        } else if (/dxp|increases|essence|orgone|primal|ghostly/i.test(cell) && cell.length > 8) {
          notes.push(cell);
        }
      });
    });
    notes.forEach(function (note) {
      const lower = note.toLowerCase();
      let attached = false;
      entries.forEach(function (e) {
        if (lower.indexOf(e.itemName.toLowerCase().split(" ")[0]) >= 0) {
          e.note = (e.note ? e.note + " · " : "") + note;
          if (/dxp/i.test(note)) e.tags = Array.from(new Set((e.tags || []).concat(["dxp"])));
          attached = true;
        }
      });
      if (!attached) {
        entries.push({
          id: M.uid("watch"),
          itemId: null,
          itemName: note.slice(0, 48),
          note: note,
          wikiUrl: null,
          tags: /dxp/i.test(note) ? ["dxp"] : [],
          createdAt: new Date().toISOString()
        });
      }
    });
    if (entries.length) await db.putMany("watch", entries);
    return { imported: entries.length };
  }

  async function importFlippingPlaybook(rows) {
    let headerIdx = -1;
    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const j = rows[i].map(function (c) { return c.toUpperCase(); }).join("|");
      if (j.indexOf("AVERAGE MARGIN") >= 0 && j.indexOf("ITEM") >= 0) { headerIdx = i; break; }
    }
    if (headerIdx < 0) return { imported: 0 };
    const h = rows[headerIdx].map(function (c) { return c.toUpperCase(); });
    const itemCol = h.indexOf("ITEM");
    const marginCol = h.findIndex(function (x) { return x.indexOf("AVERAGE MARGIN") >= 0; });
    const timeCol = h.findIndex(function (x) { return x.indexOf("UPDATE TIME") >= 0; });
    const priceCol = h.findIndex(function (x) { return x.indexOf("UPDATE PRICE") >= 0; });
    const items = [];
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const r = rows[i];
      const name = r[itemCol >= 0 ? itemCol : 1];
      if (!name || name.toUpperCase() === "ITEM") continue;
      const margin = marginCol >= 0 ? r[marginCol] : "";
      if (!margin) continue;
      items.push({
        id: M.uid("item"),
        itemId: null,
        name: name,
        limit: null,
        icon: null,
        members: null,
        notes: null,
        playbook: {
          targetMarginText: margin || "",
          updateMinutes: timeCol >= 0 ? r[timeCol] : "",
          nudge: priceCol >= 0 ? r[priceCol] : ""
        }
      });
    }
    if (items.length) await db.putMany("items", items);
    return { imported: items.length };
  }

  async function importFile(fileOrText, filename, taxRate) {
    let text, name = filename || "";
    if (typeof fileOrText === "string") text = fileOrText;
    else {
      text = await fileOrText.text();
      name = fileOrText.name || name;
    }
    const rows = (/\.csv$/i.test(name) || (!/<html|<table|<tr/i.test(text) && text.indexOf(",") >= 0))
      ? parseCsv(text) : parseHtmlTables(text);
    const kind = detectKind(name, rows);
    const settings = await db.getSettings();
    const rate = taxRate != null ? taxRate : settings.geTaxRate;
    let result;
    if (kind === "flip_log") result = Object.assign({ kind: kind }, await importFlipLog(rows, rate));
    else if (kind === "ovn_flip") result = Object.assign({ kind: kind }, await importOvnFlip(rows));
    else if (kind === "watch_list") result = Object.assign({ kind: kind }, await importWatchList(rows));
    else if (kind === "flipping") result = Object.assign({ kind: kind }, await importFlippingPlaybook(rows));
    else throw new Error("Unrecognized sheet export: " + (name || "file"));
    await db.saveSettings({ importedOnce: true });
    await db.put("meta", { id: "import_" + Date.now(), kind: kind, at: new Date().toISOString(), result: result, filename: name });
    return result;
  }

  global.RS3FT = Object.assign(global.RS3FT || {}, {
    importFile: importFile,
    parseHtmlTables: parseHtmlTables,
    parseCsv: parseCsv,
    detectKind: detectKind
  });
})(window);
