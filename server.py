"""Skúšobný server pre Ticker – iba na tvojom počítači.

Robí to isté ako Cloudflare Worker (hosting/cloudflare-worker.js):
    yahoo.php?s=KO,MCD        ceny dnes vrátane premarketu a afterhours
    yahoo.php?graf=KO&r=1mo   graf so sviečkami (r = 1d, 5d, 1mo, 6mo, 1y, 5y, 10y, max)
    yahoo.php?hladaj=coca     vyhľadanie firmy podľa názvu
    yahoo.php?cisla=KO        čísla o akcii (52 týždňov, objem, dividendy)
    yahoo.php?spravy=KO       najnovšie správy o akcii
    yahoo.php?trh=aktivne     prehľad trhu (aktivne, rast, pokles)

Spustenie:  python server.py   potom otvor  http://localhost:8000/
Ukončenie:  Ctrl+C v termináli
"""

import hashlib
import json
import re
import time
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

PORT = 8000
MAX_SKRATIEK = 30
SKRATKA = re.compile(r"[A-Z0-9.\-^=]{1,15}")
# rozsah grafu -> (interval, koľko sekúnd si odpoveď pamätať)
ROZSAHY = {"1d": ("1m", 60), "5d": ("15m", 300), "1mo": ("1d", 1800), "6mo": ("1d", 3600),
           "1y": ("1d", 3600), "5y": ("1wk", 3600), "10y": ("1wk", 3600),
           "max": ("1mo", 3600)}  # max = celá história (range=max by dal iba štvrťroky)
pamat = {}  # kľúč -> (čas, údaje)


def yahoo(skratka, rozsah, interval, pre_post, ohlc=False):
    """ohlc=True: bod je [čas, záver, otvorenie, najvyššia, najnižšia], inak [čas, záver]."""
    obdobie = (f"period1=0&period2={int(time.time())}" if rozsah == "max"
               else f"range={rozsah}")
    adresa = ("https://query1.finance.yahoo.com/v8/finance/chart/"
              f"{skratka}?{obdobie}&interval={interval}"
              f"&includePrePost={'true' if pre_post else 'false'}")
    poziadavka = urllib.request.Request(adresa, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(poziadavka, timeout=10) as odpoved:
        vysledok = json.load(odpoved)["chart"]["result"][0]
    casy = vysledok.get("timestamp") or []
    q = vysledok["indicators"]["quote"][0] if casy else {}
    ceny = q.get("close") or []
    body = []
    for i, (t, c) in enumerate(zip(casy, ceny)):
        if c is None:
            continue
        if not ohlc:
            body.append([t, round(c, 4)])
            continue
        def hodnota(kluc):
            zoznam = q.get(kluc) or []
            v = zoznam[i] if i < len(zoznam) else None
            return round(c if v is None else v, 4)
        body.append([t, round(c, 4), hodnota("open"), hodnota("high"), hodnota("low")])
    return vysledok["meta"], body


def predosly_den(skratka, ohlc):
    """Posledný obchodný deň (bežné obchodovanie + afterhours) – iba počas premarketu."""
    try:
        meta, body = yahoo(skratka, "2d", "1m", True, ohlc=ohlc)
        regular = meta["tradingPeriods"]["regular"][0][0]
        dnes_pre = meta["tradingPeriods"]["pre"][1][0]
    except (KeyError, IndexError, TypeError, OSError, ValueError):
        return None
    return {"otvorenie": regular["start"], "zatvorenie": regular["end"],
            "body": [b for b in body if regular["start"] <= b[0] < dnes_pre["start"]]}


def dnes(skratka):
    meta, body = yahoo(skratka, "1d", "1m", True)
    zaciatok = meta["currentTradingPeriod"]["regular"]["start"]
    koniec = meta["currentTradingPeriod"]["regular"]["end"]
    cena = meta["regularMarketPrice"]   # posledná cena bežného obchodovania
    pred_zaverom = meta.get("chartPreviousClose") or meta.get("previousClose") or cena
    vcera = pred_zaverom   # základ pre dnešný deň

    # Predĺžené obchodovanie: posledná cena pred otvorením alebo po zatvorení burzy
    mimo = predosly = None
    if body:
        posledny_cas, posledna_cena = body[-1]
        if posledny_cas < zaciatok:
            # Premarket: Yahoo do otvorenia posiela záver spred posledného obchodného dňa,
            # správny základ je posledný záver = cena
            vcera = cena
            mimo = {"typ": "premarket", "cena": posledna_cena,
                    "zmena": (posledna_cena - cena) / cena * 100}
            predosly = predosly_den(skratka, False)
        elif posledny_cas >= koniec:
            mimo = {"typ": "afterhours", "cena": posledna_cena,
                    "zmena": (posledna_cena - cena) / cena * 100}

    return {
        "skratka": meta["symbol"],
        "nazov": meta.get("shortName") or meta.get("longName") or meta["symbol"],
        "burza": meta.get("fullExchangeName", ""),
        "mena": meta.get("currency", ""),
        "cena": cena,
        "vcera": vcera,
        "zmena": (cena - pred_zaverom) / pred_zaverom * 100,   # zmena posledného obchodného dňa
        "mimo": mimo,
        "otvorenie": zaciatok,
        "zatvorenie": koniec,
        "premarket": meta["currentTradingPeriod"].get("pre", {}).get("start"),
        "graf": body,
        "predosly": predosly,
        "cas": int(time.time()),
    }


def dlhy_graf(skratka, rozsah):
    interval, _ = ROZSAHY[rozsah]
    meta, body = yahoo(skratka, rozsah, interval, rozsah == "1d", ohlc=True)
    predosly = None
    if rozsah == "1d" and body and body[-1][0] < meta["currentTradingPeriod"]["regular"]["start"]:
        predosly = predosly_den(skratka, True)
    return {"skratka": meta["symbol"], "mena": meta.get("currency", ""),
            "rozsah": rozsah, "body": body, "predosly": predosly}


def s_pamatou(kluc, sekund, funkcia, skratka):
    teraz = time.time()
    if kluc in pamat and teraz - pamat[kluc][0] < sekund:
        return pamat[kluc][1]
    try:
        hodnota = funkcia()
    except Exception as chyba:
        return {"skratka": skratka, "chyba": str(chyba)}   # chyby si nepamätáme
    pamat[kluc] = (teraz, hodnota)
    return hodnota


TYPY = {"EQUITY": "akcia", "ETF": "ETF", "INDEX": "index", "MUTUALFUND": "fond"}


def hladaj(text):
    adresa = ("https://query1.finance.yahoo.com/v1/finance/search?q="
              + urllib.parse.quote(text) + "&quotesCount=10&newsCount=0&listsCount=0")
    poziadavka = urllib.request.Request(adresa, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(poziadavka, timeout=10) as odpoved:
        data = json.load(odpoved)
    return [{"skratka": q["symbol"],
             "nazov": q.get("longname") or q.get("shortname") or q["symbol"],
             "burza": q.get("exchDisp") or q.get("exchange", ""),
             "typ": TYPY[q["quoteType"]]}
            for q in data.get("quotes", [])
            if q.get("symbol") and q.get("quoteType") in TYPY][:6]


def cisla_akcie(skratka):
    """52 týždňov, objem a dividendy (rovnako ako v Cloudflare Workeri)."""
    adresa = ("https://query1.finance.yahoo.com/v8/finance/chart/"
              + urllib.parse.quote(skratka) + "?range=1y&interval=1d&events=div")
    poziadavka = urllib.request.Request(adresa, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(poziadavka, timeout=10) as odpoved:
        vysledok = json.load(odpoved)["chart"]["result"][0]
    meta = vysledok["meta"]
    objemy = [v for v in (vysledok["indicators"]["quote"][0].get("volume") or [])[:-1] if v][-63:]
    dividendy = sorted((vysledok.get("events") or {}).get("dividends", {}).values(), key=lambda d: d["date"])
    za_rok = [d for d in dividendy if d["amount"] > 0 and d["date"] >= time.time() - 360 * 86400]
    return {"mena": meta.get("currency", ""),
            "min": meta.get("fiftyTwoWeekLow"), "max": meta.get("fiftyTwoWeekHigh"),
            "objem": meta.get("regularMarketVolume") or None,
            "objemPriemer": round(sum(objemy) / len(objemy)) if objemy else None,
            "dividendy": {"rok": round(sum(d["amount"] for d in za_rok), 4), "pocet": len(za_rok),
                          "posledna": round(za_rok[-1]["amount"], 4), "cas": za_rok[-1]["date"]} if za_rok else None}


def spravy_akcie(skratka):
    """Najviac 4 titulky, najnovší prvý (rovnaký výber ako v Cloudflare Workeri)."""
    adresa = ("https://query1.finance.yahoo.com/v1/finance/search?q="
              + urllib.parse.quote(skratka) + "&quotesCount=0&newsCount=20&listsCount=0")
    poziadavka = urllib.request.Request(adresa, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(poziadavka, timeout=10) as odpoved:
        data = json.load(odpoved)
    videne, uzke, siroke = set(), [], []
    for n in data.get("news", []):
        titulok, firmy = n.get("title") or "", n.get("relatedTickers") or []
        if (not titulok or not (n.get("link") or "").startswith("https://")
                or skratka not in firmy or titulok.lower() in videne):
            continue
        videne.add(titulok.lower())
        (uzke if len(firmy) <= 6 else siroke).append(
            {"titulok": titulok, "zdroj": n.get("publisher") or "", "odkaz": n["link"],
             "cas": n.get("providerPublishTime") or 0})
    return {"spravy": sorted((uzke + siroke)[:4], key=lambda s: -s["cas"])}


PREHLADY = {"aktivne": "most_actives", "rast": "day_gainers", "pokles": "day_losers"}


def prehlad_trhu(druh):
    adresa = ("https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds="
              + PREHLADY[druh] + "&count=100")
    poziadavka = urllib.request.Request(adresa, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(poziadavka, timeout=10) as odpoved:
        vysledok = json.load(odpoved)["finance"]["result"][0]
    akcie = []
    for q in vysledok.get("quotes", []):
        if not q.get("symbol") or q.get("regularMarketPrice") is None:
            continue
        mimo = None
        if q.get("preMarketPrice") is not None and q.get("marketState") == "PRE":
            mimo = {"typ": "premarket", "cena": q["preMarketPrice"],
                    "zmena": q.get("preMarketChangePercent") or 0}
        elif q.get("postMarketPrice") is not None and q.get("marketState") != "REGULAR":
            mimo = {"typ": "afterhours", "cena": q["postMarketPrice"],
                    "zmena": q.get("postMarketChangePercent") or 0}
        akcie.append({"skratka": q["symbol"],
                      "nazov": q.get("shortName") or q.get("longName") or q["symbol"],
                      "burza": q.get("fullExchangeName", ""), "mena": q.get("currency", ""),
                      "cena": q["regularMarketPrice"],
                      "zmena": q.get("regularMarketChangePercent") or 0,
                      "objem": q.get("regularMarketVolume"), "mimo": mimo})
    return {"druh": druh, "spolu": vysledok.get("total", len(akcie)), "akcie": akcie}


KOD_SYNC = re.compile(r"[A-Za-z0-9_-]{8,64}")
SUBOR_SYNC = Path(__file__).parent / "sync-data.json"   # iba na skúšanie, v Cloudflare je to KV


def synchronizacia(kod, telo=None):
    """GET (telo=None) prečíta zoznam uložený pod kódom, POST ho uloží."""
    if not KOD_SYNC.fullmatch(kod):
        return {"chyba": "zlý kód"}
    kluc = "zoznam:" + hashlib.sha256(kod.encode()).hexdigest()
    vsetky = json.loads(SUBOR_SYNC.read_text("utf-8")) if SUBOR_SYNC.exists() else {}
    if telo is None:
        return vsetky.get(kluc) or {"zoznam": None, "cas": 0}
    try:
        data = json.loads(telo)
        zoznam = data.get("zoznam")
    except (ValueError, AttributeError):
        return {"chyba": "zlé údaje"}
    if (not isinstance(zoznam, list) or len(zoznam) > 100
            or not all(isinstance(s, str) and SKRATKA.fullmatch(s) for s in zoznam)):
        return {"chyba": "zlý zoznam"}
    cas = int(time.time() * 1000)
    vsetky[kluc] = {"zoznam": zoznam, "cas": cas}
    if isinstance(data.get("indexy"), list):   # zoznam akciových indexov (nepovinný)
        vsetky[kluc]["indexy"] = [s for s in data["indexy"] if isinstance(s, str) and SKRATKA.fullmatch(s)][:50]
    SUBOR_SYNC.write_text(json.dumps(vsetky), "utf-8")
    return {"ok": True, "cas": cas}


def odpovedz(parametre):
    if "sync" in parametre:
        return synchronizacia(parametre["sync"][0])
    druh = parametre.get("trh", [""])[0]
    if druh:
        if druh not in PREHLADY:
            return {"chyba": "zlá požiadavka"}
        return s_pamatou("trh|" + druh, 120, lambda: prehlad_trhu(druh), "")
    text = parametre.get("hladaj", [""])[0].strip()[:50]
    if text:
        return s_pamatou("hladaj|" + text.lower(), 3600, lambda: hladaj(text), "")
    cisla = parametre.get("cisla", [""])[0].upper()
    if cisla:
        if not SKRATKA.fullmatch(cisla):
            return {"chyba": "zlá požiadavka"}
        return s_pamatou("cisla|" + cisla, 300, lambda: cisla_akcie(cisla), cisla)
    spravy = parametre.get("spravy", [""])[0].upper()
    if spravy:
        if not SKRATKA.fullmatch(spravy):
            return {"chyba": "zlá požiadavka"}
        return s_pamatou("spravy|" + spravy, 600, lambda: spravy_akcie(spravy), spravy)
    graf = parametre.get("graf", [""])[0].upper()
    if graf:
        rozsah = parametre.get("r", ["1mo"])[0]
        if not SKRATKA.fullmatch(graf) or rozsah not in ROZSAHY:
            return {"chyba": "zlá požiadavka"}
        return s_pamatou(f"{graf}|{rozsah}", ROZSAHY[rozsah][1],
                         lambda: dlhy_graf(graf, rozsah), graf)
    skratky = []
    for s in parametre.get("s", [""])[0].upper().split(","):
        if SKRATKA.fullmatch(s) and s not in skratky:
            skratky.append(s)
    return [s_pamatou(s, 10, lambda s=s: dnes(s), s) for s in skratky[:MAX_SKRATIEK]]


class Obsluha(SimpleHTTPRequestHandler):
    def do_GET(self):
        adresa = urlparse(self.path)
        if adresa.path.endswith("/yahoo.php"):
            telo = json.dumps(odpovedz(parse_qs(adresa.query))).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(telo)))
            self.end_headers()
            self.wfile.write(telo)
        else:
            super().do_GET()

    def do_POST(self):
        adresa = urlparse(self.path)
        parametre = parse_qs(adresa.query)
        if not adresa.path.endswith("/yahoo.php") or "sync" not in parametre:
            self.send_error(404)
            return
        # ukladať smie iba táto stránka (nie iná webstránka cez prehliadač)
        if self.headers.get("Origin") not in (None, f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}"):
            self.send_error(403)
            return
        dlzka = min(int(self.headers.get("Content-Length") or 0), 10000)
        telo = self.rfile.read(dlzka).decode("utf-8", "replace")
        vystup = json.dumps(synchronizacia(parametre["sync"][0], telo)).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(vystup)))
        self.end_headers()
        self.wfile.write(vystup)

    def log_message(self, *args):
        pass  # nevypisovať každú požiadavku


if __name__ == "__main__":
    priecinok = Path(__file__).parent
    server = ThreadingHTTPServer(("127.0.0.1", PORT),
                                 lambda *a, **k: Obsluha(*a, directory=str(priecinok), **k))
    print(f"Server beží: http://localhost:{PORT}/   (ukončíš Ctrl+C)")
    server.serve_forever()
