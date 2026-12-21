#!/usr/bin/env node
// Speiler Prosjekt-planlegger-dataene (appen i wp4-repoet) fra Firestore til
// Obsidian-vaulten «Jobb-hjernen».
// ÉN VEI: sky → filer. Filene er lesekopier for Obsidian/Claude og skrives
// aldri tilbake til Firestore (skriving til appen skjer via fangst.mjs, som
// bruker innboks-kanalen appen selv tømmer).
//
// Ett unntak, og bare gjennom den samme innbokskøen: notatlenkene (v6.12).
// Har en README.md i vaulten `planlegger: <prosjekt-id>` i frontmatteren, og
// vet ikke appen om den mappa ennå, legges en «notater»-forespørsel i køen,
// så appen kan vise en knapp til notatene. Ingenting skrives direkte, og en
// forespørsel som allerede venter i køen sendes ikke på nytt. Samme vei går
// innholdet til Start (v6.17): notater med `startside: true` og de siste
// møtene i hvert koblet prosjekt (se «Vaulten på Start»), fra v6.18
// arbeidsoversikten til Oversikt (notatet med `oversikt: true`), og fra v6.26
// lenkene i delen «## Docs i Claude» i notatene (se docsFra).
//
// Kjøres av launchd hvert kvarter (se no.eiriksorbo.prosjekt-planlegger-synk.plist)
// og manuelt/av Claude ved behov. Uten nokkel.json avslutter den stille
// med kode 0, så launchd-jobben er ufarlig før oppsettet er fullført.
//
// Bruk:
//   node vault-synk.mjs            skriv/oppdater filene i vaulten, og send notatlenker
//   node vault-synk.mjs --json     skriv rådata til stdout i stedet (for Claude)
//   node vault-synk.mjs --torr     vis hva som ville blitt sendt til appen; endrer ingenting
//   node vault-synk.mjs --uten-notater   som vanlig, men uten å sende noe til appen
//   node vault-synk.mjs --vault-json     vis innholdet vaulten gir appen (kort, møter, oversikt, docs), uten innlogging
//   node vault-synk.mjs --demo     testdata, skrives til $TMPDIR/prosjekt-planlegger-demo
//   node vault-synk.mjs --maal DIR overstyr målmappe (sender ikke notatlenker)
//
// Vault-konvensjoner som følges (se vaultens AGENTS.md): frontmatter med
// title/created/updated/tags/status, kebab-case-filnavn uten æøå, ingen
// lang tankestrek i generert tekst, aldri slette (foreldreløse filer får
// status: stale i stedet).

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HER = dirname(fileURLToPath(import.meta.url));
const NOKKEL_STI = join(HER, 'nokkel.json');
const STANDARD_MAAL = '/Users/eiriks05/Library/Mobile Documents/iCloud~md~obsidian/Documents/Jobb-hjernen/areas/prosjekt-planlegger';
const VAULT = join(STANDARD_MAAL, '..', '..');

const arg = process.argv.slice(2);
const SOM_JSON = arg.includes('--json');
const DEMO = arg.includes('--demo');
const TORR = arg.includes('--torr');
const UTEN_NOTATER = arg.includes('--uten-notater');
const MAAL = arg.includes('--maal') ? arg[arg.indexOf('--maal') + 1]
           : DEMO ? join(process.env.TMPDIR || '/tmp', 'prosjekt-planlegger-demo')
           : STANDARD_MAAL;

// ── Firestore-hjelpere ──────────────────────────────────────────────────────

// Firestore REST pakker verdier inn i typeobjekter; pakk ut til vanlig JS.
function utpakk(v) {
  if (v === null || typeof v !== 'object') return v;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(utpakk);
  if ('mapValue' in v) return utpakkFelter(v.mapValue.fields || {});
  return v;
}
function utpakkFelter(fields) {
  const o = {};
  for (const [k, v] of Object.entries(fields)) o[k] = utpakk(v);
  return o;
}

async function loggInn(n) {
  const r = await fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + n.apiKey,
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: n.epost, password: n.passord, returnSecureToken: true }) });
  if (!r.ok) throw new Error('Innlogging feilet (' + r.status + '): ' + (await r.text()).slice(0, 300));
  return (await r.json()).idToken;
}

async function hentDok(n, token, sti) {
  const r = await fetch(
    'https://firestore.googleapis.com/v1/projects/' + n.projectId + '/databases/(default)/documents/' + sti,
    { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('Henting av ' + sti + ' feilet (' + r.status + '): ' + (await r.text()).slice(0, 300));
  const d = await r.json();
  return utpakkFelter(d.fields || {});
}

async function listSamling(n, token, sti) {
  const ut = [];
  let side = '';
  do {
    const r = await fetch(
      'https://firestore.googleapis.com/v1/projects/' + n.projectId + '/databases/(default)/documents/' + sti
      + '?pageSize=300' + (side ? '&pageToken=' + encodeURIComponent(side) : ''),
      { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error('Listing av ' + sti + ' feilet (' + r.status + '): ' + (await r.text()).slice(0, 300));
    const d = await r.json();
    for (const dok of d.documents || [])
      ut.push({ id: dok.name.split('/').pop(), ...utpakkFelter(dok.fields || {}) });
    side = d.nextPageToken || '';
  } while (side);
  return ut;
}

// ── Markdown-generering ─────────────────────────────────────────────────────

function slug(s) {
  return String(s || 'uten-navn').toLowerCase()
    .replaceAll('å', 'a').replaceAll('ø', 'o').replaceAll('æ', 'ae')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'uten-navn';
}
// Lokal dato og tid (sv-SE gir ÅÅÅÅ-MM-DD), så datoene stemmer også rett etter midnatt.
const iDag = () => new Date().toLocaleDateString('sv-SE');
const naa  = () => new Date().toLocaleString('sv-SE').slice(0, 16);

// Behold created fra eksisterende fil; skriv bare når innholdet (minus
// updated-linja) faktisk er endret, så iCloud slipper unødig churn.
function skrivNotat(sti, lagInnhold) {
  let created = iDag();
  let gammel = null;
  if (existsSync(sti)) {
    gammel = readFileSync(sti, 'utf8');
    const m = gammel.match(/^created: (.+)$/m);
    if (m) created = m[1].trim();
  }
  const ny = lagInnhold(created);
  const strippUpdated = t => t.replace(/^updated: .+$/m, '');
  if (gammel !== null && strippUpdated(gammel) === strippUpdated(ny)) return false;
  writeFileSync(sti, ny);
  return true;
}

const ADVARSEL = '> Generert automatisk fra Prosjekt-planlegger-appen. Ikke rediger her: endringer synkes ikke tilbake og overskrives ved neste kjøring.';

function frontmatter(tittel, created, status) {
  return ['---',
    'title: ' + tittel,
    'created: ' + created,
    'updated: ' + iDag(),
    'tags: [teknologi, personlig-utvikling]',
    'status: ' + status,
    'source: Prosjekt-planlegger-appen (Firestore-prosjektet mishmash-wp4)',
    '---'].join('\n');
}

function radTodo(t) {
  const deler = [t.tittel || '(uten tittel)'];
  if (t.frist) deler.push('(frist ' + t.frist + ')');
  if (t.planlagt && !t.fullfort) deler.push('(planlagt ' + t.planlagt + ')');
  if (t.venter && !t.fullfort) deler.push('(venter på ' + t.venter + (t.purreDato ? ', purr ' + t.purreDato : '') + ')');
  let rad = '- [' + (t.fullfort ? 'x' : ' ') + '] ' + deler.join(' ');
  // Sjekklista som underpunkter.
  (t.sjekkliste || []).forEach(x => { rad += '\n  - [' + (x && x.ferdig ? 'x' : ' ') + '] ' + ((x && x.tekst) || ''); });
  return rad;
}
function radOppgave(o) {
  const deler = [o.beskrivelse || o.navn || '(uten navn)'];
  if (o.frist) deler.push('(frist ' + o.frist + ')');
  return '- [' + (o.fullfort ? 'x' : ' ') + '] ' + deler.join(' ');
}
function radLeveranse(a) {
  const navn = a.tittel || a.navn || a.beskrivelse || '(uten navn)';
  const erResultat = a.leveranseType === 'resultat' || a.leveranseType === 'milepæl';
  const periode = [a.dato, a.datoTil].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i).join(' til ');
  const merke = erResultat ? '◆ ' : '';
  return '- ' + merke + navn + (periode ? ' (' + periode + ')' : '');
}

function seksjon(overskrift, rader) {
  if (!rader.length) return '';
  return '\n## ' + overskrift + '\n\n' + rader.join('\n') + '\n';
}

// Kategoriene (v6.22): ##-overskriftene i arbeidsoversikten, som i appen
// (_kategoriGrupper i index.html). Et prosjekt hører til overskriften der
// README-en (p.notatSti) står lenket første gang; resten samles sist. Uten
// arbeidsoversikten (demo, annen målmappe): én gruppe uten navn. Endres
// reglene, endre begge steder.
const UTENFOR = 'Ikke i arbeidsoversikten';
function kategoriGrupper(prosjekter, blokker) {
  if (!Array.isArray(blokker)) return [{ navn: null, ps: prosjekter }];
  const tekstAv = b => (b.d || []).map(x => x.x).join('').trim();
  const faner = [], innledning = [];
  for (const b of blokker) {
    if (b.t === 'h') faner.push({ navn: tekstAv(b) || 'Uten navn', blokker: [] });
    else (faner.length ? faner[faner.length - 1].blokker : innledning).push(b);
  }
  if (!faner.length) faner.push({ navn: 'Arbeidsoversikt', blokker: innledning });
  const plassert = new Set();
  const grupper = faner.map(f => {
    const ps = [];
    for (const b of f.blokker) {
      if (b.t !== 'li' || b.n) continue;
      const del = (b.d || []).find(x => typeof x.s === 'string' && prosjekter.some(p => p.notatSti === x.s));
      const p = del && prosjekter.find(q => q.notatSti === del.s);
      if (p && !plassert.has(p.id)) { plassert.add(p.id); ps.push(p); }
    }
    return { navn: f.navn, ps };
  }).filter(g => g.ps.length);
  const rest = prosjekter.filter(p => !plassert.has(p.id));
  if (rest.length) grupper.push({ navn: UTENFOR, ps: rest });
  return grupper;
}

// Kategori, sluttdato og mål, slik de står i appen og arbeidsoversikten.
function omProsjektet(p, kategori) {
  const rader = [];
  if (kategori) rader.push('- Kategori: ' + kategori);
  if (p.sluttdato) rader.push('- Sluttdato: ' + p.sluttdato);
  if (p.maal) rader.push('- Mål: ' + p.maal);
  return seksjon('Om prosjektet', rader);
}

function prosjektNotat(p, data, created, kategori) {
  const todos    = data.todos || [];
  const oppgaver = data.oppgaver || [];
  const aktiv    = data.aktiviteter || [];
  const apneT = todos.filter(t => t && !t.fullfort);
  const apneO = oppgaver.filter(o => o && !o.fullfort);
  return frontmatter(p.navn + ' (Prosjekt-planlegger)', created, 'active') + '\n\n'
    + ADVARSEL + '\n'
    + omProsjektet(p, kategori)
    + seksjon('To do (' + apneT.length + ' åpne)', todos.filter(Boolean).map(radTodo))
    + seksjon('Milepæler (' + apneO.length + ' åpne)', oppgaver.filter(Boolean).map(radOppgave))
    + seksjon('Leveranser', aktiv.filter(Boolean).map(radLeveranse));
}

// ── Til gjennomgang (v6.11) ──────────────────────────────────────────────────
// Samme regler som _gjennomgang() i index.html (Oversikt, Gjennomgang). Endres
// reglene, endre begge steder.
const GAMMEL_UTEN_FRIST = 60;
function datoMinus(n) { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - n); return d.toLocaleDateString('sv-SE'); }
const venter = t => !!(t && t.venter && !t.fullfort);
function gjennomgang(prosjekter, dataPerPid) {
  const i = iDag(), grense = datoMinus(GAMMEL_UTEN_FRIST);
  const g = { forfalt: [], purr: [], milepaeler: [], gamle: [], tomt: [], sluttPassert: [] };
  for (const p of prosjekter) {
    const d = dataPerPid[p.id] || {};
    const T = (d.todos || []).filter(t => t && !t.fullfort);
    const O = (d.oppgaver || []).filter(o => o && !o.fullfort);
    for (const t of T) {
      if (venter(t) && t.purreDato && t.purreDato <= i) g.purr.push({ p, x: t });
      else if (venter(t)) continue;
      else if (t.frist && t.frist < i) g.forfalt.push({ p, x: t });
      else if (!t.frist && !(t.planlagt && t.planlagt >= i) && t.opprettet && String(t.opprettet).slice(0, 10) <= grense) g.gamle.push({ p, x: t });
    }
    for (const o of O) {
      const del = (d.todos || []).filter(t => t && t.oppgaveId === o.id);
      if (del.length && del.every(t => t.fullfort)) g.milepaeler.push({ p, x: o });
      else if (o.frist && o.frist < i) g.forfalt.push({ p, x: o });
    }
    // Fra v6.22 for alle prosjekter: sluttdatoen avgjør, ikke typen.
    if (p.sluttdato && p.sluttdato < i) g.sluttPassert.push({ p });
    else {
      const fram = T.some(t => t.frist && t.frist >= i) || O.some(o => o.frist && o.frist >= i)
        || (d.aktiviteter || []).some(a => a && (a.datoTil || a.dato || '') >= i);
      if (!fram) g.tomt.push({ p });
    }
  }
  g.forfalt.sort((a, b) => a.x.frist.localeCompare(b.x.frist));
  return g;
}
function gjennomgangTekst(prosjekter, dataPerPid) {
  const g = gjennomgang(prosjekter, dataPerPid);
  const lenke = p => '[' + p.navn + '](' + slug(p.navn) + '.md)';
  const navn = x => x.tittel || x.beskrivelse || '(uten navn)';
  const del = [
    ['Forfalt', g.forfalt, ({ p, x }) => navn(x) + ' (frist ' + x.frist + ') i ' + lenke(p)],
    ['Purr', g.purr, ({ p, x }) => navn(x) + ' (venter på ' + x.venter + ', purr ' + x.purreDato + ') i ' + lenke(p)],
    ['Milepæler der alt er gjort', g.milepaeler, ({ p, x }) => navn(x) + ' i ' + lenke(p)],
    ['Uten frist i over to måneder', g.gamle, ({ p, x }) => navn(x) + ' (lagt inn ' + String(x.opprettet).slice(0, 10) + ') i ' + lenke(p)],
    ['Ingenting planlagt framover', g.tomt, ({ p }) => lenke(p) + ': ingen frister, milepæler eller leveranser fra i dag'],
    ['Sluttdatoen er passert', g.sluttPassert, ({ p }) => lenke(p) + ' (slutt ' + p.sluttdato + ')'],
  ].filter(([, liste]) => liste.length);
  const antall = del.reduce((n, [, liste]) => n + liste.length, 0);
  if (!antall) return '## Til gjennomgang\n\nIngenting å rydde.\n\n';
  return '## Til gjennomgang\n\n'
    + 'Det samme som Oversikt, Gjennomgang i appen: ' + antall + (antall === 1 ? ' punkt' : ' punkter') + '.\n\n'
    + del.map(([tittel, liste, rad]) => '### ' + tittel + '\n\n' + liste.map(x => '- ' + rad(x)).join('\n')).join('\n\n')
    + '\n\n';
}

function oversiktNotat(prosjekter, dataPerPid, innboksAntall, created, grupper) {
  const rad = p => {
    const d = dataPerPid[p.id] || {};
    const apne = (d.todos || []).filter(t => t && !t.fullfort).length
               + (d.oppgaver || []).filter(o => o && !o.fullfort).length;
    const ekstra = [];
    if (p.sluttdato) ekstra.push('slutt ' + p.sluttdato);
    return '- [' + p.navn + '](' + slug(p.navn) + '.md): ' + apne + ' åpne punkter'
      + (ekstra.length ? '; ' + ekstra.join('; ') : '')
      + (p.maal ? '\n  - Mål: ' + p.maal : '');
  };
  // Gruppert etter kategoriene i arbeidsoversikten (v6.22), som i appens sidepanel.
  const deler = grupper.filter(g => g.ps.length).map(g => (g.navn ? '### ' + g.navn + '\n\n' : '') + g.ps.map(rad).join('\n'));
  return frontmatter('Oversikt over Prosjekt-planlegger', created, 'active') + '\n\n'
    + ADVARSEL + '\n\n'
    + '## Prosjekter\n\n' + (deler.join('\n\n') || '- (ingen prosjekter)') + '\n\n'
    + gjennomgangTekst(prosjekter, dataPerPid)
    + '## Status\n\n'
    + '- Sist synket: ' + naa() + '\n'
    + '- Siri-innboks: ' + innboksAntall + (innboksAntall === 1 ? ' fangst' : ' fangster') + ' venter på at appen åpnes\n';
}

// Foreldreløse notater (prosjekt slettet i appen): aldri slett i vaulten,
// merk dem som stale i stedet.
function merkForeldrelose(maal, gyldigeSlugs) {
  if (!existsSync(maal)) return;
  for (const fil of readdirSync(maal)) {
    if (!fil.endsWith('.md') || fil === 'oversikt.md') continue;
    if (gyldigeSlugs.has(fil.replace(/\.md$/, ''))) continue;
    const sti = join(maal, fil);
    const innhold = readFileSync(sti, 'utf8');
    if (/^status: stale$/m.test(innhold)) continue;
    writeFileSync(sti, innhold
      .replace(/^status: .+$/m, 'status: stale')
      .replace(ADVARSEL, ADVARSEL + '\n\n> Prosjektet finnes ikke lenger i Prosjekt-planlegger. Notatet beholdes som historikk.'));
    console.log('merket stale:', fil);
  }
}

// ── Notatlenker (v6.12) ─────────────────────────────────────────────────────
// Koblingen står i vaulten: `planlegger: <prosjekt-id>` i frontmatteren til en
// mappes README.md. Appen får vite om den gjennom køen (type 'notater', kønivå
// 5) og viser en knapp som åpner README-en i Obsidian.

// Frontmatteren i et notat: { fm: teksten mellom ---, kropp: resten }.
function delNotat(tekst) {
  const m = tekst.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  return m ? { fm: m[1], kropp: tekst.slice(m[0].length) } : { fm: '', kropp: tekst };
}
// Én verdi fra frontmatteren, uten anførselstegn og kommentar.
function fmVerdi(fm, navn) {
  const m = fm.match(new RegExp('^' + navn + ':[ \\t]*(.*)$', 'm'));
  if (!m) return null;
  const v = m[1].trim();
  return /^["']/.test(v) ? v.replace(/^(["'])(.*)\1.*$/, '$2') : v.replace(/\s+#.*$/, '');
}
// En liste fra frontmatteren, både som [a, b] og som liste med bindestrek.
function fmListe(fm, navn) {
  const m = fm.match(new RegExp('^' + navn + ':[ \\t]*\\[(.*)\\][ \\t]*$', 'm'));
  if (m) return m[1].split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  const blokk = fm.match(new RegExp('^' + navn + ':[ \\t]*\\r?\\n((?:[ \\t]+-[ \\t]*.*(?:\\r?\\n|$))+)', 'm'));
  if (blokk) return blokk[1].split(/\r?\n/).map(l => l.replace(/^[ \t]+-[ \t]*/, '').trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  const en = fmVerdi(fm, navn);
  return en ? [en] : [];
}
const fmTagger = fm => fmListe(fm, 'tags');

// Docs i Claude (v6.26): et notat kan ha en del med lenker til dokumenter i
// Claude, som appen viser som en knapp ved siden av Obsidian-knappen og som en
// liste på oppsummeringssiden. Det første dokumentet er hoveddokumentet, det
// knappen åpner:
//   ## Docs i Claude
//   - [Tittel](https://claude.ai/artifact/<id>)
// Overskriften kan også være «Docs» eller «Claude Docs», på hvilket nivå som
// helst; delen går til neste overskrift på samme eller høyere nivå. Bare id og
// tittel sendes; appen bygger adressen selv. Andre lenker i delen overses.
const DOCS_OVERSKRIFT = /^(#{1,6})[ \t]+(?:docs(?:[ \t]+i[ \t]+claude)?|claude[ \t]+docs)[ \t]*$/i;
const ARTIFACT_URL = /^https:\/\/claude\.ai\/(?:code\/)?artifact\/(?:[^\/?#\s]*-)?([A-Za-z0-9]{12,40})(?:[\/?#]\S*)?$/;
const MAKS_DOCS = 20;
function docsFra(kropp) {
  const ut = [], sett = new Set();
  let nivå = 0, iKode = false;
  for (const rå of kropp.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(rå)) { iKode = !iKode; continue; }
    if (iKode) continue;
    const h = rå.match(/^(#{1,6})[ \t]+/);
    if (h) {
      const m = rå.trim().match(DOCS_OVERSKRIFT);
      if (m) nivå = m[1].length;
      else if (nivå && h[1].length <= nivå) nivå = 0;
      continue;
    }
    if (!nivå) continue;
    const li = rå.match(/^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?(.*)$/);
    if (!li) continue;
    let tittel = '', url = '';
    const md = li[1].match(/\[([^\]]+)\]\(<?([^)\s>]+)>?(?:[ \t]+["'][^"']*["'])?\)/);
    if (md) { tittel = md[1]; url = md[2]; }
    else {
      const b = li[1].match(/https:\/\/\S+/);
      if (b) { url = b[0].replace(/[).,;:]+$/, ''); tittel = li[1].replace(b[0], '').replace(/^[\s:–-]+|[\s:–-]+$/g, ''); }
    }
    const m = url.match(ARTIFACT_URL);
    if (!m || sett.has(m[1])) continue;
    sett.add(m[1]);
    ut.push({ t: tittel.replace(/\*\*|__|[*`]/g, '').trim().slice(0, 200), id: m[1] });
    if (ut.length >= MAKS_DOCS) break;
  }
  return ut;
}

// Én runde gjennom vaulten (uten OneNote-importen og malene) som finner:
// - koblinger: README.md med planlegger-felt, Map prosjekt-id → sti i vaulten.
//   To README-er med samme id er en feil i vaulten; da sendes ingenting for den.
// - startkort: notater med `startside: true` (v6.17), som blir kort på Start.
// - oversikt: notatet med `oversikt: true` (v6.18), som blir fanene under Oversikt.
//   Overskriftene i `oversikt-uten: [..]` blir ikke faner (v6.19).
// - moter: notater med taggen mote (møtereferat), med dato fra filnavnet
//   (ÅÅÅÅ-MM-DD-…) eller created.
// - docs (v6.26): Map sti → docs-lenkene i notatet (se docsFra), utenom archive/.
function skannVault(vault) {
  const koblinger = new Map(), dobbel = new Set(), startkort = [], moter = [], oversikt = [], docs = new Map();
  const hopp = rel => rel.split('/').some(d => d.startsWith('.')) || rel === 'sources/onenote' || rel === 'templates';
  const gå = rel => {
    let innhold;
    try { innhold = readdirSync(join(vault, rel), { withFileTypes: true }); } catch { return; }
    innhold.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of innhold) {
      const sti = rel ? rel + '/' + e.name : e.name;
      if (hopp(sti)) continue;
      if (e.isDirectory()) { gå(sti); continue; }
      if (!e.name.endsWith('.md')) continue;
      let tekst;
      try { tekst = readFileSync(join(vault, sti), 'utf8'); } catch { continue; }
      const { fm, kropp } = delNotat(tekst);
      if (!fm) continue;
      if (e.name === 'README.md' && rel) {
        const id = fmVerdi(fm, 'planlegger');
        if (id) { if (koblinger.has(id)) dobbel.add(id); else koblinger.set(id, sti); }
      }
      const tittel = fmVerdi(fm, 'title') || e.name.replace(/\.md$/, '');
      if (!sti.startsWith('archive/')) { const d = docsFra(kropp); if (d.length) docs.set(sti, d); }
      if (/^(true|ja|yes)$/i.test(fmVerdi(fm, 'startside') || '')) startkort.push({ sti, tittel, kropp });
      if (/^(true|ja|yes)$/i.test(fmVerdi(fm, 'oversikt') || '')) oversikt.push({ sti, tittel, kropp, uten: fmListe(fm, 'oversikt-uten') });
      if (fmTagger(fm).includes('mote')) {
        const dato = (e.name.match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || (fmVerdi(fm, 'created') || '').slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(dato)) moter.push({ sti, tittel, dato });
      }
    }
  };
  gå('');
  for (const id of dobbel) {
    console.log('advarsel: flere README-er har planlegger: ' + id + ' (' + koblinger.get(id) + ' m.fl.); sender ingen notatlenke for den');
    koblinger.delete(id);
  }
  return { koblinger, startkort, moter, oversikt, docs };
}

// Forespørslene som trengs: for hvert prosjekt der appens lenke ikke er den
// vaulten sier, og der den riktige forespørselen ikke allerede venter i køen.
function notatForesporsler(prosjekter, innboks, koblinger, vaultNavn) {
  const ut = [];
  for (const p of prosjekter) {
    const onsket = koblinger.get(p.id) || null;
    const iAppen = (typeof p.notatSti === 'string' && p.notatSti) ? p.notatSti : null;
    const vaultIAppen = p.notatVault || 'Jobb-hjernen';
    if (onsket === iAppen && (!onsket || vaultIAppen === vaultNavn)) continue;
    // Den nyeste ventende forespørselen for prosjektet er den som gjelder til slutt.
    const ventende = innboks
      .filter(r => r && r.type === 'notater' && r.prosjektId === p.id)
      .sort((a, b) => String(a.opprettet || '').localeCompare(String(b.opprettet || '')))
      .pop();
    if (ventende && (ventende.notatSti || null) === onsket) continue;
    ut.push({ p, notatSti: onsket });
  }
  return ut;
}

async function sendNotatForesporsel(n, token, { p, notatSti }, vaultNavn) {
  const felter = {
    kilde: { stringValue: 'vault-synk' },
    opprettet: { stringValue: new Date().toISOString() },
    type: { stringValue: 'notater' },
    krevNiva: { integerValue: '5' },
    prosjektId: { stringValue: p.id }
  };
  if (notatSti) {
    felter.notatSti = { stringValue: notatSti };
    felter.notatVault = { stringValue: vaultNavn };
  }
  const r = await fetch(
    'https://firestore.googleapis.com/v1/projects/' + n.projectId + '/databases/(default)/documents/brukere/' + n.eierUid + '/innboks',
    { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: felter }) });
  if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + (await r.text()).slice(0, 200));
}

// ── Vaulten på Start (v6.17) ────────────────────────────────────────────────
// Fire slags innhold går til appen gjennom køen (type 'vault', kønivå 7, 8 og 9) og
// lagres i brukere/<uid>/vault/<nøkkel>:
// - kort-<navn>: et notat med `startside: true` i frontmatteren, omgjort til
//   enkle blokker (overskrifter, punkter, avsnitt) med lenker som stier i
//   vaulten. Appen bygger obsidian://-lenkene selv.
// - moter: de fem siste møtereferatene (taggen mote) i mappa til hvert
//   prosjekt som er koblet med planlegger: i README-en.
// - oversikt (v6.18, kønivå 8): notatet med `oversikt: true`, i samme form som
//   et kort. Hver ##-overskrift blir en fane under Oversikt, og et punkt som
//   lenker til README-en til et prosjekt i appen, blir prosjektkortet.
// - docs (v6.26, kønivå 9): docs-lenkene per notat, { notater: [{ sti, docs:
//   [{ t, id }] }] }. En liste og ikke et objekt med stiene som nøkler, så
//   punktum og skråstrek i stiene aldri blir feltnavn i Firestore.
// Bare det som er endret, sendes (sammenlignet med en hash av innholdet), og
// et kort som ikke lenger finnes, tas bort.

// En lenke i et notat, som sti fra roten av vaulten. Null når den peker ut av vaulten.
function løsSti(mappe, href) {
  let h = href.split('#')[0];
  if (!h) return null;
  try { h = decodeURI(h); } catch { /* står som den er */ }
  const sti = h.startsWith('/') ? posix.normalize(h.slice(1)) : posix.normalize(posix.join(mappe, h));
  return sti === '.' || sti === '..' || sti.startsWith('../') ? null : sti;
}

// Tekst med lenker og utheving → deler: { x, s?: sti i vaulten, u?: nettadresse, b?, i? }.
function deler(tekst, mappe) {
  const ut = [];
  const re = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]|\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|(?<![\w*])\*([^*\s](?:[^*]*?[^*\s])?)\*(?![\w*])|(?<!\w)_([^_\s](?:[^_]*?[^_\s])?)_(?!\w)|`([^`]+)`/g;
  const ren = s => { if (s) ut.push({ x: s }); };
  let sist = 0, m;
  while ((m = re.exec(tekst))) {
    ren(tekst.slice(sist, m.index));
    if (m[1] != null) {
      // Wikilenke: Obsidian finner notatet på navnet, så navnet holder som sti.
      const mål = m[1].trim();
      ut.push({ x: (m[2] || mål.split('/').pop()).trim(), s: mål });
    } else if (m[3] != null) {
      const href = m[4].trim().replace(/^<(.*)>$/, '$1').replace(/\s+["'][^"']*["']$/, '');
      if (/^https?:\/\//i.test(href)) ut.push({ x: m[3], u: href });
      else if (/^[a-z][a-z0-9+.-]*:/i.test(href)) ut.push({ x: m[3] });
      else { const s = løsSti(mappe, href); ut.push(s ? { x: m[3], s } : { x: m[3] }); }
    } else if (m[5] != null) ut.push({ x: m[5], b: 1 });
    else if (m[6] != null) ut.push({ x: m[6], i: 1 });
    else if (m[7] != null) ut.push({ x: m[7], i: 1 });
    else if (m[8] != null) ut.push({ x: m[8] });
    sist = re.lastIndex;
  }
  ren(tekst.slice(sist));
  // Ren tekst ved siden av ren tekst slås sammen.
  return ut.reduce((a, d) => {
    const f = a[a.length - 1];
    if (f && Object.keys(f).length === 1 && Object.keys(d).length === 1) f.x += d.x; else a.push(d);
    return a;
  }, []);
}

// Notatets kropp → blokker for kortet. Den første H1 er tittelen og står i
// kortets hode. Kodeblokker, kommentarer og skillestreker tas ikke med.
function tilBlokker(kropp, notatSti) {
  const mappe = posix.dirname(notatSti);
  const blokker = [];
  let iKode = false, iKommentar = false, h1Brukt = false;
  for (const rå of kropp.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(rå)) { iKode = !iKode; continue; }
    if (iKode) continue;
    if (iKommentar) { if (/%%|-->/.test(rå)) iKommentar = false; continue; }
    const t = rå.trim();
    if (!t) continue;
    if (/^(%%|<!--)/.test(t)) { if (!/(%%|-->)\s*$/.test(t.slice(2)) ) iKommentar = true; continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) continue;
    let m;
    if ((m = t.match(/^(#{1,6})\s+(.*)$/))) {
      if (m[1].length === 1 && !h1Brukt) { h1Brukt = true; continue; }
      blokker.push({ t: m[1].length <= 2 ? 'h' : 'u', d: deler(m[2], mappe) });
    } else if ((m = rå.match(/^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(.*)$/))) {
      const bredde = m[1].replace(/\t/g, '    ').length;
      const b = { t: 'li', d: deler(m[2].trim(), mappe) };
      if (bredde) b.n = bredde <= 4 ? 1 : 2;
      blokker.push(b);
    } else if ((m = t.match(/^\*\*([^*]+)\*\*:?$/))) {
      blokker.push({ t: 'u', d: deler(m[1], mappe) });   // en linje med bare fet tekst er en underoverskrift
    } else if (t.startsWith('|')) {
      if (/^\|?[\s:|-]+\|?$/.test(t)) continue;           // skillelinja i en tabell
      blokker.push({ t: 'p', d: deler(t.replace(/^\||\|$/g, '').split('|').map(c => c.trim()).filter(Boolean).join(' · '), mappe) });
    } else {
      blokker.push({ t: 'p', d: deler(t.replace(/^>\s?(\[![^\]]*\][+-]?\s*)?/, ''), mappe) });
    }
  }
  return blokker.filter(b => b.d.length);
}

// Det appen skal ha: Map nøkkel → innhold.
function vaultInnhold(skann, prosjekter, vaultNavn) {
  const ut = new Map();
  for (const k of skann.startkort) {
    const nøkkel = 'kort-' + slug(basename(k.sti, '.md')).slice(0, 60).replace(/-+$/, '');
    if (ut.has(nøkkel)) { console.log('advarsel: to startkort heter ' + nøkkel + '; ' + k.sti + ' sendes ikke'); continue; }
    let blokker = tilBlokker(k.kropp, k.sti);
    while (blokker.length && JSON.stringify(blokker).length > 200000) blokker = blokker.slice(0, Math.floor(blokker.length * 0.8));
    ut.set(nøkkel, { tittel: k.tittel, sti: k.sti, vault: vaultNavn, blokker });
  }
  // Bare ett notat kan være Oversikt; finnes flere, brukes det første (sortert på sti).
  if (skann.oversikt.length) {
    const [o, ...ekstra] = skann.oversikt;
    for (const e of ekstra) console.log('advarsel: flere notater har oversikt: true; ' + e.sti + ' sendes ikke (bruker ' + o.sti + ')');
    // Seksjonene i oversikt-uten (v6.19) står i notatet, men blir ikke faner i appen.
    const uten = new Set(o.uten.map(s => s.toLowerCase()));
    let hopp = false;
    let blokker = tilBlokker(o.kropp, o.sti).filter(b => {
      if (b.t === 'h') hopp = uten.has(b.d.map(x => x.x).join('').trim().toLowerCase());
      return !hopp;
    });
    while (blokker.length && JSON.stringify(blokker).length > 200000) blokker = blokker.slice(0, Math.floor(blokker.length * 0.8));
    ut.set('oversikt', { tittel: o.tittel, sti: o.sti, vault: vaultNavn, blokker });
  }
  const kjente = prosjekter ? new Set(prosjekter.map(p => p.id)) : null;
  const perProsjekt = {};
  for (const [pid, readme] of [...skann.koblinger].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (kjente && !kjente.has(pid)) continue;
    const mappe = posix.dirname(readme) + '/';
    // Bare møter som har vært (planlagte møter har også taggen mote).
    const liste = skann.moter.filter(m => m.sti.startsWith(mappe) && m.dato <= iDag())
      .sort((a, b) => b.dato.localeCompare(a.dato) || a.sti.localeCompare(b.sti))
      .slice(0, 5).map(({ tittel, sti, dato }) => ({ tittel, sti, dato }));
    if (liste.length) perProsjekt[pid] = liste;
  }
  ut.set('moter', { vault: vaultNavn, prosjekter: perProsjekt });
  ut.set('docs', { vault: vaultNavn, notater: [...(skann.docs || new Map())]
    .sort((a, b) => a[0].localeCompare(b[0])).slice(0, 500).map(([sti, docs]) => ({ sti, docs })) });
  return ut;
}

const hashAv = tekst => createHash('sha256').update(tekst).digest('hex').slice(0, 16);

// Forespørslene som trengs: innhold der appen har en annen hash enn vi har nå,
// og fjerning av det appen har som ikke lenger finnes. Det som allerede venter
// i køen, teller som appens.
function vaultForesporsler(onsket, iSkyen, innboks) {
  const ut = [];
  const ventende = nøkkel => innboks
    .filter(r => r && r.type === 'vault' && r.nokkel === nøkkel)
    .sort((a, b) => String(a.opprettet || '').localeCompare(String(b.opprettet || '')))
    .pop();
  const iAppen = nøkkel => {
    const v = ventende(nøkkel);
    if (v) return v.fjern === true ? null : (v.hash || '?');
    const d = iSkyen.find(x => x.id === nøkkel);
    return d ? (d.hash || '?') : null;
  };
  for (const [nøkkel, innhold] of onsket) {
    const json = JSON.stringify(innhold), hash = hashAv(json);
    if (iAppen(nøkkel) !== hash) ut.push({ nøkkel, innhold: json, hash });
  }
  const finnes = new Set([...iSkyen.map(d => d.id), ...innboks.filter(r => r && r.type === 'vault').map(r => r.nokkel)]);
  for (const nøkkel of finnes)
    if (typeof nøkkel === 'string' && !onsket.has(nøkkel) && iAppen(nøkkel) !== null) ut.push({ nøkkel, fjern: true });
  return ut;
}

async function sendVaultForesporsel(n, token, f) {
  const felter = {
    kilde: { stringValue: 'vault-synk' },
    opprettet: { stringValue: new Date().toISOString() },
    type: { stringValue: 'vault' },
    // Oversikt kom i v6.18 (kønivå 8) og docs i v6.26 (kønivå 9): en eldre app
    // kjenner ikke nøkkelen og lar den vente.
    krevNiva: { integerValue: f.nøkkel === 'docs' ? '9' : f.nøkkel === 'oversikt' ? '8' : '7' },
    nokkel: { stringValue: f.nøkkel }
  };
  if (f.fjern) felter.fjern = { booleanValue: true };
  else { felter.innhold = { stringValue: f.innhold }; felter.hash = { stringValue: f.hash }; }
  const r = await fetch(
    'https://firestore.googleapis.com/v1/projects/' + n.projectId + '/databases/(default)/documents/brukere/' + n.eierUid + '/innboks',
    { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: felter }) });
  if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + (await r.text()).slice(0, 200));
}

// ── Hoveddel ────────────────────────────────────────────────────────────────

async function hentAlt() {
  if (DEMO) {
    return {
      prosjekter: [{ id: 'demo1', navn: 'Demo prosjekt Æøå' }, { id: 'demo2', navn: 'Annet demo' }],
      dataPerPid: {
        demo1: {
          todos: [{ tittel: 'Ringe Vålerenga', frist: '2026-08-20', fullfort: false },
                  { tittel: 'Sende utkast', planlagt: '2026-08-18', venter: 'Hilde', purreDato: '2026-08-21', fullfort: false,
                    sjekkliste: [{ tekst: 'Kapittel 1', ferdig: true }, { tekst: 'Kapittel 2', ferdig: false }] },
                  { tittel: 'Ferdig ting', fullfort: true }],
          oppgaver: [{ beskrivelse: 'Skrive rapport', frist: '2026-09-01', fullfort: false }],
          aktiviteter: [{ navn: 'Høstplanlegging', start: '2026-08-01', slutt: '2026-10-01' }]
        },
        demo2: { todos: [], oppgaver: [], aktiviteter: [] }
      },
      innboks: [{ tekst: 'demo-fangst' }]
    };
  }
  if (!existsSync(NOKKEL_STI)) {
    console.log('nokkel.json mangler (' + NOKKEL_STI + '); hopper over. Se SETUP-CLAUDE.md.');
    process.exit(0);
  }
  const n = JSON.parse(readFileSync(NOKKEL_STI, 'utf8'));
  const token = await loggInn(n);
  const bruker = await hentDok(n, token, 'brukere/' + n.eierUid);
  if (!bruker) throw new Error('Fant ikke brukerdokumentet for eierUid ' + n.eierUid);
  const prosjekter = (bruker.prosjekter || []).filter(p => p && p.id && !p.arkivert);
  const dataPerPid = {};
  for (const p of prosjekter)
    dataPerPid[p.id] = await hentDok(n, token, 'brukere/' + n.eierUid + '/prosjekter/' + p.id) || {};
  const innboks = await listSamling(n, token, 'brukere/' + n.eierUid + '/innboks');
  return { prosjekter, dataPerPid, innboks, fangstProsjekt: bruker.fangstProsjekt || null, n, token };
}

// --vault-json: vis innholdet vaulten ville gitt Start, uten å logge inn
// (møtene for alle koblede prosjekter, også dem appen ikke har).
if (arg.includes('--vault-json')) {
  const innhold = vaultInnhold(skannVault(VAULT), null, basename(VAULT));
  await new Promise(ferdig => process.stdout.write(JSON.stringify(Object.fromEntries(innhold), null, 2) + '\n', ferdig));
  process.exit(0);
}

const { prosjekter, dataPerPid, innboks, fangstProsjekt, n, token } = await hentAlt();

if (SOM_JSON) {
  // Vent til alt er skrevet før vi avslutter. Til en pipe skriver Node
  // asynkront, og process.exit() rett etter console.log kuttet utdataene ved
  // 64 KB (eksporten passerte det i desember 2026), så den som leste fikk
  // avkuttet JSON.
  const json = JSON.stringify({ hentet: new Date().toISOString(), prosjekter, dataPerPid, innboks, fangstProsjekt }, null, 2);
  await new Promise(ferdig => process.stdout.write(json + '\n', ferdig));
  process.exit(0);
}

// Notatlenker og innholdet til Start sendes bare mot den ekte vaulten, ikke
// for demo eller annen målmappe. Vaulten leses likevel (ikke i demo), fordi
// kategoriene i eksporten kommer fra arbeidsoversikten (v6.22).
const VAULT_NAVN = basename(VAULT);
const sendNotater = !DEMO && !UTEN_NOTATER && MAAL === STANDARD_MAAL;
const skann = DEMO ? null : skannVault(VAULT);
const notatPlan = skann ? notatForesporsler(prosjekter, innboks, skann.koblinger, VAULT_NAVN) : [];
let vaultPlan = [];
const innholdTilAppen = skann ? vaultInnhold(skann, prosjekter, VAULT_NAVN) : null;
// Kategoriene i eksporten kommer fra arbeidsoversikten, som i appen (v6.22).
const kategorier = kategoriGrupper(prosjekter, innholdTilAppen && innholdTilAppen.get('oversikt') ? innholdTilAppen.get('oversikt').blokker : null);
const kategoriFor = new Map(kategorier.flatMap(g => g.ps.map(p => [p.id, g.navn])));
if (skann) {
  try {
    const iSkyen = await listSamling(n, token, 'brukere/' + n.eierUid + '/vault');
    vaultPlan = vaultForesporsler(innholdTilAppen, iSkyen, innboks);
  } catch (e) {
    console.log('innholdet til Start ble ikke sjekket: ' + e.message);
  }
}
if (TORR) {
  console.log(notatPlan.length ? 'Notatlenker som ville blitt sendt (--torr, ingenting sendt):' : 'Ingen notatlenker å sende.');
  for (const { p, notatSti } of notatPlan) console.log('  ' + p.navn + ' (' + p.id + ') → ' + (notatSti || '(fjern lenken)'));
  console.log(vaultPlan.length ? 'Innhold til appen som ville blitt sendt:' : 'Ikke noe nytt innhold til appen.');
  for (const f of vaultPlan) console.log('  ' + f.nøkkel + (f.fjern ? ' (fjernes)' : ' (' + f.innhold.length + ' tegn)'));
  process.exit(0);
}

mkdirSync(MAAL, { recursive: true });
let endret = 0;
const slugs = new Set();
for (const p of prosjekter) {
  const s = slug(p.navn);
  slugs.add(s);
  if (skrivNotat(join(MAAL, s + '.md'), created => prosjektNotat(p, dataPerPid[p.id] || {}, created, kategoriFor.get(p.id)))) {
    endret++;
    console.log('oppdatert:', s + '.md');
  }
}
skrivNotat(join(MAAL, 'oversikt.md'), created => oversiktNotat(prosjekter, dataPerPid, innboks.length, created, kategorier));
writeFileSync(join(MAAL, 'prosjekt-planlegger-data.json'),
  JSON.stringify({ hentet: new Date().toISOString(), prosjekter, dataPerPid, innboks }, null, 2));
merkForeldrelose(MAAL, slugs);
console.log(naa() + ': synket ' + prosjekter.length + ' prosjekter til ' + MAAL + ' (' + endret + ' endret)');

// Til slutt: notatlenkene appen mangler. En feil her stopper ikke synken.
if (sendNotater) {
  for (const f of notatPlan) {
    try {
      await sendNotatForesporsel(n, token, f, VAULT_NAVN);
      console.log('notatlenke lagt i køen: ' + f.p.navn + ' → ' + (f.notatSti || '(fjernet)'));
    } catch (e) {
      console.log('notatlenke for ' + f.p.navn + ' feilet: ' + e.message);
    }
  }
  for (const f of vaultPlan) {
    try {
      await sendVaultForesporsel(n, token, f);
      console.log('til appen lagt i køen: ' + f.nøkkel + (f.fjern ? ' (fjernes)' : ''));
    } catch (e) {
      console.log('til Start, ' + f.nøkkel + ', feilet: ' + e.message);
    }
  }
}
