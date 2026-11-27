// Ticker – prostredník medzi stránkou a Yahoo Finance (Cloudflare Worker).
// Robí to isté ako yahoo.php: stránka sa spýta  ?s=KO,MCD,TSLA
// a dostane ceny vrátane premarketu a afterhours v JSON.
//
// Celý tento súbor skopíruj do editora na Cloudflare a klikni Deploy.

const PAMAT_SEKUND = 60;     // tú istú akciu sa Yahoo pýtame najviac raz za minútu
const MAX_SKRATIEK = 30;
const POVOLENE_STRANKY = [   // odkiaľ sa stránka môže pýtať
  "https://silveripr.github.io",
  "http://localhost:8000",
];

async function stiahniZYahoo(skratka) {
  const adresa = "https://query1.finance.yahoo.com/v8/finance/chart/" +
    encodeURIComponent(skratka) + "?range=1d&interval=5m&includePrePost=true";
  const odpoved = await fetch(adresa, {
    headers: { "User-Agent": "Mozilla/5.0" },
    cf: { cacheTtl: PAMAT_SEKUND, cacheEverything: true },   // pamäť na 1 minútu
  });
  if (!odpoved.ok) return { skratka, chyba: "Yahoo odpovedal " + odpoved.status };

  const vysledok = (await odpoved.json())?.chart?.result?.[0];
  if (!vysledok) return { skratka, chyba: "neznáma skratka" };

  const meta = vysledok.meta;
  const zaciatok = meta.currentTradingPeriod.regular.start;
  const koniec = meta.currentTradingPeriod.regular.end;

  const casy = vysledok.timestamp || [];
  const ceny = vysledok.indicators?.quote?.[0]?.close || [];
  const body = [];
  casy.forEach((t, i) => {
    if (ceny[i] != null) body.push([t, Math.round(ceny[i] * 10000) / 10000]);
  });

  const cena = meta.regularMarketPrice;
  const vcera = meta.chartPreviousClose ?? meta.previousClose ?? cena;

  // Predĺžené obchodovanie: posledná cena pred otvorením alebo po zatvorení burzy
  let mimo = null;
  if (body.length) {
    const [poslednyCas, poslednaCena] = body[body.length - 1];
    if (poslednyCas < zaciatok) {
      mimo = { typ: "premarket", cena: poslednaCena, zmena: (poslednaCena - vcera) / vcera * 100 };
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
    zmena: (cena - vcera) / vcera * 100,
    mimo,
    otvorenie: zaciatok,
    zatvorenie: koniec,
    graf: body,
    cas: Math.floor(Date.now() / 1000),
  };
}

export default {
  async fetch(request) {
    const adresa = new URL(request.url);
    const skratky = [...new Set(
      (adresa.searchParams.get("s") || "").toUpperCase().split(",")
        .filter(s => /^[A-Z0-9.\-^=]{1,15}$/.test(s))
    )].slice(0, MAX_SKRATIEK);

    const vystup = await Promise.all(skratky.map(s =>
      stiahniZYahoo(s).catch(e => ({ skratka: s, chyba: String(e) }))
    ));

    const hlavicky = {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    };
    const povod = request.headers.get("Origin");
    if (POVOLENE_STRANKY.includes(povod)) {
      hlavicky["Access-Control-Allow-Origin"] = povod;
      hlavicky["Vary"] = "Origin";
    }
    return new Response(JSON.stringify(vystup), { headers: hlavicky });
  },
};
