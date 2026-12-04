(function () {
  if (window.__idTurnstileInstalled) return;
  window.__idTurnstileInstalled = true;

  var PASS_KEY = 'id_ts_pass_token';
  var DEFAULT_WORKER_ORIGIN = 'https://instadrop.rishu-rishad2019.workers.dev';
  var inflight = null;
  var activeChallenge = null;
  var knownApiOrigins = {};
  knownApiOrigins[DEFAULT_WORKER_ORIGIN] = true;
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
  function clearPass() { try { localStorage.removeItem(PASS_KEY); } catch (e) {} }

  function urlOf(input) {
    if (typeof input === 'string') return input;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function originOf(u) {
    try { return new URL(u, window.location.href).origin; } catch (e) { return ''; }
  }

  function pathnameOf(u) {
    try { return new URL(u, window.location.href).pathname; } catch (e) { return ''; }
  }

  function isWorkerApiRequest(u) {
    var orig = originOf(u);
    if (!orig || !knownApiOrigins[orig]) return false;
    var p = pathnameOf(u);
    if (p === '/proxy' || p.indexOf('/proxy/') === 0) return false;
    if (p === '/__turnstile') return false;
    return true;
  }

  function waitForTurnstileApi(timeoutMs) {
    return new Promise(function (resolve, reject) {
      var start = Date.now();
      function check() {
        if (window.turnstile && typeof window.turnstile.render === 'function') {
          if (typeof window.turnstile.ready === 'function') {
            try {
              window.turnstile.ready(function () { resolve(); });
              return;
            } catch (e) {
              resolve();
              return;
            }
          }
          resolve();
          return;
        }
        if (Date.now() - start > (timeoutMs || 15000)) {
          reject(new Error('turnstile api timeout'));
          return;
        }
        setTimeout(check, 30);
      }
      check();
    });
  }

  function loadTurnstile() {
    if (window.turnstile && typeof window.turnstile.render === 'function') {
      return waitForTurnstileApi(5000);
    }
    if (inflight) return inflight;
    inflight = new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[src*="challenges.cloudflare.com/turnstile"]');
      if (existing) {
        waitForTurnstileApi(15000).then(resolve, function (err) {
          inflight = null;
          reject(err);
        });
        return;
      }
      var s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.async = true;
      s.defer = true;
      s.onload = function () {
        waitForTurnstileApi(15000).then(resolve, function (err) {
          inflight = null;
          reject(err);
        });
      };
      s.onerror = function () {
        inflight = null;
        reject(new Error('turnstile load failed'));
      };
      (document.head || document.documentElement).appendChild(s);
    });
    return inflight;
  }

  function showModal(sitekey, apiOrigin) {
    if (activeChallenge) return activeChallenge;
    window.__idTurnstileModalOpen = true;

    activeChallenge = new Promise(function (resolve, reject) {
      var isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      var overlay = document.createElement('div');
      overlay.setAttribute('data-id-turnstile-modal', '1');
      overlay.setAttribute('style', 'position:fixed;inset:0;background:rgba(2,6,23,.82);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:16px;z-index:2147483647;font-family:Inter,system-ui,-apple-system,sans-serif;');

      var card = document.createElement('div');
      card.setAttribute('style', isDark
        ? 'background:#161616;color:#e8e8e8;border:1px solid #343434;border-radius:16px;padding:28px 30px;width:100%;max-width:420px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.55);'
        : 'background:#ffffff;color:#1c1c1c;border:1px solid #e2e2e2;border-radius:16px;padding:28px 30px;width:100%;max-width:420px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.22);'
      );

      var h = document.createElement('div');
      h.textContent = 'Verify you are human';
      h.setAttribute('style', 'font-size:18px;font-weight:700;margin-bottom:8px;letter-spacing:-0.01em;');

      var p = document.createElement('div');
      p.textContent = 'You have made several requests. Complete the Cloudflare check below to continue.';
      p.setAttribute('style', isDark
        ? 'font-size:13.5px;color:#bababa;margin-bottom:20px;line-height:1.5;'
        : 'font-size:13.5px;color:#585757;margin-bottom:20px;line-height:1.5;'
      );

      var slot = document.createElement('div');
      slot.setAttribute('style', 'display:flex;align-items:center;justify-content:center;min-height:68px;');
      slot.textContent = 'Loading verification...';

      card.appendChild(h);
      card.appendChild(p);
      card.appendChild(slot);
      overlay.appendChild(card);

      var mountTarget = document.body || document.documentElement;
      mountTarget.appendChild(overlay);

      var widgetId = null;

      function cleanup() {
        window.__idTurnstileModalOpen = false;
        activeChallenge = null;
        try { if (widgetId !== null && window.turnstile) window.turnstile.remove(widgetId); } catch (e) {}
        try { overlay.remove(); } catch (e) {}
      }

      function fail(msg) {
        p.textContent = msg;
        p.style.color = '#f31260';
        try {
          if (widgetId !== null && window.turnstile) window.turnstile.reset(widgetId);
          else if (window.turnstile) window.turnstile.reset();
        } catch (e) {}
      }

      function renderWidget() {
        slot.textContent = '';
        try {
          widgetId = window.turnstile.render(slot, {
            sitekey: sitekey,
            theme: isDark ? 'dark' : 'light',
            callback: function (token) {
              p.style.color = isDark ? '#bababa' : '#585757';
              p.textContent = 'Verifying...';
              origFetch.call(window, apiOrigin + '/__turnstile', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: token })
              })
                .then(function (res) { return res.json(); })
                .then(function (d) {
                  if (d && d.success && d.pass) {
                    savePass(d.pass);
                    cleanup();
                    resolve(d.pass);
                  } else {
                    fail('Verification failed. Please try again.');
                  }
                })
                .catch(function () { fail('Verification failed. Please try again.'); });
            },
            'expired-callback': function () {
              fail('Verification expired. Please complete the check again.');
            },
            'error-callback': function () {
              fail('Verification failed. Please try again.');
            }
          });
        } catch (err) {
          fail('Could not render verification widget. Please try again.');
        }
      }

      loadTurnstile()
        .then(renderWidget)
        .catch(function () {
          slot.textContent = '';
          p.textContent = 'Could not load Cloudflare verification. Check your connection or ad blocker and retry.';
          p.style.color = '#f31260';
          var retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.textContent = 'Retry verification';
          retryBtn.setAttribute('style', 'margin-top:8px;padding:10px 20px;border-radius:999px;border:0;background:#0072f5;color:#fff;font-size:14px;font-weight:600;cursor:pointer;');
          retryBtn.onclick = function () {
            p.style.color = isDark ? '#bababa' : '#585757';
            p.textContent = 'Loading Cloudflare verification...';
            slot.textContent = 'Loading verification...';
            loadTurnstile().then(renderWidget).catch(function () {
              p.textContent = 'Still unable to load Cloudflare verification. Please disable any script blocker for challenges.cloudflare.com and retry.';
              p.style.color = '#f31260';
              slot.textContent = '';
              slot.appendChild(retryBtn);
            });
          };
          slot.appendChild(retryBtn);
        });
    });

    return activeChallenge;
  }

  function runChallenge(body, fallbackUrl) {
    var apiOrigin = (body && body.challenge_url ? originOf(body.challenge_url) : '') ||
      originOf(fallbackUrl) ||
      DEFAULT_WORKER_ORIGIN;
    knownApiOrigins[apiOrigin] = true;
    var sitekey = body && body.sitekey;
    if (!sitekey) return Promise.reject(new Error('Missing Turnstile sitekey'));
    clearPass();
    return showModal(sitekey, apiOrigin);
  }

  window.__idRunTurnstileChallenge = runChallenge;

  window.fetch = function (input, init) {
    var reqUrl = urlOf(input);
    var pass = readPass();
    var opts = init ? Object.assign({}, init) : {};
    if (pass && isWorkerApiRequest(reqUrl)) {
      var hdrs = new Headers(opts.headers || {});
      hdrs.set('x-ts-pass', pass);
      opts.headers = hdrs;
    }

    return origFetch.call(window, input, opts).then(function (res) {
      if (res.status !== 403) return res;
      return res.clone().json().then(function (body) {
        if (!body || body.error !== 'verification_required') return res;
        return runChallenge(body, reqUrl).then(function (newPass) {
          var retry = init ? Object.assign({}, init) : {};
          var h2 = new Headers(retry.headers || {});
          h2.set('x-ts-pass', newPass);
          retry.headers = h2;
          return origFetch.call(window, input, retry);
        });
      }).catch(function () { return res; });
    });
  };
})();
