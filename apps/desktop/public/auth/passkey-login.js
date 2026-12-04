// Passkey sign-in, hosted page. Kept as an external file (not inline) so the
// site's Content-Security-Policy can stay at script-src 'self'.
(function () {
  "use strict";
  var startAuthentication = window.SimpleWebAuthnBrowser && window.SimpleWebAuthnBrowser.startAuthentication;

  // The desktop app opens this page with ?nonce=<random>. It only accepts a
  // vorp://auth/passkey-callback deep link that echoes the same nonce, so a
  // link fired by some other page can't sign the app into an account it
  // didn't ask for. Accept it from the query or the fragment.
  function readParam(name) {
    var q = new URLSearchParams(location.search.slice(1));
    var h = new URLSearchParams(location.hash.slice(1));
    return q.get(name) || h.get(name) || "";
  }
  var nonce = readParam("nonce");

  var msg = document.getElementById("msg");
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

  function back(status, extra) {
    // Token travels in the URL fragment so it never hits server logs or
    // Referer headers. Tauri's deep-link handler reads the URL verbatim,
    // fragment included. URLSearchParams URL-encodes every value.
    var p = new URLSearchParams();
    p.set("status", status);
    if (extra) Object.keys(extra).forEach(function (k) { p.set(k, extra[k]); });
    if (nonce) p.set("nonce", nonce);
    location.href = "vorp://auth/passkey-callback#" + p.toString();
  }

  cancel.onclick = function () { back("cancel"); };

  if (!startAuthentication) {
    show("Couldn't load the passkey helper. Refresh the page and try again.", "err");
    go.disabled = true;
    return;
  }

  async function readError(res) {
    var e = await res.json().catch(function () { return {}; });
    return new Error(e.error || "Server error (" + res.status + ")");
  }

  go.onclick = async function () {
    go.disabled = true;
    show("Asking your device…", "", true);
    try {
      var beginRes = await fetch("/api/auth/passkey/login/begin", { method: "POST", cache: "no-store" });
      if (!beginRes.ok) throw await readError(beginRes);
      var begin = await beginRes.json();
      var assertResp = await startAuthentication({ optionsJSON: begin.options });
      var finishRes = await fetch("/api/auth/passkey/login/finish", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response: assertResp, challengeToken: begin.challengeToken }),
      });
      if (!finishRes.ok) throw await readError(finishRes);
      var data = await finishRes.json();
      show("Signed in. Returning to VORP…", "ok");
      setTimeout(function () { back("ok", { token: data.token }); }, 500);
    } catch (e) {
      console.error(e);
      show("Couldn't sign you in: " + ((e && e.message) || e), "err");
      go.disabled = false;
    }
  };
})();
