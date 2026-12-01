// Ticker – prostredník medzi stránkou a Yahoo Finance (Cloudflare Worker).
//
//   ?s=KO,MCD,TSLA        ceny dnes vrátane premarketu a afterhours
//   ?graf=KO&r=1mo        graf so sviečkami (r = 1d, 5d, 1mo, 6mo, 1y, 5y, 10y, max)
//   ?hladaj=coca cola     vyhľadanie firmy podľa názvu
//   ?trh=aktivne          prehľad trhu (aktivne, rast, pokles) – 100 akcií s cenami
//   ?sync=KOD             zoznam uložený pod kódom (GET prečíta, POST uloží)
//
// Celý tento súbor skopíruj do editora na Cloudflare (Ctrl+A, Ctrl+C) a klikni Nasadiť.
// Synchronizácia potrebuje úložisko KV prepojené s Workerom pod menom ZOZNAMY.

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
    const cas = Date.now();   // verzia = čas uloženia podľa servera (hodiny zariadení sa nepoužívajú)
    await env.ZOZNAMY.put(kluc, JSON.stringify({ zoznam, cas }));
    return { ok: true, cas };
  }
  return (await env.ZOZNAMY.get(kluc, "json")) || { zoznam: null, cas: 0 };
}

async function odpovedz(adresa, request, env) {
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
};
