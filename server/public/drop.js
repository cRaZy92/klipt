// The drop page (/d/<code>): someone without an account sends a video to the link's maker.
// A small tus 1.0 client (create, PATCH in chunks, HEAD to resume); what this browser sent is kept
// in local storage, so reopening the link shows the links again and picks up a cut-off upload.
(function () {
  'use strict';
  var page = document.querySelector('.drop-page');
  if (!page) return;
  var code = page.dataset.code;
  var open = page.dataset.open === 'true';
  var maxBytes = Number(page.dataset.maxBytes) || 0;
  var CHUNK = 8 * 1024 * 1024;
  var $ = function (role) { return page.querySelector('[data-role="' + role + '"]'); };
  var key = 'klipt-drop:' + code;

  function load() {
    try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; }
  }
  function save(state) {
    try { localStorage.setItem(key, JSON.stringify(state)); } catch (e) { /* private mode: no memory */ }
  }
  function token() {
    var state = load();
    if (state.token) return state.token;
    var bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    var t = btoa(String.fromCharCode.apply(null, bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    state.token = t;
    save(state);
    return t;
  }
  function headers(extra) {
    var h = { 'tus-resumable': '1.0.0', 'x-klipt-drop': code, 'x-klipt-drop-sender': token() };
    for (var k in extra) h[k] = extra[k];
    return h;
  }
  function showError(text) {
    var el = $('error');
    el.textContent = text;
    el.hidden = !text;
  }
  function gb(bytes) {
    return bytes >= 1024 * 1024 * 1024 ? (bytes / 1024 / 1024 / 1024).toFixed(1).replace(/\.0$/, '') + ' GB' : Math.round(bytes / 1024 / 1024) + ' MB';
  }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // ── Clips sent from this browser ──
  function renderSent() {
    var sent = load().sent || [];
    var list = $('sent-list');
    if (!list) return;
    list.textContent = '';
    sent.forEach(function (s) {
      var li = document.createElement('li');
      var a = document.createElement('a');
      a.href = s.shareUrl;
      a.textContent = s.title || s.shareUrl;
      a.target = '_blank';
      a.rel = 'noopener';
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn small';
      b.textContent = 'Copy link';
      b.addEventListener('click', function () { copyText(s.shareUrl); });
      li.appendChild(a);
      li.appendChild(b);
      list.appendChild(li);
    });
    $('sent').hidden = sent.length === 0;
  }
  function remember(uploadId, title, shareUrl) {
    var state = load();
    state.sent = (state.sent || []).filter(function (s) { return s.uploadId !== uploadId; });
    state.sent.unshift({ uploadId: uploadId, title: title, shareUrl: shareUrl });
    delete state.uploading;
    delete state.pending;
    save(state);
    renderSent();
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); } catch (e) {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } finally { ta.remove(); }
    }
    var toast = document.getElementById('toast');
    if (toast) {
      toast.textContent = 'Link copied';
      toast.hidden = false;
      setTimeout(function () { toast.hidden = true; }, 2500);
    }
  }

  // ── Progress ──
  var started = 0;
  function progress(sent, total) {
    $('progress').hidden = false;
    var pct = total ? Math.floor((sent / total) * 100) : 0;
    $('bar').style.width = pct + '%';
    var text = pct + '%';
    var elapsed = (Date.now() - started) / 1000;
    if (sent > 0 && elapsed > 2 && sent < total) {
      var left = Math.round(((total - sent) / sent) * elapsed);
      text += ' · ' + (left >= 90 ? Math.round(left / 60) + ' min left' : left + ' s left');
    }
    $('progress-text').textContent = text;
  }

  // ── tus ──
  async function create(file) {
    var res = await fetch('/api/uploads', { method: 'POST', headers: headers({ 'upload-length': String(file.size) }) });
    if (res.status === 410) throw new Error("This drop link doesn't take clips anymore.");
    if (res.status === 429) throw new Error('Too many uploads from here. Try again in a few minutes.');
    if (res.status === 413) throw new Error('This file is bigger than ' + gb(maxBytes) + ', the most this server takes.');
    if (res.status === 507) throw new Error('The server is out of space right now. Try again later.');
    if (res.status !== 201) throw new Error('The upload could not start. Try again.');
    return new URL(res.headers.get('location'), location.href).pathname;
  }
  async function offsetOf(url) {
    var res = await fetch(url, { method: 'HEAD', headers: headers({}) });
    if (res.status !== 200) return null;
    return Number(res.headers.get('upload-offset'));
  }
  async function send(url, file, offset) {
    var tries = 0;
    while (offset < file.size) {
      var chunk = file.slice(offset, offset + CHUNK);
      try {
        var res = await fetch(url, {
          method: 'PATCH',
          headers: headers({ 'content-type': 'application/offset+octet-stream', 'upload-offset': String(offset) }),
          body: chunk,
        });
        if (res.status === 204) {
          offset = Number(res.headers.get('upload-offset')) || offset + chunk.size;
          tries = 0;
          progress(offset, file.size);
          continue;
        }
        if (res.status === 404 || res.status === 410) throw new Error('gone');
        if (res.status === 409) {
          var at = await offsetOf(url);
          if (at === null) throw new Error('gone');
          offset = at;
          continue;
        }
      } catch (e) {
        if (e.message === 'gone') throw new Error('This upload stopped too long ago. Start it again.');
      }
      if (++tries > 3) throw new Error("The upload keeps failing. Check your connection and try again: it picks up where it stopped.");
      await wait(1000 * Math.pow(2, tries));
      var again = await offsetOf(url).catch(function () { return null; });
      if (again !== null) offset = again;
    }
  }
  async function finish(uploadId, title) {
    for (var i = 0; i < 5; i++) {
      var res = await fetch('/api/drops/' + encodeURIComponent(code) + '/clips', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-klipt-drop-sender': token() },
        body: JSON.stringify({ uploadId: uploadId, title: title }),
      });
      if (res.ok) return res.json();
      if (res.status !== 409 && res.status < 500) break;
      await wait(2000);
    }
    throw new Error('The clip could not be finished. Try again.');
  }
  async function statusOf(uploadId) {
    var res = await fetch('/api/drops/' + encodeURIComponent(code) + '/uploads/' + encodeURIComponent(uploadId), {
      headers: { 'x-klipt-drop-sender': token() },
    });
    return res.ok ? res.json() : null;
  }

  // ── Done: the link, copyable once it plays ──
  async function showDone(status, title) {
    $('progress').hidden = true;
    var form = $('form');
    if (form) form.hidden = true;
    $('done').hidden = false;
    var link = $('link');
    var copyBtn = $('copy');
    var openBtn = $('open');
    while (status && status.state === 'preparing') {
      $('done-title').textContent = 'Getting it ready…';
      link.textContent = status.shareUrl || '';
      $('done-note').textContent = 'Klipt is preparing your clip. Keep this page open: the link works in a moment.';
      copyBtn.disabled = true;
      await wait(3000);
      status = (await statusOf(status.uploadId)) || status;
    }
    if (!status || status.state === 'failed') {
      $('done').hidden = true;
      if (form) form.hidden = false;
      showError((status && status.message) || 'Something went wrong. Try again.');
      var st = load();
      delete st.uploading;
      delete st.pending;
      save(st);
      return;
    }
    $('done-title').textContent = "Done. Here's your link";
    link.textContent = status.shareUrl;
    $('done-note').textContent = 'Paste it in Discord or anywhere else.';
    copyBtn.disabled = false;
    copyBtn.onclick = function () { copyText(status.shareUrl); };
    openBtn.href = status.shareUrl;
    openBtn.hidden = false;
    remember(status.uploadId, title, status.shareUrl);
    var info = await fetch('/api/drops/code/' + encodeURIComponent(code)).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
    $('again').hidden = !(info && info.open && info.remaining > 0);
  }

  var busy = false;
  window.addEventListener('beforeunload', function (ev) {
    if (!busy) return;
    ev.preventDefault();
    ev.returnValue = '';
  });

  async function upload(file, title, resumeUrl) {
    busy = true;
    showError('');
    started = Date.now();
    try {
      var url = resumeUrl;
      var offset = 0;
      if (url) {
        var at = await offsetOf(url);
        if (at === null) url = null;
        else offset = at;
      }
      if (!url) {
        url = await create(file);
        offset = 0;
      }
      var state = load();
      state.uploading = { url: url, name: file.name, size: file.size, lastModified: file.lastModified, title: title };
      save(state);
      progress(offset, file.size);
      await send(url, file, offset);
      $('progress-text').textContent = 'Finishing…';
      var uploadId = url.split('/').pop();
      // All sent: from here a reload picks it up by its status, not by sending again.
      var sentState = load();
      delete sentState.uploading;
      sentState.pending = { uploadId: uploadId, title: title };
      save(sentState);
      busy = false;
      await showDone(await finish(uploadId, title), title);
    } catch (e) {
      busy = false;
      $('progress').hidden = true;
      showError(e.message || 'Something went wrong. Try again.');
      var form = $('form');
      if (form) form.hidden = false;
    }
  }

  // ── The form ──
  var form = $('form');
  var picked = null;
  function pick(file) {
    showError('');
    if (!file) return;
    if (maxBytes && file.size > maxBytes) {
      showError('This file is bigger than ' + gb(maxBytes) + ', the most this server takes.');
      return;
    }
    picked = file;
    $('zone-text').textContent = file.name + ' · ' + gb(file.size);
    var title = $('title');
    if (!title.value.trim()) title.value = file.name.replace(/\.[^.]+$/, '').slice(0, 100);
    $('send').disabled = false;
  }
  if (form) {
    var zone = $('zone');
    var input = $('file');
    zone.addEventListener('dragover', function (ev) { ev.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', function () { zone.classList.remove('over'); });
    zone.addEventListener('drop', function (ev) {
      ev.preventDefault();
      zone.classList.remove('over');
      pick(ev.dataTransfer.files[0]);
    });
    input.addEventListener('change', function () { pick(input.files[0]); });
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (!picked || busy) return;
      form.hidden = true;
      var state = load();
      var u = state.uploading;
      // The same file again after a cut-off upload: go on where it stopped.
      var resume = u && u.name === picked.name && u.size === picked.size && u.lastModified === picked.lastModified ? u.url : null;
      upload(picked, $('title').value.trim(), resume);
    });
    $('again').addEventListener('click', function () {
      picked = null;
      $('done').hidden = true;
      $('title').value = '';
      $('zone-text').textContent = 'Drag a video here or pick a file';
      $('send').disabled = true;
      form.hidden = false;
    });
  }

  renderSent();
  // Sent in full before the page closed: finish it (again: finishing twice is fine) and show where it got.
  var pending = load().pending;
  if (pending) {
    ['closed', 'ask', 'ask-note', 'form'].forEach(function (r) { var el = $(r); if (el) el.hidden = true; });
    finish(pending.uploadId, pending.title)
      .catch(function () { return statusOf(pending.uploadId); })
      .then(function (s) { return showDone(s, pending.title); });
    return;
  }
  // A cut-off upload: say how to go on (a browser can't reopen the file by itself).
  var leftover = load().uploading;
  if (leftover && open && form) {
    ['closed'].forEach(function (r) { $(r).hidden = true; });
    ['ask', 'ask-note', 'form'].forEach(function (r) { $(r).hidden = false; });
    showError('Your upload of ' + leftover.name + ' stopped. Pick the same file again to go on where it stopped.');
  }
})();
