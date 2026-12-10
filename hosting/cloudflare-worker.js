// Ticker – prostredník medzi stránkou a Yahoo Finance (Cloudflare Worker).
//
//   ?s=KO,MCD,TSLA        ceny dnes vrátane premarketu a afterhours
//   ?graf=KO&r=1mo        graf so sviečkami (r = 1d, 5d, 1mo, 6mo, 1y, 5y, 10y, max)
//   ?hladaj=coca cola     vyhľadanie firmy podľa názvu
//   ?trh=aktivne          prehľad trhu (aktivne, rast, pokles) – 100 akcií s cenami
//   ?sync=KOD             zoznam akcií (a indexov) uložený pod kódom (GET prečíta, POST uloží)
//   ?push=…               push oznámenia (kluc, registruj, zrus, spravy)
//
// Celý tento súbor skopíruj do editora na Cloudflare (Ctrl+A, Ctrl+C) a klikni Nasadiť.
// Synchronizácia aj push potrebujú úložisko KV prepojené s Workerom pod menom ZOZNAMY.
// Push oznámenia navyše tajomstvo VAPID_PRIVATE a časovač (Cron Trigger) „* * * * *“.

const MAX_SKRATIEK = 30;
const POVOLENE_STRANKY = [   // odkiaľ sa stránka môže pýtať
  "https://silveripr.github.io",
  "http://localhost:8000",
];
// rozsah grafu -> [interval, koľko sekúnd si odpoveď pamätať]
const ROZSAHY = {
  "1d": ["1m", 60],   // deň so sviečkami (vrátane premarketu a afterhours)
  "5d": ["15m", 300],
  "1mo": ["1d", 1800],
  "6mo": ["1d", 3600],
  "1y": ["1d", 3600],
  "5y": ["1wk", 3600],
  "10y": ["1wk", 3600],
  "max": ["1mo", 3600],   // celá história (range=max by dal iba štvrťroky)
};
const SKRATKA = /^[A-Z0-9.\-^=]{1,15}$/;

const zaokruhli = (x) => Math.round(x * 10000) / 10000;

// ohlc = true: bod je [čas, záver, otvorenie, najvyššia, najnižšia] (pre sviečkový graf),
// inak iba [čas, záver]
async function yahoo(skratka, rozsah, interval, prePost, pamat, ohlc = false) {
  // „max“: od začiatku (period1=0) do teraz, zaokrúhlené na hodinu kvôli pamäti Cloudflare
  const obdobie = rozsah === "max"
    ? `period1=0&period2=${Math.ceil(Date.now() / 3600000) * 3600}`
    : `range=${rozsah}`;
  const adresa = "https://query1.finance.yahoo.com/v8/finance/chart/" +
    encodeURIComponent(skratka) + `?${obdobie}&interval=${interval}&includePrePost=${prePost}`;
  const odpoved = await fetch(adresa, {
    headers: { "User-Agent": "Mozilla/5.0" },
    cf: { cacheTtl: pamat, cacheEverything: true },
  });
  if (!odpoved.ok) throw new Error("Yahoo odpovedal " + odpoved.status);
  const vysledok = (await odpoved.json())?.chart?.result?.[0];
  if (!vysledok) throw new Error("neznáma skratka");

  const casy = vysledok.timestamp || [];
  const q = vysledok.indicators?.quote?.[0] || {};
  const ceny = q.close || [];
  const body = [];
  casy.forEach((t, i) => {
    const c = ceny[i];
    if (c == null) return;
    if (!ohlc) { body.push([t, zaokruhli(c)]); return; }
    body.push([t, zaokruhli(c), zaokruhli(q.open?.[i] ?? c),
               zaokruhli(q.high?.[i] ?? c), zaokruhli(q.low?.[i] ?? c)]);
  });
  return { meta: vysledok.meta, body };
}

// Posledný obchodný deň (bežné obchodovanie + afterhours) – posiela sa iba počas premarketu,
// aby graf ukázal aj predošlý deň a skok cez noc/víkend (ako TradingView).
async function predoslyDen(skratka, ohlc) {
  const { meta, body } = await yahoo(skratka, "2d", "1m", true, 10, ohlc);
  const obdobia = meta.tradingPeriods;
  const regular = obdobia?.regular?.[0]?.[0], dnesPre = obdobia?.pre?.[1]?.[0];
  if (!regular || !dnesPre) return null;
  return {
    otvorenie: regular.start,
    zatvorenie: regular.end,   // pri skrátenom dni (napr. 13:00) správne podľa Yahoo
    body: body.filter(b => b[0] >= regular.start && b[0] < dnesPre.start),
  };
}

async function dnes(skratka) {
  const { meta, body } = await yahoo(skratka, "1d", "1m", true, 10);   // 10 s – stránka sa pýta každých 10 s
  const zaciatok = meta.currentTradingPeriod.regular.start;
  const koniec = meta.currentTradingPeriod.regular.end;
  const cena = meta.regularMarketPrice;   // posledná cena bežného obchodovania (pred otvorením = posledný záver)
  const predZaverom = meta.chartPreviousClose ?? meta.previousClose ?? cena;   // záver deň pred tým
  let vcera = predZaverom;   // základ pre dnešný deň (čiarkovaná čiara, celková zmena, upozornenia)

  // Predĺžené obchodovanie: posledná cena pred otvorením alebo po zatvorení burzy
  let mimo = null, predosly = null;
  if (body.length) {
    const [poslednyCas, poslednaCena] = body[body.length - 1];
    if (poslednyCas < zaciatok) {
      // Premarket: Yahoo do otvorenia posiela ako „predchádzajúci záver“ ešte záver spred
      // posledného obchodného dňa. Správny základ je posledný záver = cena.
      vcera = cena;
      mimo = { typ: "premarket", cena: poslednaCena, zmena: (poslednaCena - cena) / cena * 100 };
      predosly = await predoslyDen(skratka, false).catch(() => null);
    } else if (poslednyCas >= koniec) {
      mimo = { typ: "afterhours", cena: poslednaCena, zmena: (poslednaCena - cena) / cena * 100 };
    }
  }

  return {
    skratka: meta.symbol,
    nazov: meta.shortName || meta.longName || meta.symbol,
    burza: meta.fullExchangeName || "",
    mena: meta.currency || "",
    cena,
    vcera,
    zmena: (cena - predZaverom) / predZaverom * 100,   // zmena posledného obchodného dňa
    mimo,
    otvorenie: zaciatok,
    zatvorenie: koniec,
    premarket: meta.currentTradingPeriod.pre?.start ?? null,   // začiatok dnešného premarketu
    graf: body,
    predosly,   // iba počas premarketu: posledný obchodný deň
    cas: Math.floor(Date.now() / 1000),
  };
}

async function dlhyGraf(skratka, rozsah) {
  const [interval, pamat] = ROZSAHY[rozsah];
  const { meta, body } = await yahoo(skratka, rozsah, interval, rozsah === "1d", pamat, true);
  let predosly = null;
  // deň počas premarketu: pridáme aj posledný obchodný deň (so sviečkami)
  if (rozsah === "1d" && body.length && body[body.length - 1][0] < meta.currentTradingPeriod.regular.start) {
    predosly = await predoslyDen(skratka, true).catch(() => null);
  }
  return { skratka: meta.symbol, mena: meta.currency || "", rozsah, body, predosly };
}

// Vyhľadanie podľa názvu – iba akcie, ETF a indexy (nie futures a opcie)
const TYPY = { EQUITY: "akcia", ETF: "ETF", INDEX: "index", MUTUALFUND: "fond" };
async function hladaj(text) {
  const adresa = "https://query1.finance.yahoo.com/v1/finance/search?q=" + encodeURIComponent(text) +
    "&quotesCount=10&newsCount=0&listsCount=0";
  const odpoved = await fetch(adresa, {
    headers: { "User-Agent": "Mozilla/5.0" },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!odpoved.ok) throw new Error("Yahoo odpovedal " + odpoved.status);
  const data = await odpoved.json();
  return (data.quotes || [])
    .filter(q => q.symbol && TYPY[q.quoteType])
    .slice(0, 6)
    .map(q => ({
      skratka: q.symbol,
      nazov: q.longname || q.shortname || q.symbol,
      burza: q.exchDisp || q.exchange || "",
      typ: TYPY[q.quoteType],
    }));
}

// Prehľad trhu – hotové zoznamy Yahoo (najaktívnejšie, najviac rastú, najviac klesajú)
const PREHLADY = { aktivne: "most_actives", rast: "day_gainers", pokles: "day_losers" };
async function prehladTrhu(druh) {
  const adresa = "https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds=" +
    PREHLADY[druh] + "&count=100";
  const odpoved = await fetch(adresa, {
    headers: { "User-Agent": "Mozilla/5.0" },
    cf: { cacheTtl: 120, cacheEverything: true },
  });
  if (!odpoved.ok) throw new Error("Yahoo odpovedal " + odpoved.status);
  const vysledok = (await odpoved.json())?.finance?.result?.[0];
  if (!vysledok) throw new Error("prázdna odpoveď");
  const akcie = (vysledok.quotes || []).filter(q => q.symbol && q.regularMarketPrice != null).map(q => {
    // premarket / afterhours, ak práve beží
    let mimo = null;
    if (q.preMarketPrice != null && q.marketState === "PRE") {
      mimo = { typ: "premarket", cena: q.preMarketPrice, zmena: q.preMarketChangePercent ?? 0 };
    } else if (q.postMarketPrice != null && q.marketState !== "REGULAR") {
      mimo = { typ: "afterhours", cena: q.postMarketPrice, zmena: q.postMarketChangePercent ?? 0 };
    }
    return {
      skratka: q.symbol,
      nazov: q.shortName || q.longName || q.symbol,
      burza: q.fullExchangeName || "",
      mena: q.currency || "",
      cena: q.regularMarketPrice,
      zmena: q.regularMarketChangePercent ?? 0,
      objem: q.regularMarketVolume ?? null,
      mimo,
    };
  });
  return { druh, spolu: vysledok.total ?? akcie.length, akcie };
}

// Synchronizácia zoznamu medzi zariadeniami – úložisko Cloudflare KV prepojené ako ZOZNAMY.
// Zoznam sa ukladá pod odtlačkom (SHA-256) kódu, samotný kód sa nikde neukladá.
const KOD_SYNC = /^[A-Za-z0-9_-]{8,64}$/;
async function klucSync(kod) {
  const odtlacok = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(kod));
  return "zoznam:" + [...new Uint8Array(odtlacok)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function synchronizacia(request, env, kod) {
  if (!env.ZOZNAMY) return { chyba: "úložisko ZOZNAMY nie je prepojené s Workerom" };
  if (!KOD_SYNC.test(kod)) return { chyba: "zlý kód" };
  const kluc = await klucSync(kod);
  if (request.method === "POST") {
    // ukladať smie iba naša stránka (iná webstránka by inak mohla zapisovať cez prehliadač návštevníka)
    if (!POVOLENE_STRANKY.includes(request.headers.get("Origin"))) return { chyba: "nepovolený pôvod" };
    let data;
    try { data = JSON.parse(await request.text()); } catch (e) { return { chyba: "zlé údaje" }; }
    const zoznam = Array.isArray(data?.zoznam) ? data.zoznam : null;
    if (!zoznam || zoznam.length > 100 || !zoznam.every(s => typeof s === "string" && SKRATKA.test(s))) {
      return { chyba: "zlý zoznam" };
    }
    // zoznam akciových indexov (nepovinný; staršie verzie stránky ho neposielajú)
    const indexy = Array.isArray(data?.indexy)
      ? data.indexy.filter(s => typeof s === "string" && SKRATKA.test(s)).slice(0, 50) : undefined;
    const cas = Date.now();   // verzia = čas uloženia podľa servera (hodiny zariadení sa nepoužívajú)
    await env.ZOZNAMY.put(kluc, JSON.stringify(indexy ? { zoznam, indexy, cas } : { zoznam, cas }));
    return { ok: true, cas };
  }
  return (await env.ZOZNAMY.get(kluc, "json")) || { zoznam: null, cas: 0 };
}

// ======== Push oznámenia – chodia aj pri zatvorenej aplikácii ========
// Časovač Workera (Cron Trigger „* * * * *“) každú minútu skontroluje ceny prihlásených zariadení
// a pri prekročení hranice pošle cez službu prehliadača (Google, Apple, Mozilla, Microsoft) prázdne
// „push“ upozornenie. Service worker v mobile si potom text oznámenia vypýta (?push=spravy).
// Súkromný kľúč VAPID je tajomstvo Workera VAPID_PRIVATE (Settings → Variables and secrets).
const VAPID_VEREJNY = "BHVNUjjYmDRexquUVEgiCnUuN878GaTkY6EsDt2UgK-iXNjF2eU0MVaBU7XHChSaBO4QAR6ljzjo_2EtAjZLj0w";
// posielame iba na adresy skutočných push služieb (nie na ľubovoľnú adresu z internetu)
const PUSH_SLUZBY = /^https:\/\/([a-z0-9-]+\.)*(googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)\//;
const MAX_ODBEROV = 50;
const HRANICE = [2, 3, 5, 10];

const b64u = (bajty) => btoa(String.fromCharCode(...new Uint8Array(bajty)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const zB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)),
  (z) => z.charCodeAt(0));
async function idOdberu(endpoint) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(h)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}
const nacitajOdbery = async (env) => (await env.ZOZNAMY.get("push:odbery", "json")) || [];
const ulozOdbery = (env, odbery) => env.ZOZNAMY.put("push:odbery", JSON.stringify(odbery));

async function pushPoziadavka(request, env, akcia, adresa) {
  if (!env.ZOZNAMY) return { chyba: "úložisko ZOZNAMY nie je prepojené" };
  if (akcia === "kluc") return { kluc: VAPID_VEREJNY, zapnute: !!env.VAPID_PRIVATE };
  if (akcia === "spravy") {   // text oznámení pre service worker v mobile
    const id = adresa.searchParams.get("id") || "";
    if (!/^[0-9a-f]{32}$/.test(id)) return { chyba: "zlé id" };
    return { spravy: (await env.ZOZNAMY.get("push:spravy:" + id, "json")) || [] };
  }
  if (request.method !== "POST") return { chyba: "zlá požiadavka" };
  if (!POVOLENE_STRANKY.includes(request.headers.get("Origin"))) return { chyba: "nepovolený pôvod" };
  let data;
  try { data = JSON.parse(await request.text()); } catch (e) { return { chyba: "zlé údaje" }; }
  const endpoint = String(data?.odber?.endpoint || data?.endpoint || "");
  if (!PUSH_SLUZBY.test(endpoint) || endpoint.length > 1000) return { chyba: "nepodporovaná push služba" };
  const id = await idOdberu(endpoint);
  let odbery = await nacitajOdbery(env);
  if (akcia === "zrus") {
    await ulozOdbery(env, odbery.filter(o => o.id !== id));
    return { ok: true };
  }
  if (akcia === "registruj") {
    const zoznam = Array.isArray(data.zoznam) ? data.zoznam.filter(s => typeof s === "string" && SKRATKA.test(s)).slice(0, 30) : [];
    const prah = Number(data.prah);
    if (!HRANICE.includes(prah)) return { chyba: "zlá hranica" };
    const stary = odbery.find(o => o.id === id);
    // Pri inej hranici: otočky ostávajú, úroveň sa pri najbližšej kontrole ticho nastaví na aktuálnu
    // (uroven: null) – inak by zmena napr. z 3 na 2 % hneď ohlásila všetko, čo je už nad 2 %.
    const stav = !stary ? {} : stary.prah === prah ? stary.stav
      : Object.fromEntries(Object.entries(stary.stav).map(([s, st]) => [s, { ...st, uroven: null, smer: 0 }]));
    const odber = { id, endpoint, zoznam, prah, stav };
    odbery = odbery.filter(o => o.id !== id);
    if (odbery.length >= MAX_ODBEROV) return { chyba: "príliš veľa prihlásených zariadení" };
    odbery.push(odber);
    await ulozOdbery(env, odbery);
    return { ok: true, id };
  }
  return { chyba: "zlá požiadavka" };
}

// Aktuálna zmena akcie od posledného záveru (vrátane premarketu / afterhours) – ako v aplikácii
async function zmenaAkcie(skratka) {
  const { meta, body } = await yahoo(skratka, "1d", "5m", true, 30);
  if (!body.length) return null;
  const zaciatok = meta.currentTradingPeriod.regular.start, koniec = meta.currentTradingPeriod.regular.end;
  const cena = meta.regularMarketPrice;
  let vcera = meta.chartPreviousClose ?? meta.previousClose ?? cena;
  const posledna = body[body.length - 1][1], cas = body[body.length - 1][0];
  let teraz = cena;
  if (cas < zaciatok) { vcera = cena; teraz = posledna; }   // premarket: od posledného záveru
  else if (cas >= koniec) teraz = posledna;                  // afterhours
  return {
    nazov: meta.shortName || meta.longName || skratka,
    mena: meta.currency || "",
    den: zaciatok, teraz, vcera,
    celkom: (teraz - vcera) / vcera * 100,
    // dnes (vrátane premarketu) bola nad / pod posledným záverom – rovnako ako aplikácia
    bolaVPluse: body.some(b => b[1] > vcera),
    bolaVMinuse: body.some(b => b[1] < vcera),
  };
}

const percent = (x) => (x >= 0 ? "+" : "−") + Math.abs(x).toFixed(2).replace(".", ",") + " %";
const znak = (x) => (x > 0 ? "+" : x < 0 ? "−" : "");

// Rovnaké pravidlá ako v aplikácii: oznámenie pri každom ďalšom násobku hranice (hore aj dole),
// otočka, keď sa cena vráti o celú hranicu späť, a raz za deň otočka z plusu do mínusu
// aj z mínusu do plusu (počíta sa aj premarket)
function upozorneniaOdberu(odber, data) {
  const spravy = [];
  for (const s of odber.zoznam) {
    const d = data[s];
    if (!d) continue;
    const prah = odber.prah;
    let st = odber.stav[s];
    if (!st || st.den !== d.den) st = { den: d.den, uroven: 0, smer: 0, otocka: false, otockaPlus: false };
    if (st.uroven === null) {   // po zmene hranice: iba si zapamätáme aktuálnu úroveň, bez oznámenia
      st.uroven = Math.trunc(d.celkom / prah);
      odber.stav[s] = st;
      continue;
    }
    const cenaText = `${d.nazov}: ${d.teraz.toFixed(2).replace(".", ",")} ${d.mena}`;
    let nova = null;
    if (d.celkom >= (st.uroven + 1) * prah) nova = Math.floor(d.celkom / prah);
    else if (d.celkom <= (st.uroven - 1) * prah) nova = Math.ceil(d.celkom / prah);
    if (nova !== null) {
      const smer = nova > st.uroven ? 1 : -1;
      const otocka = st.smer !== 0 && smer !== st.smer;
      const hranica = nova * prah;
      spravy.push(otocka
        ? { nadpis: `${s} ${smer > 0 ? "↗ otočka nahor" : "↘ otočka nadol"} ${percent(d.celkom)}`,
            text: `${cenaText} – vrátila sa na ${znak(hranica)}${Math.abs(hranica)} %`, tag: `${s}|${hranica}|o`, smer }
        : { nadpis: `${s} ${smer > 0 ? "▲" : "▼"} ${percent(d.celkom)}`,
            text: `${cenaText} (prekročené ${znak(hranica)}${Math.abs(hranica)} %)`, tag: `${s}|${hranica}`, smer });
      if (smer < 0 && d.celkom < 0 && st.uroven > 0) st.otocka = true;       // otočka do mínusu už je v oznámení
      if (smer > 0 && d.celkom > 0 && st.uroven < 0) st.otockaPlus = true;   // otočka do plusu tiež
      st.uroven = nova; st.smer = smer;
    }
    if (d.celkom < 0 && d.bolaVPluse && !st.otocka) {
      st.otocka = true;
      spravy.push({ nadpis: `${s} ↘ otočka do mínusu ${percent(d.celkom)}`,
                    text: `${cenaText} – dnes bola v pluse, teraz klesá pod včerajšiu cenu`, tag: `${s}|otocka`, smer: -1 });
    }
    if (d.celkom > 0 && d.bolaVMinuse && !st.otockaPlus) {
      st.otockaPlus = true;
      spravy.push({ nadpis: `${s} ↗ otočka do plusu ${percent(d.celkom)}`,
                    text: `${cenaText} – dnes bola v mínuse, teraz stúpa nad včerajšiu cenu`, tag: `${s}|otockaPlus`, smer: 1 });
    }
    odber.stav[s] = st;
  }
  return spravy;
}

// Podpísaný preukaz (JWT) pre push službu – podpis súkromným kľúčom VAPID
async function vapidPreukaz(aud, env) {
  const kod = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const hlava = kod({ typ: "JWT", alg: "ES256" });
  const telo = kod({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://silveripr.github.io/Ticker_html/" });
  const v = zB64u(VAPID_VEREJNY);
  const kluc = await crypto.subtle.importKey("jwk",
    { kty: "EC", crv: "P-256", d: env.VAPID_PRIVATE.trim(), x: b64u(v.slice(1, 33)), y: b64u(v.slice(33, 65)) },
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const podpis = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kluc, new TextEncoder().encode(hlava + "." + telo));
  return hlava + "." + telo + "." + b64u(podpis);
}

// Volá časovač každú minútu
async function kontrolaUpozorneni(env) {
  if (!env.ZOZNAMY || !env.VAPID_PRIVATE) return;
  // iba keď sa v USA obchoduje (pondelok – piatok 4:00 – 20:00 newyorského času)
  const ny = new Date(new Date().toLocaleString("en-US", { timeZone: "America/New_York" }));
  if (ny.getDay() === 0 || ny.getDay() === 6 || ny.getHours() < 4 || ny.getHours() >= 20) return;
  const odbery = await nacitajOdbery(env);
  if (!odbery.length) return;
  const skratky = [...new Set(odbery.flatMap(o => o.zoznam))].slice(0, 60);
  const data = {};
  await Promise.all(skratky.map(async s => { data[s] = await zmenaAkcie(s).catch(() => null); }));

  let zmenene = false;
  const preukazy = {};   // jeden podpis pre každú push službu
  const zle = new Set();
  for (const o of odbery) {
    const pred = JSON.stringify(o.stav);
    const spravy = upozorneniaOdberu(o, data);
    if (JSON.stringify(o.stav) !== pred) zmenene = true;
    if (!spravy.length) continue;
    const cas = Date.now();
    await env.ZOZNAMY.put("push:spravy:" + o.id, JSON.stringify(spravy.map(s => ({ ...s, cas }))), { expirationTtl: 3600 });
    const aud = new URL(o.endpoint).origin;
    preukazy[aud] ??= await vapidPreukaz(aud, env);
    const odpoved = await fetch(o.endpoint, {
      method: "POST",
      headers: { TTL: "600", Urgency: "high", Authorization: `vapid t=${preukazy[aud]}, k=${VAPID_VEREJNY}` },
    }).catch(() => null);
    if (odpoved && (odpoved.status === 404 || odpoved.status === 410)) zle.add(o.id);   // zariadenie sa odhlásilo
  }
  if (zmenene || zle.size) await ulozOdbery(env, odbery.filter(o => !zle.has(o.id)));
}

async function odpovedz(adresa, request, env) {
  const push = adresa.searchParams.get("push");
  if (push) return pushPoziadavka(request, env, push, adresa).catch(e => ({ chyba: String(e.message || e) }));
  const kod = adresa.searchParams.get("sync");
  if (kod !== null) return synchronizacia(request, env, kod).catch(e => ({ chyba: String(e.message || e) }));
  const druh = adresa.searchParams.get("trh");
  if (druh) {
    if (!PREHLADY[druh]) return { chyba: "zlá požiadavka" };
    return prehladTrhu(druh).catch(e => ({ chyba: String(e.message || e) }));
  }
  const text = (adresa.searchParams.get("hladaj") || "").trim().slice(0, 50);
  if (text) return hladaj(text).catch(e => ({ chyba: String(e.message || e) }));
  const graf = (adresa.searchParams.get("graf") || "").toUpperCase();
  if (graf) {
    const rozsah = adresa.searchParams.get("r") || "1mo";
    if (!SKRATKA.test(graf) || !ROZSAHY[rozsah]) return { chyba: "zlá požiadavka" };
    return dlhyGraf(graf, rozsah).catch(e => ({ skratka: graf, chyba: String(e.message || e) }));
  }
  const skratky = [...new Set(
    (adresa.searchParams.get("s") || "").toUpperCase().split(",").filter(s => SKRATKA.test(s))
  )].slice(0, MAX_SKRATIEK);
  return Promise.all(skratky.map(s =>
    dnes(s).catch(e => ({ skratka: s, chyba: String(e.message || e) }))
  ));
}

export default {
  async fetch(request, env) {
    const hlavicky = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    };
    const povod = request.headers.get("Origin");
    if (POVOLENE_STRANKY.includes(povod)) {
      hlavicky["Access-Control-Allow-Origin"] = povod;
      hlavicky["Access-Control-Allow-Methods"] = "GET, POST";
      hlavicky["Vary"] = "Origin";
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: hlavicky });
    const vystup = await odpovedz(new URL(request.url), request, env);
    return new Response(JSON.stringify(vystup), { headers: hlavicky });
  },
  // časovač (Cron Trigger) – každú minútu kontrola upozornení pre push oznámenia
  async scheduled(event, env, ctx) {
    ctx.waitUntil(kontrolaUpozorneni(env));
  },
};
