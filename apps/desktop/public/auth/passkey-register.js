// Passkey enrollment, hosted page. External file so the site CSP can stay at
// script-src 'self'.
(function () {
  "use strict";
  var startRegistration = window.SimpleWebAuthnBrowser && window.SimpleWebAuthnBrowser.startRegistration;

  // The app opens this page as  passkey-register.html?nonce=<n>#token=<JWT>.
  // The token lives only in memory here: we never write it to localStorage,
  // so this page can't overwrite whatever account the browser is signed into
  // on projectvorp.com. We also strip it from the address bar right away so
  // it doesn't linger in history.
  var hash = new URLSearchParams(location.hash.slice(1));
  var query = new URLSearchParams(location.search.slice(1));
  var token = hash.get("token") || query.get("token") || "";
  var nonce = query.get("nonce") || hash.get("nonce") || "";
  if (location.hash || query.has("token")) {
    var keep = new URLSearchParams();
    if (nonce) keep.set("nonce", nonce);
    var qs = keep.toString();
    try { history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "")); } catch (_) { /* ignore */ }
  }

  var msg = document.getElementById("msg");
  var who = document.getElementById("who");
  var go = document.getElementById("go");
  var cancel = document.getElementById("cancel");

  function show(text, cls, spinner) {
    msg.textContent = "";
    var div = document.createElement("div");
    if (cls) div.className = cls;
    if (spinner) {
      var sp = document.createElement("span");
      sp.className = "spinner";
      div.appendChild(sp);
    }
    div.appendChild(document.createTextNode(text));
    msg.appendChild(div);
  }

  function back(status) {
    // Hand control back to the desktop app via vorp://. The app checks the
    // nonce matches the one it opened this page with.
    var p = new URLSearchParams();
    p.set("status", status);
    if (nonce) p.set("nonce", nonce);
    location.href = "vorp://auth/passkey-callback?" + p.toString();
  }

  cancel.onclick = function () { back("cancel"); };

  async function readError(res) {
    var e = await res.json().catch(function () { return {}; });
    return new Error(e.error || "Server error (" + res.status + ")");
  }

  if (!token) {
    who.textContent = "Not signed in.";
    show("Missing sign-in token. Open this page from the VORP app.", "err");
    return;
  }
  if (!startRegistration) {
    show("Couldn't load the passkey helper. Refresh the page and try again.", "err");
    return;
  }

  // Show which account the passkey will be saved to, so nobody can send you
  // a link that quietly adds a passkey to an account that isn't yours.
  fetch("/api/auth/me", { cache: "no-store", headers: { "Authorization": "Bearer " + token } })
    .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)); })
    .then(function (me) {
      who.textContent = "";
      who.appendChild(document.createTextNode("Saving a passkey for "));
      var b = document.createElement("b");
      b.textContent = "@" + (me.username || "unknown");
      who.appendChild(b);
      if (me.email) who.appendChild(document.createTextNode(" (" + me.email + ")"));
      who.appendChild(document.createTextNode(". Not you? Press Cancel."));
      go.disabled = false;
    })
    .catch(function () {
      who.textContent = "Couldn't check which account this is.";
      show("Your sign-in looks expired. Open this page again from the VORP app.", "err");
    });

  go.onclick = async function () {
    go.disabled = true;
    show("Starting…", "", true);
    try {
      var auth = { "Content-Type": "application/json", "Authorization": "Bearer " + token };
      var beginRes = await fetch("/api/auth/passkey/register/begin", { method: "POST", cache: "no-store", headers: auth });
      if (!beginRes.ok) throw await readError(beginRes);
      var begin = await beginRes.json();
      show("Waiting for you to confirm on your device…", "", true);
      var attResp = await startRegistration({ optionsJSON: begin.options });
      var finishRes = await fetch("/api/auth/passkey/register/finish", {
        method: "POST",
        cache: "no-store",
        headers: auth,
        body: JSON.stringify({ response: attResp, challengeToken: begin.challengeToken, label: navigator.userAgent.slice(0, 60) }),
      });
      if (!finishRes.ok) throw await readError(finishRes);
      show("Passkey saved. Returning to VORP…", "ok");
      setTimeout(function () { back("ok"); }, 700);
    } catch (e) {
      console.error(e);
      show("Couldn't save the passkey: " + ((e && e.message) || e), "err");
      go.disabled = false;
    }
  };
})();
