// Service worker pre Ticker – zobrazuje oznámenia (hlavne v Androide) a prijíma push oznámenia,
// ktoré posiela Cloudflare Worker aj vtedy, keď je aplikácia zatvorená.
// Ťuknutie na oznámenie otvorí stránku Ticker.
const WORKER = "https://ticker.krasnan-ipr.workers.dev/";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// Push z Workera je prázdny (bez šifrovaného obsahu) – text oznámení si vypýtame od Workera
self.addEventListener("push", (e) => {
  e.waitUntil((async () => {
    let spravy = [];
    try {
      const odber = await self.registration.pushManager.getSubscription();
      if (odber) {
        const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(odber.endpoint));
        const id = [...new Uint8Array(h)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
        const odpoved = await fetch(WORKER + "?push=spravy&id=" + id, { cache: "no-store" });
        spravy = (await odpoved.json()).spravy || [];
      }
    } catch (chyba) { /* bez spojenia – ukážeme aspoň všeobecné oznámenie */ }
    // Prehliadač vyžaduje, aby každý push ukázal oznámenie
    if (!spravy.length) {
      return self.registration.showNotification("Ticker", {
        body: "Zmena ceny sledovanej akcie – otvor Ticker", tag: "ticker", icon: "ikona-192.png", badge: "odznak-96.png",
      });
    }
    for (const s of spravy) {
      // to isté oznámenie doručené dvakrát (rovnaká značka aj čas) neukážeme znova
      const uz = await self.registration.getNotifications({ tag: s.tag });
      if (s.cas && uz.some(n => n.data?.cas === s.cas)) continue;
      // nové oznámenie s rovnakou značkou nahradí staré a pípne znova (napr. opakovaná otočka)
      await self.registration.showNotification((s.smer > 0 ? "🟢 " : "🔴 ") + s.nadpis, {
        body: s.text, tag: s.tag, renotify: true, data: { cas: s.cas },
        icon: s.smer > 0 ? "ikona-hore.png" : "ikona-dole.png", badge: "odznak-96.png",
      });
    }
  })());
});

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
