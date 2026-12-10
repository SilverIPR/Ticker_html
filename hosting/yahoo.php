<?php
/*
 * Ticker – prostredník medzi stránkou a Yahoo Finance.
 *
 * Stránka sa spýta:  yahoo.php?s=KO,MCD,TSLA      ceny dnes vrátane premarketu a afterhours
 *                    yahoo.php?graf=KO&r=1mo       graf so sviečkami (r = 1d, 5d, 1mo, 6mo, 1y, 5y, 10y, max)
 *                    yahoo.php?hladaj=coca         vyhľadanie firmy podľa názvu
 *                    yahoo.php?trh=aktivne         prehľad trhu (aktivne, rast, pokles)
 * Prehliadač nesmie čítať Yahoo priamo, preto to robí server.
 *
 * Robí to isté ako server.py – ten slúži iba na skúšanie na počítači.
 */

const PAMAT_SEKUND = 10;          // tú istú akciu sa Yahoo pýtame najviac raz za 10 sekúnd
const MAX_SKRATIEK = 30;
const POVOLENE_STRANKY = [        // odkiaľ sa stránka môže pýtať
    'https://silveripr.github.io',
    'http://localhost:8000',
];

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
$povod = $_SERVER['HTTP_ORIGIN'] ?? '';
if (in_array($povod, POVOLENE_STRANKY, true)) {
    header('Access-Control-Allow-Origin: ' . $povod);
    header('Access-Control-Allow-Methods: GET, POST');
    header('Vary: Origin');
}
if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(204);
    exit;
}

// rozsah grafu -> [interval, koľko sekúnd si odpoveď pamätať]
const ROZSAHY = [
    '1d' => ['1m', 60], '5d' => ['15m', 300], '1mo' => ['1d', 1800], '6mo' => ['1d', 3600],
    '1y' => ['1d', 3600], '5y' => ['1wk', 3600], '10y' => ['1wk', 3600],
    'max' => ['1mo', 3600],   // celá história (range=max by dal iba štvrťroky)
];

// --- Skratky z adresy -------------------------------------------------------
$skratky = [];
foreach (explode(',', strtoupper($_GET['s'] ?? '')) as $s) {
    if (preg_match('/^[A-Z0-9.\-^=]{1,15}$/', $s) && !in_array($s, $skratky, true)) {
        $skratky[] = $s;
    }
}
$skratky = array_slice($skratky, 0, MAX_SKRATIEK);

// --- Pamäť (cache) v priečinku vedľa skriptu --------------------------------
$priecinok_pamate = __DIR__ . '/pamat';
if (!is_dir($priecinok_pamate)) {
    @mkdir($priecinok_pamate, 0755);
}
// Priečinok s pamäťou (aj so synchronizovanými zoznamami) nesmie byť čitateľný z internetu
if (!is_file($priecinok_pamate . '/.htaccess')) {
    @file_put_contents($priecinok_pamate . '/.htaccess', "Require all denied\nDeny from all\n");
}

// $ako_graf = true: body [čas, záver, otvorenie, najvyššia, najnižšia] pre sviečkový graf
function stiahni_z_yahoo(string $skratka, string $rozsah = '1d', bool $ako_graf = false): array
{
    $dnes = !$ako_graf;
    $interval = ROZSAHY[$rozsah][0];
    $adresa = 'https://query1.finance.yahoo.com/v8/finance/chart/' . rawurlencode($skratka)
            . '?' . ($rozsah === 'max' ? 'period1=0&period2=' . time() : "range=$rozsah")
            . "&interval=$interval&includePrePost=" . ($rozsah === '1d' ? 'true' : 'false');
    $ch = curl_init($adresa);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 10,
        CURLOPT_USERAGENT => 'Mozilla/5.0',
        CURLOPT_FOLLOWLOCATION => true,
    ]);
    $text = curl_exec($ch);
    $kod = curl_getinfo($ch, CURLINFO_HTTP_CODE);

    if ($text === false) {
        return ['skratka' => $skratka, 'chyba' => 'spojenie zlyhalo: ' . curl_error($ch)];
    }
    if ($kod !== 200) {
        return ['skratka' => $skratka, 'chyba' => "Yahoo odpovedal $kod"];
    }
    $vysledok = json_decode($text, true)['chart']['result'][0] ?? null;
    if (!$vysledok) {
        return ['skratka' => $skratka, 'chyba' => 'neznáma skratka'];
    }

    $meta = $vysledok['meta'];
    $zaciatok = $meta['currentTradingPeriod']['regular']['start'];
    $koniec = $meta['currentTradingPeriod']['regular']['end'];

    $casy = $vysledok['timestamp'] ?? [];
    $q = $vysledok['indicators']['quote'][0] ?? [];
    $ceny = $q['close'] ?? [];
    $body = [];
    foreach ($casy as $i => $t) {
        if (!isset($ceny[$i])) continue;
        $c = $ceny[$i];
        $body[] = $ako_graf
            ? [$t, round($c, 4), round($q['open'][$i] ?? $c, 4),
               round($q['high'][$i] ?? $c, 4), round($q['low'][$i] ?? $c, 4)]
            : [$t, round($c, 4)];
    }

    if (!$dnes) {
        return ['skratka' => $meta['symbol'], 'mena' => $meta['currency'] ?? '',
                'rozsah' => $rozsah, 'body' => $body];
    }

    $cena = $meta['regularMarketPrice'];   // posledná cena bežného obchodovania
    $pred_zaverom = $meta['chartPreviousClose'] ?? $meta['previousClose'] ?? $cena;
    $vcera = $pred_zaverom;                // základ pre dnešný deň

    // Predĺžené obchodovanie: posledná cena pred otvorením alebo po zatvorení burzy
    $mimo = null;
    if ($body) {
        [$posledny_cas, $posledna_cena] = end($body);
        if ($posledny_cas < $zaciatok) {
            // Premarket: Yahoo do otvorenia posiela záver spred posledného obchodného dňa,
            // správny základ je posledný záver = cena
            $vcera = $cena;
            $mimo = ['typ' => 'premarket', 'cena' => $posledna_cena,
                     'zmena' => ($posledna_cena - $cena) / $cena * 100];
        } elseif ($posledny_cas >= $koniec) {
            $mimo = ['typ' => 'afterhours', 'cena' => $posledna_cena,
                     'zmena' => ($posledna_cena - $cena) / $cena * 100];
        }
    }

    return [
        'skratka' => $meta['symbol'],
        'nazov' => $meta['shortName'] ?? $meta['longName'] ?? $meta['symbol'],
        'burza' => $meta['fullExchangeName'] ?? '',
        'mena' => $meta['currency'] ?? '',
        'cena' => $cena,
        'vcera' => $vcera,
        'zmena' => ($cena - $pred_zaverom) / $pred_zaverom * 100,   // zmena posledného obchodného dňa
        'mimo' => $mimo,
        'otvorenie' => $zaciatok,
        'zatvorenie' => $koniec,
        'graf' => $body,
        'cas' => time(),
    ];
}

// --- Vyhľadanie podľa názvu --------------------------------------------------
$hladaj = trim(substr($_GET['hladaj'] ?? '', 0, 50));
if ($hladaj !== '') {
    $typy = ['EQUITY' => 'akcia', 'ETF' => 'ETF', 'INDEX' => 'index', 'MUTUALFUND' => 'fond'];
    $ch = curl_init('https://query1.finance.yahoo.com/v1/finance/search?q=' . rawurlencode($hladaj)
                    . '&quotesCount=10&newsCount=0&listsCount=0');
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 10,
                            CURLOPT_USERAGENT => 'Mozilla/5.0']);
    $data = json_decode((string) curl_exec($ch), true);
    $vysledky = [];
    foreach ($data['quotes'] ?? [] as $q) {
        if (empty($q['symbol']) || !isset($typy[$q['quoteType'] ?? ''])) continue;
        $vysledky[] = ['skratka' => $q['symbol'],
                       'nazov' => $q['longname'] ?? $q['shortname'] ?? $q['symbol'],
                       'burza' => $q['exchDisp'] ?? $q['exchange'] ?? '',
                       'typ' => $typy[$q['quoteType']]];
        if (count($vysledky) === 6) break;
    }
    echo json_encode($vysledky);
    exit;
}

// --- Synchronizácia zoznamu (GET prečíta, POST uloží) ------------------------
if (isset($_GET['sync'])) {
    $kod = (string) $_GET['sync'];
    if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/', $kod)) {
        echo json_encode(['chyba' => 'zlý kód']);
        exit;
    }
    $subor = $priecinok_pamate . '/sync_' . hash('sha256', $kod) . '.json';
    if ($_SERVER['REQUEST_METHOD'] === 'POST') {
        if (!in_array($povod, POVOLENE_STRANKY, true)) {   // ukladať smie iba naša stránka
            echo json_encode(['chyba' => 'nepovolený pôvod']);
            exit;
        }
        $data = json_decode((string) file_get_contents('php://input', false, null, 0, 10000), true);
        $zoznam = $data['zoznam'] ?? null;
        $dobre = is_array($zoznam) && count($zoznam) <= 100;
        foreach ((array) $zoznam as $s) {
            $dobre = $dobre && is_string($s) && preg_match('/^[A-Z0-9.\-^=]{1,15}$/', $s);
        }
        if (!$dobre) {
            echo json_encode(['chyba' => 'zlý zoznam']);
            exit;
        }
        $cas = (int) round(microtime(true) * 1000);
        $ulozit = ['zoznam' => array_values($zoznam), 'cas' => $cas];
        if (isset($data['indexy']) && is_array($data['indexy'])) {   // zoznam akciových indexov (nepovinný)
            $ulozit['indexy'] = array_slice(array_values(array_filter($data['indexy'],
                fn($s) => is_string($s) && preg_match('/^[A-Z0-9.\-^=]{1,15}$/', $s))), 0, 50);
        }
        file_put_contents($subor, json_encode($ulozit));
        echo json_encode(['ok' => true, 'cas' => $cas]);
        exit;
    }
    echo is_file($subor) ? file_get_contents($subor) : json_encode(['zoznam' => null, 'cas' => 0]);
    exit;
}

// --- Prehľad trhu (najaktívnejšie, najviac rastú, najviac klesajú) ----------
$prehlady = ['aktivne' => 'most_actives', 'rast' => 'day_gainers', 'pokles' => 'day_losers'];
$druh = $_GET['trh'] ?? '';
if ($druh !== '') {
    if (!isset($prehlady[$druh])) {
        echo json_encode(['chyba' => 'zlá požiadavka']);
        exit;
    }
    $subor = $priecinok_pamate . "/trh_$druh.json";
    if (is_file($subor) && time() - filemtime($subor) < 120) {
        echo file_get_contents($subor);
        exit;
    }
    $ch = curl_init('https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds='
                    . $prehlady[$druh] . '&count=100');
    curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 10,
                            CURLOPT_USERAGENT => 'Mozilla/5.0']);
    $vysledok = json_decode((string) curl_exec($ch), true)['finance']['result'][0] ?? null;
    if (!$vysledok) {
        echo json_encode(['chyba' => 'prázdna odpoveď']);
        exit;
    }
    $akcie = [];
    foreach ($vysledok['quotes'] ?? [] as $q) {
        if (empty($q['symbol']) || !isset($q['regularMarketPrice'])) continue;
        $mimo = null;
        if (isset($q['preMarketPrice']) && ($q['marketState'] ?? '') === 'PRE') {
            $mimo = ['typ' => 'premarket', 'cena' => $q['preMarketPrice'],
                     'zmena' => $q['preMarketChangePercent'] ?? 0];
        } elseif (isset($q['postMarketPrice']) && ($q['marketState'] ?? '') !== 'REGULAR') {
            $mimo = ['typ' => 'afterhours', 'cena' => $q['postMarketPrice'],
                     'zmena' => $q['postMarketChangePercent'] ?? 0];
        }
        $akcie[] = ['skratka' => $q['symbol'],
                    'nazov' => $q['shortName'] ?? $q['longName'] ?? $q['symbol'],
                    'burza' => $q['fullExchangeName'] ?? '', 'mena' => $q['currency'] ?? '',
                    'cena' => $q['regularMarketPrice'],
                    'zmena' => $q['regularMarketChangePercent'] ?? 0,
                    'objem' => $q['regularMarketVolume'] ?? null, 'mimo' => $mimo];
    }
    $vystup = json_encode(['druh' => $druh, 'spolu' => $vysledok['total'] ?? count($akcie),
                           'akcie' => $akcie]);
    @file_put_contents($subor, $vystup);
    echo $vystup;
    exit;
}

// --- Dlhší graf -------------------------------------------------------------
$graf = strtoupper($_GET['graf'] ?? '');
if ($graf !== '') {
    $rozsah = $_GET['r'] ?? '1mo';
    if (!preg_match('/^[A-Z0-9.\-^=]{1,15}$/', $graf) || !isset(ROZSAHY[$rozsah])) {
        echo json_encode(['chyba' => 'zlá požiadavka']);
        exit;
    }
    $subor = $priecinok_pamate . '/' . preg_replace('/[^A-Z0-9]/', '_', $graf) . "_$rozsah.json";
    if (is_file($subor) && time() - filemtime($subor) < ROZSAHY[$rozsah][1]) {
        echo file_get_contents($subor);
        exit;
    }
    $udaje = stiahni_z_yahoo($graf, $rozsah, true);
    if (!isset($udaje['chyba'])) {
        @file_put_contents($subor, json_encode($udaje));
    }
    echo json_encode($udaje);
    exit;
}

// --- Ceny dnes --------------------------------------------------------------
$vystup = [];
foreach ($skratky as $skratka) {
    $subor = $priecinok_pamate . '/' . preg_replace('/[^A-Z0-9]/', '_', $skratka) . '.json';
    if (is_file($subor) && time() - filemtime($subor) < PAMAT_SEKUND) {
        $vystup[] = json_decode(file_get_contents($subor), true);
        continue;
    }
    $udaje = stiahni_z_yahoo($skratka);
    if (!isset($udaje['chyba'])) {          // chyby si nepamätáme, nabudúce skúsime znova
        @file_put_contents($subor, json_encode($udaje));
    }
    $vystup[] = $udaje;
}

echo json_encode($vystup);
