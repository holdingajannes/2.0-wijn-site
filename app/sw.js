/* Service worker voor de telefoon-app: toont pushmeldingen en opent de bestelling bij een tik. */
"use strict";

self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (event) { event.waitUntil(self.clients.claim()); });

self.addEventListener("push", function (event) {
  var data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  var title = String(data.title || "Druif & Draad");
  var options = {
    body: String(data.body || ""),
    icon: "icons/icon-192.png",
    tag: data.tag ? String(data.tag) : undefined,
    data: { url: String(data.url || "./") }
  };
  event.waitUntil(
    self.registration.showNotification(title, options).then(function () {
      // Staat de app open, laat hem dan direct de lijst verversen.
      return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
        list.forEach(function (c) { c.postMessage({ type: "refresh" }); });
      });
    })
  );
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var url = String((event.notification.data && event.notification.data.url) || "./");
  // Alleen onze eigen bestelling-adressen toelaten.
  if (!/^\.\/(#order=[0-9a-fA-F-]{36})?$/.test(url)) url = "./";
  var target = new URL(url, self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c.url.indexOf(self.registration.scope) === 0 && "focus" in c) {
          c.postMessage({ type: "open", url: url });
          return c.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
