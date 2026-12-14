/**
 * The script of the hosted auth pages (`routes/hosted-auth.ts`), served from
 * `/api/v1/hosted-auth/hosted-auth.js` so the pages need no inline script
 * (CSP `script-src 'self'`). It reads the token from the URL fragment, removes
 * it from the address bar and history, and calls the public auth endpoints of
 * the same origin with `X-Lumi-Site`. Plain ES2017, no dependencies.
 *
 * The token stays in memory after it leaves the address bar, so a request
 * that fails on the network, a 5xx or a 429 can be retried on the same page
 * (the verify page shows a "Try again" button; the reset form can be sent
 * again). A reload would no longer have it.
 */
export const HOSTED_AUTH_SCRIPT = `(function () {
  'use strict';
  var configEl = document.getElementById('lb-config');
  if (!configEl) return;
  var cfg = JSON.parse(configEl.textContent || '{}');
  var t = cfg.text || {};
  var hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  var token = hash.get('token') || '';
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);

  function $(id) { return document.getElementById(id); }
  function showError(text) {
    var el = $('lb-error');
    el.textContent = text;
    el.hidden = false;
  }
  function clearError() { $('lb-error').hidden = true; }
  function showDone(text) {
    var status = $('lb-status');
    if (status) status.hidden = true;
    var form = $('lb-form');
    if (form) form.hidden = true;
    clearError();
    $('lb-done-text').textContent = text;
    $('lb-done').hidden = false;
  }
  function messageFor(res) {
    var first = res.body && res.body.errors && res.body.errors[0];
    var code = first && first.code;
    if (res.status === 429 || code === 'RATE_LIMITED') return t.rateLimited;
    if (code === 'INVALID_TOKEN') return t.invalidLink;
    if (code === 'ACCOUNT_DISABLED') return t.disabled;
    // Password policy and other validation messages come from the server.
    if (first && typeof first.message === 'string' && res.status === 400) return first.message;
    return t.failed;
  }
  function post(path, body) {
    return fetch(cfg.apiBase + path, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json', 'x-lumi-site': cfg.site },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, body: j }; });
    }, function () { return { status: 0, body: {} }; });
  }

  /** Network failure, server error or rate limit: the same token may work later. */
  function retryable(res) { return res.status === 0 || res.status === 429 || res.status >= 500; }

  if (cfg.page === 'verify-email') {
    if (!token) { $('lb-status').hidden = true; showError(t.invalidLink); return; }
    var retry = $('lb-retry');
    var verify = function () {
      retry.hidden = true;
      clearError();
      $('lb-status').hidden = false;
      post('/auth/verify-email', { token: token }).then(function (res) {
        var status = res.body && res.body.data && res.body.data.status;
        if (res.status === 200 && (status === 'verified' || status === 'already_verified')) {
          showDone(status === 'verified' ? t.verifyDone : t.verifyAlready);
          return;
        }
        $('lb-status').hidden = true;
        showError(messageFor(res));
        if (retryable(res)) retry.hidden = false;
      });
    };
    retry.addEventListener('click', verify);
    verify();
    return;
  }

  if (cfg.page === 'reset-password') {
    var form = $('lb-form');
    if (!token) { form.hidden = true; showError(t.invalidLink); return; }
    var button = $('lb-submit');
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      clearError();
      var password = $('lb-password').value;
      if (password !== $('lb-confirm').value) { showError(t.mismatch); return; }
      button.disabled = true;
      button.textContent = t.saving;
      post('/auth/reset-password', { token: token, password: password }).then(function (res) {
        if (res.status === 200 && res.body && res.body.data && res.body.data.status === 'reset') {
          showDone(t.resetDone);
          return;
        }
        button.disabled = false;
        button.textContent = t.submit;
        showError(messageFor(res));
      });
    });
  }
})();
`;
