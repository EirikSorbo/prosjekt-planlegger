#!/usr/bin/env node
// Legger en eller flere forespørsler i Prosjekt-planleggerens innbokskø
// (brukere/<eier>/innboks) som Claude-brukeren. Appen er eneste skriver til
// prosjektdokumentene og utfører forespørslene trygt neste gang den er åpen;
// reglene gir Claude-brukeren KUN create her, aldri endring eller sletting.
//
// Bruk (ett element):
//   node fangst.mjs "Ringe tannlegen"                          todo i fangstprosjektet
//   node fangst.mjs "Skrive utkast" --prosjekt "UiA"           todo i navngitt prosjekt
//   node fangst.mjs "Rapportskriving" --oppgave --prosjekt UiA oppgave i navngitt prosjekt
//   node fangst.mjs "Purre svar" --frist 2026-08-20            med frist (YYYY-MM-DD)
//   node fangst.mjs "Les kap. 3" --prosjekt UiA --kategori Musikkhistorie
//   node fangst.mjs "Les denne" --url "https://..."            lenke i beskrivelsen
//   node fangst.mjs "Ferdige ressurser publisert" --resultat --dato 2027-05-31 --prosjekt UiA
//   node fangst.mjs "Workshop 2" --aktivitet --dato 2026-10-06 --datoTil 2026-10-06 --prosjekt UiA
//   node fangst.mjs "Lærere rekruttert" --milepael --frist 2026-09-30 --prosjekt UiA
//   node fangst.mjs "Book reiser" --under "Lærere rekruttert" --prosjekt UiA   (to-do under milepæl)
//   node fangst.mjs --fullfor "Send epost" --prosjekt UiA      fullfør todo (unik tittelmatch)
//   node fangst.mjs --fullfor "Rapport" --milepael --prosjekt UiA  fullfør milepæl
//   node fangst.mjs --migrer plan.json                         engangs strukturflytting
//
// Prosjekter (kønivå 4, appen v6.8 og nyere):
//   node fangst.mjs --nytt-prosjekt "Navn" --type langsiktig --maal "..." --neste "..."
//   node fangst.mjs --nytt-prosjekt "Navn" --type frist --sluttdato 2027-01-15
//     --type: ansvar | frist | langsiktig. Finnes et aktivt prosjekt med samme
//     navn, settes bare de oppgitte feltene på det (slik får et ansvarsområde mål).
//   node fangst.mjs --slett-prosjekt "Navn eller id"
//     Appen sletter bare et helt tomt prosjekt (ingen to-dos, milepæler eller
//     leveranser). Flere med samme navn: oppgi id-en, som listes ved treff.
//
// Notatlenke til Obsidian-vaulten (kønivå 5, appen v6.12 og nyere):
//   node fangst.mjs --notater "projects/historieappen/README.md" --prosjekt "Historieappen"
//   node fangst.mjs --fjern-notater --prosjekt "Historieappen"
//   node fangst.mjs --notater "sti/README.md" --prosjekt-id inn_xxx   prosjekt som ennå bare er i køen
//     Stien er relativ til vaulten (Jobb-hjernen, eller --vault «Navn»). Appen
//     viser da en knapp som åpner notatet i Obsidian. Vanligvis sender
//     vault-synk.mjs dette selv ut fra `planlegger: <id>` i README-ene.
//
// Dagsplan med klokkeslett (vises øverst på Start i appen):
//   node fangst.mjs --dagsplan .../areas/dagsplan/2026-10-30.md   send (eller erstatt) planen
//   node fangst.mjs --dagsplan fil.md --vis                       bare vis hva som leses, send ingenting
//   node fangst.mjs --dagsplan-fjern 2026-10-30                   ta planen bort fra appen
//   node fangst.mjs --dagsplan fil.md --forslag                   send som forslag (utkast)
//   Datoen hentes fra filnavnet (eller --dato). Fila følger malen i
//   areas/dagsplan/README.md: første tabell med kolonnene Tid | Hva | Prosjekt,
//   linja «Arbeidstid HH:MM–HH:MM» og seksjonen «## Hvis noe endrer seg».
//   En ny sending for samme dato erstatter den forrige.
//   Briefing (kønivå 6, appen v6.13 og nyere): seksjonen «## Briefing» sendes
//   med og vises på Start. Den går til neste overskrift på nivå 1 eller 2, så
//   ###-underoverskrifter og punktlister beholdes. Ingen tabeller der. Med
//   --forslag merkes planen «Forslag» i appen til den sendes på nytt uten.
//   Lenker til notater i vaulten ([tekst](../sti.md) eller [[notat]]) gjøres om
//   til stier fra roten av vaulten, og appen (v6.17) åpner dem i Obsidian.
//
// Kvittering: appen lytter på køen og utfører forespørslene i løpet av
// sekunder når den står åpen. Etter sending venter verktøyet (15 s, eller
// --vent N) og sier om alt er inne i appen eller fortsatt ligger i køen.
//   --ikke-vent                       send uten å vente på kvittering
//   node fangst.mjs --ko              vis hva som ligger i køen og venter på appen
//
// Bruk (mange element i én omgang, én innlogging):
//   node fangst.mjs --fil plan.json
//   plan.json: { "prosjekt": "UiA", "kategori": "Såkorn", "elementer": [
//     { "type": "milepael", "tittel": "...", "dato": "2026-09-30", "beskrivelse": "..." },
//     { "type": "oppgave",  "tittel": "...", "frist": "2026-09-30", "under": "..." },
//     { "type": "todo",     "tittel": "..." } ] }
//   Appen utfører leveranser før oppgaver og to-dos, så «under» treffer også
//   leveranser som opprettes i samme omgang.
//
// Prosjekt- og tittelmatch: eksakt (uavhengig av store/små bokstaver) først,
// ellers unik delstreng. Tvetydig match stopper med kandidatliste.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HER = dirname(fileURLToPath(import.meta.url));
const NOKKEL_STI = join(HER, 'nokkel.json');

// ── Argumenter ──────────────────────────────────────────────────────────────
const arg = process.argv.slice(2);
let tittel = '', prosjektNavn = '', frist = '', url = '', fullforTittel = '', kategori = '';
let under = '', notat = '', dato = '', datoTil = '', fil = '', migrerFil = '';
let somMilepael = false, somAktivitet = false, somResultat = false;
let dagsplanFil = '', dagsplanFjern = '', bareVis = false, somForslag = false;
let nyttProsjekt = '', slettProsjekt = '', pType = '', maal = '', neste = '', sluttdato = '';
let notatSti = null, fjernNotater = false, vaultNavn = '', prosjektIdArg = '';
let ventSek = 15, visKo = false;
for (let i = 0; i < arg.length; i++) {
  if (arg[i] === '--forslag') somForslag = true;
  else if (arg[i] === '--ko') visKo = true;
  else if (arg[i] === '--ikke-vent') ventSek = 0;
  else if (arg[i] === '--vent') ventSek = Number(arg[++i]);
  else if (arg[i] === '--notater') notatSti = arg[++i] || '';
  else if (arg[i] === '--prosjekt-id') prosjektIdArg = arg[++i] || '';
  else if (arg[i] === '--fjern-notater') fjernNotater = true;
  else if (arg[i] === '--vault') vaultNavn = arg[++i] || '';
  else if (arg[i] === '--nytt-prosjekt') nyttProsjekt = arg[++i] || '';
  else if (arg[i] === '--slett-prosjekt') slettProsjekt = arg[++i] || '';
  else if (arg[i] === '--type') pType = arg[++i] || '';
  else if (arg[i] === '--maal') maal = arg[++i] || '';
  else if (arg[i] === '--neste') neste = arg[++i] || '';
  else if (arg[i] === '--sluttdato') sluttdato = arg[++i] || '';
  else if (arg[i] === '--prosjekt') prosjektNavn = arg[++i] || '';
  else if (arg[i] === '--frist') frist = arg[++i] || '';
  else if (arg[i] === '--url') url = arg[++i] || '';
  else if (arg[i] === '--fullfor') fullforTittel = arg[++i] || '';
  else if (arg[i] === '--kategori') kategori = arg[++i] || '';
  else if (arg[i] === '--under') under = arg[++i] || '';
  else if (arg[i] === '--notat') notat = arg[++i] || '';
  else if (arg[i] === '--dato') dato = arg[++i] || '';
  else if (arg[i] === '--datoTil') datoTil = arg[++i] || '';
  else if (arg[i] === '--fil') fil = arg[++i] || '';
  else if (arg[i] === '--migrer') migrerFil = arg[++i] || '';
  else if (arg[i] === '--dagsplan') dagsplanFil = arg[++i] || '';
  else if (arg[i] === '--dagsplan-fjern') dagsplanFjern = arg[++i] || '';
  else if (arg[i] === '--vis') bareVis = true;
  else if (arg[i] === '--milepael' || arg[i] === '--oppgave') somMilepael = true;  // --oppgave = eldre alias
  else if (arg[i] === '--aktivitet') somAktivitet = true;
  else if (arg[i] === '--resultat') somResultat = true;
  else if (!tittel) tittel = arg[i];
}

const gyldigDato = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
// Strengere: også en dato som finnes (dagsplanen bruker datoen som dokument-id).
const ekteDato = s => {
  if (!gyldigDato(s)) return false;
  const d = new Date(s + 'T12:00:00Z');
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
};

// Samme regler som appen bruker (_køNotater): relativ sti i vaulten.
const gyldigNotatSti = s => typeof s === 'string' && s.length > 0 && s.length <= 300
  && !/^[a-z][a-z0-9+.-]*:/i.test(s) && !s.startsWith('/') && !s.split('/').includes('..') && !/[\x00-\x1f]/.test(s);

if (!Number.isFinite(ventSek) || ventSek < 0 || ventSek > 300) {
  console.error('--vent trenger et antall sekunder mellom 0 og 300.');
  process.exit(1);
}
if (somForslag && !dagsplanFil) {
  console.error('--forslag hører bare til --dagsplan.');
  process.exit(1);
}

if (visKo) {
  // Bare lesing; håndteres etter innlogging.
} else if (notatSti !== null || fjernNotater) {
  if (!prosjektNavn && !prosjektIdArg) { console.error('--notater og --fjern-notater krever --prosjekt (eller --prosjekt-id).'); process.exit(1); }
  if (notatSti !== null && fjernNotater) { console.error('Bruk enten --notater eller --fjern-notater.'); process.exit(1); }
  if (notatSti !== null && !gyldigNotatSti(notatSti.trim())) { console.error('Ugyldig sti (relativ i vaulten, f.eks. projects/navn/README.md):', notatSti); process.exit(1); }
  if (vaultNavn && (vaultNavn.length > 100 || /[\x00-\x1f\/\\]/.test(vaultNavn))) { console.error('Ugyldig --vault:', vaultNavn); process.exit(1); }
} else if (nyttProsjekt || slettProsjekt) {
  if (nyttProsjekt && !nyttProsjekt.trim()) { console.error('--nytt-prosjekt trenger et navn.'); process.exit(1); }
  if (pType && !['ansvar', 'frist', 'langsiktig'].includes(pType)) { console.error('--type må være ansvar, frist eller langsiktig:', pType); process.exit(1); }
  if (sluttdato && !ekteDato(sluttdato)) { console.error('Ugyldig --sluttdato (bruk YYYY-MM-DD):', sluttdato); process.exit(1); }
  if (sluttdato && pType && pType !== 'frist') { console.error('--sluttdato hører bare til --type frist.'); process.exit(1); }
} else if (!fil && !migrerFil && !fullforTittel && !dagsplanFil && !dagsplanFjern && (!tittel || !tittel.trim())) {
  console.error('Bruk: node fangst.mjs "tekst" [--prosjekt N] [--kategori K] [--milepael] [--frist YYYY-MM-DD] [--under L] [--url U]');
  console.error('      node fangst.mjs "tittel" --aktivitet|--resultat --dato YYYY-MM-DD [--datoTil D] [--prosjekt N]');
  console.error('      node fangst.mjs --fullfor "tittel" [--milepael] [--prosjekt N]');
  console.error('      node fangst.mjs --fil plan.json   |   --migrer migrasjon.json');
  console.error('      node fangst.mjs --dagsplan ÅÅÅÅ-MM-DD.md [--forslag] [--vis]   |   --dagsplan-fjern ÅÅÅÅ-MM-DD');
  console.error('      node fangst.mjs --ko   (hva som venter i køen)   |   [--vent N] [--ikke-vent] på alle sendinger');
  console.error('      node fangst.mjs --nytt-prosjekt "Navn" [--type T] [--maal M] [--neste N] [--sluttdato D]   |   --slett-prosjekt "Navn eller id"');
  console.error('      node fangst.mjs --notater "sti/README.md" --prosjekt N [--vault V]   |   --fjern-notater --prosjekt N');
  process.exit(1);
}
for (const [navn, verdi] of [['--frist', frist], ['--dato', dato], ['--datoTil', datoTil]]) {
  if (verdi && !gyldigDato(verdi)) { console.error('Ugyldig ' + navn + ' (bruk YYYY-MM-DD):', verdi); process.exit(1); }
}
if ((somAktivitet || somResultat) && !dato) {
  console.error('En leveranse (--aktivitet/--resultat) trenger --dato YYYY-MM-DD.');
  process.exit(1);
}
// ── Dagsplan fra markdown ───────────────────────────────────────────────────
// Leser fila løytnanten skriver i areas/dagsplan/. Bare første tabell med
// kolonnene Tid og Hva teller; Prosjekt er valgfri. Lenker og utheving
// skrelles av, så appen viser ren tekst.
function rensMd(s) {
  return String(s || '')
    .replace(/\\\|/g, '|')
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .trim();
}
// Vaultens rot: nærmeste mappe over fila som har .obsidian. Null utenfor en vault.
function vaultRot(fil) {
  let d = dirname(resolve(fil));
  for (let i = 0; i < 15; i++) {
    if (existsSync(join(d, '.obsidian'))) return d;
    const opp = dirname(d);
    if (opp === d) break;
    d = opp;
  }
  return null;
}
// En linje i briefingen (v6.17): lenker til notater i vaulten blir stående, som
// sti fra roten av vaulten, så appen kan åpne dem i Obsidian. Lenker til nettet
// blir også stående. Uten vault (mappe null) blir lenkene ren tekst, som før.
function briefingLinje(l, mappe) {
  const lenke = (tekst, sti) => '[' + tekst.trim() + '](' + sti.replace(/[ ()]/g, c => encodeURIComponent(c)) + ')';
  // Vanlige lenker først: en wikilenke som er gjort om, skal ikke løses opp på nytt.
  return l
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, tekst, href) => {
      href = href.trim().replace(/^<(.*)>$/, '$1');
      if (/^https?:\/\//i.test(href)) return '[' + tekst + '](' + href + ')';
      if (mappe == null || /^[a-z][a-z0-9+.-]*:/i.test(href)) return tekst;
      let h = href.split('#')[0];
      try { h = decodeURI(h); } catch { /* står som den er */ }
      const sti = h.startsWith('/') ? posix.normalize(h.slice(1)) : posix.normalize(posix.join(mappe, h));
      return !h || sti === '.' || sti.startsWith('..') ? tekst : lenke(tekst, sti);
    })
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, mål, alias) =>
      mappe == null ? (alias || mål) : lenke(alias || mål.split('/').pop(), mål.trim()))
    .replace(/__|`/g, '')
    .trim();
}
function lesDagsplan(tekst, filnavn) {
  const kropp = tekst.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const linjer = kropp.split(/\r?\n/);
  const datoFraNavn = (String(filnavn).match(/(\d{4}-\d{2}-\d{2})\.md$/) || [])[1] || '';
  const tid = (t, m) => t.padStart(2, '0') + ':' + m;
  const arbeid = kropp.match(/Arbeidstid:?\s*(\d{1,2})[:.](\d{2})\s*[–—-]\s*(\d{1,2})[:.](\d{2})/i);

  const blokker = [];
  let kol = null;
  for (const l of linjer) {
    const erRad = /^\s*\|/.test(l);
    if (!erRad) { if (kol && blokker.length) break; continue; }
    const celler = l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim());
    if (!kol) {
      const lav = celler.map(c => rensMd(c).toLowerCase());
      if (lav.includes('tid') && lav.includes('hva'))
        kol = { tid: lav.indexOf('tid'), hva: lav.indexOf('hva'), prosjekt: lav.indexOf('prosjekt') };
      continue;
    }
    if (celler.every(c => /^:?-{2,}:?$/.test(c))) continue;            // skillelinja under overskriften
    const m = rensMd(celler[kol.tid]).match(/^(\d{1,2})[:.](\d{2})\s*[–—-]\s*(\d{1,2})[:.](\d{2})$/);
    if (!m) throw new Error('Fant ikke «HH:MM–HH:MM» i raden: ' + l.trim());
    const b = { fra: tid(m[1], m[2]), til: tid(m[3], m[4]), hva: rensMd(celler[kol.hva]),
                prosjekt: kol.prosjekt >= 0 ? rensMd(celler[kol.prosjekt]) : '' };
    if (!b.hva) throw new Error('Raden mangler «Hva»: ' + l.trim());
    if (b.til <= b.fra) throw new Error('Slutt før start i raden: ' + l.trim());
    blokker.push(b);
  }
  if (!blokker.length) throw new Error('Fant ingen tabell med kolonnene Tid og Hva.');

  // «## Hvis noe endrer seg»: alt fram til neste overskrift.
  let merknad = '';
  const start = linjer.findIndex(l => /^#{2,}\s+hvis noe endrer seg/i.test(l));
  if (start >= 0) {
    const rest = [];
    for (const l of linjer.slice(start + 1)) { if (/^#{1,6}\s/.test(l)) break; rest.push(rensMd(l)); }
    merknad = rest.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  // «## Briefing»: fram til neste overskrift på nivå 1 eller 2, så
  // ###-underoverskrifter og punktlister blir med (appen viser dem).
  let briefing = '';
  const bStart = linjer.findIndex(l => /^#{1,2}\s+briefing\b/i.test(l));
  if (bStart >= 0) {
    const rest = [];
    const rot = vaultRot(filnavn);
    const mappe = rot ? (relative(rot, dirname(resolve(filnavn))).split(sep).join('/') || '.') : null;
    for (const l of linjer.slice(bStart + 1)) { if (/^#{1,2}\s/.test(l)) break; rest.push(briefingLinje(l, mappe)); }
    briefing = rest.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  return {
    dato: datoFraNavn,
    arbeidstid: arbeid ? tid(arbeid[1], arbeid[2]) + '–' + tid(arbeid[3], arbeid[4]) : '',
    blokker: blokker.sort((a, b) => a.fra.localeCompare(b.fra)),
    merknad,
    briefing
  };
}

let dagsplan = null;
if (dagsplanFil) {
  if (!existsSync(dagsplanFil)) { console.error('Fant ikke fila:', dagsplanFil); process.exit(1); }
  try { dagsplan = lesDagsplan(readFileSync(dagsplanFil, 'utf8'), dagsplanFil); }
  catch (e) { console.error('Kunne ikke lese dagsplanen:', e.message); process.exit(1); }
  if (dato) dagsplan.dato = dato;
  if (!ekteDato(dagsplan.dato)) {
    console.error('Fant ingen dato: filnavnet må være ÅÅÅÅ-MM-DD.md, ellers oppgi --dato.');
    process.exit(1);
  }
  const overlapp = dagsplan.blokker.find((b, i) => i && b.fra < dagsplan.blokker[i - 1].til);
  if (overlapp) console.warn('Merk: «' + overlapp.hva + '» starter før blokka foran er ferdig.');
  if (dagsplan.briefing.length > 4000) console.warn('Merk: briefingen er ' + dagsplan.briefing.length + ' tegn; appen viser de første 4000.');
  if (bareVis) {
    console.log('Dagsplan ' + dagsplan.dato + (somForslag ? ' (forslag)' : '') + (dagsplan.arbeidstid ? ', arbeidstid ' + dagsplan.arbeidstid : '') + ':');
    for (const b of dagsplan.blokker) console.log('  ' + b.fra + '–' + b.til + '  ' + b.hva + (b.prosjekt ? '  [' + b.prosjekt + ']' : ''));
    if (dagsplan.merknad) console.log('\nHvis noe endrer seg:\n' + dagsplan.merknad);
    if (dagsplan.briefing) console.log('\nBriefing:\n' + dagsplan.briefing);
    console.log('\n(--vis: ingenting sendt)');
    process.exit(0);
  }
}
if (dagsplanFjern && !ekteDato(dagsplanFjern)) {
  console.error('Ugyldig dato for --dagsplan-fjern (bruk ÅÅÅÅ-MM-DD):', dagsplanFjern);
  process.exit(1);
}

if (!existsSync(NOKKEL_STI)) {
  console.error('nokkel.json mangler; se SETUP-CLAUDE.md.');
  process.exit(1);
}

const n = JSON.parse(readFileSync(NOKKEL_STI, 'utf8'));

// ── Firestore-hjelpere ──────────────────────────────────────────────────────
function utpakk(v) {
  if (v === null || typeof v !== 'object') return v;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(utpakk);
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, utpakk(x)]));
  return v;
}

async function hentDok(token, sti) {
  const r = await fetch('https://firestore.googleapis.com/v1/projects/' + n.projectId + '/databases/(default)/documents/' + sti,
    { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 404) return null;
  if (!r.ok) { console.error('Henting av ' + sti + ' feilet (' + r.status + '):', (await r.text()).slice(0, 200)); process.exit(1); }
  const d = await r.json();
  return Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, utpakk(v)]));
}

async function sendForespørsel(token, felter) {
  const r = await fetch(
    'https://firestore.googleapis.com/v1/projects/' + n.projectId + '/databases/(default)/documents/brukere/' + n.eierUid + '/innboks',
    { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: felter }) });
  if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + (await r.text()).slice(0, 200));
  // Dokument-id-en: appen gir et prosjekt fra køen id-en inn_<dokument-id>.
  return String(((await r.json()) || {}).name || '').split('/').pop();
}

// Match: eksakt (case-insensitivt) først, ellers unik delstreng.
function finnUnik(kandidater, sokeNavn, hva) {
  const sok = sokeNavn.toLowerCase();
  let treff = kandidater.filter(k => k.navn.toLowerCase() === sok);
  if (!treff.length) treff = kandidater.filter(k => k.navn.toLowerCase().includes(sok));
  if (treff.length === 1) return treff[0];
  console.error(!treff.length
    ? 'Fant ingen ' + hva + ' som matcher «' + sokeNavn + '».'
    : 'Flere ' + hva + ' matcher «' + sokeNavn + '»: ' + treff.map(t => '«' + t.navn + '»').join(', '));
  if (!treff.length && kandidater.length)
    console.error('Tilgjengelige: ' + kandidater.map(k => '«' + k.navn + '»').join(', '));
  process.exit(1);
}

// Nivåene i appen (fra v4.88):
//   to-do        (arbeid å gjøre)                  el.type 'todo'
//   milepæl      (tilstand å nå, midtnivå)         el.type 'milepal' (alias 'oppgave')
//   leveranse    (aktivitet ELLER resultat)        el.type 'aktivitet' | 'resultat'
// 'milepæl' som el.type-verdi = eldre alias for resultat-leveranse; unngå.
const LEVERANSE_TYPER = new Set(['aktivitet', 'resultat', 'milepæl']);
const MIDT_TYPER = new Set(['milepal', 'oppgave']);

// Bygger Firestore-feltene for ett element. `pid` er alt oppslått prosjekt-id.
function byggFelter(el, pid) {
  const felter = {
    kilde: { stringValue: 'claude' },
    opprettet: { stringValue: new Date().toISOString() },
    // Køens funksjonsnivå (se KO_NIVA i appen): nivå 2 = to-do under milepæl
    // via navn og tid på leveranse. En eldre app lar forespørselen ligge.
    krevNiva: { integerValue: '2' }
  };
  if (pid) felter.prosjektId = { stringValue: pid };
  const tit = String(el.tittel || '').trim().slice(0, 500);

  if (LEVERANSE_TYPER.has(el.type)) {
    felter.type = { stringValue: 'leveranse' };
    felter.leveranseType = { stringValue: el.type === 'aktivitet' ? 'aktivitet' : 'resultat' };
    felter.tittel = { stringValue: tit };
    felter.dato = { stringValue: el.dato };
    if (el.datoTil) felter.datoTil = { stringValue: el.datoTil };
    if (el.tid)     felter.tid     = { stringValue: el.tid };
    if (el.tidTil)  felter.tidTil  = { stringValue: el.tidTil };
    if (el.beskrivelse) felter.beskrivelse = { stringValue: String(el.beskrivelse).slice(0, 500) };
  } else {
    // Midtnivå (milepæl) eller to-do. Begge bruker tittel-feltet.
    felter.type = { stringValue: MIDT_TYPER.has(el.type) ? 'milepal' : 'todo' };
    felter.tittel = { stringValue: tit };
    if (el.frist) felter.frist = { stringValue: el.frist };
    if (el.url) felter.url = { stringValue: String(el.url).slice(0, 500) };
    if (el.notat) felter.notat = { stringValue: String(el.notat).slice(0, 500) };
    // `under` oppgis ved TITTEL; appen kobler i målprosjektet (til leveranse
    // for en milepæl, eller til milepæl for en to-do) og lar koblingen stå
    // tom hvis navnet er ukjent eller flertydig der.
    if (el.under) felter.under = { stringValue: String(el.under).slice(0, 200) };
  }
  // Kategorien sendes ved NAVN; appen slår den opp i målprosjektet og lar
  // feltet stå tomt hvis navnet ikke finnes der (køen lager aldri kategorier).
  if (el.kategori) felter.kategori = { stringValue: String(el.kategori).trim().slice(0, 100) };
  return felter;
}

function beskriv(el) {
  const hva = el.type === 'aktivitet' ? 'Aktivitet'
            : (el.type === 'resultat' || el.type === 'milepæl') ? 'Resultat'
            : MIDT_TYPER.has(el.type) ? 'Milepæl' : 'To-do';
  return hva + ' «' + String(el.tittel || '').trim() + '»'
    + (el.dato ? ' (' + el.dato + (el.datoTil && el.datoTil !== el.dato ? ' til ' + el.datoTil : '') + ')' : '')
    + (el.frist ? ' (frist ' + el.frist + ')' : '')
    + (el.under ? ' under «' + el.under + '»' : '');
}

// ── Logg inn ────────────────────────────────────────────────────────────────
const inn = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + n.apiKey,
  { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: n.epost, password: n.passord, returnSecureToken: true }) });
if (!inn.ok) { console.error('Innlogging feilet:', (await inn.text()).slice(0, 300)); process.exit(1); }
const token = (await inn.json()).idToken;

// ── Kvittering ──────────────────────────────────────────────────────────────
// Appen sletter en forespørsel når den er utført. Står appen åpen et sted
// (Mac eller telefon), skjer det i løpet av sekunder; ellers ligger den til
// appen åpnes. Reglene lar Claude-brukeren lese køen, så vi kan spørre.
const KO_URL = 'https://firestore.googleapis.com/v1/projects/' + n.projectId
  + '/databases/(default)/documents/brukere/' + n.eierUid + '/innboks';
async function iKøen(id) {
  try {
    const r = await fetch(KO_URL + '/' + id, { headers: { Authorization: 'Bearer ' + token } });
    if (r.status === 404) return false;
    return true;                         // finnes, eller ukjent svar: regn den som ventende
  } catch (e) { return true; }
}
async function kvitter(ider) {
  ider = ider.filter(Boolean);
  if (!ider.length) return;
  if (!ventSek) { console.log('(Sendt uten å vente på kvittering.)'); return; }
  const slutt = Date.now() + ventSek * 1000;
  let igjen = ider;
  for (;;) {
    const status = await Promise.all(igjen.map(iKøen));
    igjen = igjen.filter((_, i) => status[i]);
    if (!igjen.length || Date.now() >= slutt) break;
    await new Promise(r => setTimeout(r, 1500));
  }
  const alle = ider.length > 1 ? ' (alle ' + ider.length + ')' : '';
  if (!igjen.length) console.log('✓ Inne i appen' + alle + '.');
  else if (igjen.length === ider.length)
    console.log('⏳ Ligger fortsatt i køen etter ' + ventSek + ' s' + alle + ': appen er trolig ikke åpen, eller den kjører en eldre versjon. '
      + 'Utføres neste gang appen er åpen. Sjekk med --ko.');
  else console.log('⏳ ' + (ider.length - igjen.length) + ' av ' + ider.length + ' er inne i appen; ' + igjen.length + ' ligger fortsatt i køen. Sjekk med --ko.');
}

// ── Køstatus (--ko) ─────────────────────────────────────────────────────────
if (visKo) {
  const r = await fetch(KO_URL + '?pageSize=300', { headers: { Authorization: 'Bearer ' + token } });
  if (!r.ok) { console.error('Lesing av køen feilet (' + r.status + '):', (await r.text()).slice(0, 200)); process.exit(1); }
  const dokumenter = (await r.json()).documents || [];
  if (!dokumenter.length) { console.log('Køen er tom: alt er inne i appen.'); process.exit(0); }
  const alder = iso => {
    const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
    return isNaN(min) ? '' : min < 60 ? min + ' min' : min < 48 * 60 ? Math.round(min / 60) + ' t' : Math.round(min / 1440) + ' døgn';
  };
  console.log(dokumenter.length + (dokumenter.length === 1 ? ' forespørsel venter' : ' forespørsler venter') + ' på at appen åpnes:');
  for (const d of dokumenter) {
    const f = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, utpakk(v)]));
    const hva = f.type || 'fangst', tekst = f.tittel || f.tekst || f.navn || f.dato || f.notatSti || f.malId || '';
    const niva = Number(f.krevNiva || 0);
    console.log('  ' + hva + (tekst ? ': ' + String(tekst).slice(0, 80) : '')
      + (niva > 5 ? ' (krever appen v6.13 eller nyere)' : '') + ', ' + (alder(f.opprettet || d.createTime) || 'ukjent alder'));
  }
  process.exit(0);
}

// Prosjektliste hentes én gang og gjenbrukes for alle oppslag.
let prosjekterCache = null;
async function prosjektIdFor(navn) {
  if (!navn) return null;
  if (!prosjekterCache) {
    const bruker = await hentDok(token, 'brukere/' + n.eierUid);
    prosjekterCache = ((bruker && bruker.prosjekter) || []).filter(p => p && p.id && !p.arkivert);
  }
  return finnUnik(prosjekterCache, navn, 'prosjekter').id;
}

// ── Prosjekter ──────────────────────────────────────────────────────────────
// Krever kønivå 4: en eldre app lar forespørselen ligge til den er oppdatert.
if (nyttProsjekt || slettProsjekt) {
  const felter = {
    kilde: { stringValue: 'claude' },
    opprettet: { stringValue: new Date().toISOString() },
    krevNiva: { integerValue: '4' }
  };
  let melding;
  if (nyttProsjekt) {
    felter.type = { stringValue: 'prosjekt' };
    felter.navn = { stringValue: nyttProsjekt.trim().slice(0, 80) };
    if (pType)     felter.prosjektType = { stringValue: pType };
    if (sluttdato) felter.sluttdato = { stringValue: sluttdato };
    if (maal)      felter.maal = { stringValue: maal.trim().slice(0, 400) };
    if (neste)     felter.nesteSteg = { stringValue: neste.trim().slice(0, 200) };
    melding = 'Prosjektet «' + nyttProsjekt.trim() + '» lagt i køen' + (pType ? ' (' + pType + ')' : '') + '.';
  } else {
    // Id først, ellers navn blant ALLE prosjekter (også arkiverte): to med
    // samme navn må skilles med id, så feil prosjekt aldri slettes.
    const bruker = await hentDok(token, 'brukere/' + n.eierUid);
    const alle = ((bruker && bruker.prosjekter) || []).filter(p => p && p.id);
    let mål = alle.find(p => p.id === slettProsjekt);
    if (!mål) {
      const treff = alle.filter(p => String(p.navn || '').trim().toLowerCase() === slettProsjekt.trim().toLowerCase());
      if (treff.length !== 1) {
        console.error(treff.length ? 'Flere prosjekter heter «' + slettProsjekt + '». Oppgi id-en:' : 'Fant ikke prosjektet «' + slettProsjekt + '».');
        (treff.length ? treff : alle).forEach(p => console.error('  ' + p.id + '  «' + p.navn + '»' + (p.arkivert ? ' (arkivert)' : '')));
        process.exit(1);
      }
      mål = treff[0];
    }
    felter.type = { stringValue: 'slettProsjekt' };
    felter.prosjektId = { stringValue: mål.id };
    melding = 'Sletting av «' + mål.navn + '» (' + mål.id + ') lagt i køen. Appen sletter det bare hvis det er tomt.';
  }
  let dokId;
  try { dokId = await sendForespørsel(token, felter); }
  catch (e) { console.error('Skriving feilet:', e.message); process.exit(1); }
  console.log(melding);
  if (nyttProsjekt && dokId)
    console.log('Et nytt prosjekt får id-en inn_' + dokId + ' (finnes det fra før, beholdes den gamle).');
  await kvitter([dokId]);
  process.exit(0);
}

// ── Notatlenke ──────────────────────────────────────────────────────────────
// Krever kønivå 5: en eldre app lar forespørselen ligge til den er oppdatert.
if (notatSti !== null || fjernNotater) {
  // --prosjekt-id brukes for et prosjekt som ligger i køen og ikke er laget ennå
  // (id-en skrives ut av --nytt-prosjekt). Appen lar forespørselen vente til det finnes.
  const pid = prosjektIdArg || await prosjektIdFor(prosjektNavn);
  const felter = {
    kilde: { stringValue: 'claude' },
    opprettet: { stringValue: new Date().toISOString() },
    type: { stringValue: 'notater' },
    krevNiva: { integerValue: '5' },
    prosjektId: { stringValue: pid }
  };
  if (notatSti !== null) {
    felter.notatSti = { stringValue: notatSti.trim() };
    felter.notatVault = { stringValue: vaultNavn || 'Jobb-hjernen' };
  }
  let notatId;
  try { notatId = await sendForespørsel(token, felter); }
  catch (e) { console.error('Skriving feilet:', e.message); process.exit(1); }
  console.log(notatSti !== null
    ? 'Notatlenke til «' + notatSti.trim() + '» lagt i køen (appen v6.12+).'
    : 'Fjerning av notatlenken lagt i køen (appen v6.12+).');
  await kvitter([notatId]);
  process.exit(0);
}

// ── Dagsplan ────────────────────────────────────────────────────────────────
// Krever kønivå 3, eller 6 med briefing eller forslag: en eldre app lar
// forespørselen ligge til den er oppdatert, i stedet for å miste det nye.
if (dagsplan || dagsplanFjern) {
  const nytt = !!(dagsplan && (dagsplan.briefing || somForslag));
  const felter = {
    kilde: { stringValue: 'claude' },
    opprettet: { stringValue: new Date().toISOString() },
    type: { stringValue: 'dagsplan' },
    krevNiva: { integerValue: nytt ? '6' : '3' },
    dato: { stringValue: dagsplan ? dagsplan.dato : dagsplanFjern }
  };
  if (dagsplan) {
    const plan = { arbeidstid: dagsplan.arbeidstid, blokker: dagsplan.blokker, merknad: dagsplan.merknad };
    if (dagsplan.briefing) plan.briefing = dagsplan.briefing.slice(0, 4000);
    if (somForslag) plan.forslag = true;
    felter.plan = { stringValue: JSON.stringify(plan) };
  }
  else felter.fjern = { booleanValue: true };
  let planId;
  try { planId = await sendForespørsel(token, felter); }
  catch (e) { console.error('Skriving feilet:', e.message); process.exit(1); }
  console.log(dagsplan
    ? (somForslag ? 'Forslag til dagsplan' : 'Dagsplan') + ' for ' + dagsplan.dato + ' (' + dagsplan.blokker.length + ' blokker'
      + (dagsplan.briefing ? ', med briefing' : '') + ') lagt i køen.'
    : 'Fjerning av dagsplanen for ' + dagsplanFjern + ' lagt i køen.');
  await kvitter([planId]);
  process.exit(0);
}

// ── Batch fra fil ───────────────────────────────────────────────────────────
if (fil) {
  if (!existsSync(fil)) { console.error('Fant ikke fila:', fil); process.exit(1); }
  const plan = JSON.parse(readFileSync(fil, 'utf8'));
  const elementer = plan.elementer || [];
  if (!Array.isArray(elementer) || !elementer.length) { console.error('Fila har ingen «elementer».'); process.exit(1); }

  // Valider ALT før noe sendes, så en batch ikke lander halvveis.
  const pidCache = new Map();
  for (const [i, el] of elementer.entries()) {
    const nr = '#' + (i + 1);
    if (el.type === 'fullfor') { console.error(nr + ': fullfor støttes bare med --fullfor, ikke i fil.'); process.exit(1); }
    if (el.type === 'oppdater') {
      if (!el.malId || !el.malType) { console.error(nr + ': oppdater krever malId og malType.'); process.exit(1); }
      if (!['todo', 'oppgave', 'leveranse'].includes(el.malType)) { console.error(nr + ': ugyldig malType «' + el.malType + '».'); process.exit(1); }
    } else {
      if (!el || !String(el.tittel || '').trim()) { console.error(nr + ' mangler tittel.'); process.exit(1); }
      if (LEVERANSE_TYPER.has(el.type) && !gyldigDato(el.dato)) { console.error(nr + ' («' + el.tittel + '») trenger gyldig dato.'); process.exit(1); }
    }
    for (const felt of ['frist', 'dato', 'datoTil']) {
      if (el[felt] && !gyldigDato(el[felt])) { console.error(nr + ' har ugyldig ' + felt + ': ' + el[felt]); process.exit(1); }
    }
    for (const felt of ['tid', 'tidTil']) {
      if (el[felt] && !/^\d{2}:\d{2}$/.test(el[felt])) { console.error(nr + ' har ugyldig ' + felt + ' (bruk HH:MM): ' + el[felt]); process.exit(1); }
    }
    const pNavn = el.prosjekt || plan.prosjekt || '';
    if (pNavn && !pidCache.has(pNavn)) pidCache.set(pNavn, await prosjektIdFor(pNavn));
  }

  let ok = 0;
  const sendt = [];
  for (const el of elementer) {
    const pNavn = el.prosjekt || plan.prosjekt || '';
    const pid = pidCache.get(pNavn) || null;
    const full = { ...el, kategori: el.kategori || plan.kategori || '' };
    try {
      if (el.type === 'oppdater') {
        const f = {
          kilde: { stringValue: 'claude' }, opprettet: { stringValue: new Date().toISOString() },
          type: { stringValue: 'oppdater' }, malId: { stringValue: el.malId },
          malType: { stringValue: el.malType }
        };
        if (pid) f.prosjektId = { stringValue: pid };
        if (el.nyTittel) f.nyTittel = { stringValue: String(el.nyTittel).slice(0, 300) };
        if (el.frist)    f.frist    = { stringValue: el.frist };
        if (el.dato)     f.dato     = { stringValue: el.dato };
        if (el.datoTil)  f.datoTil  = { stringValue: el.datoTil };
        if (el.notat != null) f.notat = { stringValue: String(el.notat).slice(0, 500) };
        sendt.push(await sendForespørsel(token, f));
        const endr = [el.nyTittel && 'navn', el.frist && 'frist', el.dato && 'dato'].filter(Boolean).join('+');
        console.log('  ✓ Oppdater ' + el.malType + ' ' + el.malId + ' (' + (endr || 'felt') + ')');
      } else {
        sendt.push(await sendForespørsel(token, byggFelter(full, pid)));
        console.log('  ✓ ' + beskriv(full));
      }
      ok++;
    } catch (e) {
      console.error('  ✗ ' + (el.type === 'oppdater' ? 'oppdater ' + el.malId : beskriv(full)) + ': ' + e.message);
    }
  }
  console.log('\n' + ok + ' av ' + elementer.length + ' lagt i køen.');
  await kvitter(sendt);
  process.exit(ok === elementer.length ? 0 : 1);
}

// ── Migrering fra fil ─────────────────────────────────────────────────────
if (migrerFil) {
  if (!existsSync(migrerFil)) { console.error('Fant ikke fila:', migrerFil); process.exit(1); }
  const spec = JSON.parse(readFileSync(migrerFil, 'utf8'));
  const pNavn = spec.prosjekt;
  if (!pNavn) { console.error('Migrasjonsfila mangler «prosjekt».'); process.exit(1); }
  const mpid = await prosjektIdFor(pNavn);
  const plan = { leveranser: spec.leveranser || {}, oppgaver: spec.oppgaver || {} };
  const felter = {
    kilde: { stringValue: 'claude' },
    opprettet: { stringValue: new Date().toISOString() },
    type: { stringValue: 'migrer' },
    prosjektId: { stringValue: mpid },
    plan: { stringValue: JSON.stringify(plan) }
  };
  let migrerId;
  try {
    migrerId = await sendForespørsel(token, felter);
  } catch (e) { console.error('Migrering feilet:', e.message); process.exit(1); }
  const nl = Object.keys(plan.leveranser).length, no = Object.keys(plan.oppgaver).length;
  console.log('Migrasjon lagt i køen for ' + pNavn + ' (' + nl + ' leveranser + ' + no + ' oppgaver flyttes).');
  await kvitter([migrerId]);
  process.exit(0);
}

// ── Ett element ─────────────────────────────────────────────────────────────
const pid = prosjektNavn ? await prosjektIdFor(prosjektNavn) : null;
if (fullforTittel && !pid) {
  console.error('--fullfor krever --prosjekt, så riktig element fullføres.');
  process.exit(1);
}

let felter, beskrivelseAvHandling;
if (fullforTittel) {
  // Slå opp elementet i ferske prosjektdata og send målrettet fullfør-forespørsel.
  // --milepael fullfører et midtnivå-element (lagret i oppgaver-arrayet),
  // ellers en to-do. Leveranse-resultater fullføres i appen, ikke herfra.
  const data = await hentDok(token, 'brukere/' + n.eierUid + '/prosjekter/' + pid) || {};
  const apne = (somMilepael ? (data.oppgaver || []) : (data.todos || []))
    .filter(x => x && !x.fullfort)
    .map(x => ({ id: x.id, navn: somMilepael ? (x.beskrivelse || '') : (x.tittel || '') }));
  const mal = finnUnik(apne, fullforTittel, somMilepael ? 'åpne milepæler' : 'åpne to-dos');
  felter = {
    kilde: { stringValue: 'claude' },
    opprettet: { stringValue: new Date().toISOString() },
    type: { stringValue: 'fullfor' },
    malId: { stringValue: mal.id },
    malType: { stringValue: somMilepael ? 'oppgave' : 'todo' },  // 'oppgave' = midtnivå-arrayet internt
    prosjektId: { stringValue: pid }
  };
  beskrivelseAvHandling = 'Fullfør ' + (somMilepael ? 'milepæl' : 'to-do') + ' «' + mal.navn + '»';
} else if (pid || somMilepael || somAktivitet || somResultat || frist || kategori || under) {
  // Typet forespørsel: bruker tittel-feltet (gamle app-versjoner ignorerer
  // dokumenter uten tekst-felt, så en utdatert enhet feilplasserer aldri noe).
  const el = { type: somAktivitet ? 'aktivitet' : somResultat ? 'resultat' : somMilepael ? 'milepal' : 'todo',
               tittel, frist, dato, datoTil, kategori, under, notat, url, beskrivelse: notat };
  felter = byggFelter(el, pid);
  beskrivelseAvHandling = beskriv(el);
} else {
  // Enkel fangst: samme format som Siri-snarveien, virker med alle app-versjoner.
  felter = {
    kilde: { stringValue: 'claude' },
    opprettet: { stringValue: new Date().toISOString() },
    tekst: { stringValue: tittel.trim().slice(0, 500) }
  };
  if (url) felter.url = { stringValue: url.slice(0, 500) };
  beskrivelseAvHandling = 'To-do «' + tittel.trim() + '» i fangstprosjektet';
}

let enId;
try {
  enId = await sendForespørsel(token, felter);
} catch (e) {
  console.error('Skriving feilet:', e.message);
  process.exit(1);
}
console.log(beskrivelseAvHandling + ' lagt i køen.');
await kvitter([enId]);
process.exit(0);
