"""Zvyčajný čas zverejnenia výsledkov firiem podľa amerického úradu SEC.

Firmy musia výsledky nahlásiť formulárom 8-K (položka 2.02) a SEC zapisuje presný čas.
Z posledných hlásení zistíme, či firma výsledky dáva pred otvorením alebo po zatvorení burzy
a okolo koľkej (čas New Yorku). Spúšťa ho .github/workflows/casy.yml, výstup je casy.json:
    {"KO": ["pred", "07:00"], "XYZ": ["po", ""]}     "" = časť dňa je istá, čas nie

SEC žiada, aby sa program predstavil kontaktom (tajný údaj repozitára SEC_KONTAKT) a posielal
najviac 10 požiadaviek za sekundu; my ich posielame asi 5.
"""
import datetime, gzip, json, os, statistics, time, urllib.request
from zoneinfo import ZoneInfo

NEW_YORK = ZoneInfo("America/New_York")
ZOZNAM = "https://raw.githubusercontent.com/SilverIPR/Ticker_html/data/vysledky.json"
NAJVACSICH = 1500   # okrem firiem zo zoznamu dátumov aj najväčšie firmy (v zozname niektoré chýbajú)


def stiahni(adresa):
    hlavicky = {"Accept-Encoding": "gzip"}
    if adresa.split("/")[2].endswith(".sec.gov"):   # kontakt posielame iba úradu SEC
        hlavicky["User-Agent"] = ("Stock calendar " + os.environ.get("SEC_KONTAKT", "")).strip()
    for pokus in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(adresa, headers=hlavicky), timeout=30) as o:
                data = o.read()
                return json.loads(gzip.decompress(data) if o.headers.get("Content-Encoding") == "gzip" else data)
        except Exception:
            if pokus == 2:
                raise
            time.sleep(5 * (pokus + 1))


def cast_dna(minuta):
    return "pred" if minuta < 9 * 60 + 30 else "po" if minuta >= 16 * 60 else "cez"


def zvycajny_cas(podania, dnes):
    """["pred" | "po", "HH:MM" | ""] alebo None, keď sa to nedá povedať."""
    minuty = []
    for druh, polozky, prijate in zip(podania["form"], podania["items"], podania["acceptanceDateTime"]):
        if druh != "8-K" or "2.02" not in polozky.split(","):
            continue
        t = datetime.datetime.fromisoformat(prijate.replace("Z", "+00:00")).astimezone(NEW_YORK)
        if (dnes - t.date()).days > 460 or len(minuty) == 5:   # posledných 5 hlásení, asi rok a štvrť
            break
        minuty.append(t.hour * 60 + t.minute)
    if len(minuty) < 2:
        return None
    casti = [cast_dna(m) for m in minuty]
    cast = max(set(casti), key=casti.count)
    rovnake = [m for m, c in zip(minuty, casti) if c == cast]
    if cast == "cez" or len(rovnake) < 0.75 * len(minuty):
        return None
    stred = statistics.median(rovnake)
    # čas uvedieme, iba keď je pravidelný; hlásenie po 18:00 býva poslané až dodatočne
    blizko = sum(abs(m - stred) <= 15 for m in rovnake)
    if blizko < 0.75 * len(rovnake) or stred >= 18 * 60:
        return [cast, ""]
    zaokruhlene = int(5 * round(stred / 5))
    return [cast, f"{zaokruhlene // 60:02d}:{zaokruhlene % 60:02d}"]


def casy_firiem(skratky, dnes):
    """skratky: {číslo firmy v SEC: [skratka, …]}"""
    vystup, chyby = {}, 0
    for cik, mena in skratky.items():
        zaciatok = time.monotonic()
        try:
            cas = zvycajny_cas(stiahni(f"https://data.sec.gov/submissions/CIK{cik:010d}.json")["filings"]["recent"], dnes)
        except Exception as e:
            chyby += 1
            print("chyba:", mena[0], type(e).__name__, flush=True)
            if chyby > 50:
                raise SystemExit("Priveľa chýb, nič neukladám.")
            continue
        if cas:
            vystup.update(dict.fromkeys(mena, cas))
        time.sleep(max(0, 0.2 - (time.monotonic() - zaciatok)))
    print("firiem s časom:", len(vystup), "| z toho aj hodina:", sum(bool(v[1]) for v in vystup.values()), "| chýb:", chyby)
    return vystup


def main():
    dnes = datetime.datetime.now(NEW_YORK).date()
    # poradie v zozname SEC je podľa veľkosti firmy; jedna firma môže mať viac skratiek (GOOG, GOOGL)
    sec = [(f["ticker"], f["cik_str"]) for f in stiahni("https://www.sec.gov/files/company_tickers.json").values()]
    chcene = set(stiahni(ZOZNAM)["firmy"]) | {s for s, _ in sec[:NAJVACSICH]}
    skratky = {}
    for skratka, cik in sec:
        if skratka in chcene:
            skratky.setdefault(cik, []).append(skratka)
    print("firiem na kontrolu:", len(skratky), flush=True)
    vystup = casy_firiem(skratky, dnes)
    if len(vystup) < 1000:
        raise SystemExit("Podozrivo málo firiem, nič neukladám.")
    os.makedirs("vystup", exist_ok=True)
    with open("vystup/casy.json", "w", encoding="utf-8") as f:
        json.dump({"stiahnute": dnes.isoformat(), "firmy": dict(sorted(vystup.items()))}, f, separators=(",", ":"))


if __name__ == "__main__":
    main()
