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
          resolve();
          return;
        }
        if (Date.now() - start > (timeoutMs || 15000)) {
          reject(new Error('turnstile api timeout'));
          return;
        }
        setTimeout(check, 40);
      }
      check();
    });
  }

  function loadTurnstile() {
    if (window.turnstile && typeof window.turnstile.render === 'function') {
      return Promise.resolve();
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
      var mutedColor = isDark ? '#bababa' : '#585757';

      var overlay = document.createElement('div');
      overlay.setAttribute('data-id-turnstile-modal', '1');
      overlay.setAttribute('style', 'position:fixed;inset:0;background:rgba(2,6,23,.82);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:16px;z-index:2147483647;font-family:Inter,system-ui,-apple-system,sans-serif;');

      var card = document.createElement('div');
      card.setAttribute('style', isDark
        ? 'position:relative;background:#161616;color:#e8e8e8;border:1px solid #343434;border-radius:16px;padding:28px 30px;width:100%;max-width:420px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.55);'
        : 'position:relative;background:#ffffff;color:#1c1c1c;border:1px solid #e2e2e2;border-radius:16px;padding:28px 30px;width:100%;max-width:420px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.22);'
      );

      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', 'Cancel verification');
      closeBtn.textContent = '\u00d7';
      closeBtn.setAttribute('style', 'position:absolute;top:12px;right:14px;width:30px;height:30px;border:0;border-radius:8px;background:transparent;color:' + mutedColor + ';font-size:22px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;');

      var h = document.createElement('div');
      h.textContent = 'Verify you are human';
      h.setAttribute('style', 'font-size:18px;font-weight:700;margin-bottom:8px;letter-spacing:-0.01em;');

      var p = document.createElement('div');
      p.textContent = 'You have made several requests. Complete the check below to continue.';
      p.setAttribute('style', 'font-size:13.5px;color:' + mutedColor + ';margin-bottom:20px;line-height:1.5;');

      var slot = document.createElement('div');
      slot.setAttribute('style', 'display:flex;align-items:center;justify-content:center;min-height:68px;');
      slot.textContent = 'Loading verification...';

      var actions = document.createElement('div');
      actions.setAttribute('style', 'display:none;align-items:center;justify-content:center;gap:10px;margin-top:16px;');

      var retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.textContent = 'Try again';
      retryBtn.setAttribute('style', 'padding:9px 18px;border-radius:999px;border:0;background:#0072f5;color:#fff;font-size:13.5px;font-weight:600;cursor:pointer;');

      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.setAttribute('style', isDark
        ? 'padding:9px 18px;border-radius:999px;border:1px solid #343434;background:transparent;color:#e8e8e8;font-size:13.5px;font-weight:600;cursor:pointer;'
        : 'padding:9px 18px;border-radius:999px;border:1px solid #e2e2e2;background:transparent;color:#1c1c1c;font-size:13.5px;font-weight:600;cursor:pointer;'
      );

      actions.appendChild(retryBtn);
      actions.appendChild(cancelBtn);

      card.appendChild(closeBtn);
      card.appendChild(h);
      card.appendChild(p);
      card.appendChild(slot);
      card.appendChild(actions);
      overlay.appendChild(card);

      var mountTarget = document.body || document.documentElement;
      mountTarget.appendChild(overlay);

      var widgetId = null;
      var closed = false;
      var submitting = false;

      function removeWidget() {
        if (widgetId !== null && window.turnstile) {
          try { window.turnstile.remove(widgetId); } catch (e) {}
          widgetId = null;
        }
      }

      function cleanup() {
        if (closed) return;
        closed = true;
        window.__idTurnstileModalOpen = false;
        activeChallenge = null;
        removeWidget();
        try { overlay.remove(); } catch (e) {}
      }

      function cancelModal() {
        cleanup();
        reject(new Error('Verification was cancelled.'));
      }

      closeBtn.onclick = cancelModal;
      cancelBtn.onclick = cancelModal;

      function showFailure(msg) {
        if (closed) return;
        submitting = false;
        p.textContent = msg;
        p.style.color = '#f31260';
        actions.style.display = 'flex';
      }

      function renderWidget() {
        if (closed) return;
        submitting = false;
        actions.style.display = 'none';
        p.style.color = mutedColor;
        p.textContent = 'You have made several requests. Complete the check below to continue.';
        removeWidget();
        slot.textContent = '';

        try {
          widgetId = window.turnstile.render(slot, {
            sitekey: sitekey,
            theme: isDark ? 'dark' : 'light',
            retry: 'never',
            'refresh-expired': 'manual',
            callback: function (token) {
              if (closed || submitting) return;
              submitting = true;
              actions.style.display = 'none';
              p.style.color = mutedColor;
              p.textContent = 'Verifying...';
              origFetch.call(window, apiOrigin + '/__turnstile', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: token })
              })
                .then(function (res) {
                  return res.json().catch(function () { return null; });
                })
                .then(function (d) {
                  if (closed) return;
                  if (d && d.success && d.pass) {
                    savePass(d.pass);
                    cleanup();
                    resolve(d.pass);
                  } else {
                    removeWidget();
                    showFailure((d && d.message) || 'Verification failed. Click Try again.');
                  }
                })
                .catch(function () {
                  if (closed) return;
                  removeWidget();
                  showFailure('Could not reach the verification server. Click Try again.');
                });
            },
            'expired-callback': function () {
              if (closed) return;
              showFailure('Verification expired. Click Try again to refresh.');
            },
            'error-callback': function (code) {
              if (closed) return;
              removeWidget();
              if (String(code) === '110200') {
                showFailure('Cloudflare verification is not enabled for this domain (' + window.location.hostname + ').');
              } else {
                showFailure('Cloudflare verification could not complete' + (code ? ' (code ' + code + ')' : '') + '. Click Try again.');
              }
            }
          });
        } catch (err) {
          showFailure('Could not render verification widget. Click Try again.');
        }
      }

      retryBtn.onclick = function () {
        if (closed) return;
        actions.style.display = 'none';
        p.style.color = mutedColor;
        p.textContent = 'Loading verification...';
        slot.textContent = 'Loading verification...';
        loadTurnstile().then(renderWidget).catch(function () {
          slot.textContent = '';
          showFailure('Could not load Cloudflare verification. Check your connection or script blocker and click Try again.');
        });
      };

      loadTurnstile()
        .then(renderWidget)
        .catch(function () {
          slot.textContent = '';
          showFailure('Could not load Cloudflare verification. Check your connection or script blocker and click Try again.');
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
          return origFetch.call(window, input, retry).then(function (retryRes) {
            try { retryRes.__idTurnstileRetried = true; } catch (e) {}
            return retryRes;
          });
        });
      }).catch(function (err) {
        if (err && err.message === 'Verification was cancelled.') {
          throw err;
        }
        return res;
      });
    });
  };
})();
