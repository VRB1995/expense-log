// History tab logic: reads the text of a day in the master Expenditure sheet into separate
// transactions with amounts, and builds the table, totals and search from the raw sheet rows.
// Plain functions, no dependencies. The text styles it has to cope with:
//   Item (App, Account): 250          one per line (2026)
//   Milk-15, Pen-500                  several per line, separated by commas (older style)
//   chai - 20+15 / Veggies: 50 + 40 = 90 / Rs. 338 / Petrol (PhonePe) 458.13
//   (SBI credit card bill payment (CRED, SBI): 66597)    a line wrapped in brackets is not an expense
//   Paid for a friend (Card X): 5000 *                   a line ending in * is not counted
//   Invested in a deposit: Rs. 20000                     a line that says "invest" is not an expense
//   Nothing / Blinkit order / Lunch at the cafe:         notes, no amount

function histClean(t) {
  return String(t == null ? '' : t)
    .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r/g, '');
}

// Splits at commas that are outside brackets and are not thousands separators (1,500).
function histSplitCommas(line) {
  var parts = [];
  var depth = 0;
  var cur = '';
  for (var i = 0; i < line.length; i++) {
    var ch = line.charAt(i);
    if (ch === '(' || ch === '[') depth++;
    else if ((ch === ')' || ch === ']') && depth > 0) depth--;
    if (ch === ',' && depth === 0 && !(/\d$/.test(cur) && /^,\d{3}(?!\d)/.test(line.slice(i)))) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

var HIST_NUM = '(?:Rs\\.?\\s*|\\u20b9\\s*)?\\d[\\d,]*(?:\\.\\d+)?';
var HIST_AMOUNT_RE = new RegExp('(?:^|[\\s:\\-\\u2013\\u2014])(' + HIST_NUM + '(?:\\s*\\+\\s*' + HIST_NUM + ')*)(?:\\s*=\\s*(' + HIST_NUM + '))?\\s*$');

function histNumber(s) {
  return parseFloat(String(s).replace(/Rs\.?|\u20b9/g, '').replace(/[\s,]/g, ''));
}

// The amount at the end of one item ("Fruits - 50", "Veggies: 50 + 40 = 90"), or null if there is none.
function histAmountOf(part) {
  var s = part.trim();
  // a remark in brackets after the amount, e.g. "10 + 1500 (GFC)"
  var prev;
  do {
    prev = s;
    s = s.replace(/\s*\([^()]*\)\s*$/, '');
  } while (s !== prev);
  var m = HIST_AMOUNT_RE.exec(s);
  if (!m) return null;
  if (m[2] !== undefined) return histNumber(m[2]);
  var total = 0;
  m[1].split('+').forEach(function (t) { total += histNumber(t); });
  return total;
}

function histIsWrapped(line) {
  return line.charAt(0) === '(' && line.charAt(line.length - 1) === ')';
}

// Why an item is not an expense: 'star' (ends in *), 'invest' (says invest), or '' (it counts).
function histNotCountedReason(text) {
  if (/\*\s*$/.test(text)) return 'star';
  if (/invest/i.test(text)) return 'invest';
  return '';
}

// text -> { items: [{ text, amount|null, counts, reason }], sum }.
// sum adds the amounts of the items that count as expenses.
function parseDayText(text) {
  var items = [];
  histClean(text).split('\n').forEach(function (raw) {
    var line = raw.trim();
    if (!line) return;
    if (/^(nothing|none|nil)\.?$/i.test(line)) return;
    if (histIsWrapped(line)) {
      items.push({ text: line, amount: histAmountOf(line.slice(1, -1)), counts: false, reason: 'bracket' });
      return;
    }
    histSplitCommas(line).forEach(function (p) {
      var part = p.trim();
      if (!part) return;
      var reason = histNotCountedReason(part);
      items.push({ text: part, amount: histAmountOf(part), counts: !reason, reason: reason });
    });
  });
  var sum = 0;
  items.forEach(function (it) { if (it.counts && it.amount != null) sum += it.amount; });
  return { items: items, sum: Math.round(sum * 100) / 100 };
}

function histRound2(n) {
  return Math.round(n * 100) / 100;
}

// data = { days: [{ date, day, detail, total|null }], monthly: [{ date, detail, total|null }] } as read
// from the master sheet. opts = { query, newestFirst }.
// Returns the rows to show (days with nothing to show are left out; with a search only the matching
// transactions stay) and the figures for the top of the screen.
//   monthly rows (the undated first row of a month) sit just above the 1st of their month;
//   flag = the sheet's own Total differs from the sum of the lines by Rs 10 or more.
function histBuild(data, opts) {
  opts = opts || {};
  var q = String(opts.query || '').trim().toLowerCase();
  var entries = [];
  (data.monthly || []).forEach(function (m) {
    entries.push({ kind: 'monthly', date: m.date, day: '', detail: m.detail, sheetTotal: m.total });
  });
  (data.days || []).forEach(function (d) {
    entries.push({ kind: 'day', date: d.date, day: d.day || '', detail: d.detail, sheetTotal: d.total });
  });

  var rows = [];
  var grand = 0, transactions = 0, days = 0, blankTotalDays = 0, flagged = 0;
  entries.forEach(function (e) {
    var parsed = parseDayText(e.detail);
    var items = parsed.items;
    var fullSum = parsed.sum;
    var hasAmount = items.some(function (i) { return i.counts && i.amount != null; });
    if (!hasAmount && e.sheetTotal != null && e.sheetTotal > 0) {
      // the text has no readable amount but the sheet gives a total: use the sheet's figure
      items = [{ text: String(e.detail || '').trim() || '(no details)', amount: e.sheetTotal, counts: true, reason: '', fromSheet: true }];
      fullSum = e.sheetTotal;
    }
    var shown = q ? items.filter(function (i) { return i.text.toLowerCase().indexOf(q) >= 0; }) : items;
    if (!shown.length) return;
    var total = 0;
    shown.forEach(function (i) { if (i.counts && i.amount != null) { total += i.amount; transactions++; } });
    total = histRound2(total);
    var flag = !q && e.sheetTotal != null && Math.abs(fullSum - e.sheetTotal) >= 10;
    if (!q && e.sheetTotal == null) blankTotalDays++;
    if (flag) flagged++;
    if (e.kind === 'day') days++;
    grand += total;
    rows.push({ kind: e.kind, date: e.date, day: e.day, items: shown, total: total, sheetTotal: e.sheetTotal, flag: flag });
  });

  rows.sort(function (a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return a.kind === b.kind ? 0 : (a.kind === 'monthly' ? -1 : 1);
  });
  if (opts.newestFirst) rows.reverse();
  return {
    rows: rows, total: histRound2(grand), transactions: transactions, days: days,
    blankTotalDays: blankTotalDays, flagged: flagged, query: q
  };
}
