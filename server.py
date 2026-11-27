"""Skúšobný server pre yahoo.html – iba na tvojom počítači.

Prehliadač nesmie zo stránky čítať Yahoo priamo, preto tento server robí
prostredníka: stránka sa spýta na  yahoo.php?s=KO,MCD  a server odpovie
údajmi z Yahoo. Neskôr ho nahradí rovnako pomenovaný PHP skript na hostingu.

Spustenie:  python server.py   potom otvor  http://localhost:8000/yahoo.html
Ukončenie:  Ctrl+C v termináli
"""

import json
import re
import time
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

PORT = 8000
PAMAT_SEKUND = 60          # tú istú akciu sa Yahoo pýtame najviac raz za minútu
pamat = {}                 # skratka -> (čas, údaje)


def stiahni_z_yahoo(skratka):
    adresa = ("https://query1.finance.yahoo.com/v8/finance/chart/"
              f"{skratka}?range=1d&interval=5m&includePrePost=true")
    poziadavka = urllib.request.Request(adresa, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(poziadavka, timeout=10) as odpoved:
        vysledok = json.load(odpoved)["chart"]["result"][0]

    meta = vysledok["meta"]
    obdobia = meta["currentTradingPeriod"]
    zaciatok = obdobia["regular"]["start"]
    koniec = obdobia["regular"]["end"]

    casy = vysledok.get("timestamp") or []
    ceny = vysledok["indicators"]["quote"][0]["close"] if casy else []
    body = [(t, c) for t, c in zip(casy, ceny) if c is not None]

    cena = meta["regularMarketPrice"]
    vcera = meta.get("chartPreviousClose") or meta.get("previousClose") or cena

    # Predĺžené obchodovanie: posledná cena pred otvorením alebo po zatvorení burzy
    mimo = None
    if body:
        posledny_cas, posledna_cena = body[-1]
        if posledny_cas < zaciatok:
            mimo = {"typ": "premarket", "cena": posledna_cena,
                    "zmena": (posledna_cena - vcera) / vcera * 100}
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
        "zmena": (cena - vcera) / vcera * 100,
        "mimo": mimo,
        "otvorenie": zaciatok,
        "zatvorenie": koniec,
        "graf": [[t, round(c, 4)] for t, c in body],
        "cas": int(time.time()),
    }


def udaje(skratka):
    teraz = time.time()
    if skratka in pamat and teraz - pamat[skratka][0] < PAMAT_SEKUND:
        return pamat[skratka][1]
    try:
        hodnota = stiahni_z_yahoo(skratka)
    except Exception as chyba:
        hodnota = {"skratka": skratka, "chyba": str(chyba)}
    pamat[skratka] = (teraz, hodnota)
    return hodnota


class Obsluha(SimpleHTTPRequestHandler):
    def do_GET(self):
        adresa = urlparse(self.path)
        if adresa.path.endswith("/yahoo.php"):
            text = parse_qs(adresa.query).get("s", [""])[0].upper()
            skratky = [s for s in text.split(",") if re.fullmatch(r"[A-Z0-9.\-^=]{1,15}", s)][:30]
            telo = json.dumps([udaje(s) for s in skratky]).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(telo)))
            self.end_headers()
            self.wfile.write(telo)
        else:
            super().do_GET()

    def log_message(self, *args):
        pass  # nevypisovať každú požiadavku


if __name__ == "__main__":
    priecinok = Path(__file__).parent
    server = ThreadingHTTPServer(("127.0.0.1", PORT),
                                 lambda *a, **k: Obsluha(*a, directory=str(priecinok), **k))
    print(f"Server beží: http://localhost:{PORT}/yahoo.html   (ukončíš Ctrl+C)")
    server.serve_forever()
