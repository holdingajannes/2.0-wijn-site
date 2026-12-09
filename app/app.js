/* Druif & Draad — telefoon-app om bestellingen af te handelen.
   Gebruikt dezelfde database, inlog en regels als de back office. */
(function () {
  "use strict";

  function $(sel) { return document.querySelector(sel); }
  function h(tag, attrs, children) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) {
      var val = attrs[key];
      if (val === null || val === undefined || val === false) return;
      if (key === "class") el.className = val;
      else if (key === "text") el.textContent = val;
      else if (key.indexOf("on") === 0) el.addEventListener(key.slice(2), val);
      else el.setAttribute(key, val === true ? "" : val);
    });
    (children || []).forEach(function (child) {
      if (child === null || child === undefined) return;
      el.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    });
    return el;
  }

  var numberFmt = new Intl.NumberFormat("nl-NL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function money(n) {
    var v = Number(n) || 0;
    return (v < 0 ? "-" : "") + "€ " + numberFmt.format(Math.abs(v));
  }
  function dateTime(ts) {
    return new Date(ts).toLocaleString("nl-NL", {
      timeZone: "Europe/Amsterdam", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"
    });
  }

  var STATUS_LABEL = { nieuw: "Nieuw", bevestigd: "Bevestigd", geleverd: "Geleverd", geannuleerd: "Geannuleerd" };

  function bottlesOf(order) {
    return (order.order_items || []).reduce(function (sum, it) { return sum + it.quantity; }, 0);
  }
  function addressLine(o) {
    return o.street + " " + o.house_number + (o.addition ? " " + o.addition : "");
  }

  var toastTimer;
  function toast(message, isError) {
    var el = $("#toast");
    el.textContent = message;
    el.classList.toggle("is-error", !!isError);
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, isError ? 6000 : 2500);
  }

  var VIEWS = ["setup", "wait", "login", "list", "detail"];
  function showView(name) {
    VIEWS.forEach(function (v) { $("#view-" + v).hidden = v !== name; });
  }

  var config = window.DD_CONFIG || {};
  if (!config.supabaseUrl || !config.supabaseKey || !window.supabase) {
    showView("setup");
    return;
  }
  var sb = window.supabase.createClient(config.supabaseUrl, config.supabaseKey);

  var state = {
    userId: null,
    session: null,
    orders: [],
    vatRate: 21,
    invoiceReady: false,
    filter: "open",
    loaded: false,
    noteDrafts: {},   // niet-opgeslagen notities per bestelling, zodat vernieuwen niets wist
    listScroll: 0,
    shownDetail: null
  };

  /* ---------- Inloggen ---------- */

  var loginError = $("#login-error");

  $("#login-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var email = $("#login-email").value.trim();
    var password = $("#login-password").value;
    loginError.hidden = true;
    if (!email || !password) {
      loginError.textContent = "Vul je e-mailadres en wachtwoord in.";
      loginError.hidden = false;
      return;
    }
    var btn = $("#login-submit");
    btn.disabled = true;
    sb.auth.signInWithPassword({ email: email, password: password }).then(function (res) {
      if (res.error) {
        loginError.textContent = res.error.status === 400
          ? "Het e-mailadres of wachtwoord klopt niet."
          : "Inloggen lukt nu niet. Controleer je internetverbinding.";
        loginError.hidden = false;
      } else {
        $("#login-password").value = "";
      }
    }).catch(function () {
      loginError.textContent = "Inloggen lukt nu niet. Controleer je internetverbinding.";
      loginError.hidden = false;
    }).then(function () { btn.disabled = false; });
  });

  // Alleen op dit toestel uitloggen; de back office op de computer blijft ingelogd.
  function signOutHere() { return sb.auth.signOut({ scope: "local" }); }

  $("#logout").addEventListener("click", function () {
    if (!window.confirm("Uitloggen op dit toestel? Je krijgt hier dan ook geen meldingen meer.")) return;
    removeThisDevice().then(signOutHere);
  });

  function wait(text, canRetry) {
    $("#wait-text").textContent = text;
    $("#wait-retry").hidden = !canRetry;
    showView("wait");
  }
  $("#wait-retry").addEventListener("click", function () { route(state.session); });

  // Alleen accounts in de tabel "staff" komen binnen.
  function route(session) {
    state.session = session;
    if (!session) {
      state.userId = null;
      state.orders = [];
      state.loaded = false;
      state.noteDrafts = {};
      $("#cards").textContent = "";
      $("#detail").textContent = "";
      showView("login");
      return;
    }
    if (state.userId === session.user.id) return;
    wait("Even laden…", false);
    function offline() { wait("Geen verbinding. Controleer je internet.", true); }
    sb.from("staff").select("user_id").maybeSingle().then(function (res) {
      // Een netwerkfout is geen reden om uit te loggen.
      if (res.error) { offline(); return; }
      if (!res.data) {
        signOutHere();
        loginError.textContent = "Dit account heeft geen toegang.";
        loginError.hidden = false;
        return;
      }
      state.userId = session.user.id;
      render();
      load();
      syncPush();
    }).catch(offline);
  }

  sb.auth.onAuthStateChange(function (event, session) {
    if (event === "TOKEN_REFRESHED" || event === "USER_UPDATED") return;
    // Niet direct in deze callback nieuwe aanvragen doen (bekend probleem van supabase-js).
    setTimeout(function () { route(session); }, 0);
  });

  /* ---------- Meldingen (pushberichten) ---------- */

  var vapidKey = config.vapidPublicKey || "";
  var pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(function () { /* geen meldingen, de app werkt verder */ });
    navigator.serviceWorker.addEventListener("message", function (e) {
      var d = e.data || {};
      if (d.type === "refresh") load();
      // Tik op een melding terwijl de app al open is: ga naar die bestelling.
      else if (d.type === "open" && /^\.\/(#order=[0-9a-fA-F-]{36})?$/.test(String(d.url))) {
        location.hash = String(d.url).slice(2);
      }
    });
  }

  function withTimeout(promise, ms, fallback) {
    return Promise.race([promise, new Promise(function (resolve) { setTimeout(function () { resolve(fallback); }, ms); })]);
  }
  function currentSub() {
    return withTimeout(navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }), 3000, null);
  }
  function keyBytes(b64) {
    var pad = "====".slice(0, (4 - b64.length % 4) % 4);
    var raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function saveSub(sub) {
    var keys = (sub.toJSON() || {}).keys || {};
    return sb.rpc("save_push_subscription", { p_endpoint: sub.endpoint, p_p256dh: keys.p256dh, p_auth: keys.auth });
  }
  function removeThisDevice() {
    if (!pushSupported || !vapidKey) return Promise.resolve();
    return currentSub().then(function (sub) {
      if (!sub) return null;
      return sb.rpc("remove_push_subscription", { p_endpoint: sub.endpoint }).then(function () { return sub.unsubscribe(); });
    }).catch(function () { /* lukt het niet, dan ruimt de server het later zelf op */ });
  }

  function enablePush(btn) {
    btn.disabled = true;
    Notification.requestPermission().then(function (permission) {
      if (permission !== "granted") { toast("Meldingen zijn niet toegestaan.", true); return; }
      return navigator.serviceWorker.ready.then(function (reg) {
        return reg.pushManager.getSubscription().then(function (existing) {
          return existing || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(vapidKey) });
        });
      }).then(function (sub) {
        return saveSub(sub).then(function (res) {
          if (res.error) throw res.error;
          toast("Meldingen staan aan");
        });
      });
    }).catch(function () { toast("Meldingen aanzetten is niet gelukt.", true); }).then(renderPush);
  }

  function disablePush(btn) {
    btn.disabled = true;
    removeThisDevice().then(function () { toast("Meldingen staan uit"); }).then(renderPush);
  }

  function testPush(btn) {
    btn.disabled = true;
    sb.functions.invoke("notify-order", { body: { test: true } }).then(function (res) {
      if (res.error) toast("Testmelding versturen is niet gelukt.", true);
      else if (res.data && res.data.sent) toast("Testmelding verstuurd");
      else toast("Geen toestel gevonden. Zet de meldingen uit en weer aan.", true);
    }).catch(function () { toast("Testmelding versturen is niet gelukt.", true); }).then(function () { btn.disabled = false; });
  }

  function renderPush() {
    var box = $("#push-box");
    box.textContent = "";
    if (!vapidKey) { box.hidden = true; return Promise.resolve(); }
    box.hidden = false;
    box.appendChild(h("h2", { text: "Meldingen" }));
    function say(text, buttons) {
      box.appendChild(h("p", { class: "muted", text: text }));
      (buttons || []).forEach(function (b) { box.appendChild(b); });
    }
    if (!pushSupported) {
      say(/iPhone|iPad/.test(navigator.userAgent)
        ? "Meldingen werken pas als de app op je beginscherm staat: tik op de deelknop en kies Zet op beginscherm. Open de app daarna via het icoon."
        : "Deze browser ondersteunt geen meldingen.");
      return Promise.resolve();
    }
    if (Notification.permission === "denied") {
      say("Meldingen zijn geblokkeerd voor deze app. Zet ze aan in de instellingen van je telefoon.");
      return Promise.resolve();
    }
    return currentSub().then(function (sub) {
      if (sub && Notification.permission === "granted") {
        say("Meldingen staan aan op dit toestel.", [
          h("button", { type: "button", class: "btn btn-wide", id: "push-test", text: "Stuur een testmelding", onclick: function (e) { testPush(e.currentTarget); } }),
          h("button", { type: "button", class: "link", id: "push-off", text: "Meldingen uitzetten", onclick: function (e) { disablePush(e.currentTarget); } })
        ]);
      } else {
        say("Krijg een melding zodra er een bestelling via de website binnenkomt.", [
          h("button", { type: "button", class: "btn btn-primary btn-wide", id: "push-on", text: "Meldingen aanzetten", onclick: function (e) { enablePush(e.currentTarget); } })
        ]);
      }
    }).catch(function () { say("Meldingen zijn nu niet beschikbaar."); });
  }

  // Na het inloggen: gegevens van dit toestel bijwerken (de sleutel kan veranderd zijn) en het blok tonen.
  function syncPush() {
    if (!vapidKey) return;
    var ready = pushSupported && Notification.permission === "granted"
      ? currentSub().then(function (sub) { return sub ? saveSub(sub) : null; }).catch(function () {})
      : Promise.resolve();
    ready.then(renderPush);
  }

  /* ---------- Gegevens ---------- */

  // Supabase geeft maximaal 1000 rijen per aanvraag; haal daarom in porties op.
  function fetchOrders() {
    var PAGE = 1000;
    var all = [];
    function next(from) {
      return sb.from("orders").select("*, order_items(*)").order("created_at", { ascending: false }).range(from, from + PAGE - 1)
        .then(function (res) {
          if (res.error) return res;
          all = all.concat(res.data || []);
          if ((res.data || []).length < PAGE) return { data: all, error: null };
          return next(from + PAGE);
        });
    }
    return next(0);
  }

  var loading = null;
  function load() {
    if (!state.userId) return Promise.resolve();
    if (loading) return loading;
    var failed = function () {
      var el = $("#list-error");
      el.textContent = "Vernieuwen is niet gelukt. Controleer je internetverbinding.";
      el.hidden = false;
      if (state.shownDetail) toast("Vernieuwen is niet gelukt.", true);
    };
    loading = Promise.all([
      fetchOrders(),
      sb.from("settings").select("vat_rate, company_name, address_line1, postcode_city, kvk, vat_number, iban").eq("id", 1).maybeSingle()
    ]).then(function (results) {
      if (!state.userId) return;
      if (results[0].error || results[1].error) { failed(); return; }
      state.orders = results[0].data || [];
      if (results[1].data) {
        var st = results[1].data;
        state.vatRate = Number(st.vat_rate);
        // Facturen kunnen pas gemaakt worden als de gegevens van het bedrijf zijn ingevuld.
        state.invoiceReady = !!(st.company_name && st.address_line1 && st.postcode_city && st.kvk && st.vat_number && st.iban);
      }
      state.loaded = true;
      $("#list-error").hidden = true;
      $("#updated").textContent = "Bijgewerkt om " + new Date().toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
      render();
    }).catch(failed).then(function () { loading = null; });
    return loading;
  }

  // Laad opnieuw, ook als er al een (oudere) aanvraag onderweg is.
  function reload() { return (loading || Promise.resolve()).then(load); }

  $("#refresh").addEventListener("click", function () {
    load().then(function () { if ($("#list-error").hidden) toast("Bijgewerkt"); });
  });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") load();
  });
  setInterval(function () {
    // Niet verversen terwijl iemand in de notitie typt.
    var typing = document.activeElement && document.activeElement.tagName === "TEXTAREA";
    if (document.visibilityState === "visible" && !typing) load();
  }, 60000);

  /* ---------- Lijst ---------- */

  var FILTERS = {
    open: { test: function (o) { return o.status !== "geannuleerd" && !(o.status === "geleverd" && o.paid_at); }, empty: "Geen openstaande bestellingen." },
    unpaid: { test: function (o) { return o.status !== "geannuleerd" && !o.paid_at; }, empty: "Alles is betaald." },
    all: { test: function () { return true; }, empty: "Er zijn nog geen bestellingen." }
  };
  var ALL_LIMIT = 100;

  function badges(o) {
    return h("span", { class: "badges" }, [
      h("span", { class: "badge badge-" + o.status, text: STATUS_LABEL[o.status] || o.status }),
      o.paid_at ? h("span", { class: "badge badge-betaald", text: "Betaald" }) : null,
      o.is_b2b ? h("span", { class: "badge badge-b2b", text: "B2B" }) : null
    ]);
  }

  function renderList() {
    document.querySelectorAll(".segments button").forEach(function (btn) {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-filter") === state.filter));
    });
    var filter = FILTERS[state.filter];
    var rows = state.orders.filter(filter.test);
    var shown = state.filter === "all" ? rows.slice(0, ALL_LIMIT) : rows;
    var list = $("#cards");
    list.textContent = "";
    shown.forEach(function (o) {
      var n = bottlesOf(o);
      list.appendChild(h("li", {}, [
        h("a", { class: "card", href: "#order=" + o.id }, [
          h("span", { class: "card-top" }, [h("strong", { text: o.name }), h("strong", { text: money(o.total_incl) })]),
          h("span", { class: "card-sub", text: "#" + o.order_number + " · " + o.city + " · " + n + (n === 1 ? " fles" : " flessen") }),
          h("span", { class: "card-bottom" }, [badges(o), h("span", { class: "card-date", text: dateTime(o.created_at) })])
        ])
      ]));
    });
    var empty = $("#empty");
    empty.textContent = !state.loaded ? "Bestellingen laden…"
      : !shown.length ? filter.empty
      : rows.length > shown.length ? "De laatste " + ALL_LIMIT + " bestellingen. Oudere staan in de back office."
      : "";
    empty.hidden = !empty.textContent;
  }

  document.querySelectorAll(".segments button").forEach(function (btn) {
    btn.addEventListener("click", function () {
      state.filter = btn.getAttribute("data-filter");
      renderList();
    });
  });

  /* ---------- Eén bestelling ---------- */

  function round2(n) { return Math.round(n * 100) / 100; }
  function exclUnit(it) { return round2(Number(it.unit_price_incl) / (1 + state.vatRate / 100)); }

  function section(title, children) {
    return h("section", { class: "block" }, [h("h2", { text: title })].concat(children));
  }

  function itemsBlock(o) {
    var b2b = !!o.is_b2b;
    var rows = (o.order_items || []).slice().sort(function (a, b) { return a.id - b.id; }).map(function (it) {
      var unit = b2b ? exclUnit(it) : Number(it.unit_price_incl);
      return h("li", {}, [
        h("span", {}, [h("strong", { text: it.quantity + " × " }), it.product_name]),
        h("span", { text: money(it.quantity * unit) })
      ]);
    });
    var totals = [];
    if (b2b) {
      var excl = (o.order_items || []).reduce(function (t, it) { return t + it.quantity * exclUnit(it); }, 0);
      totals.push(h("li", { class: "sub" }, [h("span", { text: "Excl. btw" }), h("span", { text: money(excl) })]));
      totals.push(h("li", { class: "sub" }, [h("span", { text: "Btw " + String(state.vatRate).replace(".", ",") + "%" }), h("span", { text: money(Number(o.total_incl) - excl) })]));
    }
    totals.push(h("li", { class: "total" }, [h("span", { text: "Totaal incl. btw" }), h("span", { text: money(o.total_incl) })]));
    return section(b2b ? "Flessen (prijzen excl. btw)" : "Flessen", [h("ul", { class: "lines" }, rows.concat(totals))]);
  }

  function customerBlock(o) {
    var query = encodeURIComponent(addressLine(o) + ", " + o.postcode + " " + o.city);
    var apple = /iPhone|iPad|Macintosh/.test(navigator.userAgent);
    var route = apple ? "https://maps.apple.com/?q=" + query : "https://www.google.com/maps/search/?api=1&query=" + query;
    var actions = [h("a", { class: "btn", href: route, target: "_blank", rel: "noopener noreferrer", text: "Route" })];
    var phone = String(o.phone || "").replace(/[^0-9+]/g, "");
    if (phone) actions.push(h("a", { class: "btn", href: "tel:" + phone, text: "Bellen" }));
    if (o.email) actions.push(h("a", { class: "btn", href: "mailto:" + encodeURIComponent(o.email).replace("%40", "@"), text: "Mailen" }));
    return section("Klant", [
      h("p", { class: "address" }, [
        h("strong", { text: o.name }), h("br"),
        addressLine(o), h("br"),
        o.postcode + " " + o.city
      ]),
      o.phone ? h("p", { class: "muted", text: o.phone }) : null,
      o.email ? h("p", { class: "muted", text: o.email }) : null,
      h("div", { class: "actions" }, actions),
      o.message ? h("p", { class: "customer-note" }, [h("strong", { text: "Opmerking van de klant: " }), o.message]) : null
    ]);
  }

  var NEXT_STEP = {
    nieuw: {
      to: "bevestigd", label: "Bevestigen",
      ask: function (o) { return "Bestelling #" + o.order_number + " bevestigen?\n\nDe flessen gaan dan van de voorraad af."; }
    },
    bevestigd: {
      to: "geleverd", label: "Geleverd",
      ask: function (o) { return "Bestelling #" + o.order_number + " op Geleverd zetten?"; }
    }
  };
  var PREVIOUS = { bevestigd: "nieuw", geleverd: "bevestigd" };

  // Wijzig alleen als de bestelling nog de status heeft die op het scherm staat,
  // zodat je niet ongemerkt de wijziging van een collega overschrijft.
  function setStatus(o, to, button) {
    button.disabled = true;
    var fail = function () { button.disabled = false; toast("Status wijzigen is niet gelukt.", true); };
    sb.from("orders").update({ status: to }).eq("id", o.id).eq("status", o.status).select().then(function (res) {
      if (res.error) { fail(); return; }
      var changed = res.data && res.data.length;
      return reload().then(function () {
        button.disabled = false;
        if (changed) toast("Status: " + STATUS_LABEL[to]);
        else toast("Deze bestelling was intussen gewijzigd. Controleer de status.", true);
      });
    }).catch(fail);
  }

  var MAIL_ERRORS = {
    geen_email: "Er is geen e-mailadres bekend.",
    niet_ingesteld: "Factuur mailen is nog niet ingesteld.",
    mail_mislukt: "De mailservice nam het bericht niet aan."
  };

  // Vraagt de server om de factuur te mailen. Geeft altijd { ok, message } terug.
  function mailInvoice(invoiceId) {
    return sb.functions.invoke("send-invoice", { body: { invoice_id: invoiceId } }).then(function (res) {
      if (!res.error) {
        var d = res.data || {};
        if (d.sent) return { ok: true, message: "Factuur gemaild naar " + d.to };
        if (d.already) return { ok: true, message: "Deze factuur was al gemaild" };
        return { ok: false, message: "Mailen is niet gelukt." };
      }
      var ctx = res.error.context;
      var body = ctx && typeof ctx.json === "function" ? ctx.json().catch(function () { return {}; }) : Promise.resolve({});
      return body.then(function (b) { return { ok: false, message: MAIL_ERRORS[b && b.error] || "Mailen is niet gelukt." }; });
    }).catch(function () { return { ok: false, message: "Mailen is niet gelukt." }; });
  }

  // Bevestigen, factuur maken en meteen mailen naar de klant.
  function confirmAndMail(o, button) {
    button.disabled = true;
    var finish = function (message, isError) {
      return reload().then(function () { button.disabled = false; toast(message, isError); });
    };
    sb.from("orders").update({ status: "bevestigd" }).eq("id", o.id).eq("status", o.status).select().then(function (res) {
      if (res.error) throw new Error("status");
      if (!res.data || !res.data.length) return finish("Deze bestelling was intussen gewijzigd. Controleer de status.", true);
      return sb.rpc("create_invoice", { p_order_id: o.id }).then(function (r) {
        if (r.error || !r.data) return finish("Bevestigd, maar de factuur kon niet worden gemaakt. Maak hem in de back office.", true);
        var inv = Array.isArray(r.data) ? r.data[0] : r.data;
        return mailInvoice(inv.id).then(function (m) {
          return finish(m.ok ? "Bevestigd. " + m.message : "Bevestigd, maar de factuur is niet gemaild: " + m.message, !m.ok);
        });
      });
    }).catch(function () { button.disabled = false; toast("Status wijzigen is niet gelukt.", true); });
  }

  var PAID_ERRORS = {
    order_cancelled: "Een geannuleerde bestelling kan niet op betaald worden gezet.",
    already_paid: "Deze bestelling stond al op betaald.",
    not_paid: "Deze bestelling stond niet op betaald."
  };
  function setPaid(o, paid, button) {
    var question = paid
      ? "Betaling van " + money(o.total_incl) + " voor bestelling #" + o.order_number + " vastleggen?"
      : "De betaling van bestelling #" + o.order_number + " ongedaan maken?";
    if (!window.confirm(question)) return;
    button.disabled = true;
    var fail = function (message) { button.disabled = false; toast(message || "Opslaan is niet gelukt.", true); };
    sb.rpc("set_order_paid", { p_order_id: o.id, p_paid: paid }).then(function (res) {
      if (res.error) {
        fail(PAID_ERRORS[res.error.message]);
        reload();
        return;
      }
      return reload().then(function () { toast(paid ? "Betaling vastgelegd" : "Betaling ongedaan gemaakt"); });
    }).catch(function () { fail(); });
  }

  function statusBlock(o) {
    if (o.status === "geannuleerd") {
      return section("Status", [badges(o), h("p", { class: "muted", text: "Deze bestelling is geannuleerd." })]);
    }
    var buttons = [];
    var step = NEXT_STEP[o.status];
    var withInvoice = o.status === "nieuw" && o.email && state.invoiceReady;
    if (withInvoice) {
      buttons.push(h("button", {
        type: "button", class: "btn btn-primary btn-wide", id: "next-step", text: "Bevestigen en factuur mailen",
        onclick: function (e) {
          if (window.confirm("Bestelling #" + o.order_number + " bevestigen en de factuur mailen naar " + o.email + "?\n\nDe flessen gaan van de voorraad af en de klant krijgt direct de factuur.")) confirmAndMail(o, e.currentTarget);
        }
      }));
      buttons.push(h("button", {
        type: "button", class: "link", id: "confirm-only", text: "Alleen bevestigen, geen factuur",
        onclick: function (e) { if (window.confirm(step.ask(o))) setStatus(o, step.to, e.currentTarget); }
      }));
    } else if (step) {
      buttons.push(h("button", {
        type: "button", class: "btn btn-primary btn-wide", id: "next-step", text: step.label,
        onclick: function (e) { if (window.confirm(step.ask(o))) setStatus(o, step.to, e.currentTarget); }
      }));
    }
    buttons.push(h("button", {
      type: "button", class: "btn btn-wide" + (!o.paid_at && !step ? " btn-primary" : ""), id: "toggle-paid",
      text: o.paid_at ? "Betaling ongedaan maken" : "Markeer als betaald",
      onclick: function (e) { setPaid(o, !o.paid_at, e.currentTarget); }
    }));
    var previous = PREVIOUS[o.status];
    if (previous) {
      buttons.push(h("button", {
        type: "button", class: "link", id: "undo-status", text: "Status terugzetten naar " + STATUS_LABEL[previous],
        onclick: function (e) {
          if (window.confirm("Bestelling #" + o.order_number + " terugzetten naar " + STATUS_LABEL[previous] + "?")) setStatus(o, previous, e.currentTarget);
        }
      }));
    }
    return section("Status", [badges(o)].concat(buttons));
  }

  function noteBlock(o) {
    var saved = o.internal_note || "";
    var area = h("textarea", { id: "note", rows: "3", maxlength: "1000", placeholder: "bijv. donderdag na 18:00 bezorgen" });
    area.value = state.noteDrafts[o.id] !== undefined ? state.noteDrafts[o.id] : saved;
    area.addEventListener("input", function () { state.noteDrafts[o.id] = area.value; });
    var save = h("button", { type: "button", class: "btn btn-wide", id: "save-note", text: "Notitie opslaan" });
    save.addEventListener("click", function () {
      var value = area.value.trim() || null;
      save.disabled = true;
      var fail = function () { save.disabled = false; toast("Opslaan is niet gelukt.", true); };
      sb.from("orders").update({ internal_note: value }).eq("id", o.id).select().then(function (res) {
        if (res.error || !res.data || !res.data.length) { fail(); return; }
        delete state.noteDrafts[o.id];
        o.internal_note = value;
        save.disabled = false;
        toast("Notitie opgeslagen");
        reload();
      }).catch(fail);
    });
    return section("Interne notitie", [area, save]);
  }

  function renderDetail(id) {
    var box = $("#detail");
    box.textContent = "";
    var o = state.orders.filter(function (x) { return x.id === id; })[0];
    if (!o) {
      $("#detail-title").textContent = "Bestelling";
      box.appendChild(h("p", { class: "empty", text: state.loaded ? "Deze bestelling is niet gevonden." : "Bestelling laden…" }));
      return;
    }
    $("#detail-title").textContent = "Bestelling #" + o.order_number;
    box.appendChild(h("p", { class: "muted", text: (o.source === "handmatig" ? "Handmatig toegevoegd, " : "Via de website, ") + dateTime(o.created_at) }));
    box.appendChild(statusBlock(o));
    box.appendChild(itemsBlock(o));
    box.appendChild(customerBlock(o));
    box.appendChild(noteBlock(o));
  }

  /* ---------- Navigatie: #order=<id> opent een bestelling ---------- */

  function render() {
    if (!state.userId) return;
    var match = /^#order=([0-9a-zA-Z-]+)$/.exec(location.hash);
    var id = match ? match[1] : null;
    var changedScreen = id !== state.shownDetail;
    if (id) {
      if (changedScreen && !state.shownDetail) state.listScroll = window.scrollY;
      // Niet opnieuw opbouwen terwijl iemand typt; dan zou het toetsenbord dichtklappen.
      var typing = !changedScreen && document.activeElement && document.activeElement.tagName === "TEXTAREA";
      showView("detail");
      if (!typing) renderDetail(id);
      if (changedScreen) window.scrollTo(0, 0);
    } else {
      showView("list");
      renderList();
      if (changedScreen) window.scrollTo(0, state.listScroll);
    }
    state.shownDetail = id;
  }
  window.addEventListener("hashchange", render);

  $("#back").addEventListener("click", function () {
    location.hash = "";
  });
})();
