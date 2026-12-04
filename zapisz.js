// ============================================================
//  KOPIA STATYSTYK ZABIC (The Hunting Grimoire, v3 2.99.202)
//
//  Zapisuje statystyki zabic wszystkich swiatow z TibiaData do
//  data/<swiat>/<RRRR-MM-DD>.json, w tym samym formacie co
//  tibiamaps/tibia-kill-stats. Odpalany przez GitHub Actions
//  (.github/workflows/zapisz.yml). Bez zaleznosci: Node 20 ma fetch.
//
//  v2 (03.12.2026, po wpadce z 02.12): GitHub odpalil bota dopiero
//  03.12 o 00:44 UTC (zaplanowane proby z 01-02.12 nie ruszyly, 02.12
//  byla tez awaria Actions). Bot v1 zapisal wtedy WCZORAJSZA publikacje
//  pod data "03.12", a dzisiejsze proby pomijaly swiat, bo plik "03.12"
//  juz byl. Zmiany:
//  1. NAZWA PLIKU = DZIEN PUBLIKACJI, nie dzien uruchomienia. Tibia.com
//     przelicza statystyki w nocy: zapisy z 01:06 UTC byly nieswieze,
//     od 02:44 UTC swieze (audyt roku Thyrii). Przed granica (v3: 03:00
//     w Berlinie) biezace dane to publikacja z dnia poprzedniego.
//  2. SUMA TYGODNIOWA ROZSTRZYGA: last_week_killed publikacji X to suma
//     last_day_killed z X-6..X (rok Thyrii: zgadza sie co do rasy).
//     Gdy brakuje pliku z dnia wczesniej, a dane pasuja do niego, a nie
//     do dzisiaj, zapisujemy je pod tamtym dniem.
//  3. PUSTE I UCIETE LISTY nie sa zapisywane (min. 100 wpisow i 80%
//     wpisow poprzedniego pliku).
//  4. NAPRAWA STARYCH NAZW: plik zapisany przed 02:00 UTC pod data X,
//     gdy brakuje X-1, zostaje przeniesiony na X-1 (razem z historia).
//  5. Limit czasu na kazde zapytanie (20 s), zeby zawieszone TibiaData
//     nie blokowalo bota (workflow ma concurrency, kolejne proby czekaja).
//
//  v3 (04.12.2026, autor: "zeby dane z dwoch dni sie nie pomieszaly"):
//  6. GRANICA DOBY = 03:00 czasu w Berlinie przez caly rok (tibia.com
//     przelicza ok. 03:00-03:15 CET/CEST). Stala 02:00 UTC byla dobra
//     tylko zima: latem to 04:00, a swieze dane sa od ok. 01:15 UTC.
//  7. PRZED GRANICA, gdy brakuje pliku wczorajszej publikacji, zapisujemy
//     go tylko wtedy, gdy suma tygodniowa nie przeczy (najwyzej 2% ras
//     sie nie zgadza albo nie da sie sprawdzic). Inaczej to juz nowa
//     publikacja i poczeka na przebieg po 03:00.
//  Bot jest budzony co godzine z cron-job.org (workflow_dispatch), bo
//  harmonogram GitHuba spoznia sie o godziny albo gubi przebiegi.
// ============================================================
const fs = require('fs');
const path = require('path');
const H = require('./historia.js');   // dopisywanie do historia/<swiat>.json (2.99.30)

const API = 'https://api.tibiadata.com/v4';
const STREFA_TIBII = 'Europe/Berlin';
const GODZINA_PRZELICZENIA = 3;
const MAX_NIEZGODNYCH = 0.02;
const MIN_WPISOW = 100;
const MIN_UDZIAL = 0.8;
const spij = (ms) => new Promise(r => setTimeout(r, ms));
const dzien = (d) => d.toISOString().slice(0, 10);
const minus = (data, n) => new Date(Date.parse(data + 'T00:00:00Z') - n * 86400000).toISOString().slice(0, 10);
const FMT = new Intl.DateTimeFormat('en-CA', { timeZone: STREFA_TIBII,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
// { data, godzina } w strefie tibia.com.
function czasTibii(d) {
    const p = {};
    FMT.formatToParts(d).forEach(x => { p[x.type] = x.value; });
    return { data: p.year + '-' + p.month + '-' + p.day, godzina: parseInt(p.hour, 10) % 24 };
}
// Dzien publikacji, ktora tibia.com pokazuje w chwili `d`.
function publikacjaW(d) {
    const c = czasTibii(d);
    return c.godzina >= GODZINA_PRZELICZENIA ? c.data : minus(c.data, 1);
}

async function json(url) {
    for (let proba = 0; proba < 3; proba++) {
        try {
            const r = await fetch(url, { headers: { 'User-Agent': 'tibia-kill-stats-kopia' }, signal: AbortSignal.timeout(20000) });
            if (r.ok) return await r.json();
        } catch (e) { /* ponawiamy */ }
        await spij(3000 * (proba + 1));
    }
    return null;
}

const szukaj = H.dopasowanie();
const PLIK = /^(\d{4}-\d{2}-\d{2})\.json$/;

function plikSwiata(katalog, data) { return path.join(katalog, data + '.json'); }
function czytaj(katalog, data) {
    try { return JSON.parse(fs.readFileSync(plikSwiata(katalog, data), 'utf8')); } catch (e) { return null; }
}
function wpisy(p) { return (p && p.killstatistics && Array.isArray(p.killstatistics.entries)) ? p.killstatistics.entries : null; }

// Najnowszy plik swiata sprzed podanej daty: [data, tresc] albo null.
function najnowszy(katalog, przed) {
    if (!fs.existsSync(katalog)) return null;
    const l = fs.readdirSync(katalog).map(f => (f.match(PLIK) || [])[1]).filter(d => d && d < przed).sort();
    for (let i = l.length - 1; i >= 0; i--) { const p = czytaj(katalog, l[i]); if (wpisy(p)) return [l[i], p]; }
    return null;
}

// Ile ras nie zgadza sie w sumie tygodniowej publikacji X, gdy jej trescia
// jest `e` (wpisy). null: brakuje ktoregos z dni X-6..X-1.
function niezgodnosc(katalog, X, e) {
    const dni = [];
    for (let i = 1; i <= 6; i++) {
        const p = czytaj(katalog, minus(X, i));
        if (!wpisy(p)) return null;
        const m = {};
        wpisy(p).forEach(w => { m[w.race] = w.last_day_killed || 0; });
        dni.push(m);
    }
    let zle = 0;
    e.forEach(w => {
        let s = w.last_day_killed || 0;
        dni.forEach(m => { s += m[w.race] || 0; });
        if (s !== (w.last_week_killed || 0)) zle++;
    });
    return zle;
}

// Przeniesienie wpisow historii z doby `z` na dobe `na` dla jednego pliku.
function przeniesHistorie(swiat, plik, staraData, nowaData) {
    const h = H.wczytaj(swiat);
    const z = H.dobaZPliku(staraData), na = H.dobaZPliku(nowaData);
    (wpisy(plik) || []).forEach(w => {
        if (!(w.last_day_killed > 0)) return;
        const boss = szukaj(w.race);
        if (!boss || !h.b[boss] || h.b[boss][z] !== w.last_day_killed) return;
        delete h.b[boss][z];
        h.b[boss][na] = w.last_day_killed;
    });
    if (h.pob.indexOf(na) === -1) h.pob.push(na);
    // doba "z" zostaje w pob tylko wtedy, gdy jest jeszcze inny plik z ta doba
    if (!fs.existsSync(path.join('data', swiat, staraData + '.json'))) h.pob = h.pob.filter(d => d !== z);
    H.zapisz(h);
}

// 4. Naprawa plikow zapisanych przed przeliczeniem doby (ostatnie 21 dni).
function naprawNazwy(swiat, katalog) {
    if (!fs.existsSync(katalog)) return 0;
    const dzis = dzien(new Date());
    let ile = 0;
    for (let i = 0; i <= 21; i++) {
        const X = minus(dzis, i), W = minus(X, 1);
        const p = czytaj(katalog, X);
        if (!wpisy(p) || fs.existsSync(plikSwiata(katalog, W))) continue;
        const ts = Date.parse((p.information || {}).timestamp || '');
        const wczesny = !isNaN(ts) && publikacjaW(new Date(ts)) < X;
        const pasujeWczoraj = niezgodnosc(katalog, W, wpisy(p)) === 0;
        if (!wczesny && !pasujeWczoraj) continue;
        fs.renameSync(plikSwiata(katalog, X), plikSwiata(katalog, W));
        try { przeniesHistorie(swiat.toLowerCase(), p, X, W); } catch (e) { console.log('historia ' + swiat + ': ' + e.message); }
        console.log(swiat + ': plik ' + X + ' to publikacja z ' + W + ' (' + (wczesny ? 'godzina zapisu' : 'suma tygodniowa') + '), przeniesiony');
        ile++;
    }
    return ile;
}

async function main() {
    const lista = await json(API + '/worlds');
    const swiaty = (lista && lista.worlds && lista.worlds.regular_worlds || []).map(w => w.name);
    if (!swiaty.length) { console.log('Brak listy swiatow z TibiaData.'); process.exitCode = 1; return; }

    const teraz = new Date();
    // 1. Dzien publikacji, ktora tibia.com teraz pokazuje (6).
    const pub = publikacjaW(teraz);
    const przedGranica = czasTibii(teraz).godzina < GODZINA_PRZELICZENIA;

    let zapisane = 0, juzBylo = 0, nieswieze = 0, niepelne = 0, przesuniete = 0, naprawione = 0, bledy = 0, niepewne = 0;
    for (const swiat of swiaty) {
        const katalog = path.join('data', swiat.toLowerCase());
        naprawione += naprawNazwy(swiat, katalog);
        if (fs.existsSync(plikSwiata(katalog, pub))) { juzBylo++; continue; }

        const d = await json(API + '/killstatistics/' + encodeURIComponent(swiat));
        await spij(300);
        const e = wpisy(d);
        if (!e || !e.length) { bledy++; continue; }

        // NIESWIEZE: te same liczby co w najnowszym zapisanym pliku znacza,
        // ze tibia.com jeszcze nie przeliczyl doby. Druga proba to zalatwi.
        const poprzedni = najnowszy(katalog, pub);
        if (poprzedni && JSON.stringify(wpisy(poprzedni[1])) === JSON.stringify(e)) { nieswieze++; continue; }

        // 3. Pusta albo ucieta lista.
        if (e.length < MIN_WPISOW || (poprzedni && e.length < wpisy(poprzedni[1]).length * MIN_UDZIAL)) { niepelne++; continue; }

        // 7. Przed 03:00 to moze byc juz nowa publikacja: suma tygodniowa
        // musi pasowac do wczorajszej, inaczej czekamy na przebieg po granicy.
        if (przedGranica) {
            const z = niezgodnosc(katalog, pub, e);
            if (z !== null && z > e.length * MAX_NIEZGODNYCH) { niepewne++; continue; }
        }

        // 2. Brakuje pliku z dnia wczesniej: czyje to dane?
        let cel = pub;
        const W = minus(pub, 1);
        if (!fs.existsSync(plikSwiata(katalog, W))) {
            const jakoWczoraj = niezgodnosc(katalog, W, e);
            const jakoDzis = niezgodnosc(katalog, pub, e);   // null, bo brak W
            if (jakoWczoraj === 0 && jakoDzis !== 0) { cel = W; przesuniete++; }
        }
        if (fs.existsSync(plikSwiata(katalog, cel))) { juzBylo++; continue; }

        fs.mkdirSync(katalog, { recursive: true });
        fs.writeFileSync(plikSwiata(katalog, cel), JSON.stringify(d));
        zapisane++;
        try {
            const h = H.wczytaj(swiat.toLowerCase());
            H.dopisz(h, d, cel, szukaj);
            H.zapisz(h);
        } catch (err) { console.log('historia ' + swiat + ': ' + err.message); }
    }
    console.log(teraz.toISOString().slice(0, 16) + ' (publikacja ' + pub + '): zapisane ' + zapisane + ', juz byly ' + juzBylo
        + ', nieswieze ' + nieswieze + ', niepelne ' + niepelne + ', pod dniem wczesniej ' + przesuniete
        + ', naprawione nazwy ' + naprawione + ', niepewne przed 03:00 ' + niepewne + ', bledy ' + bledy + ' (swiatow ' + swiaty.length + ')');
}

main();
