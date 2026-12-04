(function () {
  var PASS_KEY = 'id_ts_pass_token';
  var inflight = null;
  var origFetch = window.fetch;

  function readPass() {
    try {
      var raw = localStorage.getItem(PASS_KEY);
      if (!raw) return null;
      var dot = raw.indexOf('.');
      if (dot === -1) return null;
      var exp = Number(raw.slice(0, dot));
      if (!isFinite(exp) || exp <= Date.now()) { localStorage.removeItem(PASS_KEY); return null; }
      return raw;
    } catch (e) { return null; }
  }

  function savePass(p) { try { localStorage.setItem(PASS_KEY, p); } catch (e) {} }

  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve();
    if (inflight) return inflight;
    inflight = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('turnstile load failed')); };
      document.head.appendChild(s);
    });
    return inflight;
  }

  function showModal(sitekey, apiOrigin) {
    return new Promise(function (resolve) {
      var overlay = document.createElement('div');
      overlay.setAttribute('style', 'position:fixed;inset:0;background:rgba(2,6,23,.85);display:flex;align-items:center;justify-content:center;z-index:2147483647;font-family:system-ui,sans-serif;');
      var card = document.createElement('div');
      card.setAttribute('style', 'background:#0f172a;color:#f8fafc;border:1px solid #1e293b;border-radius:14px;padding:28px 32px;max-width:420px;text-align:center;');
      var h = document.createElement('div');
      h.textContent = 'Verify you are human';
      h.setAttribute('style', 'font-size:17px;font-weight:600;margin-bottom:8px;');
      var p = document.createElement('div');
      p.textContent = 'You have made several requests. Complete the check to continue.';
      p.setAttribute('style', 'font-size:13px;color:#94a3b8;margin-bottom:18px;line-height:1.5;');
      var slot = document.createElement('div');
      slot.setAttribute('style', 'display:flex;justify-content:center;');
      card.appendChild(h); card.appendChild(p); card.appendChild(slot);
      overlay.appendChild(card);
      document.body.appendChild(overlay);

      function fail(msg) {
        p.textContent = msg; p.style.color = '#f87171';
        try { window.turnstile.reset(); } catch (e) {}
      }

      window.turnstile.render(slot, {
        sitekey: sitekey,
        theme: 'dark',
        callback: function (token) {
          origFetch.call(window, apiOrigin + '/__turnstile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: token })
          })
            .then(function (res) { return res.json(); })
            .then(function (d) {
              if (d && d.success && d.pass) { savePass(d.pass); overlay.remove(); resolve(d.pass); }
              else { fail('Verification failed. Please try again.'); }
            })
            .catch(function () { fail('Verification failed. Please try again.'); });
        },
        'error-callback': function () { fail('Verification failed. Please try again.'); }
      });
    });
  }

  function originOf(u) { try { return new URL(u).origin; } catch (e) { return ''; } }

  window.fetch = function (input, init) {
    var pass = readPass();
    var opts = init ? Object.assign({}, init) : {};
    if (pass) {
      var hdrs = new Headers(opts.headers || {});
      hdrs.set('x-ts-pass', pass);
      opts.headers = hdrs;
    }
    return origFetch.call(window, input, opts).then(function (res) {
      if (res.status !== 403) return res;
      return res.clone().json().then(function (body) {
        if (!body || body.error !== 'verification_required') return res;
        var apiOrigin = originOf(body.challenge_url);
        if (!apiOrigin || !body.sitekey) return res;
        return loadTurnstile()
          .then(function () { return showModal(body.sitekey, apiOrigin); })
          .then(function (newPass) {
            var retry = init ? Object.assign({}, init) : {};
            var h2 = new Headers(retry.headers || {});
            h2.set('x-ts-pass', newPass);
            retry.headers = h2;
            return origFetch.call(window, input, retry);
          })
          .catch(function () { return res; });
      }).catch(function () { return res; });
    });
  };
})();
