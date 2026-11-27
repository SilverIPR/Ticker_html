// Service worker pre Ticker – potrebný iba na zobrazovanie oznámení (hlavne v Androide).
// Ťuknutie na oznámenie otvorí stránku Ticker.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const okna = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const okno of okna) {
      if ("focus" in okno) return okno.focus();
    }
    return self.clients.openWindow("./");
  })());
});
