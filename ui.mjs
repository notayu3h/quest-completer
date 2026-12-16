// Window-server for Quest Completer.app: one page, one JSON API, no deps.
// The native shell opens http://127.0.0.1:<port>/ and keeps this process alive.

import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync, readdirSync, rmSync,
} from 'node:fs';
import { loadGames, findGame, pickExecutable, isMacEntry, play, stop, liveGames, HOME, slug } from './cli.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT_FILE = path.join(HOME, 'build', 'ui.port');
const SETUP_FILE = path.join(HOME, 'build', 'setup.json');
// 0 = let the kernel pick a free port; the shell reads it from build/ui.port.
const PORT = Number(process.env.DQC_PORT || 0);

const games = loadGames();
const byId = new Map(games.map(g => [g.id, g]));

// ---------------------------------------------------------------- search / state

function search(q, limit = 80) {
  const needle = q.trim().toLowerCase();
  if (!needle) return games.slice(0, limit).map(brief);
  const exact = [], starts = [], has = [];
  for (const g of games) {
    const n = g.name.toLowerCase();
    if (n === needle) exact.push(g);
    else if (n.startsWith(needle)) starts.push(g);
    else if (n.includes(needle)) has.push(g);
    if (exact.length + starts.length >= limit) break;
  }
  return [...exact, ...starts, ...has].slice(0, limit).map(brief);
}

function brief(g) {
  const exe = pickExecutable(g);
  return { id: g.id, name: g.name, exe: exe.name, mac: isMacEntry(exe) };
}

function snapshot() {
  const now = Date.now();
  return {
    games: liveGames().map(g => {
      const elapsed = (now - g.startedAt) / 1000;
      return {
        id: g.id, game: g.game, pid: g.pid, kind: g.kind,
        exe: path.basename(g.binary),
        seconds: g.seconds, elapsed, remaining: Math.max(0, g.seconds - elapsed),
      };
    }),
  };
}

// ---------------------------------------------------------------- setup checks

function findDiscordApp() {
  const home = os.homedir();
  const candidates = [
    '/Applications/Discord.app',
    path.join(home, 'Applications', 'Discord.app'),
    '/Applications/Discord PTB.app',
    '/Applications/Discord Canary.app',
  ];
  for (const p of candidates) if (existsSync(p)) return p;
  // Squirrel install: Discord keeps its real bundle under Application Support.
  for (const name of ['discord', 'discordptb', 'discordcanary']) {
    const base = path.join(home, 'Library', 'Application Support', name);
    try {
      const dirs = readdirSync(base).filter(d => /^app-/i.test(d)).sort().reverse();
      for (const d of dirs) {
        const p = path.join(base, d, 'Discord.app');
        if (existsSync(p)) return p;
      }
    } catch {}
  }
  return null;
}

function discordRunning() {
  try {
    execFileSync('pgrep', ['-x', 'Discord'], { stdio: 'ignore' });
    return true;
  } catch {}
  try {
    // Process name can differ per build; fall back to the main bundle path only
    // (never the Helper processes).
    const out = execFileSync('pgrep', ['-fl', 'Contents/MacOS/Discord'], { encoding: 'utf8' });
    return out.split('\n').some(line => !/Helper/.test(line) && /Contents\/MacOS\/Discord(?:\s|$)/.test(line));
  } catch { return false; }
}

function openExternally(target) {
  const home = os.homedir();
  const map = {
    download: ['https://discord.com/download'],
    discord: null,
    game_activity: ['https://support.discord.com/hc/en-us/articles/7931156448919'],
    folder: [HOME],
  };
  let args;
  if (target === 'discord') {
    const app = findDiscordApp();
    args = app ? [app] : ['-a', 'Discord'];
  } else {
    args = map[target];
  }
  if (!args) return false;
  try {
    const child = spawn('open', args, { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------- detection test

// Plays a real fake game and asks the OS whether it registered the bundle as a
// running application — the exact LaunchServices data Discord's own observer
// reads (NSWorkspace.runningApplications + window). No credentials, no API
// calls, and nothing read from Discord's folder (macOS privacy-protected it).
const TEST_TIMEOUT_MS = 45000;
const TEST_SHOW_MS = 9000;  // keep the fake game up a moment so it can be spotted
let test = null;
let testTimer = null;

function registeredApp(bundleId) {
  try {
    const out = execFileSync('lsappinfo', ['find', `bundleid=${bundleId}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return null;
    const asn = out.split('\n')[0].trim();
    const info = execFileSync('lsappinfo', ['info', asn], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (!info.includes(`bundleID="${bundleId}"`)) return null;
    const pid = Number((info.match(/^\s*pid = (\d+)/m) || [])[1] || 0) || null;
    return { asn, pid, type: (info.match(/type="([^"]+)"/) || [])[1] || null };
  } catch {
    return null;
  }
}

function finishTest() {
  if (testTimer) { clearInterval(testTimer); testTimer = null; }
  if (!test || test.finished) return;
  test.finished = true;
  try { stop(test.gameId); } catch {}
}

function pollTest() {
  if (!test) return null;
  const now = Date.now();
  if (test.phase === 'running') {
    const reg = registeredApp(test.bundleId);
    if (reg && reg.pid) {
      test.phase = 'detected';
      test.detectedAt = now;
      test.stopAt = now + TEST_SHOW_MS;
      test.message = `macOS registered “${test.game}” as a running app — Discord detects games exactly this way.`;
    } else if (now - test.startedAt > TEST_TIMEOUT_MS) {
      test.phase = 'timeout';
      test.message = 'The fake game started but macOS did not register it as an app. Try again, or restart Quest Completer.';
      finishTest();
    }
  } else if (test.phase === 'detected' && now >= test.stopAt) {
    finishTest();
  }
  return testPublic();
}

function testPublic() {
  if (!test) return null;
  return {
    phase: test.phase,
    game: test.game,
    elapsed: (Date.now() - test.startedAt) / 1000,
    timeout: TEST_TIMEOUT_MS / 1000,
    detectedAfter: test.detectedAt ? (test.detectedAt - test.startedAt) / 1000 : null,
    message: test.message,
  };
}

function startTest() {
  if (test && test.phase === 'running') return testPublic();
  const game = games.find(g => g.name === 'Fortnite') || games.find(g => isMacEntry(pickExecutable(g)));
  if (!game) throw new Error('no suitable test game in the catalog');
  test = {
    game: game.name,
    gameId: game.id,
    bundleId: `com.dqc.${slug(game.name)}`,
    startedAt: Date.now(),
    phase: 'running',
    detectedAt: null,
    stopAt: 0,
    finished: false,
    message: null,
  };
  testTimer = setInterval(pollTest, 1000);
  try {
    play(game, 1);
  } catch (e) {
    test.phase = 'error';
    test.message = e.message;
    finishTest();
  }
  return testPublic();
}

// ---------------------------------------------------------------- setup payload

function setupPayload() {
  const app = findDiscordApp();
  let version = null;
  if (app) {
    try {
      version = execFileSync('defaults', ['read', path.join(app, 'Contents', 'Info'), 'CFBundleShortVersionString'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
    } catch {}
  }
  return {
    firstRun: !existsSync(SETUP_FILE),
    completed: existsSync(SETUP_FILE),
    discord: { installed: !!app, path: app, version, running: discordRunning() },
    test: pollTest(),
    runtime: {
      version: process.version,
      bundled: process.env.DQC_BUNDLED_NODE === '1',
      path: process.execPath,
    },
    platform: { os: process.platform, arch: process.arch, release: os.release() },
    catalog: games.length,
  };
}

// ---------------------------------------------------------------- http

const json = (res, body, code = 200) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 64 * 1024) break;
  }
  try { return JSON.parse(body || '{}'); } catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(readFileSync(path.join(ROOT, 'ui.html')));
    }
    if (url.pathname === '/api/search') {
      return json(res, search(url.searchParams.get('q') || ''));
    }
    if (url.pathname === '/api/state') {
      return json(res, snapshot());
    }
    if (url.pathname === '/api/play' && req.method === 'POST') {
      const { id, minutes } = await readBody(req);
      const game = byId.get(id) || findGame(games, String(id || ''));
      if (!game) return json(res, { error: 'unknown game' }, 404);
      const mins = Math.min(240, Math.max(1, Number(minutes) || 15));
      try {
        play(game, mins);
      } catch (e) {
        return json(res, { error: e.message || String(e) }, 500);
      }
      return json(res, snapshot());
    }
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      const { id } = await readBody(req);
      try { stop(id); } catch {}
      return json(res, snapshot());
    }
    if (url.pathname === '/api/setup') {
      return json(res, setupPayload());
    }
    if (url.pathname === '/api/setup/open' && req.method === 'POST') {
      const { target } = await readBody(req);
      openExternally(String(target || 'discord'));
      return json(res, setupPayload());
    }
    if (url.pathname === '/api/setup/test' && req.method === 'POST') {
      try {
        startTest();
      } catch (e) {
        return json(res, { error: e.message || String(e) }, 500);
      }
      return json(res, setupPayload());
    }
    if (url.pathname === '/api/setup/complete' && req.method === 'POST') {
      mkdirSync(path.dirname(SETUP_FILE), { recursive: true });
      writeFileSync(SETUP_FILE, JSON.stringify({ completedAt: new Date().toISOString() }, null, 1));
      return json(res, setupPayload());
    }
    if (url.pathname === '/api/setup/reset' && req.method === 'POST') {
      rmSync(SETUP_FILE, { force: true });
      return json(res, setupPayload());
    }
    res.writeHead(404).end('not found');
  } catch (e) {
    json(res, { error: String(e?.message || e) }, 500);
  }
});

server.on('error', e => {
  process.stderr.write(`engine error: ${e.message}\n`);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  mkdirSync(path.join(HOME, 'build'), { recursive: true });
  writeFileSync(PORT_FILE, String(server.address().port));
  process.stdout.write(`listening on http://127.0.0.1:${server.address().port}/\n`);
});

// The fake games are detached on purpose: closing or restarting the window
// engine must not interrupt a running quest. Quitting the app kills them from
// the native shell (pkill on the games directory).
const shutdown = () => {
  if (testTimer) clearInterval(testTimer);
  try { unlinkSync(PORT_FILE); } catch {}
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
