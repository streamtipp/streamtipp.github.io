// Provider-Abstraktion. Zwei Wege zum Modell:
//
//   claude-cli  -> ruft die lokal installierte Claude-Code-CLI auf.
//                  Nutzt dein bestehendes Abo, kostet keinen Cent extra.
//   anthropic   -> offizielles SDK mit API-Key. Noetig, wenn die Pipeline
//                  unbeaufsichtigt in GitHub Actions laufen soll.
//
// Beide liefern reinen Text zurueck, damit der Rest der Pipeline nichts
// ueber den Anbieter wissen muss.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './util.mjs';

const MODEL = 'claude-opus-5';

// Den Pfad zur CLI selbst aufloesen, statt auf PATH zu vertrauen.
//
// Grund: Prozesse, die nicht aus einer interaktiven Sitzung stammen, sehen den
// npm-Ordner oft nicht. Das betrifft die Desktop-App, die ueber wscript
// startet, und die Windows-Aufgabenplanung. Beide scheiterten sonst mit
// "claude ist kein Befehl", obwohl die CLI installiert ist.

let zwischenspeicher = null;

export function claudeBinaer() {
  if (zwischenspeicher) return zwischenspeicher;
  if (process.env.CLAUDE_BIN) return (zwischenspeicher = process.env.CLAUDE_BIN);

  const kandidaten = [];
  const füge = (basis, ...teile) => { if (basis) kandidaten.push(path.join(basis, ...teile)); };

  füge(process.env.APPDATA, 'npm', 'claude.cmd');
  füge(process.env.LOCALAPPDATA, 'npm', 'claude.cmd');
  füge(process.env.ProgramFiles, 'nodejs', 'claude.cmd');
  füge(process.env.HOME || process.env.USERPROFILE, '.local', 'bin', 'claude');
  füge(process.env.HOME || process.env.USERPROFILE, '.npm-global', 'bin', 'claude');

  for (const k of kandidaten) {
    try {
      if (fs.existsSync(k)) return (zwischenspeicher = k);
    } catch { /* naechster Kandidat */ }
  }

  // Letzter Versuch: vielleicht steht sie doch im PATH.
  return (zwischenspeicher = 'claude');
}

// Der kostenpflichtige Weg wird nie von allein gewaehlt. Ein vorhandener
// ANTHROPIC_API_KEY reicht ausdruecklich nicht: nur wer CONTENTBOT_LLM
// bewusst auf "anthropic" setzt, erzeugt eine Rechnung. Sonst laeuft alles
// ueber die CLI und damit im bestehenden Abo.

// Die Anmeldung der CLI läuft irgendwann ab. Vom 11. bis 31.10.2026 ist
// deshalb drei Wochen lang kein Artikel entstanden, ohne dass es auffiel: Jeder
// Lauf meldete nur "OAuth session expired" im Protokoll. Jetzt prüfen
// Autopilot und App die Anmeldung ausdrücklich und zeigen sie an.
const ANMELDUNG_FEHLT = /not logged in|please run \/login|failed to authenticate|oauth (session|token)[^"]*expired|could not be refreshed/i;

export function anmeldungsFehler() {
  const e = new Error('Claude ist nicht mehr angemeldet, die Anmeldung ist abgelaufen. In der App auf "Bei Claude anmelden" klicken oder im Terminal "claude auth login" ausführen.');
  e.anmeldung = true;
  return e;
}

// Dauer-Token. Die normale Anmeldung lief zweimal nach zwei bis vier Wochen ab
// (11.10. und 16.11.2026), beide Male standen die Artikel danach wochenlang
// still. "claude setup-token" erzeugt einen Token, der ein Jahr gilt und nicht
// erneuert werden muss. Er liegt außerhalb des Projektordners, damit er nie in
// einen Commit geraten kann, und geht nur an die Claude-Aufrufe des Bots.
const PRIVAT = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Streamtipp');
const DAUERTOKEN = path.join(PRIVAT, 'claude-token.txt');
const TOKEN_FORM = /^sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,400}$/;

function dauerToken() {
  try {
    const t = fs.readFileSync(DAUERTOKEN, 'utf8').trim();
    return TOKEN_FORM.test(t) ? t : '';
  } catch {
    return '';
  }
}

export const dauerTokenVorhanden = () => Boolean(dauerToken());

export function dauerTokenSpeichern(token) {
  // Das Konsolenfenster bricht den langen Token um. Beim Kopieren kommen
  // dadurch Leerzeichen oder Zeilenumbrüche mit, die gehören nicht dazu.
  const t = String(token || '').replace(/\s+/g, '');
  if (!TOKEN_FORM.test(t)) return false;
  fs.mkdirSync(PRIVAT, { recursive: true });
  fs.writeFileSync(DAUERTOKEN, t, { mode: 0o600 });
  anmeldungMerken(false);
  return true;
}

export function dauerTokenLoeschen() {
  try { fs.rmSync(DAUERTOKEN, { force: true }); } catch { /* egal */ }
}

function claudeUmgebung() {
  const t = dauerToken();
  return t ? { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: t } : process.env;
}

// Merkt sich, ob der letzte Claude-Aufruf an der Anmeldung gescheitert ist.
// Die App liest das, auch wenn sie zu dem Zeitpunkt nicht offen war.
const ANMELDE_MARKER = path.join(PRIVAT, 'anmeldung-fehlt.json');

function anmeldungMerken(fehlt) {
  try {
    if (fehlt) {
      fs.mkdirSync(PRIVAT, { recursive: true });
      fs.writeFileSync(ANMELDE_MARKER, JSON.stringify({ seit: new Date().toISOString() }));
    } else {
      fs.rmSync(ANMELDE_MARKER, { force: true });
    }
  } catch { /* egal */ }
}

export function anmeldungFehltSeit() {
  try { return JSON.parse(fs.readFileSync(ANMELDE_MARKER, 'utf8')).seit || null; } catch { return null; }
}

// Fragt die CLI nach ihrem Anmeldestatus. Kostet kein Kontingent.
// Ergebnis: true, false oder null, wenn sich das nicht feststellen lässt.
// Mit Dauer-Token zählt, ob der letzte echte Aufruf geklappt hat.
export function claudeAngemeldet() {
  if (dauerToken()) return Promise.resolve(!anmeldungFehltSeit());
  return new Promise((resolve) => {
    let aus = '';
    let kind;
    try {
      kind = spawn(`"${claudeBinaer()}" auth status`, [], { shell: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => { try { kind.kill(); } catch { /* egal */ } resolve(null); }, 30000);
    kind.stdout.on('data', (d) => { aus += d; });
    kind.on('error', () => { clearTimeout(timer); resolve(null); });
    kind.on('close', () => {
      clearTimeout(timer);
      try { resolve(Boolean(JSON.parse(aus.trim()).loggedIn)); } catch { resolve(null); }
    });
  });
}

export function detectProvider() {
  const explicit = process.env.CONTENTBOT_LLM;
  if (explicit) return explicit;
  return 'claude-cli';
}

export async function complete(prompt, { maxTokens = 16000 } = {}) {
  const provider = detectProvider();
  if (provider === 'claude-cli') return viaCli(prompt);
  if (provider === 'anthropic') return viaSdk(prompt, maxTokens);
  if (provider === 'stub') return viaStub(prompt);
  throw new Error(`Unbekannter Provider: ${provider}`);
}

// --- Weg 1: Claude Code CLI -------------------------------------------------

// Verbrauchszaehler fuer den laufenden Prozess. Die CLI meldet pro Aufruf,
// wie viele Token geflossen sind und was das ueber die API gekostet haette.
// Auf einem Abo wird der Dollarwert nicht abgerechnet, er ist der einzige
// vergleichbare Massstab dafuer, wie stark ein Lauf ins Kontingent greift.

export const verbrauch = {
  aufrufe: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  kostenGegenwert: 0,
};

export function verbrauchText() {
  return (
    `${verbrauch.aufrufe} Aufrufe, ${verbrauch.outputTokens.toLocaleString('de-DE')} Ausgabe-Token, ` +
    `Gegenwert ${verbrauch.kostenGegenwert.toFixed(2)} USD`
  );
}

// Verbrauch eines Laufs an die Historie anhaengen. Daraus schaetzt die App
// spaeter, was ein weiterer Artikel kosten wird, statt mit einem fest
// verdrahteten Wert zu raten.

export async function verbrauchSichern(artikel) {
  if (!verbrauch.aufrufe) return;

  const fs = await import('node:fs');
  const path = await import('node:path');
  const { paths } = await import('./util.mjs');
  const datei = path.join(paths.data, 'verbrauch.json');

  let historie = [];
  try {
    historie = JSON.parse(fs.readFileSync(datei, 'utf8'));
    if (!Array.isArray(historie)) historie = [];
  } catch { /* erste Aufzeichnung */ }

  historie.push({
    zeit: new Date().toISOString(),
    artikel,
    aufrufe: verbrauch.aufrufe,
    outputTokens: verbrauch.outputTokens,
    cacheReadTokens: verbrauch.cacheReadTokens,
    kostenGegenwert: Number(verbrauch.kostenGegenwert.toFixed(4)),
  });

  fs.mkdirSync(paths.data, { recursive: true });
  fs.writeFileSync(datei, JSON.stringify(historie.slice(-500), null, 2) + '\n');
}

// Schaetzung aus der Historie. Ohne Historie die gemessenen Startwerte.
export function schaetzung(historie, anzahl) {
  const brauchbar = (historie || []).filter((e) => e.artikel > 0);
  const artikel = brauchbar.reduce((s, e) => s + e.artikel, 0);

  const proArtikel = artikel >= 3
    ? {
        kosten: brauchbar.reduce((s, e) => s + e.kostenGegenwert, 0) / artikel,
        tokens: brauchbar.reduce((s, e) => s + e.outputTokens, 0) / artikel,
      }
    : { kosten: 0.085, tokens: 4200 };

  return {
    kosten: proArtikel.kosten * anzahl,
    tokens: Math.round(proArtikel.tokens * anzahl),
    proArtikel,
    basis: artikel >= 3 ? `${artikel} gemessene Artikel` : 'Startwerte, noch zu wenig gemessen',
  };
}

// Modell und Aufwand aus config/site.json. Ohne Angabe nimmt die CLI ihren
// eigenen Standard, und der kann sich mit jedem Update aendern. Deshalb fest.
//
// Die Werte landen in einem Shell-Befehl. Darum nur Eintraege aus einer festen
// Liste, alles andere wird ignoriert statt eingesetzt.
const ERLAUBTE_MODELLE = new Set(['sonnet', 'opus', 'fable', 'haiku']);
const ERLAUBTER_AUFWAND = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export function modellEinstellung() {
  let site = {};
  try {
    site = loadConfig('site.json');
  } catch { /* ohne Konfiguration CLI-Standard */ }
  const modell = String(site.modell || '').toLowerCase();
  const aufwand = String(site.aufwand || '').toLowerCase();
  return {
    modell: ERLAUBTE_MODELLE.has(modell) ? modell : null,
    aufwand: ERLAUBTER_AUFWAND.has(aufwand) ? aufwand : null,
  };
}

function cliOptionen() {
  const { modell, aufwand } = modellEinstellung();
  return `${modell ? ` --model ${modell}` : ''}${aufwand ? ` --effort ${aufwand}` : ''}`;
}

// Abschottung des Schreib-Aufrufs. Das Modell verarbeitet fremde Feed-Texte
// und darf deshalb nichts ausser Text zurueckgeben koennen.
//
// Befund vom 14.09.2026: Ohne diese Schalter bekam jeder Artikel-Aufruf den
// vollen Werkzeugkasten von Claude Code, also Bash, PowerShell, Dateien lesen
// und schreiben, Webabruf, und alle claude.ai-Verbindungen des Kontos, darunter
// Gmail mit 29 Werkzeugen. In 173 Protokollen fanden sich 32 Werkzeugaufrufe,
// alle harmlos, aber eine praeparierte Feed-Meldung haette das ausnutzen koennen.
//
//   --tools ""                 kein einziges eingebautes Werkzeug
//   --strict-mcp-config        keine MCP-Server, auch nicht die von claude.ai
//   --setting-sources ""       keine Nutzer- oder Projekteinstellungen, damit
//                              dort freigegebene Rechte nicht greifen
//   --disable-slash-commands   keine Skills
//   --no-session-persistence   keine Protokolle mit Feed-Texten auf der Platte
//   --permission-mode dontAsk  falls doch etwas angefragt wird: ablehnen
//
// Dazu ein frischer, leerer Arbeitsordner pro Aufruf, damit selbst ein Fehler
// in diesen Schaltern nichts Lesbares vorfinden wuerde.
const ABSCHOTTUNG = '--tools "" --strict-mcp-config --setting-sources "" --disable-slash-commands --no-session-persistence --permission-mode dontAsk';

function viaCli(prompt, { pruefen = false } = {}) {
  const bin = claudeBinaer();

  // Unter Windows ist "claude" eine .cmd, die nur ueber die Shell startet.
  // Deshalb ein fertiger Kommandostring statt getrennter Argumente: so
  // bleibt der Aufruf identisch und Node warnt nicht wegen shell + args.
  // Der Prompt geht ueber stdin, nie ueber die Kommandozeile.
  // Zum Prüfen der Anmeldung reicht das kleinste Modell.
  const command = `"${bin}" -p --output-format json ${ABSCHOTTUNG}${pruefen ? ' --model haiku' : cliOptionen()}`;
  const leererOrdner = fs.mkdtempSync(path.join(os.tmpdir(), 'streamtipp-schreiber-'));
  const aufraeumen = () => {
    try { fs.rmSync(leererOrdner, { recursive: true, force: true }); } catch { /* egal */ }
    // Die CLI legt fuer jeden Arbeitsordner einen Projektordner an, auch ohne
    // Protokoll, mit leerem "memory". Nur entfernen, wenn wirklich nichts drin ist.
    try {
      const projekt = path.join(os.homedir(), '.claude', 'projects', leererOrdner.replace(/[^A-Za-z0-9]/g, '-'));
      if (/streamtipp-schreiber-/.test(projekt) && fs.existsSync(projekt)) {
        const inhalt = fs.readdirSync(projekt, { recursive: true }).filter((f) => !fs.statSync(path.join(projekt, f)).isDirectory());
        if (!inhalt.length) fs.rmSync(projekt, { recursive: true, force: true });
      }
    } catch { /* egal */ }
  };

  return new Promise((resolve, reject) => {
    const child = spawn(command, [], {
      shell: true,
      cwd: leererOrdner,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: claudeUmgebung(),
    });
    child.on('close', aufraeumen);

    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });

    child.on('error', (e) => reject(
      new Error(
        `Claude-CLI nicht gefunden (${bin}). ` +
        `Installieren mit: npm install -g @anthropic-ai/claude-code\n${e.message}`
      )
    ));

    child.on('close', (code) => {
      const detail = (err + out).trim();
      if (ANMELDUNG_FEHLT.test(detail)) {
        anmeldungMerken(true);
        return reject(anmeldungsFehler());
      }
      if (/not recognized|nicht gefunden|command not found/i.test(detail)) {
        return reject(new Error(
          `Claude-CLI nicht aufrufbar unter "${bin}". Installieren mit ` +
          'npm install -g @anthropic-ai/claude-code, oder den vollen Pfad in der ' +
          'Umgebungsvariablen CLAUDE_BIN hinterlegen.'
        ));
      }
      if (code !== 0) return reject(new Error(`Claude-CLI Exit ${code}: ${detail || 'ohne Meldung'}`));

      let parsed;
      try {
        parsed = JSON.parse(out.replace(/^﻿/, '').trim());
      } catch {
        return reject(new Error(`Antwort der Claude-CLI ist kein JSON: ${out.slice(0, 200)}`));
      }

      if (parsed.is_error) {
        if (ANMELDUNG_FEHLT.test(String(parsed.result || ''))) {
          anmeldungMerken(true);
          return reject(anmeldungsFehler());
        }
        return reject(new Error(`Claude-CLI meldet Fehler: ${parsed.result || parsed.subtype || 'ohne Angabe'}`));
      }
      anmeldungMerken(false);

      // Zweite Sicherung: Ein reiner Textaufruf hat genau eine Runde und keine
      // abgelehnten Werkzeuge. Alles andere heisst, das Modell hat trotz der
      // Abschottung etwas versucht. Dann wird das Ergebnis nicht verwendet.
      const verweigert = Array.isArray(parsed.permission_denials) ? parsed.permission_denials.length : 0;
      if ((parsed.num_turns && parsed.num_turns > 1) || verweigert) {
        return reject(new Error(`Werkzeugversuch erkannt (${parsed.num_turns} Runden, ${verweigert} abgelehnt), Ergebnis verworfen`));
      }

      const u = parsed.usage || {};
      verbrauch.aufrufe += 1;
      verbrauch.outputTokens += u.output_tokens || 0;
      verbrauch.cacheReadTokens += u.cache_read_input_tokens || 0;
      verbrauch.cacheCreationTokens += u.cache_creation_input_tokens || 0;
      verbrauch.kostenGegenwert += parsed.total_cost_usd || 0;

      const text = String(parsed.result || '').trim();
      if (!text) return reject(new Error('Claude-CLI hat leeren Text geliefert.'));
      resolve(text);
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// Ein winziger echter Aufruf mit dem kleinsten Modell. Nur so lässt sich
// sicher sagen, ob ein frisch eingetragener Token funktioniert.
export async function claudeTesten() {
  try {
    await viaCli('Antworte nur mit dem Wort OK.', { pruefen: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, fehler: err.message };
  }
}

// --- Weg 3: Stub ------------------------------------------------------------
//
// Kein Modell, nur ein festes Geruest. Damit laesst sich die ganze Kette
// testen, ohne Token zu verbrauchen: CONTENTBOT_LLM=stub npm run daily

function viaStub(prompt) {
  const hook = (prompt.match(/<aufhaenger>\s*([\s\S]*?)\s*<\/aufhaenger>/) || [, 'Testthema'])[1];
  const title = hook.slice(0, 60).replace(/[:\n]/g, ' ').trim();
  const filler = Array.from({ length: 12 }, (_, i) =>
    `Absatz ${i + 1} dieses Testtexts dient nur dazu, die Pipeline zu pruefen. ` +
    `Er enthaelt keine echten Aussagen und sollte nie veroeffentlicht werden.`
  );

  return Promise.resolve(`---
title: ${title}
description: Testartikel aus dem Stub-Provider, erzeugt ohne Modellaufruf, ausschliesslich zur Pruefung der Pipeline.
tags: [test, stub, pipeline]
---

${filler.slice(0, 3).join(' ')}

## Worum es geht

${filler.slice(3, 6).join(' ')}

- Ein Beamer gehoert in diese Liste.
- Eine Soundbar ebenfalls.
- Dazu ein Streaming-Stick.

## Was du beachten solltest

${filler.slice(6, 9).join(' ')}

### Ein Detail

${filler.slice(9).join(' ')}`);
}

// --- Weg 2: Anthropic SDK ---------------------------------------------------

async function viaSdk(prompt, maxTokens) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('CONTENTBOT_LLM=anthropic gesetzt, aber kein ANTHROPIC_API_KEY vorhanden.');
  }
  process.stdout.write('[llm]   Achtung: kostenpflichtiger API-Weg aktiv, dieser Lauf wird abgerechnet.\n');

  let Anthropic;
  try {
    ({ default: Anthropic } = await import('@anthropic-ai/sdk'));
  } catch {
    throw new Error('SDK fehlt. Installieren mit: npm install @anthropic-ai/sdk');
  }

  const client = new Anthropic();

  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: maxTokens,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'medium' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    messages: [{ role: 'user', content: prompt }],
  });

  const message = await stream.finalMessage();

  if (message.stop_reason === 'refusal') {
    const why = message.stop_details?.explanation || message.stop_details?.category || 'ohne Angabe';
    throw new Error(`Modell hat die Anfrage abgelehnt (${why}).`);
  }

  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();

  if (!text) throw new Error('SDK hat keinen Text geliefert.');
  return text;
}
