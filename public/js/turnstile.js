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

  function mountInlinePanel(panel) {
    var old = document.querySelector('[data-id-turnstile-inline="1"]');
    if (old) {
      try { old.remove(); } catch (e) {}
    }
    var cardBody = document.querySelector('.download-card .card-body') ||
      document.querySelector('.widget-card .card-body') ||
      document.querySelector('#downloader');
    var errorEl = document.getElementById('errorEl');
    if (cardBody) {
      if (errorEl && errorEl.parentNode === cardBody) {
        cardBody.insertBefore(panel, errorEl);
      } else {
        cardBody.appendChild(panel);
      }
    } else {
      (document.body || document.documentElement).appendChild(panel);
    }
    try {
      if (typeof panel.scrollIntoView === 'function') {
        panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    } catch (e) {}
  }

  function showInlineVerification(sitekey, apiOrigin) {
    if (activeChallenge) return activeChallenge;
    window.__idTurnstileModalOpen = true;

    activeChallenge = new Promise(function (resolve, reject) {
      var isDark = document.documentElement.getAttribute('data-theme') === 'dark';

      // Temporarily pause the loading spinner while verification is displayed on the page
      var spinner = document.getElementById('spinnerCtn');
      var spinnerWasVisible = Boolean(spinner && !spinner.classList.contains('hidden'));
      if (spinnerWasVisible) spinner.classList.add('hidden');

      var panel = document.createElement('div');
      panel.className = 'turnstile-inline';
      panel.setAttribute('data-id-turnstile-inline', '1');
      panel.setAttribute('role', 'region');
      panel.setAttribute('aria-label', 'Human verification');

      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'turnstile-inline-close';
      closeBtn.setAttribute('aria-label', 'Cancel verification');
      closeBtn.textContent = '\u00d7';

      var h = document.createElement('div');
      h.className = 'turnstile-inline-title';
      h.textContent = 'Verify you are human';

      var p = document.createElement('div');
      p.className = 'turnstile-inline-msg';
      p.textContent = 'Complete the check below to continue your download.';

      var slot = document.createElement('div');
      slot.className = 'turnstile-inline-slot';
      slot.textContent = 'Loading verification...';

      var actions = document.createElement('div');
      actions.className = 'turnstile-inline-actions hidden';

      var retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-primary btn-sm btn-rounded';
      retryBtn.textContent = 'Try again';

      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-outline btn-sm btn-rounded';
      cancelBtn.textContent = 'Cancel';

      actions.appendChild(retryBtn);
      actions.appendChild(cancelBtn);

      panel.appendChild(closeBtn);
      panel.appendChild(h);
      panel.appendChild(p);
      panel.appendChild(slot);
      panel.appendChild(actions);

      mountInlinePanel(panel);

      var widgetId = null;
      var closed = false;
      var submitting = false;

      function removeWidget() {
        if (widgetId !== null && window.turnstile) {
          try { window.turnstile.remove(widgetId); } catch (e) {}
          widgetId = null;
        }
      }

      function cleanup(restoreSpinner) {
        if (closed) return;
        closed = true;
        window.__idTurnstileModalOpen = false;
        activeChallenge = null;
        removeWidget();
        try { panel.remove(); } catch (e) {}
        if (restoreSpinner && spinnerWasVisible && spinner) {
          spinner.classList.remove('hidden');
        }
      }

      function cancelVerification() {
        cleanup(false);
        reject(new Error('Verification was cancelled.'));
      }

      closeBtn.onclick = cancelVerification;
      cancelBtn.onclick = cancelVerification;

      function showFailure(msg) {
        if (closed) return;
        submitting = false;
        p.textContent = msg;
        p.classList.add('is-error');
        actions.classList.remove('hidden');
      }

      function renderWidget() {
        if (closed) return;
        submitting = false;
        actions.classList.add('hidden');
        p.classList.remove('is-error');
        p.textContent = 'Complete the check below to continue your download.';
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
              actions.classList.add('hidden');
              p.classList.remove('is-error');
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
                    cleanup(true);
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
        actions.classList.add('hidden');
        p.classList.remove('is-error');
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
    return showInlineVerification(sitekey, apiOrigin);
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
