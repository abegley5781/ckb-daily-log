/* CKB Daily Log. A phone page that saves a Job Log Entry to CKB's GHL, linked to the Job and the
   Job's homeowner(s), with photos. Works with no signal: entries wait in an outbox on the phone and
   send when there's signal.

   Nothing CKB-specific is in this file. The GHL key and location come from a settings file loaded on
   the phone (Setup), and everything else (jobs, homeowners, field choices, link types) is read from
   GHL. The page never sends anything anywhere except services.leadconnectorhq.com.

   GHL facts this relies on (tested 2026-12-21 on a ZZ test job):
   - Create record: POST /objects/custom_objects.job_log_entries/records {locationId, properties}
   - Links: POST /associations/relations {locationId, associationId, firstRecordId, secondRecordId}
     job_job_log_entry: first = log entry, second = job. job_log_entry_customer: first = contact, second = log entry.
   - Photos: POST /medias/upload-file (multipart), then photo = [{url, meta:{name, extension, size}}].
   - The homeowner email (workflow J1) fires on "Job Log Entry Created" with Email the homeowner = Yes,
     waits 2 minutes, then emails the entry's Customer contacts. The page links the Customer right after
     creating the entry, well inside the 2 minutes. */
(function () {
  'use strict';
  var API = 'https://services.leadconnectorhq.com';
  var LOG_KEY = 'custom_objects.job_log_entries';
  var JOB_KEY = 'custom_objects.jobs';
  var MAX_PHOTOS = 5;
  var $app = document.getElementById('app');
  var $net = document.getElementById('net');
  var $nav = document.getElementById('navBtn');

  // ---------- small helpers ----------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function ls(k, v) { if (v === undefined) { try { return JSON.parse(localStorage.getItem('ckbLog.' + k)); } catch (e) { return null; } } localStorage.setItem('ckbLog.' + k, JSON.stringify(v)); }
  function today() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function dayLabel(iso) { var p = iso.split('-'); var d = new Date(+p[0], +p[1] - 1, +p[2]); return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ' ' + (+p[1]) + '/' + (+p[2]); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function shortName(jobName) {
    var head = String(jobName || '').split(' - ')[0].trim();
    var words = head.split(/\s+/).filter(Boolean);
    if (!words.length) return 'Job';
    return String(jobName).indexOf(' - ') >= 0 ? words[words.length - 1] : words[0];
  }

  // ---------- IndexedDB: outbox (entries + photos) and draft photos ----------
  var dbp = new Promise(function (res, rej) {
    var r = indexedDB.open('ckblog', 1);
    r.onupgradeneeded = function () { r.result.createObjectStore('outbox', { keyPath: 'id' }); r.result.createObjectStore('draft', { keyPath: 'id' }); };
    r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); };
  });
  function tx(store, mode, fn) {
    return dbp.then(function (db) {
      return new Promise(function (res, rej) {
        var t = db.transaction(store, mode), s = t.objectStore(store), out = fn(s);
        t.oncomplete = function () { res(out && out.result !== undefined ? out.result : out); };
        t.onerror = function () { rej(t.error); };
      });
    });
  }
  var db = {
    all: function (store) { return tx(store, 'readonly', function (s) { return s.getAll(); }); },
    put: function (store, v) { return tx(store, 'readwrite', function (s) { s.put(v); }); },
    del: function (store, id) { return tx(store, 'readwrite', function (s) { s.delete(id); }); },
    clear: function (store) { return tx(store, 'readwrite', function (s) { s.clear(); }); }
  };
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist();

  // ---------- GHL ----------
  function settings() { return ls('settings'); }
  function ghl(method, path, body, isForm) {
    var st = settings();
    var h = { Authorization: 'Bearer ' + st.token, Version: '2021-07-28', Accept: 'application/json' };
    if (body && !isForm) h['Content-Type'] = 'application/json';
    return fetch(API + path, { method: method, headers: h, body: body ? (isForm ? body : JSON.stringify(body)) : undefined })
      .then(function (r) {
        return r.text().then(function (t) {
          var j = null; try { j = t ? JSON.parse(t) : {}; } catch (e) { j = { raw: t }; }
          if (!r.ok) { var m = (j && (j.message || j.error)) || t; throw new Error(r.status + ' ' + (Array.isArray(m) ? m.join('; ') : m)); }
          return j;
        });
      });
  }

  // Jobs, homeowners, field choices and link types: read from GHL, kept on the phone for offline use.
  function refreshJobs() {
    var loc = settings().locationId, cache = { at: new Date().toISOString(), jobs: [], fields: {}, assoc: {} };
    return ghl('GET', '/associations/?locationId=' + loc + '&skip=0&limit=100').then(function (r) {
      (r.associations || []).forEach(function (a) { cache.assoc[a.key] = a.id; });
      ['job_job_log_entry', 'job_log_entry_customer', 'job_homeowner'].forEach(function (k) { if (!cache.assoc[k]) throw new Error('GHL link type "' + k + '" not found'); });
      return ghl('GET', '/objects/' + LOG_KEY + '?locationId=' + loc + '&fetchProperties=true');
    }).then(function (r) {
      (r.fields || []).forEach(function (f) {
        var k = f.fieldKey.replace(LOG_KEY + '.', '');
        cache.fields[k] = (f.options || []).map(function (o) { return { key: o.key, label: o.label || o.key }; });
      });
      return ghl('POST', '/objects/' + JOB_KEY + '/records/search', { locationId: loc, page: 1, pageLimit: 100 });
    }).then(function (r) {
      var jobs = (r.records || []).filter(function (j) { return (j.properties || {}).job_status !== 'complete'; });
      return Promise.all(jobs.map(function (j) {
        return ghl('GET', '/associations/relations/' + j.id + '?locationId=' + loc + '&skip=0&limit=50').then(function (rr) {
          var ids = (rr.relations || []).filter(function (x) { return x.associationKey === 'job_homeowner'; }).map(function (x) { return x.firstRecordId; });
          return Promise.all(ids.map(function (cid) {
            return ghl('GET', '/contacts/' + cid).then(function (c) {
              c = c.contact || {}; return { id: cid, name: ((c.firstName || '') + ' ' + (c.lastName || '')).trim() || c.email || cid, email: c.email || '' };
            }).catch(function () { return { id: cid, name: cid, email: '' }; });
          }));
        }).then(function (owners) {
          var p = j.properties || {};
          return { id: j.id, name: p.job_name || '(no name)', status: p.job_status || '', phase: p.current_phase || '', owners: owners };
        });
      }));
    }).then(function (jobs) {
      jobs.sort(function (a, b) { return a.name.localeCompare(b.name); });
      cache.jobs = jobs; ls('cache', cache); return cache;
    });
  }

  // ---------- photos ----------
  function shrink(file) {
    // Phone photos are 3-12 MB. Shrink to 1600 px on the long side, JPEG, before saving or sending.
    return createImageBitmap(file).then(function (bmp) {
      var s = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
      var c = document.createElement('canvas'); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      return new Promise(function (res) { c.toBlob(function (b) { res(b); }, 'image/jpeg', 0.82); });
    }).catch(function () { return file; });
  }

  // ---------- sending the outbox ----------
  var sending = false;
  function sendOutbox() {
    if (sending || !navigator.onLine || !settings()) return Promise.resolve();
    sending = true;
    return db.all('outbox').then(function (items) {
      var todo = items.filter(function (i) { return i.status !== 'sent'; }).sort(function (a, b) { return a.createdAt.localeCompare(b.createdAt); });
      return todo.reduce(function (p, it) { return p.then(function () { return sendOne(it); }); }, Promise.resolve());
    }).finally(function () { sending = false; render(); });
  }
  function sendOne(it) {
    var loc = settings().locationId, assoc = (ls('cache') || {}).assoc || {};
    it.status = 'sending'; it.error = ''; var save = function () { return db.put('outbox', it); };
    return save().then(function () {
      // 1. photos (each one once; a retry skips the ones already up)
      return it.photos.reduce(function (p, ph, n) {
        return p.then(function () {
          if (ph.url) return;
          var fd = new FormData(); var name = 'log-' + it.date + '-' + (n + 1) + '.jpg';
          fd.append('file', ph.blob, name); fd.append('hosted', 'false'); fd.append('name', name);
          return ghl('POST', '/medias/upload-file?locationId=' + loc, fd, true).then(function (r) {
            if (!r.url) throw new Error('photo upload gave no link');
            ph.url = r.url; ph.meta = { name: name, extension: '.jpg', size: ph.blob.size }; return save();
          });
        });
      }, Promise.resolve());
    }).then(function () {
      // 2. the entry itself
      if (it.recordId) return;
      var props = Object.assign({}, it.props);
      var up = it.photos.filter(function (p) { return p.url; }).map(function (p) { return { url: p.url, meta: p.meta }; });
      if (up.length) props.photo = up;
      return ghl('POST', '/objects/' + LOG_KEY + '/records', { locationId: loc, properties: props }).then(function (r) {
        it.recordId = r.record && r.record.id; if (!it.recordId) throw new Error('GHL gave no record id'); return save();
      });
    }).then(function () {
      // 3. link to the Job
      if (it.linkedJob) return;
      return ghl('POST', '/associations/relations', { locationId: loc, associationId: assoc.job_job_log_entry, firstRecordId: it.recordId, secondRecordId: it.jobId })
        .then(function () { it.linkedJob = true; return save(); });
    }).then(function () {
      // 4. link each homeowner as Customer (who the homeowner email goes to)
      it.linkedCustomers = it.linkedCustomers || [];
      return it.ownerIds.reduce(function (p, cid) {
        return p.then(function () {
          if (it.linkedCustomers.indexOf(cid) >= 0) return;
          return ghl('POST', '/associations/relations', { locationId: loc, associationId: assoc.job_log_entry_customer, firstRecordId: cid, secondRecordId: it.recordId })
            .then(function () { it.linkedCustomers.push(cid); return save(); });
        });
      }, Promise.resolve());
    }).then(function () {
      it.status = 'sent'; it.sentAt = new Date().toISOString();
      it.photos = it.photos.map(function (p) { return { url: p.url, meta: p.meta }; }); // drop the image data once it's in GHL
      return save();
    }).catch(function (e) {
      // A failed connection (weak or no signal) throws a TypeError: keep it waiting and retry later.
      // Anything else is GHL saying no: show its message.
      if (e instanceof TypeError) { it.status = 'waiting'; it.error = ''; }
      else { it.status = 'error'; it.error = String(e.message || e); }
      return save();
    });
  }
  setInterval(function () { if (view === 'sent' || document.visibilityState === 'visible') sendOutbox(); }, 60000);
  window.addEventListener('online', function () { setNet(); sendOutbox(); });
  window.addEventListener('offline', setNet);
  function setNet() { $net.textContent = navigator.onLine ? 'Online' : 'No signal'; }

  // ---------- form state ----------
  function blankDraft() {
    return { jobId: ls('lastJob') || '', date: today(), who: 'andrew', phase: '', hours: '', billable: '', headline: '', done: '',
      slow: 'no', slowNote: '', email: '', buyAmount: '', vendor: '', buyType: '', photoIds: [] };
  }
  var draft = ls('draft') || blankDraft();
  var draftPhotos = []; // [{id, blob, url(objectURL)}]
  function saveDraft() { ls('draft', draft); }
  function loadDraftPhotos() {
    return db.all('draft').then(function (ps) {
      draftPhotos = ps.filter(function (p) { return draft.photoIds.indexOf(p.id) >= 0; })
        .map(function (p) { return { id: p.id, blob: p.blob, url: URL.createObjectURL(p.blob) }; });
    });
  }

  var view = 'log';
  $nav.onclick = function () { view = view === 'log' ? 'sent' : 'log'; render(); };

  // ---------- views ----------
  function render() {
    setNet();
    if (!settings()) { view = 'setup'; }
    $nav.classList.toggle('hidden', view === 'setup' && !settings());
    $nav.textContent = view === 'log' ? 'Sent' : 'New log';
    if (view === 'setup') return renderSetup();
    if (view === 'sent') return renderSent();
    return renderLog();
  }

  function renderSetup() {
    var st = settings();
    $app.innerHTML =
      '<div class="card"><h1>Set up this phone</h1>' +
      '<p class="small muted">Load the settings file once (from Drive: CKB folder, the "daily log settings" file). It holds the GHL key, so it lives only on this phone and in Drive, never on the web page.</p>' +
      '<label class="f">Settings file</label><input type="file" id="setFile" accept=".json,application/json">' +
      '<p class="small muted">Or paste its text:</p><textarea id="setText" placeholder="{ ... }"></textarea>' +
      '<div class="row" style="margin-top:10px"><button class="btn" id="setSave">Save settings</button>' + (st ? '<button class="btn" id="setBack">Back</button>' : '') + '</div>' +
      '<p id="setMsg" class="small"></p></div>' +
      (st ? '<div class="card"><h2>This phone</h2><p class="small">Location: ' + esc(st.locationId) + '</p>' +
        '<button class="btn small" id="setForget">Remove settings from this phone</button></div>' : '');
    var msg = document.getElementById('setMsg');
    function take(text) {
      var j; try { j = JSON.parse(text); } catch (e) { msg.innerHTML = '<span class="bad">That isn\'t a settings file (not JSON).</span>'; return; }
      if (!j.token || !j.locationId) { msg.innerHTML = '<span class="bad">The file needs "token" and "locationId".</span>'; return; }
      ls('settings', { token: j.token, locationId: j.locationId });
      msg.innerHTML = 'Saved. Loading jobs from GHL...';
      refreshJobs().then(function () { view = 'log'; render(); })
        .catch(function (e) { msg.innerHTML = '<span class="bad">Saved, but GHL said: ' + esc(e.message) + '</span>'; });
    }
    document.getElementById('setFile').onchange = function (e) { var f = e.target.files[0]; if (f) f.text().then(take); };
    document.getElementById('setSave').onclick = function () { take(document.getElementById('setText').value); };
    var b = document.getElementById('setBack'); if (b) b.onclick = function () { view = 'log'; render(); };
    var fg = document.getElementById('setForget'); if (fg) fg.onclick = function () { localStorage.removeItem('ckbLog.settings'); localStorage.removeItem('ckbLog.cache'); render(); };
  }

  function seg(name, opts, cur) {
    return '<div class="seg" data-seg="' + name + '">' + opts.map(function (o) {
      return '<button type="button" data-v="' + esc(o.key) + '" class="' + (o.key === cur ? 'on' : '') + '">' + esc(o.label) + '</button>';
    }).join('') + '</div>';
  }

  function renderLog() {
    var cache = ls('cache') || { jobs: [], fields: {} };
    var showTest = !!ls('showTest');
    var jobs = cache.jobs.filter(function (j) { return showTest || !/^zz/i.test(j.name); });
    var job = cache.jobs.filter(function (j) { return j.id === draft.jobId; })[0];
    if (!job && jobs.length === 1) { job = jobs[0]; draft.jobId = job.id; }
    if (job && !draft.phase) draft.phase = job.phase || '';
    var f = cache.fields;
    var shortNames = ls('shortNames') || {};
    var sn = job ? (shortNames[job.id] || shortName(job.name)) : '';

    // Default "Email the homeowner": Yes, unless this phone already sent a Yes entry for this job today.
    var p = db.all('outbox').then(function (items) {
      var already = items.some(function (i) { return i.jobId === draft.jobId && i.date === draft.date && i.props.email_the_homeowner === 'yes'; });
      return already;
    });

    $app.innerHTML =
      (cache.jobs.length ? '' : '<div class="banner">No jobs loaded yet. Tap "Refresh jobs" with signal.</div>') +
      '<div class="card">' +
      '<label class="f">Job</label><select id="job"><option value="">Pick the job</option>' +
      jobs.map(function (j) { return '<option value="' + esc(j.id) + '"' + (j.id === draft.jobId ? ' selected' : '') + '>' + esc(j.name) + '</option>'; }).join('') + '</select>' +
      (job ? '<p class="small muted" style="margin:6px 0 0">Homeowner email goes to: ' + (job.owners.length ? esc(job.owners.map(function (o) { return o.name; }).join(', ')) : '<span class="bad">nobody is linked to this job in GHL</span>') + '</p>' : '') +
      '<label class="f">Date</label><input type="date" id="date" value="' + esc(draft.date) + '">' +
      '<label class="f">Headline <span class="muted small">(optional; the entry title is "' + esc(sn || 'Job') + ' - " + this, or the day)</span></label>' +
      '<input type="text" id="headline" placeholder="e.g. Tile, Trim and touch up" value="' + esc(draft.headline) + '">' +
      '<label class="f">Who</label>' + seg('who', f.who || [], draft.who) +
      '<label class="f">Phase</label><select id="phase"><option value="">-</option>' + (f.phase || []).map(function (o) { return '<option value="' + esc(o.key) + '"' + (o.key === draft.phase ? ' selected' : '') + '>' + esc(o.label) + '</option>'; }).join('') + '</select>' +
      '<label class="f">Hours</label><input type="number" id="hours" inputmode="decimal" step="0.25" min="0" value="' + esc(draft.hours) + '">' +
      '<label class="f">What got done <span class="muted small">(the mic on the keyboard works)</span></label><textarea id="done">' + esc(draft.done) + '</textarea>' +
      '<label class="f">Anything slow it down?</label>' + seg('slow', f.slow_down_cause || [], draft.slow) +
      '<div id="slowWrap" class="' + (draft.slow && draft.slow !== 'no' ? '' : 'hidden') + '"><label class="f">What happened</label><input type="text" id="slowNote" value="' + esc(draft.slowNote) + '"></div>' +
      '<label class="f">Photos <span class="muted small">(up to ' + MAX_PHOTOS + ')</span></label>' +
      '<input type="file" id="photos" accept="image/*" multiple>' +
      '<div class="thumbs" id="thumbs"></div>' +
      '<details' + (draft.buyAmount || draft.billable ? ' open' : '') + ' style="margin-top:10px"><summary>Billable hours and purchases</summary>' +
      '<label class="f">Billable</label>' + seg('billable', [{ key: '', label: 'Not set' }].concat(f.billable || []), draft.billable) +
      '<label class="f">Bought something? Amount</label><input type="number" id="buyAmount" inputmode="decimal" step="0.01" min="0" value="' + esc(draft.buyAmount) + '">' +
      '<label class="f">Vendor</label><input type="text" id="vendor" value="' + esc(draft.vendor) + '">' +
      '<label class="f">Type</label>' + seg('buyType', [{ key: '', label: 'Not set' }].concat(f.purchase_type || []), draft.buyType) +
      '</details>' +
      '<label class="f">Email the homeowner?</label>' + seg('email', f.email_the_homeowner || [], draft.email) +
      '<p class="small muted" id="emailHint" style="margin:6px 0 0"></p>' +
      '</div>' +
      '<p id="formMsg" class="bad"></p>' +
      '<button class="btn primary" id="saveBtn">Save log</button>' +
      '<div class="row" style="margin-top:16px"><button class="btn small" id="refresh">Refresh jobs</button>' +
      '<button class="btn small" id="clear">Clear form</button><button class="btn small" id="setup">Setup</button></div>' +
      '<p class="small muted">Jobs loaded ' + (cache.at ? esc(new Date(cache.at).toLocaleString()) : 'never') + '. ' +
      '<label><input type="checkbox" id="showTest"' + (showTest ? ' checked' : '') + '> show ZZ test jobs</label></p>';

    p.then(function (already) {
      var hint = document.getElementById('emailHint');
      if (!hint) return;
      if (!draft.email) { draft.email = already ? 'no' : 'yes'; saveDraft(); document.querySelectorAll('[data-seg="email"] button').forEach(function (b) { b.classList.toggle('on', b.dataset.v === draft.email); }); }
      hint.textContent = already ? 'This phone already sent a homeowner email for this job today, so this one defaults to No.' : 'Yes sends the homeowner the day\'s update (2 minutes after it saves in GHL).';
    });

    function bind(id, key) { var el = document.getElementById(id); el.oninput = el.onchange = function () { draft[key] = el.value; saveDraft(); }; }
    bind('date', 'date'); bind('headline', 'headline'); bind('hours', 'hours'); bind('done', 'done'); bind('slowNote', 'slowNote');
    bind('buyAmount', 'buyAmount'); bind('vendor', 'vendor'); bind('phase', 'phase');
    document.getElementById('date').addEventListener('change', function () { draft.email = ''; saveDraft(); renderLog(); });
    document.getElementById('job').onchange = function (e) {
      draft.jobId = e.target.value; draft.email = ''; var j = cache.jobs.filter(function (x) { return x.id === draft.jobId; })[0];
      draft.phase = j ? j.phase : ''; ls('lastJob', draft.jobId); saveDraft(); renderLog();
    };
    document.querySelectorAll('[data-seg]').forEach(function (g) {
      g.onclick = function (e) {
        var b = e.target.closest('button'); if (!b) return;
        var k = { who: 'who', slow: 'slow', billable: 'billable', buyType: 'buyType', email: 'email' }[g.dataset.seg];
        draft[k] = b.dataset.v; saveDraft();
        g.querySelectorAll('button').forEach(function (x) { x.classList.toggle('on', x === b); });
        if (k === 'slow') document.getElementById('slowWrap').classList.toggle('hidden', draft.slow === 'no' || !draft.slow);
      };
    });
    document.getElementById('showTest').onchange = function (e) { ls('showTest', e.target.checked); renderLog(); };
    document.getElementById('setup').onclick = function () { view = 'setup'; render(); };
    document.getElementById('clear').onclick = function () { clearForm(); };
    document.getElementById('refresh').onclick = function (e) {
      var b = e.target; b.textContent = 'Loading...'; b.disabled = true;
      refreshJobs().then(function () { renderLog(); }).catch(function (err) { b.textContent = 'Refresh jobs'; b.disabled = false; document.getElementById('formMsg').textContent = 'Could not load jobs: ' + err.message; });
    };
    document.getElementById('photos').onchange = function (e) {
      var files = Array.prototype.slice.call(e.target.files, 0, MAX_PHOTOS - draftPhotos.length);
      Promise.all(files.map(shrink)).then(function (blobs) {
        return Promise.all(blobs.map(function (b) {
          var id = uid(); draft.photoIds.push(id); draftPhotos.push({ id: id, blob: b, url: URL.createObjectURL(b) });
          return db.put('draft', { id: id, blob: b });
        }));
      }).then(function () { saveDraft(); drawThumbs(); e.target.value = ''; });
    };
    drawThumbs();
    document.getElementById('saveBtn').onclick = saveLog;
  }

  function drawThumbs() {
    var t = document.getElementById('thumbs'); if (!t) return;
    t.innerHTML = draftPhotos.map(function (p) { return '<div><img src="' + p.url + '" alt=""><button type="button" data-id="' + p.id + '">x</button></div>'; }).join('');
    t.querySelectorAll('button').forEach(function (b) {
      b.onclick = function () {
        var id = b.dataset.id; draftPhotos = draftPhotos.filter(function (p) { return p.id !== id; });
        draft.photoIds = draft.photoIds.filter(function (x) { return x !== id; }); saveDraft(); db.del('draft', id); drawThumbs();
      };
    });
    var inp = document.getElementById('photos'); if (inp) inp.disabled = draftPhotos.length >= MAX_PHOTOS;
  }

  function clearForm() {
    var keepJob = draft.jobId;
    db.clear('draft'); draftPhotos = []; draft = blankDraft(); draft.jobId = keepJob; saveDraft(); renderLog();
  }

  function saveLog() {
    var cache = ls('cache') || { jobs: [] }, msg = document.getElementById('formMsg');
    var job = cache.jobs.filter(function (j) { return j.id === draft.jobId; })[0];
    if (!job) { msg.textContent = 'Pick the job.'; return; }
    if (!draft.date) { msg.textContent = 'Pick the date.'; return; }
    if (!draft.done.trim()) { msg.textContent = 'Write what got done.'; return; }
    if (draft.email === 'yes' && !job.owners.length) { msg.textContent = 'Nobody is linked to this job as homeowner in GHL, so the email would go nowhere. Set Email to No, or link the homeowner to the Job in GHL and refresh.'; return; }
    var shortNames = ls('shortNames') || {}; var sn = shortNames[job.id] || shortName(job.name);
    var props = {
      entry_title: sn + ' - ' + (draft.headline.trim() || dayLabel(draft.date)),
      work_date: draft.date, who: draft.who || undefined, phase: draft.phase || undefined,
      hours: draft.hours === '' ? undefined : Number(draft.hours), billable: draft.billable || undefined,
      what_got_done: draft.done.trim(), slow_down_cause: draft.slow || 'no',
      slow_down_note: draft.slow && draft.slow !== 'no' ? (draft.slowNote.trim() || undefined) : undefined,
      email_the_homeowner: draft.email || 'no',
      purchase_amount: draft.buyAmount === '' ? undefined : { currency: 'default', value: Number(draft.buyAmount) },
      vendor: draft.vendor.trim() || undefined, purchase_type: draft.buyType || undefined
    };
    Object.keys(props).forEach(function (k) { if (props[k] === undefined) delete props[k]; });
    var item = { id: uid(), createdAt: new Date().toISOString(), status: 'waiting', jobId: job.id, jobName: job.name, date: draft.date,
      ownerIds: job.owners.map(function (o) { return o.id; }), props: props,
      photos: draftPhotos.map(function (p) { return { blob: p.blob }; }), linkedCustomers: [] };
    db.put('outbox', item).then(function () {
      draftPhotos.forEach(function (p) { URL.revokeObjectURL(p.url); });
      return db.clear('draft');
    }).then(function () {
      var keepJob = draft.jobId; draftPhotos = []; draft = blankDraft(); draft.jobId = keepJob; saveDraft();
      view = 'sent'; render(); sendOutbox();
    });
  }

  function renderSent() {
    db.all('outbox').then(function (items) {
      items.sort(function (a, b) { return b.createdAt.localeCompare(a.createdAt); });
      // Sent entries older than 14 days drop off this list (they stay in GHL).
      var cutoff = Date.now() - 14 * 864e5;
      items.filter(function (i) { return i.status === 'sent' && Date.parse(i.sentAt || i.createdAt) < cutoff; }).forEach(function (i) { db.del('outbox', i.id); });
      items = items.filter(function (i) { return !(i.status === 'sent' && Date.parse(i.sentAt || i.createdAt) < cutoff); });
      var waiting = items.filter(function (i) { return i.status !== 'sent'; }).length;
      $app.innerHTML =
        (waiting ? '<div class="banner">' + waiting + ' waiting to send. ' + (navigator.onLine ? '' : 'They\'ll send when there\'s signal.') + '</div>' : (items.length ? '<div class="banner ok">Everything is in GHL.</div>' : '')) +
        '<div class="card"><h2>Logs from this phone</h2>' +
        (items.length ? items.map(function (i) {
          var st = i.status === 'sent' ? '<span class="ok">In GHL</span>' : i.status === 'error' ? '<span class="bad">Not sent: ' + esc(i.error) + '</span>' : i.status === 'sending' ? '<span class="warn">Sending...</span>' : '<span class="warn">Waiting for signal</span>';
          return '<div class="item"><div class="row"><b class="grow">' + esc(i.props.entry_title) + '</b></div>' +
            '<div class="small muted">' + esc(i.jobName) + ' &middot; ' + i.photos.length + ' photo' + (i.photos.length === 1 ? '' : 's') + ' &middot; email homeowner: ' + esc(i.props.email_the_homeowner) + '</div>' +
            '<div class="small">' + st + '</div>' +
            (i.status !== 'sent' && i.status !== 'sending' ? '<div class="row" style="margin-top:6px"><button class="btn small" data-del="' + i.id + '">Delete (not sent)</button></div>' : '') + '</div>';
        }).join('') : '<p class="muted">Nothing yet.</p>') + '</div>' +
        (waiting ? '<button class="btn primary" id="retry">Send now</button>' : '');
      var r = document.getElementById('retry'); if (r) r.onclick = function () { sendOutbox(); };
      $app.querySelectorAll('[data-del]').forEach(function (b) {
        b.onclick = function () {
          if (b.dataset.armed) { db.del('outbox', b.dataset.del).then(render); return; }
          b.dataset.armed = '1'; b.textContent = 'Tap again to delete';
        };
      });
    });
  }

  // ---------- start ----------
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js');
  loadDraftPhotos().then(function () {
    render(); sendOutbox();
    // A phone that was offline at startup: refresh jobs quietly once there's signal and the list is old.
    var c = ls('cache');
    if (settings() && navigator.onLine && (!c || Date.now() - Date.parse(c.at) > 6 * 3600e3)) refreshJobs().then(function () { if (view === 'log') render(); }).catch(function () {});
  });
})();
