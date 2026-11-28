// Expense log — phone app. Plain JavaScript, no build step. line.js (loaded first) provides
// parseAmount, buildLine, fmtNum and NOTHING.
(function () {
  'use strict';

  var VERSION = '9';
  var OTHER = '__other__';
  var LS = {
    cfg: 'ea.cfg', lists: 'ea.lists', queue: 'ea.queue', usage: 'ea.usage',
    srv: 'ea.srv', dirty: 'ea.dirty', hist: 'ea.hist'
  };

  // ── Storage helpers ──────────────────────────────────────────────────────────────────────
  function lsGet(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      return v == null ? fallback : JSON.parse(v);
    } catch (e) { return fallback; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage unavailable */ }
  }

  // Kept for the current visit only: a refresh (pull down) restores it, a fresh launch starts clean.
  function ssGet(key, fallback) {
    try {
      var v = sessionStorage.getItem(key);
      return v == null ? fallback : JSON.parse(v);
    } catch (e) { return fallback; }
  }
  function ssSet(key, val) {
    try { sessionStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* storage unavailable */ }
  }

  // ── State ────────────────────────────────────────────────────────────────────────────────
  var cfg = lsGet(LS.cfg, null);                                        // { url, token }
  var lists = lsGet(LS.lists, { apps: [], accounts: [], items: [] });
  var queue = lsGet(LS.queue, []);                                      // entries waiting to upload
  var usage = lsGet(LS.usage, {});                                      // item (lowercase) -> times used
  var srv = lsGet(LS.srv, { recent: [], counts: {}, total: 0 });        // last state from the server
  var extra = [];                                                       // older pages loaded with "Load more" (memory only)
  var currentTab = 'log';                                               // 'log', 'recent' or 'history'
  var HIST_MIN = '2026-01-01';                                          // History starts with the 2026 tab
  var hist = { from: '', to: '', order: 'asc', query: '', data: null, key: '', fetchedAt: 0, savedAt: '', error: '', loading: false, offline: false };
  var editReturn = null;                                                // tab to go back to after an edit
  var dirty = lsGet(LS.dirty, false);                                   // lists changed, not yet uploaded
  var dateTouched = false;
  var touched = { app: false, account: false };                         // user picked a value in this dropdown
  var working = null;                                                  // settings working copy
  var syncing = false, syncAgain = false, lastErr = null, retryTimer = null;
  var waiters = [];                                                     // callers waiting for the current sync
  var rejected = {};                                                    // ids the server refused
  var inflight = {};                                                    // ids in an upload that has not answered yet
  var latestAction = {};                                                // id -> number of the newest action on that entry
  var actionCount = 0;
  var editing = null;                                                   // { id, date } while an entry is being edited

  var $ = function (id) { return document.getElementById(id); };

  function el(tag, props, kids) {
    var n = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k === 'class') n.className = props[k];
      else if (k === 'text') n.textContent = props[k];
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), props[k]);
      else n.setAttribute(k, props[k]);
    });
    (kids || []).forEach(function (c) { n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }

  // ── Dates and ids ────────────────────────────────────────────────────────────────────────
  function pad(n) { return n < 10 ? '0' + n : String(n); }
  function dateStr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function todayStr() { return dateStr(new Date()); }
  function yesterdayStr() { var d = new Date(); d.setDate(d.getDate() - 1); return dateStr(d); }
  function nowStr() {
    var d = new Date();
    return dateStr(d) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function prettyDate(s) {
    var p = String(s).split('-');
    if (p.length !== 3) return s;
    return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }

  // ── Toast ────────────────────────────────────────────────────────────────────────────────
  var toastTimer = null;
  function toast(msg, ms) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, ms || 2200);
  }

  // ── Backend calls ────────────────────────────────────────────────────────────────────────
  // A URL copied from a browser tab can contain "/u/1/" (the signed-in account index); drop it.
  function normalizeUrl(u) {
    return String(u || '').trim().replace(/\/macros\/u\/\d+\//, '/macros/');
  }

  function validUrl(u) {
    return /^https:\/\/script\.google\.com\//.test(u) || /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(u);
  }

  function api(action, payload) {
    var body = Object.assign({ token: cfg.token, action: action }, payload || {});
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 20000);
    // No custom headers: a plain-text POST avoids a CORS preflight, which Apps Script does not answer.
    return fetch(cfg.url, { method: 'POST', body: JSON.stringify(body), redirect: 'follow', signal: ctrl.signal })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (j) {
        clearTimeout(timer);
        if (!j.ok) { var e = new Error(j.error || 'error'); e.server = true; throw e; }
        return j;
      })
      .catch(function (e) { clearTimeout(timer); throw e; });
  }

  function applyState(st) {
    if (!st) return;
    var before = JSON.stringify(lists);
    if (!dirty) {
      lists = { apps: st.apps || [], accounts: st.accounts || [], items: st.items || [] };
    } else {
      lists.items = st.items || lists.items;
    }
    lsSet(LS.lists, lists);
    srv = { recent: st.recent || [], counts: st.counts || {}, total: st.recentTotal || 0 };
    extra = []; // pages loaded earlier are stale once the first page changed
    lsSet(LS.srv, srv);
    // Rebuild the dropdowns only when the lists really changed, so a background refresh never
    // touches the form the user is looking at.
    if (JSON.stringify(lists) !== before) {
      renderSelects(true);
      renderChips();
    }
    renderRecent();
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    if (queue.length || dirty) retryTimer = setTimeout(sync, 30000);
  }

  // sync() resolves when the upload attempt that covers the caller's entry has finished.
  function sync() {
    if (!cfg) return Promise.resolve();
    if (syncing) {
      syncAgain = true;
      return new Promise(function (resolve) { waiters.push(resolve); });
    }
    syncing = true;
    renderBadge();
    var st = null;
    var chain = Promise.resolve();
    var kind = function (op) { return function (q) { return (q.op || 'add') === op; }; };
    var dropFromQueue = function (items) {
      queue = queue.filter(function (q) { return items.indexOf(q) === -1; });
      lsSet(LS.queue, queue);
    };
    var noteRejections = function (r, what) {
      var rej = (r.result && r.result.rejected) || [];
      rej.forEach(function (x) { rejected[x.id] = true; });
      if (rej.length) toast(rej.length + ' ' + what + ' rejected by the server: ' + rej[0].error, 5000);
    };

    // 1. new entries
    chain = chain.then(function () {
      var batch = queue.filter(kind('add'));
      if (!batch.length) return null;
      batch.forEach(function (b) { inflight[b.id] = true; });
      var release = function () { batch.forEach(function (b) { delete inflight[b.id]; }); };
      return api('add', { entries: batch }).then(function (r) {
        release();
        dropFromQueue(batch);
        st = r.state;
        noteRejections(r, 'entry');
      }, function (err) { release(); throw err; });
    });
    // 2. edits of entries that were already uploaded
    chain = chain.then(function () {
      var batch = queue.filter(kind('update'));
      if (!batch.length) return null;
      var entries = batch.map(function (q) { var c = Object.assign({}, q); delete c.op; return c; });
      return api('update', { entries: entries }).then(function (r) {
        dropFromQueue(batch);
        st = r.state;
        noteRejections(r, 'change');
      });
    });
    // 3. deletes of entries that were already uploaded, one at a time
    chain = chain.then(function () {
      return queue.filter(kind('delete')).reduce(function (p, d) {
        return p.then(function () {
          return api('delete', { id: d.id }).then(function (r) { dropFromQueue([d]); st = r.state; });
        });
      }, Promise.resolve());
    });
    if (dirty) {
      chain = chain.then(function () {
        return api('saveLists', { apps: lists.apps, accounts: lists.accounts }).then(function (r) {
          dirty = false;
          lsSet(LS.dirty, false);
          st = r.state;
        });
      });
    }
    return chain
      .then(function () { return st ? { state: st } : api('init'); })
      .then(function (r) { lastErr = null; applyState(r.state); })
      .catch(function (e) {
        lastErr = e;
        if (e && e.message === 'unauthorized') toast('Token rejected. Check Settings.');
      })
      .then(function () {
        syncing = false;
        renderBadge();
        renderRecent();
        if (syncAgain) { syncAgain = false; return sync(); }
        scheduleRetry();
        var w = waiters;
        waiters = [];
        w.forEach(function (resolve) { resolve(); });
      });
  }

  // Each entry only shows the message of its newest action (save, edit or delete), so a slow
  // upload of an older action can never overwrite the message of a newer one.
  function newAction(id) {
    latestAction[id] = ++actionCount;
    return latestAction[id];
  }

  // Tells the user what happened to an entry they just saved, with its date.
  function announce(entry) {
    var label = prettyDate(entry.date);
    var mine = newAction(entry.id);
    toast('Saving for ' + label + '…', 20000);
    sync().then(function () {
      if (latestAction[entry.id] !== mine) return; // a newer action on this entry speaks now
      if (rejected[entry.id]) return; // the rejection message is already on screen
      var waiting = queue.some(function (q) { return q.id === entry.id; });
      toast(waiting
        ? 'Saved on this phone for ' + label + '. Will upload when online.'
        : 'Saved for ' + label + ' ✓', waiting ? 4000 : 2500);
    });
  }

  // ── Rendering ────────────────────────────────────────────────────────────────────────────
  function show(view) {
    ['viewSetup', 'viewLog', 'viewRecent', 'viewHistory', 'viewSettings'].forEach(function (v) { $(v).hidden = (v !== view); });
    $('tabs').hidden = !(view === 'viewLog' || view === 'viewRecent' || view === 'viewHistory');
    window.scrollTo(0, 0);
  }

  function showTab(tab) {
    currentTab = tab;
    ssSet('ea.tab', tab);
    $('tabLog').classList.toggle('on', tab === 'log');
    $('tabRecent').classList.toggle('on', tab === 'recent');
    $('tabHistory').classList.toggle('on', tab === 'history');
    show(tab === 'recent' ? 'viewRecent' : tab === 'history' ? 'viewHistory' : 'viewLog');
    if (tab === 'recent') renderRecent();
    if (tab === 'history') openHistory();
  }

  function renderBadge() {
    var b = $('badge');
    var waiting = queue.length + (dirty ? 1 : 0);
    b.className = 'badge';
    if (!cfg) { b.textContent = ''; return; }
    if (syncing) b.textContent = 'syncing…';
    else if (waiting) { b.textContent = (navigator.onLine === false ? 'offline · ' : '') + waiting + ' waiting'; b.classList.add('warn'); }
    else if (lastErr) { b.textContent = 'not synced'; b.classList.add('warn'); }
    else b.textContent = '✓ synced';
  }

  function fillSelect(sel, list, keep) {
    var cur = keep ? sel.value : null;
    sel.textContent = '';
    list.forEach(function (v) { sel.appendChild(el('option', { value: v, text: v })); });
    sel.appendChild(el('option', { value: '', text: '— none —' }));
    sel.appendChild(el('option', { value: OTHER, text: 'Other…' }));
    var ok = cur !== null && Array.prototype.some.call(sel.options, function (o) { return o.value === cur; });
    if (ok) sel.value = cur;
    else sel.selectedIndex = 0; // default: the top of the list
  }

  // keep = true: a background refresh. A dropdown keeps its current choice only if the user touched
  // it; otherwise it goes back to the default (top of the list), e.g. when the lists first arrive.
  function renderSelects(keep) {
    if (!keep) { touched.app = false; touched.account = false; }
    fillSelect($('app'), lists.apps, keep && touched.app);
    fillSelect($('account'), lists.accounts, keep && touched.account);
    syncOther('app');
    syncOther('account');
    updatePreview();
  }

  function syncOther(name) {
    $(name + 'Other').hidden = ($(name).value !== OTHER);
  }

  function fieldValue(name) {
    var v = $(name).value;
    return v === OTHER ? $(name + 'OtherText').value.trim() : v;
  }

  function rankedItems() {
    var order = {};
    lists.items.forEach(function (x, i) { order[x.toLowerCase()] = i; });
    return lists.items.slice().sort(function (a, b) {
      var la = a.toLowerCase(), lb = b.toLowerCase();
      var ua = usage[la] || 0, ub = usage[lb] || 0;
      return ua !== ub ? ub - ua : order[la] - order[lb];
    });
  }

  function renderChips() {
    var q = $('item').value.trim().toLowerCase();
    var ranked = rankedItems();
    var out = [];
    if (q) {
      var starts = [], has = [];
      ranked.forEach(function (x) {
        var l = x.toLowerCase();
        if (l === q) return;
        if (l.indexOf(q) === 0) starts.push(x);
        else if (l.indexOf(q) > 0) has.push(x);
      });
      out = starts.concat(has).slice(0, 6);
    }
    var box = $('chips');
    box.textContent = '';
    box.hidden = !out.length; // suggestions appear only while typing
    out.forEach(function (x) {
      box.appendChild(el('button', {
        'class': 'chip', type: 'button', text: x,
        onclick: function () { $('item').value = x; renderChips(); updatePreview(); }
      }));
    });
  }

  function currentEntry() {
    return {
      item: $('item').value.trim(),
      amountText: $('amount').value,
      app: fieldValue('app'),
      account: fieldValue('account'),
      counts: !$('notExpense').checked
    };
  }

  function updatePreview() {
    var e = currentEntry();
    var a = parseAmount(e.amountText);
    var hint = $('amountHint');
    hint.className = 'hint';
    if (!e.amountText.trim()) hint.textContent = '';
    else if (!a.ok) { hint.textContent = a.error; hint.classList.add('err'); }
    else if (a.total <= 0) { hint.textContent = 'Amount must be above 0'; hint.classList.add('err'); }
    else if (a.text !== fmtNum(a.total)) hint.textContent = '= ' + fmtNum(a.total);
    else hint.textContent = '';
    var line = a.ok && a.total > 0 ? buildLine(e) : null;
    $('preview').textContent = line || 'Fill the amount to see the line';
    $('save').disabled = !line;
  }

  function renderDate() {
    var d = $('date').value;
    $('dateLabel').textContent = d ? '· ' + prettyDate(d) : '';
    $('dToday').classList.toggle('on', d === todayStr());
    $('dYesterday').classList.toggle('on', d === yesterdayStr());
  }

  // "updated 28 Nov, 14:05" from a 'YYYY-MM-DD HH:mm:ss' stamp.
  function changedLabel(stamp) {
    var m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(stamp || '');
    if (!m) return '';
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    return 'updated ' + d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) + ', ' + m[4] + ':' + m[5];
  }

  function renderRecent() {
    // What the list shows = what the server sent (first page plus any "Load more" pages), with the
    // waiting edits and deletes applied, and the entries that have not uploaded yet on top.
    var asRow = function (q) {
      return {
        id: q.id, date: q.date, line: buildLine(q) || '', pending: true,
        item: q.item, app: q.app, account: q.account, counts: q.counts, amountText: q.amountText,
        updatedAt: q.updatedAt || q.loggedAt
      };
    };
    var adds = {}, edits = {}, deleted = {};
    queue.forEach(function (q) {
      var op = q.op || 'add';
      if (op === 'add') adds[q.id] = q;
      else if (op === 'update') edits[q.id] = q;
      else deleted[q.id] = true;
    });
    var seen = {};
    var server = (srv.recent || []).concat(extra).filter(function (r) {
      if (seen[r.id]) return false;
      seen[r.id] = true;
      return !adds[r.id] && !edits[r.id] && !deleted[r.id];
    });
    var waiting = queue.filter(function (q) { return (q.op || 'add') !== 'delete'; }).map(asRow);
    waiting.sort(function (a, b) { return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0; });
    var all = waiting.concat(server);

    var box = $('recent');
    box.textContent = '';
    var loaded = (srv.recent || []).length + extra.length;
    $('loadMore').hidden = !((srv.total || 0) > loaded);
    if (!all.length) { box.appendChild(el('div', { 'class': 'empty', text: 'Nothing logged yet.' })); return; }
    all.forEach(function (r) {
      var changed = changedLabel(r.updatedAt);
      var meta = prettyDate(r.date) + (changed ? ' · ' + changed : '') + (r.pending ? ' · waiting to upload' : '');
      // "Nothing" entries are deleted and re-added instead; an entry from before the backend
      // update has no fields to edit yet.
      var canEdit = r.item !== NOTHING && r.amountText !== undefined;
      var row = el('div', { 'class': 'r' + (editing && editing.id === r.id ? ' editing' : '') }, [
        el('div', { 'class': 'r-main' }, [
          el('div', { 'class': 'r-line', text: r.line }),
          el('div', { 'class': 'r-meta' + (r.pending ? ' wait' : ''), text: meta })
        ])
      ]);
      if (canEdit) row.appendChild(el('button', { 'class': 'act', type: 'button', 'aria-label': 'Edit entry', text: '✎', onclick: function () { startEdit(r); } }));
      row.appendChild(el('button', { 'class': 'act', type: 'button', 'aria-label': 'Delete entry', text: '🗑', onclick: function () { removeEntry(r); } }));
      box.appendChild(row);
    });
  }

  function loadMore() {
    var have = (srv.recent || []).length + extra.length;
    api('list', { offset: have, limit: 50 })
      .then(function (r) {
        extra = extra.concat(r.entries || []);
        srv.total = r.total;
        renderRecent();
      })
      .catch(function () { toast('Could not load more. Check your connection.', 4000); });
  }

  // ── Actions ──────────────────────────────────────────────────────────────────────────────
  function countFor(date) {
    var n = (srv.counts && srv.counts[date]) || 0;
    queue.forEach(function (q) { if (q.date === date && q.item !== NOTHING) n++; });
    return n;
  }

  function addToListIfAsked(name, key) {
    if ($(name).value !== OTHER || !$(name + 'OtherAdd').checked) return;
    var v = $(name + 'OtherText').value.trim();
    if (!v) return;
    var exists = lists[key].some(function (x) { return x.toLowerCase() === v.toLowerCase(); });
    if (!exists) {
      lists[key].push(v);
      dirty = true;
      lsSet(LS.lists, lists);
      lsSet(LS.dirty, true);
    }
  }

  function enqueue(entry) {
    queue.push(entry);
    lsSet(LS.queue, queue);
    renderRecent();
    renderBadge();
    announce(entry); // shows "Saving for <date>…", uploads, then shows the result
  }

  function resetForm() {
    $('amount').value = '';
    $('item').value = '';
    $('notExpense').checked = false;
    $('appOtherText').value = ''; $('appOtherAdd').checked = false;
    $('accountOtherText').value = ''; $('accountOtherAdd').checked = false;
    renderSelects(false);
    renderChips();
    updatePreview();
    // Deliberately no focus() and no scrolling here: moving the focus to Amount opened the keyboard
    // and scrolled the page to the top after every Save. The page stays exactly where it is.
  }

  // Remembers what was typed: a new App/Account when "Add to list" is ticked, and the item.
  function rememberChoices(e) {
    addToListIfAsked('app', 'apps');
    addToListIfAsked('account', 'accounts');
    if (e.item) {
      var k = e.item.toLowerCase();
      usage[k] = (usage[k] || 0) + 1;
      lsSet(LS.usage, usage);
      if (!lists.items.some(function (x) { return x.toLowerCase() === k; })) {
        lists.items.push(e.item);
        lsSet(LS.lists, lists);
      }
    }
  }

  function save() {
    if (editing) { saveEdit(); return; }
    var e = currentEntry();
    var a = parseAmount(e.amountText);
    if (!a.ok || a.total <= 0) return;
    var entry = {
      id: uuid(),
      date: $('date').value || todayStr(),
      item: e.item,
      amountText: e.amountText.replace(/\s+/g, ''),
      app: e.app,
      account: e.account,
      counts: e.counts,
      loggedAt: nowStr()
    };
    rememberChoices(e);
    enqueue(entry);
    resetForm();
  }

  // ── Editing one of the last entries ──────────────────────────────────────────────────────
  // The entry is opened in the main form. Update changes it in place (same row, same Logged at).
  function setField(name, value) {
    var sel = $(name);
    touched[name] = true;
    $(name + 'OtherText').value = '';
    $(name + 'OtherAdd').checked = false;
    var inList = Array.prototype.some.call(sel.options, function (o) { return o.value === value && o.value !== OTHER; });
    if (!value) sel.value = '';
    else if (inList) sel.value = value;
    else { sel.value = OTHER; $(name + 'OtherText').value = value; }
    syncOther(name);
  }

  function renderEditState() {
    $('editBanner').hidden = !editing;
    if (editing) $('editText').textContent = 'Editing the entry from ' + prettyDate(editing.date);
    $('save').textContent = editing ? 'Update' : 'Save';
    $('nothing').disabled = !!editing;
  }

  function startEdit(r) {
    editReturn = currentTab;
    showTab('log');
    editing = { id: r.id, date: r.date };
    $('amount').value = r.amountText || '';
    $('item').value = r.item || '';
    setField('app', r.app);
    setField('account', r.account);
    $('notExpense').checked = r.counts === false;
    dateTouched = true;
    setDate(r.date);
    renderChips();
    updatePreview();
    renderEditState();
    renderRecent();
    window.scrollTo(0, 0); // the form is above the list: bring it into view
  }

  function endEdit() {
    editing = null;
    renderEditState();
    dateTouched = false;
    resetForm();
    setDate(todayStr());
    renderRecent();
    if (editReturn === 'recent') showTab('recent');
    editReturn = null;
  }

  function saveEdit() {
    var e = currentEntry();
    var a = parseAmount(e.amountText);
    if (!a.ok || a.total <= 0) return;
    var entry = {
      id: editing.id,
      date: $('date').value || todayStr(),
      item: e.item,
      amountText: e.amountText.replace(/\s+/g, ''),
      app: e.app,
      account: e.account,
      counts: e.counts,
      updatedAt: nowStr()
    };
    var label = prettyDate(entry.date);
    rememberChoices(e);
    delete rejected[entry.id];
    var mine = newAction(entry.id);
    toast('Updating entry for ' + label + '…', 20000);

    var addAt = -1, editAt = -1;
    queue.forEach(function (q, i) {
      if (q.id !== entry.id) return;
      if ((q.op || 'add') === 'add') addAt = i;
      else if (q.op === 'update') editAt = i;
    });
    if (addAt >= 0 && !inflight[entry.id]) {
      // Not uploaded yet: change the waiting entry itself, it uploads as the edited version.
      entry.loggedAt = queue[addAt].loggedAt;
      queue[addAt] = entry;
    } else {
      // Already uploaded (or uploading right now): keep one waiting edit for this entry.
      entry.op = 'update';
      if (editAt >= 0) queue[editAt] = entry; else queue.push(entry);
    }
    lsSet(LS.queue, queue);
    endEdit();
    sync().then(function () {
      if (latestAction[entry.id] !== mine) return;
      if (rejected[entry.id]) return; // the rejection message is already on screen
      var waiting = queue.some(function (q) { return q.id === entry.id; });
      toast(waiting
        ? 'Updated on this phone for ' + label + '. Will upload when online.'
        : 'Updated entry for ' + label + ' ✓', waiting ? 4000 : 2500);
    });
  }

  function logNothing() {
    if (editing) return;
    var date = $('date').value || todayStr();
    var n = countFor(date);
    if (n > 0 && !window.confirm(prettyDate(date) + ' already has ' + n + (n === 1 ? ' entry' : ' entries') + '. Add "Nothing" anyway?')) return;
    enqueue({
      id: uuid(), date: date, item: NOTHING, amountText: '0', app: '', account: '',
      counts: true, loggedAt: nowStr()
    });
  }

  function removeEntry(r) {
    if (editing && editing.id === r.id) endEdit();
    var addAt = -1;
    queue.forEach(function (q, i) { if (q.id === r.id && (q.op || 'add') === 'add') addAt = i; });
    if (addAt >= 0 && !inflight[r.id]) {
      // Never uploaded: simply forget it.
      queue.splice(addAt, 1);
      lsSet(LS.queue, queue);
      renderRecent(); renderBadge();
      toast('Removed');
      return;
    }
    if (!window.confirm('Delete this entry?\n\n' + r.line)) return;
    // Uploaded (or uploading right now): hide it now, delete it in the Inbox as soon as there is signal.
    queue = queue.filter(function (q) { return !(q.id === r.id && q.op === 'update'); });
    if (!queue.some(function (q) { return q.id === r.id && q.op === 'delete'; })) queue.push({ op: 'delete', id: r.id });
    lsSet(LS.queue, queue);
    renderRecent(); renderBadge();
    var mine = newAction(r.id);
    toast('Deleting…', 20000);
    sync().then(function () {
      if (latestAction[r.id] !== mine) return;
      var waiting = queue.some(function (q) { return q.id === r.id && q.op === 'delete'; });
      toast(waiting ? 'Removed on this phone. Will delete when online.' : 'Deleted ✓', waiting ? 4000 : 2500);
    });
  }

  // ── History (the master Expenditure sheet, read-only) ───────────────────────────────────
  function fmtMoney(n) {
    return Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }

  function histDateLabel(date, withYear) {
    var p = String(date).split('-');
    var d = new Date(+p[0], +p[1] - 1, +p[2]);
    return d.toLocaleDateString('en-IN', withYear ? { day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' });
  }

  // From/To for each quick range, never before the first date History covers.
  function histPresetRange(name) {
    var now = new Date();
    var y = now.getFullYear(), m = now.getMonth();
    var from, to = todayStr();
    if (name === 'month') from = dateStr(new Date(y, m, 1));
    else if (name === 'last') { from = dateStr(new Date(y, m - 1, 1)); to = dateStr(new Date(y, m, 0)); }
    else if (name === 'three') from = dateStr(new Date(y, m - 2, 1));
    else from = dateStr(new Date(y, 0, 1));
    if (from < HIST_MIN) from = HIST_MIN;
    if (to < HIST_MIN) to = HIST_MIN;
    return { from: from, to: to };
  }

  function histSetRange(from, to) {
    hist.from = from;
    hist.to = to;
    $('hFrom').value = from;
    $('hTo').value = to;
    histMarkPreset();
  }

  function histMarkPreset() {
    document.querySelectorAll('[data-preset]').forEach(function (b) {
      var r = histPresetRange(b.getAttribute('data-preset'));
      b.classList.toggle('on', r.from === hist.from && r.to === hist.to);
    });
  }

  function histSaveView() {
    ssSet('ea.histview', { from: hist.from, to: hist.to, order: hist.order, query: hist.query });
  }

  function openHistory() {
    if (!hist.from) {
      var saved = ssGet('ea.histview', null);
      var dateOk = function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(String(d)); };
      if (saved && dateOk(saved.from) && dateOk(saved.to)) {
        // a refresh: come back to the same range, order and search
        hist.order = saved.order === 'desc' ? 'desc' : 'asc';
        hist.query = String(saved.query || '');
        $('hSearch').value = hist.query;
        histSetRange(saved.from, saved.to);
      } else {
        var r = histPresetRange('month');
        histSetRange(r.from, r.to);
      }
      histFetch(true);
    } else if (Date.now() - hist.fetchedAt > 60000) {
      histFetch(true); // pick up rows pasted into the master sheet since last time
    } else {
      histRender();
    }
  }

  function histCached(key) {
    var c = lsGet(LS.hist, null);
    return c && c.key === key ? c : null;
  }

  function histFetch(force) {
    var from = $('hFrom').value, to = $('hTo').value;
    if (!from || !to) { hist.error = 'Pick both dates.'; histRender(); return; }
    hist.from = from; hist.to = to;
    histMarkPreset();
    histSaveView();
    var key = from + '|' + to;
    if (from > to) { hist.error = 'From is after To.'; hist.data = null; hist.key = ''; histRender(); return; }
    if (!force && key === hist.key && hist.data) { hist.error = ''; histRender(); return; }
    hist.error = '';
    hist.loading = true;
    hist.offline = false;
    histRender();
    api('history', { from: from, to: to })
      .then(function (r) {
        if (hist.from + '|' + hist.to !== key) return; // the dates changed while this was loading
        hist.data = { days: r.days || [], monthly: r.monthly || [] };
        hist.key = key;
        hist.fetchedAt = Date.now();
        hist.savedAt = nowStr();
        lsSet(LS.hist, { key: key, data: hist.data, savedAt: hist.savedAt });
        hist.loading = false;
        hist.error = '';
        histRender();
      })
      .catch(function (e) {
        if (hist.from + '|' + hist.to !== key) return;
        hist.loading = false;
        var cached = e && e.server ? null : histCached(key);
        if (cached) {
          hist.data = cached.data; hist.key = key; hist.savedAt = cached.savedAt; hist.offline = true; hist.error = '';
        } else {
          hist.data = null; hist.key = '';
          hist.error = e && e.server ? e.message : 'History needs a connection.';
        }
        histRender();
      });
  }

  function histRender() {
    var status = $('hStatus'), table = $('hTable'), body = $('hBody');
    $('hOrder').textContent = hist.order === 'asc' ? 'Oldest first' : 'Newest first';
    body.textContent = '';
    table.hidden = true;
    $('hTotal').textContent = '';
    $('hCounts').textContent = '';
    $('hNote').textContent = '';
    if (hist.loading) { status.textContent = 'Loading…'; return; }
    if (hist.error) { status.textContent = hist.error; return; }
    if (!hist.data) { status.textContent = ''; return; }

    var res = histBuild(hist.data, { query: hist.query, newestFirst: hist.order === 'desc' });
    var withYear = hist.from.slice(0, 4) !== hist.to.slice(0, 4);
    $('hTotal').textContent = '₹' + fmtMoney(res.total);
    var counts = res.transactions + (res.transactions === 1 ? ' transaction' : ' transactions') + ' · ' +
      res.days + (res.days === 1 ? ' day' : ' days') + ' · ' + histDateLabel(hist.from, true) + ' – ' + histDateLabel(hist.to, true);
    $('hCounts').textContent = res.query ? 'matching "' + hist.query.trim() + '" · ' + counts : counts;
    var notes = [];
    if (res.blankTotalDays) notes.push(res.blankTotalDays + (res.blankTotalDays === 1 ? ' day has' : ' days have') + ' no Total in the sheet, so their lines are added up.');
    if (res.flagged) notes.push(res.flagged + (res.flagged === 1 ? ' day differs' : ' days differ') + " from the sheet's own Total (marked).");
    if (hist.offline) notes.push('Offline: showing what was loaded at ' + hist.savedAt.slice(11, 16) + '.');
    $('hNote').textContent = notes.join(' ');

    if (!res.rows.length) {
      status.textContent = res.query ? 'No transactions match "' + hist.query.trim() + '".' : 'No entries for these dates.';
      return;
    }
    status.textContent = '';
    table.hidden = false;
    res.rows.forEach(function (row) {
      var detail = el('td', { 'class': 'detail' });
      row.items.forEach(function (it) {
        detail.appendChild(el('div', { 'class': 'it' + (it.counts ? '' : ' nc'), text: it.text }));
      });
      var total = el('td', { 'class': 'c' }, [fmtMoney(row.total)]);
      if (row.flag) total.appendChild(el('div', { 'class': 'h-flag', text: 'sheet: ' + fmtMoney(row.sheetTotal) }));
      body.appendChild(el('tr', { 'class': row.kind === 'monthly' ? 'monthly' : 'day' }, [
        el('td', { 'class': 'c', text: row.kind === 'monthly' ? 'Monthly' : histDateLabel(row.date, withYear) }),
        el('td', { 'class': 'c', text: row.day ? row.day.slice(0, 3) : '' }),
        detail,
        total
      ]));
    });
  }

  // ── Settings ─────────────────────────────────────────────────────────────────────────────
  function openSettings() {
    working = { apps: lists.apps.slice(), accounts: lists.accounts.slice() };
    $('cfgUrl').value = cfg ? cfg.url : '';
    $('cfgToken').value = cfg ? cfg.token : '';
    $('ver').textContent = 'App version ' + VERSION;
    renderEditors();
    renderSyncInfo();
    show('viewSettings');
  }

  function renderSyncInfo() {
    var parts = [queue.length + (queue.length === 1 ? ' change' : ' changes') + ' waiting to upload'];
    if (dirty) parts.push('list changes waiting');
    if (lastErr) parts.push('last sync failed: ' + lastErr.message);
    $('syncInfo').textContent = parts.join(' · ');
  }

  function renderEditor(boxId, key) {
    var box = $(boxId);
    box.textContent = '';
    var arr = working[key];
    arr.forEach(function (name, i) {
      var nameEl = el('span', { 'class': 'name' }, [name]);
      if (i === 0) nameEl.appendChild(el('span', { 'class': 'def', text: 'default' }));
      var up = el('button', { type: 'button', 'aria-label': 'Move up', text: '▲', onclick: function () { move(key, i, -1); } });
      var down = el('button', { type: 'button', 'aria-label': 'Move down', text: '▼', onclick: function () { move(key, i, 1); } });
      var del = el('button', { type: 'button', 'aria-label': 'Remove', text: '✕', onclick: function () { arr.splice(i, 1); renderEditors(); } });
      if (i === 0) up.disabled = true;
      if (i === arr.length - 1) down.disabled = true;
      box.appendChild(el('div', { 'class': 'row' }, [nameEl, up, down, del]));
    });
  }

  function renderEditors() {
    renderEditor('edApps', 'apps');
    renderEditor('edAccounts', 'accounts');
  }

  function move(key, i, dir) {
    var arr = working[key];
    var j = i + dir;
    if (j < 0 || j >= arr.length) return;
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    renderEditors();
  }

  function addEntry(inputId, key) {
    var v = $(inputId).value.trim();
    if (!v) return;
    if (working[key].some(function (x) { return x.toLowerCase() === v.toLowerCase(); })) { toast('Already in the list'); return; }
    working[key].push(v);
    $(inputId).value = '';
    renderEditors();
  }

  function saveSettings() {
    var url = normalizeUrl($('cfgUrl').value), token = $('cfgToken').value.trim();
    if (!validUrl(url) || !token) { toast('Check the URL and token'); return; }
    var connChanged = !cfg || cfg.url !== url || cfg.token !== token;
    cfg = { url: url, token: token };
    lsSet(LS.cfg, cfg);
    var listsChanged = JSON.stringify(working.apps) !== JSON.stringify(lists.apps) ||
      JSON.stringify(working.accounts) !== JSON.stringify(lists.accounts);
    if (listsChanged) {
      lists.apps = working.apps; lists.accounts = working.accounts;
      dirty = true;
      lsSet(LS.lists, lists); lsSet(LS.dirty, true);
    }
    renderSelects(false);
    showTab(currentTab);
    renderBadge();
    toast('Settings saved');
    if (connChanged || listsChanged) sync();
  }

  // ── Setup and wiring ─────────────────────────────────────────────────────────────────────
  function readHashConfig() {
    var h = location.hash.replace(/^#/, '');
    if (!h) return;
    var p = new URLSearchParams(h);
    var u = normalizeUrl(p.get('u')), t = p.get('t');
    if (u && t && validUrl(u)) {
      cfg = { url: u, token: t };
      lsSet(LS.cfg, cfg);
    }
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
  }

  function saveSetup() {
    var url = normalizeUrl($('setupUrl').value), token = $('setupToken').value.trim();
    if (!validUrl(url) || !token) { toast('Check the URL and token'); return; }
    cfg = { url: url, token: token };
    lsSet(LS.cfg, cfg);
    start();
  }

  function setDate(d) {
    $('date').value = d;
    renderDate();
  }

  function wire() {
    $('btnSettings').addEventListener('click', function () {
      if ($('viewSettings').hidden) openSettings(); else showTab(currentTab);
    });
    $('setupSave').addEventListener('click', saveSetup);
    $('amount').addEventListener('input', updatePreview);
    $('item').addEventListener('input', function () { renderChips(); updatePreview(); });
    $('notExpense').addEventListener('change', updatePreview);
    $('plus').addEventListener('click', function () {
      var a = $('amount');
      var s = a.selectionStart == null ? a.value.length : a.selectionStart;
      var e = a.selectionEnd == null ? s : a.selectionEnd;
      a.value = a.value.slice(0, s) + '+' + a.value.slice(e);
      a.focus();
      a.setSelectionRange(s + 1, s + 1);
      updatePreview();
    });
    ['app', 'account'].forEach(function (name) {
      $(name).addEventListener('change', function () {
        touched[name] = true;
        syncOther(name);
        if ($(name).value === OTHER) $(name + 'OtherText').focus();
        updatePreview();
      });
      $(name + 'OtherText').addEventListener('input', updatePreview);
    });
    document.querySelectorAll('[data-clear]').forEach(function (b) {
      b.addEventListener('click', function () {
        var name = b.getAttribute('data-clear');
        touched[name] = true;
        $(name).value = '';
        syncOther(name);
        updatePreview();
      });
    });
    $('dToday').addEventListener('click', function () { dateTouched = false; setDate(todayStr()); });
    $('dYesterday').addEventListener('click', function () { dateTouched = true; setDate(yesterdayStr()); });
    $('date').addEventListener('change', function () { dateTouched = true; renderDate(); });
    $('save').addEventListener('click', save);
    $('editCancel').addEventListener('click', endEdit);
    $('nothing').addEventListener('click', logNothing);
    $('settingsBack').addEventListener('click', function () { showTab(currentTab); });
    $('tabLog').addEventListener('click', function () { showTab('log'); });
    $('tabRecent').addEventListener('click', function () { showTab('recent'); });
    $('tabHistory').addEventListener('click', function () { showTab('history'); });
    document.querySelectorAll('[data-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        var r = histPresetRange(b.getAttribute('data-preset'));
        histSetRange(r.from, r.to);
        histFetch(false);
      });
    });
    $('hFrom').addEventListener('change', function () { histFetch(false); });
    $('hTo').addEventListener('change', function () { histFetch(false); });
    $('hSearch').addEventListener('input', function () { hist.query = $('hSearch').value; histSaveView(); histRender(); });
    $('hOrder').addEventListener('click', function () { hist.order = hist.order === 'asc' ? 'desc' : 'asc'; histSaveView(); histRender(); });
    $('loadMore').addEventListener('click', loadMore);
    $('settingsSave').addEventListener('click', saveSettings);
    $('addAppBtn').addEventListener('click', function () { addEntry('addApp', 'apps'); });
    $('addAccountBtn').addEventListener('click', function () { addEntry('addAccount', 'accounts'); });
    $('syncNow').addEventListener('click', function () { sync().then(renderSyncInfo); });
    window.addEventListener('online', sync);
    window.addEventListener('offline', renderBadge);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (!dateTouched) setDate(todayStr());
      sync();
    });
  }

  function start() {
    if (!cfg) { show('viewSetup'); renderBadge(); return; }
    setDate(todayStr());
    renderSelects(false);
    renderChips();
    renderRecent();
    renderBadge();
    updatePreview();
    var tab = ssGet('ea.tab', 'log');
    showTab(tab === 'recent' || tab === 'history' ? tab : 'log');
    sync();
  }

  readHashConfig();
  wire();
  start();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // When a new version takes over, reload once so it runs straight away. Skipped on the very
    // first install (nothing to replace) and while a half-typed entry is on screen. Waiting
    // entries are kept in the phone's storage, so a reload never loses them.
    var hadController = !!navigator.serviceWorker.controller;
    var reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!hadController || reloaded) return;
      if ($('amount').value || $('item').value) { toast('Update ready. Reopen the app to use it.'); return; }
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js').catch(function () { /* offline start is a bonus */ });
  }
})();
