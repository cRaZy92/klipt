// Klipt web UI: tiny vanilla helpers. Everything goes through the JSON API.
(function () {
  'use strict';

  function toast(msg) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(function () { el.hidden = true; }, 2500);
  }

  async function api(method, url, body) {
    var res = await fetch(url, {
      method: method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    if (!res.ok) {
      var code = '';
      var serverMessage = '';
      try { var body = await res.json(); code = body.error || ''; serverMessage = body.message || ''; } catch (e) { /* no body */ }
      var err = new Error(code || 'request_failed');
      err.status = res.status;
      err.serverMessage = serverMessage;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }

  var MESSAGES = {
    unknown_user: "Klipt doesn't know that name, or they aren't your friend yet.",
    invalid_guest_name: 'Names of people not on Klipt are up to 40 characters.',
    guest_name_taken: 'You already tagged someone by that name.',
    self: "You can't add yourself.",
    too_many_drop_links: 'You can have 10 open drop links at a time. Turn one off first.',
    visitor_clip: 'Clips sent through a drop link can only be renamed or deleted.',
    invalid_referral: 'That link was already used or expired. Ask for a new one.',
    invalid_credentials: 'Wrong username or password.',
    account_disabled: 'This account is disabled.',
    username_taken: 'That username is taken.',
    invalid_username: 'Usernames are 3-24 letters, numbers or underscores.',
    weak_password: 'Passwords need at least 8 characters.',
    rate_limited: 'Too many attempts. Try again in a minute.',
    unauthorized: 'You are logged out. Log in again and retry.',
    forbidden: "You don't have permission to do that.",
    not_found: 'That no longer exists. Reload the page.',
    cannot_disable_self: "You can't disable your own account.",
    invalid_request: "That didn't work. Reload the page and try again.",
    wrong_password: "That isn't your current password.",
    invalid_display_name: 'Names are up to 32 characters.',
    invalid_reset: 'This password link was used already or has expired. Ask your admin for a new one.',
    password_mismatch: "The two new passwords aren't the same.",
    album_full: 'That album is full (200 clips).',
    album_changed: 'The album changed meanwhile. Reload the page and try again.',
    unknown_clip: 'That clip no longer exists.',
    not_an_image: "That file isn't a picture Klipt can read.",
    unsupported_media_type: 'Use a JPEG, PNG or WebP picture.',
    not_unlocked: 'Earn the achievement that unlocks it first.',
    invalid_recovery: "That username and recovery code don't match, or the code was used already.",
    terms_required: 'Tick the box to agree to the terms and the privacy policy.',
    last_admin: "You're the only admin. Make someone else an admin first, or the server would have nobody to run it.",
    you_blocked: 'You blocked them. Unblock them first.',
  };

  // Recovery codes are shown once: after sign-up, or when you make new ones on the Account page.
  function showRecoveryCodes(codes) {
    return new Promise(function (resolve) {
      var text = codes.join('\n');
      var dialog = document.createElement('dialog');
      dialog.className = 'codes-dialog';
      var h = document.createElement('h2');
      h.textContent = 'Save your recovery codes';
      var p = document.createElement('p');
      p.className = 'muted';
      p.textContent = "If you forget your password, one of these sets a new one (Log in → Forgot your password?). Each works once. Keep them somewhere safe: you won't see them again.";
      var pre = document.createElement('pre');
      pre.className = 'codes';
      pre.textContent = text;
      var actions = document.createElement('div');
      actions.className = 'dialog-actions';
      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn';
      copyBtn.textContent = 'Copy';
      copyBtn.onclick = async function () {
        try { await navigator.clipboard.writeText(text); toast('Codes copied'); } catch (e) { toast('Select the codes and copy them'); }
      };
      var save = document.createElement('a');
      save.className = 'btn';
      save.textContent = 'Download';
      save.download = 'klipt-recovery-codes.txt';
      save.href = 'data:text/plain;charset=utf-8,' + encodeURIComponent('Klipt recovery codes (each works once)\n\n' + text + '\n');
      var done = document.createElement('button');
      done.type = 'button';
      done.className = 'btn primary';
      done.textContent = 'I saved them';
      done.onclick = function () { dialog.close(); };
      actions.append(copyBtn, save, done);
      dialog.append(h, p, pre, actions);
      // Escape would skip past them: only the button closes it.
      dialog.addEventListener('cancel', function (ev) { ev.preventDefault(); });
      dialog.addEventListener('close', function () { dialog.remove(); resolve(); });
      document.body.appendChild(dialog);
      dialog.showModal();
    });
  }
  function friendly(err) {
    if (err.status === 429) return MESSAGES.rate_limited;
    if (err.message === 'account_disabled' && err.serverMessage) {
      return err.serverMessage + ' If you think that is a mistake, contact the admin (see the Terms page).';
    }
    // fetch itself failed: no response at all.
    if (err.status === undefined && err instanceof TypeError) return "Can't reach Klipt. Check your connection.";
    return MESSAGES[err.message] || 'Something went wrong. Please try again.';
  }

  function safeNext(n) {
    return typeof n === 'string' && /^\/(?![\/\\])[\u0020-\u005b\u005d-\u007e]*$/.test(n) ? n : '/';
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } finally { ta.remove(); }
    }
    toast('Link copied');
  }

  if (/[?&]deleted=1\b/.test(location.search)) {
    document.addEventListener('DOMContentLoaded', function () { toast('Your account and clips were deleted.'); });
    history.replaceState(null, '', location.pathname);
  }

  // Login + invite signup forms
  document.addEventListener('submit', async function (ev) {
    var form = ev.target.closest && ev.target.closest('form[data-form]');
    if (!form) return;
    ev.preventDefault();
    var errEl = form.querySelector('.error');
    var btn = form.querySelector('button[type=submit]');
    var data = Object.fromEntries(new FormData(form).entries());
    errEl.hidden = true;
    btn.disabled = true;
    try {
      var kind = form.dataset.form;
      if (kind === 'signup' && data.password !== data.confirmPassword) throw new Error('password_mismatch');
      if ((kind === 'password' || kind === 'reset' || kind === 'recover') && data.newPassword !== data.confirmPassword) {
        throw new Error('password_mismatch');
      }
      if (kind === 'profile') {
        var me = await api('PATCH', '/api/me', { displayName: data.displayName });
        document.querySelectorAll('.topbar .who').forEach(function (who) {
          var label = who.querySelector('span:not(.avatar):not(.new-dot)');
          if (label) label.textContent = me.displayName;
          var avatar = who.querySelector('.avatar');
          if (avatar) {
            // same initial and hue as Avatar() in src/web/layout.tsx
            var hash = 0;
            for (var ch of me.displayName.toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
            // The initial is the first text node; a picture over it stays.
            var text = Array.prototype.find.call(avatar.childNodes, function (n) { return n.nodeType === 3; });
            var initial = ([...me.displayName][0] || '?').toUpperCase();
            if (text) text.textContent = initial; else avatar.prepend(initial);
            avatar.style.setProperty('--h', String(hash % 360));
          }
        });
        form.querySelector('[name=displayName]').value = me.customName || '';
        toast('Name saved');
        btn.disabled = false;
        return;
      }
      if (kind === 'password') {
        await api('POST', '/api/me/password', { currentPassword: data.currentPassword, newPassword: data.newPassword });
        form.reset();
        toast('Password changed. Other devices are signed out.');
        btn.disabled = false;
        return;
      }
      if (kind === 'feedback') {
        await api('POST', '/api/feedback', { kind: data.kind, message: data.message, source: 'web' });
        form.reset();
        toast('Sent. Thanks!');
        btn.disabled = false;
        return;
      }
      if (kind === 'report') {
        var report = { reason: data.reason, message: data.message || undefined, contact: data.contact || undefined };
        if (form.dataset.clipId) report.clipId = form.dataset.clipId; else report.username = form.dataset.username;
        await api('POST', '/api/reports', report);
        form.reset();
        form.closest('dialog').close();
        toast('Thanks. The admin will take a look.');
        btn.disabled = false;
        return;
      }
      if (kind === 'delete-account') {
        if (!confirm('Delete your account and all your clips for good?')) { btn.disabled = false; return; }
        await api('DELETE', '/api/me', { password: data.password });
        location.assign('/?deleted=1');
        return;
      }
      if (kind === 'recovery-codes') {
        var made = await api('POST', '/api/me/recovery-codes', { password: data.password });
        form.reset();
        btn.disabled = false;
        await showRecoveryCodes(made.codes);
        location.reload();
        return;
      }
      if (kind === 'add-friend') {
        var added = await api('POST', '/api/friends/' + encodeURIComponent(data.username.trim()));
        toast(added.state === 'friends' ? 'You are friends now' : 'Request sent');
        setTimeout(function () { location.reload(); }, 800);
        return;
      }
      if (kind === 'link-guest') {
        var guestRow = form.closest('[data-guest-id]');
        var linked = await api('POST', '/api/guests/' + guestRow.dataset.guestId + '/link', { username: data.username });
        toast(guestRow.dataset.guestName + (linked.clips === 1 ? "'s clip is" : "'s clips are") + ' now on their account');
        setTimeout(function () { location.reload(); }, 800);
        return;
      }
      if (kind === 'album') {
        var made = await api('POST', '/api/albums', { title: data.title });
        location.assign('/a/' + encodeURIComponent(made.id));
        return;
      }
      if (kind === 'reset') {
        await api('POST', '/api/password-reset', { code: data.code, newPassword: data.newPassword });
      } else if (kind === 'recover') {
        var recovered = await api('POST', '/api/password-recovery', { username: data.username, code: data.code, newPassword: data.newPassword });
        if (recovered.codesLeft <= 2) {
          toast(recovered.codesLeft === 0 ? 'That was your last code. Make new ones on your Account page.' : 'Only ' + recovered.codesLeft + ' codes left. Make new ones on your Account page.');
          await new Promise(function (r) { setTimeout(r, 2500); });
          location.assign('/account#recovery');
          return;
        }
      } else if (kind === 'login') {
        await api('POST', '/api/auth/login', { username: data.username, password: data.password, client: 'web' });
      } else {
        // The sign-up page. A referral link's code rides in a cookie.
        var account = await api('POST', '/api/register', { username: data.username, password: data.password, acceptTerms: data.acceptTerms === 'on' });
        if (account && account.referral === 'invalid') {
          toast('That invite link was already used or expired. Your account is ready anyway.');
          await new Promise(function (r) { setTimeout(r, 2500); });
        }
        if (account && account.recoveryCodes) await showRecoveryCodes(account.recoveryCodes);
      }
      location.assign(safeNext(form.dataset.next));
    } catch (e) {
      errEl.textContent = friendly(e);
      errEl.hidden = false;
      btn.disabled = false;
    }
  });

  // The small-screen avatar menu closes when you tap anywhere else or press Escape.
  function closeMenus(except) {
    document.querySelectorAll('details.me-menu[open]').forEach(function (d) { if (d !== except) d.open = false; });
  }
  document.addEventListener('click', function (ev) { closeMenus(ev.target.closest && ev.target.closest('details.me-menu')); });
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    var open = document.querySelector('details.me-menu[open]');
    if (open) { open.open = false; open.querySelector('summary').focus(); }
  });

  // Admin: upload the effects pack (a zip of up to 1 GiB), with progress.
  document.addEventListener('change', function (ev) {
    var input = ev.target;
    if (!input.matches || !input.matches('input[data-role=effects-file]') || !input.files || !input.files[0]) return;
    var file = input.files[0];
    var box = input.closest('[data-role=effects-pack]');
    var status = box.querySelector('[data-role=effects-progress]');
    status.hidden = false;
    status.textContent = 'Uploading… 0%';
    input.disabled = true;
    var xhr = new XMLHttpRequest();
    xhr.open('PUT', '/api/admin/effects');
    xhr.setRequestHeader('content-type', 'application/zip');
    xhr.upload.onprogress = function (e) {
      if (e.lengthComputable) status.textContent = (e.loaded < e.total ? 'Uploading… ' : 'Checking… ') + Math.round((e.loaded / e.total) * 100) + '%';
    };
    xhr.onload = function () {
      if (xhr.status >= 200 && xhr.status < 300) { location.reload(); return; }
      var msg = 'Upload failed.';
      try { msg = JSON.parse(xhr.responseText).message || msg; } catch (e) { /* no body */ }
      status.textContent = msg;
      input.disabled = false;
      input.value = '';
    };
    xhr.onerror = function () { status.textContent = 'Upload failed. Check the connection.'; input.disabled = false; input.value = ''; };
    xhr.send(file);
  });

  document.addEventListener('click', async function (ev) {
    var btn = ev.target.closest && ev.target.closest('[data-action]');
    if (!btn) return;
    var action = btn.dataset.action;
    var clipRow = btn.closest('[data-clip-id]');
    // One run at a time: a double click must not make two invites, or answer the second
    // "accept" with "already used". Reactions wait for each other, so answers can't cross.
    var lock = (action === 'react' && btn.closest('.reactions')) || btn;
    if (lock.dataset.actionBusy) return;
    lock.dataset.actionBusy = '1';
    try {
      if (action === 'copy') {
        await copy(btn.dataset.url);
      } else if (action === 'friend-add' || action === 'friend-remove') {
        if (action === 'friend-remove' && btn.textContent.trim() === 'Unfriend' && !confirm('Unfriend ' + btn.dataset.username + '?')) return;
        await api(action === 'friend-add' ? 'POST' : 'DELETE', '/api/friends/' + encodeURIComponent(btn.dataset.username));
        location.reload();
      } else if (action === 'guest-invite') {
        var g = btn.closest('[data-guest-id]');
        var invite = await api('POST', '/api/referrals', { guestId: g.dataset.guestId });
        await copy(invite.url);
        setTimeout(function () { location.reload(); }, 800);
      } else if (action === 'guest-remove') {
        var gr = btn.closest('[data-guest-id]');
        if (!confirm('Take ' + gr.dataset.guestName + ' off all your clips?')) return;
        await api('DELETE', '/api/guests/' + gr.dataset.guestId);
        location.reload();
      } else if (action === 'accept-referral') {
        var accepted = await api('POST', '/api/referrals/' + encodeURIComponent(btn.dataset.code) + '/accept');
        location.assign('/u/' + encodeURIComponent(accepted.username));
      } else if (action === 'make-referral') {
        var ref = await api('POST', '/api/referrals');
        await copy(ref.url);
        location.reload();
      } else if (action === 'revoke-referral') {
        var refRow = btn.closest('[data-code]');
        if (!confirm('Revoke this link? It stops working.')) return;
        await api('DELETE', '/api/referrals/' + encodeURIComponent(refRow.dataset.code));
        refRow.remove();
        toast('Revoked');
      } else if (action === 'logout') {
        await api('POST', '/api/auth/logout');
        location.assign('/login');
      } else if (action === 'rename') {
        var next = prompt('New title', btn.dataset.title);
        if (next === null) return;
        next = next.trim();
        if (!next || next.length > 100) { toast('Titles are 1-100 characters'); return; }
        await api('PATCH', '/api/clips/' + clipRow.dataset.clipId, { title: next });
        clipRow.querySelector('[data-role=title]').textContent = next;
        btn.dataset.title = next;
        toast('Renamed');
      } else if (action === 'tag') {
        var names = prompt('Who is in this clip? Friends\' usernames, or names of people not on Klipt, separated by commas.', btn.dataset.tagged);
        if (names === null) return;
        var list = names.split(',').map(function (n) { return n.trim(); }).filter(Boolean);
        // A friend's username (or their unique display name) tags them; any other name tags
        // someone not on Klipt, which can be linked to their account once they join.
        var friends = await api('GET', '/api/users');
        var tagged = [];
        var guests = [];
        list.forEach(function (n) {
          var key = n.toLowerCase();
          var byName = friends.filter(function (f) { return f.username.toLowerCase() === key; });
          var byShown = friends.filter(function (f) { return (f.displayName || '').toLowerCase() === key; });
          var hit = byName[0] || (byShown.length === 1 ? byShown[0] : null);
          if (hit) tagged.push(hit.username); else guests.push(n);
        });
        var known = (btn.dataset.tagged || '').split(',').map(function (n) { return n.trim().toLowerCase(); });
        var fresh = guests.filter(function (n) { return known.indexOf(n.toLowerCase()) < 0; });
        if (fresh.length > 0 && !confirm(fresh.join(', ') + (fresh.length === 1 ? " isn't" : " aren't") +
            ' one of your friends on Klipt. Tag by name anyway? Once they join, link the name to their account on the Friends page.')) return;
        await api('PATCH', '/api/clips/' + clipRow.dataset.clipId, { tagged: tagged, guests: guests });
        location.reload();
      } else if (action === 'delete') {
        // Your own clip goes to Recently deleted; an admin deleting someone else's removes it.
        var own = btn.dataset.own !== '0';
        if (!confirm(own ? "Move to Recently deleted? It's removed for good after 30 days." : 'Delete this clip for good?')) return;
        await api('DELETE', '/api/clips/' + clipRow.dataset.clipId);
        if (btn.dataset.redirect) { location.assign(safeNext(btn.dataset.redirect)); return; }
        var list = clipRow.parentElement;
        clipRow.remove();
        // The last one on the page: reload for the empty state (or the next page of clips).
        if (list && !list.querySelector('[data-clip-id]')) { location.reload(); return; }
        toast(own ? 'Moved to Recently deleted' : 'Deleted');
      } else if (action === 'trash-restore' || action === 'trash-forever') {
        var forever = action === 'trash-forever';
        if (forever && !confirm('Delete this clip forever?')) return;
        if (forever) await api('DELETE', '/api/clips/' + clipRow.dataset.clipId + '?forever=1');
        else await api('POST', '/api/clips/' + clipRow.dataset.clipId + '/restore');
        if (btn.dataset.reload) { location.reload(); return; }
        var rows = clipRow.parentElement;
        clipRow.remove();
        if (rows && !rows.querySelector('[data-clip-id]')) { location.reload(); return; }
        toast(forever ? 'Deleted forever' : 'Restored');
      } else if (action === 'trash-empty') {
        // Empties what the page shows (a search or a filter narrows it).
        var n = Number(btn.dataset.count);
        if (!confirm(n === 1 ? 'Delete 1 clip forever?' : 'Delete ' + n + ' clips forever?')) return;
        var trashIds = (btn.dataset.ids || '').split(',').filter(Boolean);
        for (var ti = 0; ti < trashIds.length; ti++) await api('DELETE', '/api/clips/' + trashIds[ti] + '?forever=1');
        location.reload();
      } else if (action === 'revoke-session') {
        var s = btn.closest('[data-session-id]');
        if (!confirm('Sign out this session?')) return;
        await api('DELETE', '/api/auth/sessions/' + s.dataset.sessionId);
        s.remove();
      } else if (action === 'react') {
        var box = btn.closest('.reactions');
        var emoji = btn.classList.contains('on') ? null : btn.dataset.emoji;
        if (emoji) {
          // A short pop on the click itself, not after the server answers.
          btn.classList.remove('pop');
          void btn.offsetWidth; // restart the animation
          btn.classList.add('pop');
          btn.addEventListener('animationend', function () { btn.classList.remove('pop'); }, { once: true });
        }
        var now = await api('PUT', '/api/clips/' + clipRow.dataset.clipId + '/reaction', { emoji: emoji });
        box.querySelectorAll('[data-action=react]').forEach(function (b) {
          var on = now.mine === b.dataset.emoji;
          b.classList.toggle('on', on);
          b.setAttribute('aria-pressed', String(on));
          b.querySelector('.n').textContent = now.counts[b.dataset.emoji] ? String(now.counts[b.dataset.emoji]) : '';
        });
      } else if (action === 'favorite') {
        var on = btn.getAttribute('aria-pressed') !== 'true';
        await api(on ? 'PUT' : 'DELETE', '/api/clips/' + clipRow.dataset.clipId + '/favorite');
        btn.setAttribute('aria-pressed', String(on));
        btn.classList.toggle('on', on);
        btn.textContent = on ? '★ Favorite' : '☆ Favorite';
        toast(on ? 'Added to favorites' : 'Removed from favorites');
      } else if (action === 'album-pick') {
        await openAlbumPicker();
      } else if (action === 'album-rename') {
        var album = btn.closest('[data-album-id]');
        var title = prompt('Album name', btn.dataset.title);
        if (title === null) return;
        title = title.trim();
        if (!title || title.length > 100) { toast('Album names are 1-100 characters'); return; }
        await api('PATCH', '/api/albums/' + album.dataset.albumId, { title: title });
        album.querySelector('[data-role=album-title]').textContent = title;
        btn.dataset.title = title;
        document.title = title + ' · Klipt';
        toast('Renamed');
      } else if (action === 'album-delete') {
        if (!confirm('Delete this album? Its clips stay where they are.')) return;
        await api('DELETE', '/api/albums/' + btn.closest('[data-album-id]').dataset.albumId);
        location.assign('/albums');
      } else if (action === 'album-move') {
        var item = btn.closest('[data-album-clip]');
        var ids = Array.prototype.map.call(item.parentElement.querySelectorAll('[data-album-clip]'), function (li) { return li.dataset.albumClip; });
        var from = ids.indexOf(item.dataset.albumClip);
        var to = from + Number(btn.dataset.dir);
        if (to < 0 || to >= ids.length) return;
        ids.splice(to, 0, ids.splice(from, 1)[0]);
        await api('PATCH', '/api/albums/' + btn.closest('[data-album-id]').dataset.albumId, { clipIds: ids });
        location.reload();
      } else if (action === 'album-remove') {
        var gone = btn.closest('[data-album-clip]');
        await api('DELETE', '/api/albums/' + btn.closest('[data-album-id]').dataset.albumId + '/clips/' + gone.dataset.albumClip);
        location.reload();
      } else if (action === 'retry-transcode') {
        btn.disabled = true;
        await api('POST', '/api/admin/transcodes/' + encodeURIComponent(clipRow.dataset.clipId) + '/retry');
        await refreshTranscodes();
        toast('Back in the queue');
      } else if (action === 'reset-password') {
        var ru = btn.closest('[data-user-id]');
        var reset = await api('POST', '/api/admin/users/' + ru.dataset.userId + '/password-reset');
        await copy(reset.url);
        toast('Password link copied. Send it to them; it works once, for a day.');
      } else if (action === 'resolve-feedback') {
        var fr = btn.closest('[data-feedback-id]');
        var resolve = btn.dataset.resolved !== 'true';
        await api('PATCH', '/api/admin/feedback/' + fr.dataset.feedbackId, { resolved: resolve });
        location.reload();
      } else if (action === 'delete-feedback') {
        var fd = btn.closest('[data-feedback-id]');
        if (!confirm('Delete this report?')) return;
        await api('DELETE', '/api/admin/feedback/' + fd.dataset.feedbackId);
        fd.remove();
      } else if (action === 'report-open') {
        var rd = document.querySelector('dialog.report-dialog');
        btn.closest('details')?.removeAttribute('open');
        if (rd) rd.showModal();
      } else if (action === 'dialog-close') {
        btn.closest('dialog').close();
      } else if (action === 'block') {
        btn.closest('details')?.removeAttribute('open');
        if (!confirm('Block ' + btn.dataset.username + "? You stop being friends, they can't add you again, and neither of you sees the other's clips.")) return;
        await api('POST', '/api/blocks/' + encodeURIComponent(btn.dataset.username));
        location.reload();
      } else if (action === 'unblock') {
        await api('DELETE', '/api/blocks/' + encodeURIComponent(btn.dataset.username));
        location.reload();
      } else if (action === 'queue') {
        var qi = btn.closest('[data-queue-id]');
        var what = btn.dataset.do;
        var ask = { delete: 'Delete this clip for good?', disable: 'Disable this user and sign them out everywhere?' }[what];
        if (ask && !confirm(ask)) return;
        btn.disabled = true;
        await api('POST', '/api/admin/queue/' + qi.dataset.queueId, { action: what });
        location.reload();
      } else if (action === 'admin-hide') {
        var hide = btn.dataset.hidden !== 'true';
        await api('PATCH', '/api/admin/clips/' + encodeURIComponent(clipRow.dataset.clipId), { hidden: hide });
        location.reload();
      } else if (action === 'drop-link-new') {
        var dd = document.querySelector('dialog.drop-link-dialog');
        if (!dd) return;
        dd.querySelector('[data-role=drop-link-made]').hidden = true;
        dd.querySelector('[data-role=drop-link-create]').hidden = false;
        dd.showModal();
      } else if (action === 'drop-link-off') {
        var dr = btn.closest('[data-drop-id]');
        if (!confirm('Turn this drop link off? Nobody can send clips through it anymore. Clips already sent stay.')) return;
        await api('POST', '/api/drops/' + encodeURIComponent(dr.dataset.dropId) + '/off');
        location.reload();
      } else if (action === 'admin-delete-visitor') {
        if (!confirm('Delete this clip for good? Its link stops working everywhere.')) return;
        btn.disabled = true;
        await api('DELETE', '/api/clips/' + encodeURIComponent(clipRow.dataset.clipId));
        clipRow.remove();
        toast('Clip deleted');
      } else if (action === 'admin-remove-effects') {
        if (!confirm('Remove the effects pack? Clips already made keep their effects; the editor loses them.')) return;
        await api('DELETE', '/api/admin/effects');
        location.reload();
      } else if (action === 'admin-delete-gif') {
        var gifRow = btn.closest('[data-gif-id]');
        if (!confirm('Delete this GIF for good? Its link stops working everywhere, and its owner is told.')) return;
        btn.disabled = true;
        await api('DELETE', '/api/gifs/' + encodeURIComponent(gifRow.dataset.gifId));
        gifRow.remove();
        toast('GIF deleted');
      } else if (action === 'toggle-user') {
        var u = btn.closest('[data-user-id]');
        var disable = btn.dataset.disabled !== 'true';
        if (disable && !confirm('Disable this user and sign them out everywhere?')) return;
        await api('PATCH', '/api/admin/users/' + u.dataset.userId, { disabled: disable });
        location.reload();
      }
    } catch (e) {
      toast(friendly(e));
    } finally {
      delete lock.dataset.actionBusy;
    }
  });

  // A clip's page: "Add to album" lists your albums with a check box each, and makes new ones.
  function albumPicker() { return document.querySelector('dialog.album-picker'); }

  async function openAlbumPicker() {
    var dialog = albumPicker();
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    await renderAlbumChoices(dialog);
  }

  async function renderAlbumChoices(dialog) {
    var list = dialog.querySelector('[data-role=album-choices]');
    var albums = await api('GET', '/api/albums?clip=' + encodeURIComponent(dialog.dataset.clipId));
    list.textContent = '';
    if (albums.length === 0) {
      var none = document.createElement('li');
      none.className = 'muted';
      none.textContent = 'No albums yet. Name one below.';
      list.appendChild(none);
      return;
    }
    albums.forEach(function (a) {
      var li = document.createElement('li');
      var label = document.createElement('label');
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !!a.hasClip;
      box.dataset.albumId = a.id;
      var name = document.createElement('span');
      name.className = 'album-choice-name';
      name.textContent = a.title;
      var count = document.createElement('span');
      count.className = 'muted';
      count.textContent = a.clipCount === 1 ? '1 clip' : a.clipCount + ' clips';
      var open = document.createElement('a');
      open.href = '/a/' + encodeURIComponent(a.id);
      open.className = 'album-choice-open';
      open.textContent = 'Open';
      label.append(box, name, count);
      li.append(label, open);
      list.appendChild(li);
    });
  }

  document.addEventListener('change', async function (ev) {
    var box = ev.target;
    var dialog = box.closest && box.closest('dialog.album-picker');
    if (!dialog || !box.dataset.albumId) return;
    box.disabled = true;
    try {
      await api(box.checked ? 'PUT' : 'DELETE', '/api/albums/' + box.dataset.albumId + '/clips/' + dialog.dataset.clipId);
      var count = box.parentElement.querySelector('.muted');
      var n = parseInt(count.textContent, 10) + (box.checked ? 1 : -1);
      count.textContent = n === 1 ? '1 clip' : n + ' clips';
      toast(box.checked ? 'Added to ' + box.nextSibling.textContent : 'Removed from ' + box.nextSibling.textContent);
    } catch (e) {
      box.checked = !box.checked;
      toast(friendly(e));
    } finally {
      box.disabled = false;
    }
  });

  document.addEventListener('submit', async function (ev) {
    var form = ev.target.closest && ev.target.closest('form[data-role=album-new]');
    if (!form) return;
    ev.preventDefault();
    var dialog = form.closest('dialog.album-picker');
    var input = form.querySelector('[name=title]');
    var title = input.value.trim();
    if (!title) return;
    var btn = form.querySelector('button');
    btn.disabled = true;
    try {
      await api('POST', '/api/albums', { title: title, clipIds: [dialog.dataset.clipId] });
      form.reset();
      await renderAlbumChoices(dialog);
      toast('Added to ' + title);
    } catch (e) {
      toast(friendly(e));
    } finally {
      btn.disabled = false;
    }
  });

  // Admin page: the compression queue refreshes itself, every few seconds while something is
  // compressing and every half minute otherwise (to notice new uploads). Not while the tab is hidden.
  async function refreshTranscodes() {
    var section = document.getElementById('transcodes');
    if (!section) return;
    var res = await fetch('/admin/transcodes', { credentials: 'same-origin', cache: 'no-store' });
    // Logged out meanwhile: a redirect to the login page, which must not land inside the admin page.
    if (!res.ok || res.redirected) return;
    var holder = document.createElement('div');
    holder.innerHTML = await res.text();
    var fresh = holder.querySelector('#transcodes');
    if (!fresh) return;
    // Keep any error details the admin opened.
    section.querySelectorAll('details[open]').forEach(function (d) {
      var row = d.closest('[data-clip-id]');
      var again = row && fresh.querySelector('[data-clip-id="' + row.dataset.clipId + '"] details');
      if (again) again.open = true;
    });
    section.replaceWith(fresh);
  }
  if (document.getElementById('transcodes')) {
    (function poll() {
      var section = document.getElementById('transcodes');
      var wait = section && section.dataset.busy === 'true' ? 3000 : 30000;
      setTimeout(async function () {
        if (!document.hidden) {
          try { await refreshTranscodes(); } catch (e) { /* offline for a moment: try again next round */ }
        }
        poll();
      }, wait);
    })();
  }

  // Share page: the first play counts as a view (the server counts each friend once).
  document.querySelectorAll('video[data-view-url]').forEach(function (video) {
    video.addEventListener('play', function () {
      fetch(video.dataset.viewUrl, { method: 'POST', credentials: 'same-origin' }).catch(function () {});
    }, { once: true });
  });

  // Share page: the clip plays when the visitor starts it, at half volume unless they've changed
  // it before; their volume and mute are remembered in this browser.
  var VOLUME_KEY = 'klipt.volume';
  var MUTED_KEY = 'klipt.muted';
  function stored(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function store(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* private mode: just not remembered */ }
  }
  document.querySelectorAll('.share video, .album-page video').forEach(function (video) {
    var volume = parseFloat(stored(VOLUME_KEY));
    video.volume = volume >= 0 && volume <= 1 ? volume : 0.5;
    video.muted = stored(MUTED_KEY) === 'true';
    video.addEventListener('volumechange', function () {
      store(VOLUME_KEY, String(video.volume));
      store(MUTED_KEY, String(video.muted));
    });
  });

  // Share page: when the clip ends, the uploader's next one is offered over the video: the first
  // the server listed that this tab hasn't watched yet, so two clips of a game don't just take
  // turns. "Play next" starts it playing on its page; Replay plays this one again. When all are
  // watched, a logged-out visitor is invited to make their own clips instead.
  var UP_NEXT_KEY = 'klipt.upNextAutoplay';
  var WATCHED_KEY = 'klipt.watched';
  document.querySelectorAll('.share-player').forEach(function (player) {
    var video = player.querySelector('video');
    var overlay = player.querySelector('.up-next');
    if (!video) return;
    var session = null;
    try { session = sessionStorage; } catch (e) { /* storage blocked */ }
    if (session && session.getItem(UP_NEXT_KEY) === '1') {
      session.removeItem(UP_NEXT_KEY);
      var started = video.play();
      if (started && started.catch) started.catch(function () {});
    }
    if (!overlay) return;
    var watched = [];
    try { watched = JSON.parse((session && session.getItem(WATCHED_KEY)) || '[]'); } catch (e) { watched = []; }
    if (!Array.isArray(watched)) watched = [];
    var current = overlay.dataset.current;
    if (watched.indexOf(current) < 0) {
      watched.push(current);
      try { if (session) session.setItem(WATCHED_KEY, JSON.stringify(watched.slice(-200))); } catch (e) { /* just forgets */ }
    }
    var pick = overlay.querySelector('.up-next-pick');
    var end = overlay.querySelector('.up-next-end');
    var playNext = overlay.querySelector('a[data-action="play-next"]');
    var cards = Array.prototype.slice.call(overlay.querySelectorAll('.next-card'));
    var next = cards.filter(function (card) { return watched.indexOf(card.dataset.clipId) < 0; })[0];
    if (next) {
      next.hidden = false;
      playNext.href = next.getAttribute('href');
      pick.hidden = false;
    } else if (end) {
      end.hidden = false;
    } else {
      return;
    }
    video.addEventListener('ended', function () {
      if (document.fullscreenElement === video && document.exitFullscreen) document.exitFullscreen().catch(function () {});
      overlay.hidden = false;
    });
    video.addEventListener('play', function () { overlay.hidden = true; });
    video.addEventListener('seeking', function () { if (!video.ended) overlay.hidden = true; });
    overlay.querySelectorAll('[data-action="play-next"]').forEach(function (link) {
      link.addEventListener('click', function () {
        try { if (session) session.setItem(UP_NEXT_KEY, '1'); } catch (e) { /* just no autoplay */ }
      });
    });
    overlay.querySelectorAll('[data-action="replay"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        overlay.hidden = true;
        video.currentTime = 0;
        var playing = video.play();
        if (playing && playing.catch) playing.catch(function () {});
      });
    });
  });

  // Album page: a clip that ends moves on to the next one, which starts playing by itself; the
  // clip playing is scrolled into view in the list.
  var AUTOPLAY_KEY = 'klipt.albumAutoplay';
  document.querySelectorAll('.album-page video').forEach(function (video) {
    var session = null;
    try { session = sessionStorage; } catch (e) { /* storage blocked */ }
    if (session && session.getItem(AUTOPLAY_KEY) === '1') {
      session.removeItem(AUTOPLAY_KEY);
      var playing = video.play();
      if (playing && playing.catch) playing.catch(function () {});
    }
    video.addEventListener('ended', function () {
      if (!video.dataset.nextUrl) return;
      try { if (session) session.setItem(AUTOPLAY_KEY, '1'); } catch (e) { /* just no autoplay */ }
      location.assign(video.dataset.nextUrl);
    });
  });
  var currentItem = document.querySelector('.album-list li.current');
  if (currentItem && currentItem.parentElement.scrollHeight > currentItem.parentElement.clientHeight) {
    currentItem.scrollIntoView({ block: 'nearest' });
  }

  // A screenshot counts as viewed when its page opens.
  document.querySelectorAll('img[data-view-url]').forEach(function (img) {
    fetch(img.dataset.viewUrl, { method: 'POST', credentials: 'same-origin' }).catch(function () {});
  });

  // Game icons and pictures that fail: drop them, so the chip shows just its name and the card
  // shows the owner's picture alone.
  // Errors don't bubble, hence the capture listener; the sweep catches any that failed before this ran.
  function dropBrokenArt(img) {
    if (img.matches && img.matches('img.chip-icon, img.lead-icon, img.avatar-img')) img.remove();
  }
  document.addEventListener('error', function (ev) { dropBrokenArt(ev.target); }, true);
  document.querySelectorAll('img.chip-icon, img.lead-icon, img.avatar-img').forEach(function (img) {
    if (img.complete && img.naturalWidth === 0) dropBrokenArt(img);
  });

  // ── Profile picture: pick, crop to a square (drag + zoom, round preview), upload ──
  var CROP_VIEW = 280;
  var CROP_OUT = 512;
  function cropDialog(img) {
    var dialog = document.createElement('dialog');
    dialog.className = 'avatar-crop';
    dialog.innerHTML =
      '<h2>Crop your picture</h2>' +
      '<div class="crop-stage"><canvas></canvas></div>' +
      '<label class="crop-zoom">Zoom <input type="range" min="1" max="4" step="0.01" value="1" aria-label="Zoom"></label>' +
      '<p class="error" role="alert" hidden></p>' +
      '<div class="crop-actions"><button type="button" class="btn ghost" data-crop="cancel">Cancel</button>' +
      '<button type="button" class="btn primary" data-crop="save">Save picture</button></div>';
    document.body.appendChild(dialog);
    var canvas = dialog.querySelector('canvas');
    var dpr = window.devicePixelRatio || 1;
    canvas.width = canvas.height = Math.round(CROP_VIEW * dpr);
    var ctx = canvas.getContext('2d');
    var w = img.naturalWidth, h = img.naturalHeight;
    // The visible square, in picture pixels: its side and centre.
    var zoom = 1, cx = w / 2, cy = h / 2;
    function side() { return Math.min(w, h) / zoom; }
    function clamp() {
      var half = side() / 2;
      cx = Math.min(Math.max(cx, half), w - half);
      cy = Math.min(Math.max(cy, half), h - half);
    }
    function draw(target, px) {
      var s = side();
      target.clearRect(0, 0, px, px);
      target.drawImage(img, cx - s / 2, cy - s / 2, s, s, 0, 0, px, px);
    }
    function redraw() { clamp(); draw(ctx, canvas.width); }
    redraw();
    var stage = dialog.querySelector('.crop-stage');
    var drag = null;
    stage.addEventListener('pointerdown', function (ev) {
      drag = { x: ev.clientX, y: ev.clientY };
      stage.setPointerCapture(ev.pointerId);
    });
    stage.addEventListener('pointermove', function (ev) {
      if (!drag) return;
      var scale = side() / stage.clientWidth;
      cx -= (ev.clientX - drag.x) * scale;
      cy -= (ev.clientY - drag.y) * scale;
      drag = { x: ev.clientX, y: ev.clientY };
      redraw();
    });
    stage.addEventListener('pointerup', function () { drag = null; });
    var slider = dialog.querySelector('input[type=range]');
    slider.addEventListener('input', function () { zoom = Number(slider.value); redraw(); });
    stage.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      zoom = Math.min(4, Math.max(1, zoom * (ev.deltaY < 0 ? 1.08 : 1 / 1.08)));
      slider.value = String(zoom);
      redraw();
    }, { passive: false });
    dialog.addEventListener('close', function () { dialog.remove(); });
    dialog.addEventListener('click', async function (ev) {
      var btn = ev.target.closest('[data-crop]');
      if (!btn) return;
      if (btn.dataset.crop === 'cancel') return dialog.close();
      btn.disabled = true;
      var out = document.createElement('canvas');
      out.width = out.height = CROP_OUT;
      draw(out.getContext('2d'), CROP_OUT);
      var blob = await new Promise(function (resolve) { out.toBlob(resolve, 'image/jpeg', 0.9); });
      try {
        var res = await fetch('/api/me/avatar', { method: 'PUT', headers: { 'content-type': 'image/jpeg' }, body: blob, credentials: 'same-origin' });
        if (!res.ok) {
          var code = '';
          try { code = (await res.json()).error || ''; } catch (e) { /* no body */ }
          var err = new Error(code || 'request_failed');
          err.status = res.status;
          throw err;
        }
        location.reload();
      } catch (e) {
        var errEl = dialog.querySelector('.error');
        errEl.textContent = friendly(e);
        errEl.hidden = false;
        btn.disabled = false;
      }
    });
    dialog.showModal();
  }

  document.addEventListener('click', async function (ev) {
    var form = ev.target.closest && ev.target.closest('form[data-form=avatar]');
    if (!form) return;
    var action = ev.target.closest('[data-action]');
    if (!action) return;
    var errEl = form.querySelector('.error');
    errEl.hidden = true;
    if (action.dataset.action === 'choose-avatar') {
      form.querySelector('input[type=file]').click();
    } else if (action.dataset.action === 'remove-avatar') {
      try {
        await api('DELETE', '/api/me/avatar');
        location.reload();
      } catch (e) {
        errEl.textContent = friendly(e);
        errEl.hidden = false;
      }
    }
  });

  document.addEventListener('change', function (ev) {
    var input = ev.target;
    if (!input.matches || !input.matches('form[data-form=avatar] input[type=file]')) return;
    var file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    var errEl = input.form.querySelector('.error');
    errEl.hidden = true;
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () { cropDialog(img); };
    img.onerror = function () {
      URL.revokeObjectURL(url);
      errEl.textContent = MESSAGES.not_an_image;
      errEl.hidden = false;
    };
    img.src = url;
  });

  // ── Looks: a choice saves at once and the page reloads in the new colours ──
  document.addEventListener('change', async function (ev) {
    var input = ev.target;
    if (input.matches && input.matches('select[data-action-change=visibility]')) {
      var row = input.closest('[data-clip-id]');
      try {
        await api('PATCH', '/api/clips/' + row.dataset.clipId, { visibility: input.value });
        var vBadge = row.querySelector('[data-role=visibility]');
        if (vBadge) vBadge.textContent = input.selectedOptions[0].textContent;
        toast({ link: 'Now link-only', friends: 'Now friends only', public: 'Now public' }[input.value]);
      } catch (e) {
        toast(friendly(e));
      }
      return;
    }
    if (input.matches && input.matches('form[data-form=profile-visibility] input[type=radio]')) {
      var pvErr = input.form.querySelector('.error');
      pvErr.hidden = true;
      try {
        await api('PATCH', '/api/me', { profileVisibility: input.value });
        toast(input.value === 'public' ? 'Your profile is public' : 'Only friends see your profile');
      } catch (e) {
        pvErr.textContent = friendly(e);
        pvErr.hidden = false;
      }
      return;
    }
    if (input.matches && input.matches('form[data-form=show-favorites] input[type=checkbox]')) {
      var sfErr = input.form.querySelector('.error');
      sfErr.hidden = true;
      try {
        await api('PATCH', '/api/me', { showFavorites: input.checked });
        toast(input.checked ? 'Your favorites show on your profile' : 'Your favorites are hidden');
      } catch (e) {
        input.checked = !input.checked;
        sfErr.textContent = friendly(e);
        sfErr.hidden = false;
      }
      return;
    }
    if (!input.matches || !input.matches('form[data-form=looks] input[type=radio]')) return;
    var body = {};
    body[input.name] = input.value === '' ? null : input.value;
    var errEl = input.form.querySelector('.error');
    errEl.hidden = true;
    try {
      await api('PUT', '/api/me/looks', body);
      location.reload();
    } catch (e) {
      errEl.textContent = friendly(e);
      errEl.hidden = false;
    }
  });

  // ── Hover card: point at anyone's /u/ link to see a mini profile ──────────────
  (function () {
    if (!window.matchMedia || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    var cache = {};
    var card = null;
    var anchor = null;
    var showTimer = 0;
    var hideTimer = 0;
    var LINK = 'a[href^="/u/"]:not(.who)';

    function usernameOf(a) {
      var m = /^\/u\/([^/?#]+)/.exec(a.getAttribute('href') || '');
      return m ? decodeURIComponent(m[1]) : null;
    }
    function load(name) {
      var key = name.toLowerCase();
      if (!cache[key]) {
        cache[key] = api('GET', '/api/users/' + encodeURIComponent(name) + '/profile').catch(function (e) {
          delete cache[key];
          throw e;
        });
      }
      return cache[key];
    }
    function el(tag, cls, text) {
      var n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    }
    // Same as Avatar in layout.tsx: the initial on a colour picked from the name, the picture over it.
    function avatar(user) {
      var hash = 0;
      for (var ch of user.displayName.toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
      var a = el('span', 'avatar md' + (user.frame ? ' frame frame-' + user.frame : ''), ([...user.displayName][0] || '?').toUpperCase());
      a.style.setProperty('--h', String(hash % 360));
      if (user.avatarUrl) {
        var img = el('img', 'avatar-img');
        img.src = user.avatarUrl;
        img.alt = '';
        img.onerror = function () { img.remove(); };
        a.appendChild(img);
      }
      return a;
    }
    function plural(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }
    var compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

    function friendButtons(p) {
      var row = el('div', 'hc-actions');
      var name = p.user.username;
      var btn = function (action, label, cls) {
        var b = el('button', 'btn small' + (cls ? ' ' + cls : ''), label);
        b.type = 'button';
        b.dataset.hcAction = action;
        b.dataset.username = name;
        row.appendChild(b);
      };
      if (p.friendState === 'none') btn('add', 'Add friend', 'primary');
      else if (p.friendState === 'outgoing') btn('remove', 'Requested · Cancel');
      else if (p.friendState === 'incoming') { btn('add', 'Accept', 'primary'); btn('remove', 'Decline'); }
      else if (p.friendState === 'friends') row.appendChild(el('span', 'badge', 'Friends'));
      else if (p.friendState === null) {
        var login = el('a', 'btn small primary', 'Log in to add');
        login.href = '/login?next=' + encodeURIComponent(location.pathname + location.search);
        row.appendChild(login);
      }
      var view = el('a', 'hc-view', 'View profile');
      view.href = '/u/' + encodeURIComponent(name);
      row.appendChild(view);
      return row;
    }

    function render(p) {
      var c = el('div', 'hovercard' + (p.banner ? ' banner-' + p.banner + ' has-banner' : ''));
      c.setAttribute('role', 'dialog');
      c.setAttribute('aria-label', p.user.displayName);
      c.appendChild(el('div', 'hc-banner'));
      var head = el('a', 'hc-head');
      head.href = '/u/' + encodeURIComponent(p.user.username);
      head.appendChild(avatar(p.user));
      var names = el('div', 'hc-names');
      names.appendChild(el('strong', 'hc-name', p.user.displayName));
      names.appendChild(el('span', 'hc-handle', '@' + p.user.username));
      head.appendChild(names);
      c.appendChild(head);
      c.appendChild(el('p', 'hc-joined', 'Joined ' + new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'Europe/Bratislava' }).format(new Date(p.joinedAt))));
      if (p.stats) {
        c.appendChild(el('p', 'hc-stats', plural(p.stats.clips, 'clip') + ' · ' + (p.stats.views === 1 ? '1 view' : compact.format(p.stats.views) + ' views')));
      } else if (!p.full) {
        c.appendChild(el('p', 'hc-private', 'Only friends see everything ' + p.user.displayName + ' posts.'));
      }
      if (p.friendState !== 'self') c.appendChild(friendButtons(p));
      return c;
    }

    function place(c, a) {
      var r = a.getBoundingClientRect();
      var w = c.offsetWidth;
      var h = c.offsetHeight;
      var left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
      var below = r.bottom + 8;
      var top = below + h > window.innerHeight - 8 && r.top - h - 8 > 8 ? r.top - h - 8 : below;
      c.style.left = left + window.scrollX + 'px';
      c.style.top = top + window.scrollY + 'px';
    }

    function hide() {
      clearTimeout(showTimer);
      if (card) card.remove();
      card = null;
      anchor = null;
    }
    function show(a, p) {
      if (card) card.remove();
      card = render(p);
      document.body.appendChild(card);
      place(card, a);
      card.addEventListener('mouseenter', function () { clearTimeout(hideTimer); });
      card.addEventListener('mouseleave', function () { hideTimer = setTimeout(hide, 200); });
      card.addEventListener('click', async function (ev) {
        var b = ev.target.closest('[data-hc-action]');
        if (!b) return;
        var shown = card;
        b.disabled = true;
        try {
          await api(b.dataset.hcAction === 'add' ? 'POST' : 'DELETE', '/api/friends/' + encodeURIComponent(b.dataset.username));
          delete cache[b.dataset.username.toLowerCase()];
          var fresh = await load(b.dataset.username);
          if (card === shown && anchor) show(anchor, fresh);
        } catch (e) {
          toast(friendly(e));
          b.disabled = false;
        }
      });
    }

    document.addEventListener('mouseover', function (ev) {
      var a = ev.target.closest && ev.target.closest(LINK);
      if (!a || (card && card.contains(a))) return;
      if (a === anchor) { clearTimeout(hideTimer); return; }
      var name = usernameOf(a);
      if (!name) return;
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      anchor = a;
      showTimer = setTimeout(function () {
        load(name).then(function (p) { if (anchor === a) show(a, p); }, function () { /* unknown user: no card */ });
      }, 350);
    });
    document.addEventListener('mouseout', function (ev) {
      var a = ev.target.closest && ev.target.closest(LINK);
      if (!a || a !== anchor || a.contains(ev.relatedTarget)) return;
      clearTimeout(showTimer);
      hideTimer = setTimeout(hide, 200);
    });
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') hide(); });
    window.addEventListener('scroll', function () { if (card) hide(); }, { passive: true });
  })();
  // ── Game chips: one line, the rest behind "+N more" (a picked game stays in view) ──
  document.querySelectorAll('.game-chips').forEach(function (row) {
    var more = row.querySelector('.chip-more');
    var games = Array.prototype.slice.call(row.querySelectorAll('a.chip')).slice(1);
    if (!more || games.length === 0) return;
    row.classList.add('fit');
    function layout() {
      if (row.classList.contains('open')) return;
      games.forEach(function (c) { c.removeAttribute('data-over'); });
      more.hidden = true;
      if (row.scrollWidth <= row.clientWidth) return;
      more.hidden = false;
      more.textContent = '+' + games.length + ' more';
      var limit = row.clientWidth - more.offsetWidth - 8;
      var active = games.filter(function (c) { return c.classList.contains('active'); })[0];
      var room = limit - (active ? active.offsetWidth + 8 : 0);
      var hidden = 0;
      var left = row.getBoundingClientRect().left;
      games.forEach(function (c) {
        if (c === active) return;
        if (c.getBoundingClientRect().right - left > room) { c.setAttribute('data-over', ''); hidden++; }
      });
      if (hidden === 0) { more.hidden = true; return; }
      more.textContent = '+' + hidden + ' more';
    }
    more.addEventListener('click', function () {
      var open = row.classList.toggle('open');
      more.setAttribute('aria-expanded', String(open));
      if (open) more.textContent = 'Show less';
      else layout();
    });
    layout();
    window.addEventListener('resize', layout);
  });

  // ── Drop links: make one, then show it with Copy (closing reloads the list) ──
  document.addEventListener('submit', async function (ev) {
    var form = ev.target;
    if (!form.matches || !form.matches('[data-role=drop-link-form]')) return;
    ev.preventDefault();
    var kind = form.querySelector('input[name=kind]:checked').value;
    var body = { kind: kind };
    if (kind === 'multi') body.maxClips = Math.min(10, Math.max(2, Number(form.maxClips.value) || 2));
    if (form.note.value.trim()) body.note = form.note.value.trim();
    try {
      var made = await api('POST', '/api/drops', body);
      form.querySelector('[data-role=drop-link-url]').textContent = made.url;
      form.querySelector('[data-role=drop-link-made]').hidden = false;
      var create = form.querySelector('[data-role=drop-link-create]');
      create.hidden = true;
      await copy(made.url);
      form.closest('dialog').addEventListener('close', function () { location.reload(); }, { once: true });
    } catch (e) {
      toast(friendly(e));
    }
  });

  // ── List tools: a game or an order applies at once; empty fields stay out of the URL ──
  document.addEventListener('change', function (ev) {
    var select = ev.target;
    if (select.matches && select.matches('select[data-autosubmit]') && select.form) select.form.requestSubmit();
  });
  document.addEventListener('submit', function (ev) {
    var form = ev.target;
    if (!form.matches || !form.matches('form.list-tools')) return;
    form.querySelectorAll('input[name], select[name]').forEach(function (f) {
      if (!f.value.trim()) f.disabled = true;
    });
  });
  // Coming back (bfcache), the fields must work again.
  window.addEventListener('pageshow', function () {
    document.querySelectorAll('form.list-tools [disabled]').forEach(function (f) { f.disabled = false; });
  });

  // ── Achievement cards: open under their medal, flipped left or up to stay on screen ──
  function placeCard(medal) {
    var card = medal.querySelector(':scope > .ach-card');
    if (!card) return;
    card.classList.remove('flip', 'up');
    requestAnimationFrame(function () {
      var r = card.getBoundingClientRect();
      if (r.right > document.documentElement.clientWidth - 8) card.classList.add('flip');
      if (r.bottom > window.innerHeight - 8 && medal.getBoundingClientRect().top > r.height + 16) card.classList.add('up');
    });
  }
  document.addEventListener('pointerover', function (ev) {
    var medal = ev.target.closest && ev.target.closest('.medal');
    if (medal && !medal.contains(ev.relatedTarget)) placeCard(medal);
  });
  document.addEventListener('focusin', function (ev) {
    var medal = ev.target.closest && ev.target.closest('.medal');
    if (medal) placeCard(medal);
  });
  // "+N" closes when you click elsewhere or press Escape.
  document.addEventListener('click', function (ev) {
    document.querySelectorAll('details.badge-more[open]').forEach(function (d) {
      if (!d.contains(ev.target)) d.removeAttribute('open');
    });
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    document.querySelectorAll('details.badge-more[open]').forEach(function (d) { d.removeAttribute('open'); });
  });

  // Account page: the left menu shows one section at a time. The address keeps the section (#privacy),
  // so reloads and links like /account#recovery land in the right place. Without this, all sections show.
  (function () {
    var layout = document.querySelector('.account-layout');
    if (!layout) return;
    var sections = layout.querySelectorAll('[data-tab]');
    var links = layout.querySelectorAll('[data-tab-link]');
    layout.classList.add('account-tabs');
    function sectionFor(hash) {
      var id = (hash || '').replace(/^#/, '');
      if (!id) return null;
      var el = document.getElementById(id);
      return el ? el.closest('[data-tab]') : null;
    }
    function show(hash, scroll) {
      var section = sectionFor(hash) || sections[0];
      var tab = section.dataset.tab;
      sections.forEach(function (s) { s.classList.toggle('active', s === section); });
      links.forEach(function (a) {
        if (a.dataset.tabLink === tab) a.setAttribute('aria-current', 'true');
        else a.removeAttribute('aria-current');
      });
      var target = hash && document.getElementById(hash.slice(1));
      if (scroll && target && target !== section) target.scrollIntoView({ block: 'start' });
      else if (scroll) layout.scrollIntoView({ block: 'start' });
    }
    links.forEach(function (a) {
      a.addEventListener('click', function (ev) {
        ev.preventDefault();
        history.replaceState(null, '', '#' + a.dataset.tabLink);
        show('#' + a.dataset.tabLink, false);
        if (layout.getBoundingClientRect().top < 0) window.scrollTo({ top: window.scrollY + layout.getBoundingClientRect().top - 90 });
      });
    });
    window.addEventListener('hashchange', function () { show(location.hash, true); });
    var start = location.hash;
    show(start, false);
    // A link to something inside a section (#recovery, #notices) scrolls to it; a section name stays at the top.
    var isTab = start && layout.querySelector('[data-tab-link="' + start.slice(1) + '"]');
    if (isTab) requestAnimationFrame(function () { window.scrollTo(0, 0); });
    else if (start && document.getElementById(start.slice(1))) document.getElementById(start.slice(1)).scrollIntoView({ block: 'start' });
  })();
})();
