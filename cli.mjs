#!/usr/bin/env node
// dqc-mac — a macOS Discord Quest Completer.
//
// Spawns a tiny dummy .app bundle named exactly like a game Discord detects,
// so Discord sees the game as running and credits PLAY_ON_DESKTOP quests on
// its own. No game install, no token, no client mod.

import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, chmodSync, statSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// Sources are read-only when the app runs from inside its bundle; state, the
// compiled runner and the fake games go to DQC_HOME (set by the app shell).
const HOME = process.env.DQC_HOME ? path.resolve(process.env.DQC_HOME) : ROOT;
const BUILD = path.join(HOME, 'build');
const RUNNER_SRC = path.join(ROOT, 'runner.m');
const RUNNER_BIN = path.join(BUILD, 'runner');
const GAMES_DIR = path.join(HOME, 'games');
const DATA_OUT = path.join(HOME, 'data', 'games.json');
const DATA = existsSync(DATA_OUT) ? DATA_OUT : path.join(ROOT, 'data', 'games.json');
const STATE = path.join(BUILD, 'state.json');
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

const c = (n, s) => `\x1b[${n}m${s}\x1b[0m`;
const dim = s => c(2, s);
const bold = s => c(1, s);
const green = s => c(32, s);
const blue = s => c(36, s);

const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ---------------------------------------------------------------- runner build

const PREBUILT_RUNNER = path.join(ROOT, 'prebuilt-runner');

const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function ensureRunner() {
  mkdirSync(BUILD, { recursive: true });
  const fresh = existsSync(RUNNER_BIN) &&
    (!existsSync(RUNNER_SRC) || statSync(RUNNER_BIN).mtimeMs > statSync(RUNNER_SRC).mtimeMs);
  if (fresh) return;
  if (existsSync(PREBUILT_RUNNER)) {  // shipped inside the app bundle
    copyFileSync(PREBUILT_RUNNER, RUNNER_BIN);
    chmodSync(RUNNER_BIN, 0o755);
    return;
  }
  try {
    execFileSync('clang', ['-fobjc-arc', '-O2', '-framework', 'Cocoa', '-o', RUNNER_BIN, RUNNER_SRC], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    throw new Error('could not compile the dummy game runner — install Xcode Command Line Tools (xcode-select --install)' +
      (e.stderr ? `\n${String(e.stderr).trim()}` : ''));
  }
}

// ---------------------------------------------------------------- game data

function loadGames() {
  if (!existsSync(DATA)) {
    throw new Error(`missing ${path.relative(ROOT, DATA)} — run: node cli.mjs refresh`);
  }
  try {
    return JSON.parse(readFileSync(DATA, 'utf8'));
  } catch (e) {
    throw new Error(`could not read ${path.relative(ROOT, DATA)} (${e.message}) — run: node cli.mjs refresh`);
  }
}

// Discord's mac client indexes every executable name it knows, not only the
// darwin ones (GameStore fills byExecutable with all of e.executables whenever
// isDesktop() is true), so a Windows .exe name is a usable fallback. Prefer what
// the native macOS observer is most likely to report first.
function pickExecutable(game) {
  const exes = game.x.map(e => ({ name: e.n, os: e.os || 'win32', arguments: e.a }));
  return exes.find(e => e.os === 'darwin' && /\.app$/i.test(e.name)) ||
    exes.find(e => e.os === 'darwin') ||
    exes.filter(e => !/launcher/i.test(e.name)).sort((a, b) =>
      (/\//.test(a.name) - /\//.test(b.name)) ||
      (/\.exe$/i.test(b.name) - /\.exe$/i.test(a.name)) ||
      a.name.length - b.name.length)[0] ||
    exes[0];
}

const isMacEntry = exe => exe.os === 'darwin';

function findGame(games, query) {
  const q = query.toLowerCase().trim();
  return games.find(g => g.name.toLowerCase() === q) ||
    games.find(g => g.id === q) ||
    games.find(g => g.name.toLowerCase().includes(q)) ||
    games.find(g => g.name.toLowerCase().replace(/[^a-z0-9]/g, '') === q.replace(/[^a-z0-9]/g, ''));
}

// ---------------------------------------------------------------- launch shape

// How Discord identifies a game depends on how its executable is listed:
//
//   * a macOS entry is a bundle path ("osx64/dota2.app") -> the observed
//     process path is the bundle, so it has to be a real, LaunchServices
//     registered .app;
//   * a Windows entry is a file path ("zenlesszonezero game/zenlesszonezero.exe")
//     -> the observer matches plain processes by path suffix, so an .app wrapper
//     hides it. Such games run as a bare binary at exactly that relative path.
//
// Verified against Discord 0.0.427: a bare /tmp/…/hades.exe logged
// "visibleGame=Hades", while /tmp/…/Hades.app/…/hades.exe logged nothing.
const PLIST = (inner, id, name) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>${inner}</string>
  <key>CFBundleIdentifier</key><string>com.dqc.${id}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>${name}</string>
  <key>CFBundleDisplayName</key><string>${name}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;

function dropRunner(target) {
  if (!existsSync(target) || statSync(target).mtimeMs < statSync(RUNNER_BIN).mtimeMs) {
    copyFileSync(RUNNER_BIN, target);
  }
  chmodSync(target, 0o755);
}

function prepare(game) {
  const exe = pickExecutable(game);
  const raw = exe.name.replace(/^>/, '');
  const extraArgs = exe.arguments ? exe.arguments.split(/\s+/) : [];
  const home = path.join(GAMES_DIR, slug(game.name));

  if (/\.app$/i.test(raw)) {
    const bundleDir = path.join(home, raw);
    const innerName = path.basename(raw, '.app');
    const contents = path.join(bundleDir, 'Contents');
    const macOS = path.join(contents, 'MacOS');
    const binary = path.join(macOS, innerName);
    mkdirSync(macOS, { recursive: true });
    writeFileSync(path.join(contents, 'Info.plist'), PLIST(innerName, slug(game.name), game.name));
    writeFileSync(path.join(contents, 'PkgInfo'), 'APPL????');
    dropRunner(binary);
    try { execFileSync(LSREGISTER, ['-f', bundleDir], { stdio: 'ignore' }); } catch {}
    return { kind: 'bundle', target: bundleDir, binary, extraArgs };
  }

  // Bare process: mirror the entry's path, subdirectories and all, so the
  // observer's path-suffix match sees exactly what the table lists.
  const binary = path.join(home, raw);
  mkdirSync(path.dirname(binary), { recursive: true });
  dropRunner(binary);
  return { kind: 'binary', target: binary, binary, extraArgs };
}

// ---------------------------------------------------------------- run / stop

function readState() {
  try {
    const raw = JSON.parse(readFileSync(STATE, 'utf8'));
    return raw && Array.isArray(raw.games) ? raw : { games: [] };
  } catch {
    return { games: [] };
  }
}

function writeState(s) {
  mkdirSync(BUILD, { recursive: true });
  if (s && s.games && s.games.length) writeFileSync(STATE, JSON.stringify(s, null, 1));
  else if (existsSync(STATE)) rmSync(STATE);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function findPid(binary) {
  try {
    const out = execFileSync('pgrep', ['-f', binary], { encoding: 'utf8' }).trim();
    return out ? parseInt(out.split('\n')[0], 10) : null;
  } catch { return null; }
}

// One entry per running fake game; finished ones are dropped as they are found.
function liveGames() {
  const st = readState();
  const live = st.games.filter(g => pidAlive(g.pid));
  if (live.length !== st.games.length) writeState({ games: live });
  return live;
}

function stopOne(entry) {
  if (pidAlive(entry.pid)) { try { process.kill(entry.pid, 'SIGTERM'); } catch {} }
  try { execFileSync('pkill', ['-f', entry.binary], { stdio: 'ignore' }); } catch {}
}

function awaitDead(pids, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && pids.some(pidAlive)) sleepSync(40);
}

/** No target = stop everything; otherwise stop games matching an id or name. */
function stop(target) {
  const live = liveGames();
  if (!live.length) { console.log(dim('nothing running')); return 0; }
  const byId = target && live.some(g => g.id === target);
  const keep = [];
  let stopped = 0;
  for (const g of live) {
    const hit = !target ||
      (byId ? g.id === target : g.game.toLowerCase().includes(String(target).toLowerCase()));
    if (hit) { stopOne(g); stopped++; } else keep.push(g);
  }
  writeState({ games: keep });
  console.log(dim(keep.length ? `stopped ${stopped}, ${keep.length} still running` : 'stopped'));
  return stopped;
}

function play(game, minutes) {
  ensureRunner();

  // Same game twice would leave an orphaned first process in the observer's
  // list, so stop the previous instance (and wait for it to exit) first.
  const prev = liveGames().filter(g => g.id === game.id);
  if (prev.length) {
    prev.forEach(stopOne);
    awaitDead(prev.map(g => g.pid), 2500);
  }

  const prep = prepare(game);
  const seconds = Math.round(minutes * 60);
  const argv = ['-duration', String(seconds), '-title', game.name, ...prep.extraArgs];
  const startedAt = Date.now();
  let pid;

  if (prep.kind === 'bundle') {
    try {
      execFileSync('open', ['-n', '-g', prep.target, '--args', ...argv], { stdio: 'ignore' });
    } catch (e) {
      throw new Error(`could not launch ${game.name}: ${e.message}`);
    }
    for (let i = 0; i < 60 && !pid; i++) {
      sleepSync(50);
      pid = findPid(prep.binary);
    }
  } else {
    const child = spawn(prep.binary, argv, { detached: true, stdio: 'ignore' });
    child.unref();
    pid = child.pid;
  }

  if (!pid || !pidAlive(pid)) {
    throw new Error(`could not start ${game.name} — the dummy process exited immediately`);
  }

  const entry = {
    game: game.name, id: game.id, pid,
    binary: prep.binary, target: prep.target, kind: prep.kind,
    startedAt, seconds,
  };
  // Same game twice would just restart it; different games stack up.
  const others = liveGames().filter(g => g.id !== game.id);
  writeState({ games: [...others, entry] });
  return entry;
}

function bar(frac, width = 20) {
  const n = Math.max(0, Math.min(width, Math.round(frac * width)));
  return green('█'.repeat(n)) + dim('░'.repeat(width - n));
}

function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function clearLines(n) {
  for (let i = 0; i < n; i++) process.stdout.write('\x1b[1A\x1b[2K');
}

async function watch(firstId) {
  let printed = 0;
  const render = games => {
    clearLines(printed);
    printed = games.length;
    for (const g of games) {
      const el = Date.now() - g.startedAt;
      const left = g.seconds * 1000 - el;
      const mark = g.id === firstId ? blue('▸') : ' ';
      process.stdout.write(`${mark} ${g.game.padEnd(30).slice(0, 30)} ${bar(el / (g.seconds * 1000))} ${fmt(left)} left\n`);
    }
  };

  await new Promise(resolve => {
    let lastCount = -1;
    const tick = () => {
      const games = liveGames();
      if (!games.length) return resolve();
      render(games);
      lastCount = games.length;
      if (lastCount !== printed) printed = lastCount;
    };
    const iv = setInterval(tick, 1000);
    tick();
    process.once('SIGINT', () => { clearInterval(iv); stop(); console.log(); process.exit(0); });
  });
  clearLines(printed);
  console.log(`  ${green('all games finished')}\n`);
}

// ---------------------------------------------------------------- interactive

// Buffered line reader: works for both a TTY and a piped stdin, where readline
// hands over several lines in one chunk and a plain rl.question() drops the rest.
function lineReader(rl) {
  const queue = [];
  const waiters = [];
  rl.on('line', line => {
    const w = waiters.shift();
    if (w) w(line); else queue.push(line);
  });
  return q => {
    if (q) process.stdout.write(q);
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise(r => waiters.push(r));
  };
}

async function pick(games, ask) {
  const pageSize = 15;
  let matches = games;
  let page = 0;
  let query = '';

  console.log();
  console.log(`  ${bold(blue('Discord Quest Completer'))} ${dim('· macOS')}`);
  console.log(`  ${dim(`${games.length} games Discord can detect. Type part of a name to search, or a number to pick.`)}`);

  for (;;) {
    const slice = matches.slice(page * pageSize, page * pageSize + pageSize);
    console.log();
    if (!matches.length) console.log(dim('  no match'));
    slice.forEach((g, i) => {
      const exe = pickExecutable(g);
      const tag = isMacEntry(exe) ? '' : dim('  win-name');
      console.log(`  ${dim(String(page * pageSize + i + 1).padStart(4))}  ${g.name}${tag}`);
    });
    const more = (page + 1) * pageSize < matches.length;
    if (matches.length) {
      console.log(dim(`        ${matches.length} match${matches.length === 1 ? '' : 'es'}${page > 0 ? '  [p]rev' : ''}${more ? '  [n]ext' : ''}  [q]uit`));
    }
    const a = (await ask(dim('\n  › '))).trim();
    if (a === 'q') return null;
    if (a === 'n') { page++; continue; }
    if (a === 'p' ) { if (page > 0) page--; continue; }
    const n = parseInt(a, 10);
    if (!Number.isNaN(n) && String(n) === a && slice[n - page * pageSize - 1]) {
      return slice[n - page * pageSize - 1];
    }
    if (a) { query = a; matches = search(games, query); page = 0; }
  }
}

function search(games, query) {
  const q = query.toLowerCase();
  const exact = [], starts = [], has = [];
  for (const g of games) {
    const name = g.name.toLowerCase();
    if (name === q) exact.push(g);
    else if (name.startsWith(q)) starts.push(g);
    else if (name.includes(q)) has.push(g);
  }
  return [...exact, ...starts, ...has];
}

async function askMinutes(ask) {
  const a = await ask(dim('  run for how many minutes? [15] › '));
  const n = parseFloat(a);
  return Number.isFinite(n) && n > 0 ? n : 15;
}

// ---------------------------------------------------------------- main

export { loadGames, findGame, pickExecutable, isMacEntry, play, stop, readState, writeState, pidAlive, liveGames, DATA, HOME, BUILD, GAMES_DIR, slug };

async function main() {
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name, def) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : def;
};

if (cmd === 'list') {
  const games = loadGames();
  const filter = rest.find(a => !a.startsWith('--'));
  for (const g of games) {
    if (filter && !g.name.toLowerCase().includes(filter.toLowerCase())) continue;
    const exe = pickExecutable(g);
    console.log(`${g.name.padEnd(38)} ${dim(exe.name)}${isMacEntry(exe) ? '' : dim('  (win name)')}`);
  }
} else if (cmd === 'stop') {
  stop(rest.find(a => !a.startsWith('--')));
} else if (cmd === 'status') {
  const games = liveGames();
  if (!games.length) console.log(dim('idle'));
  for (const g of games) {
    console.log(`${g.game}  ${dim('pid')} ${g.pid}  ${fmt(Date.now() - g.startedAt)} / ${fmt(g.seconds * 1000)}  ${dim(g.kind === 'bundle' ? 'app' : 'exe')}`);
  }
} else if (cmd === 'refresh') {
  const res = await fetch('https://discord.com/api/v9/applications/detectable', {
    headers: { 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) { console.error(c(31, `detectable list: HTTP ${res.status}`)); process.exit(1); }
  const all = await res.json();
  const out = [];
  for (const a of all) {
    const exes = (a.executables || []).map(e => ({ n: e.name, os: e.os, ...(e.arguments ? { a: e.arguments } : {}) }));
    if (exes.length) out.push({ id: a.id, name: a.name, x: exes });
  }
  out.sort((x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase()));
  mkdirSync(path.dirname(DATA_OUT), { recursive: true });
  writeFileSync(DATA_OUT, JSON.stringify(out));
  const mac = out.filter(g => g.x.some(e => e.os === 'darwin')).length;
  console.log(`${green('ok')}  ${out.length} games cached (${mac} with native macOS executables)`);
} else if (cmd === 'clean') {
  stop();
  rmSync(GAMES_DIR, { recursive: true, force: true });
  console.log(dim('removed games/'));
} else if (cmd === 'play' || (cmd && !cmd.startsWith('-'))) {
  const games = loadGames();
  const query = cmd === 'play' ? rest.find(a => !a.startsWith('--')) : cmd;
  const game = query && findGame(games, query);
  if (!game) {
    console.error(c(31, `no detectable macOS game matching “${query || ''}”`));
    console.log(dim('try: node dqc-mac/cli.mjs list'));
    process.exit(1);
  }
  const minutes = parseFloat(flag('minutes', '15'));
  const run = play(game, minutes);
  await watch(run.id);
} else {
  const games = loadGames();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const ask = lineReader(rl);
  const game = await pick(games, ask);
  if (!game) { rl.close(); process.exit(0); }
  const minutes = await askMinutes(ask);
  rl.close();
  const run = play(game, minutes);
  await watch(run.id);
}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    console.error(c(31, `✗ ${e.message}`));
    process.exit(1);
  });
}
