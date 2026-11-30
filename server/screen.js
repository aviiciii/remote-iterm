// Runs server/screen.py (iTerm2 Python API) as a long-lived child process and
// exposes getScreen(sessionId) -> styled screen + cursor, or null when the
// helper isn't available (no venv, Python API disabled...). Callers fall back
// to AppleScript plain text in that case.
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const readline = require('readline');

const PYTHON = path.join(__dirname, '.venv', 'bin', 'python');
const SCRIPT = path.join(__dirname, 'screen.py');
const LINES = parseInt(process.env.REMOTE_ITERM_LINES, 10) || 500; // rows incl. scrollback (~6.5KB/update deflated)
const TIMEOUT_MS = 2000;
const RETRY_MS = 15000;

let child = null;
let ready = false;
let nextId = 1;
let retryAt = 0;
const pending = new Map();

function failAll(err) {
    for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(err);
    }
    pending.clear();
}

function start() {
    if (child || Date.now() < retryAt) return;
    if (!fs.existsSync(PYTHON)) {
        retryAt = Infinity;
        console.log('Styled screen: disabled (server/.venv missing), using AppleScript text');
        return;
    }
    child = spawn(PYTHON, [SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'] });
    ready = false;

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.ready) {
            ready = true;
            console.log('Styled screen: connected to iTerm2 Python API');
            return;
        }
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.screen);
        else p.reject(new Error(msg.error));
    });
    child.stderr.on('data', (d) => console.error('[screen.py]', d.toString().trim()));
    child.on('exit', (code) => {
        console.log(`Styled screen: helper exited (${code}), retrying in ${RETRY_MS / 1000}s`);
        child = null;
        ready = false;
        retryAt = Date.now() + RETRY_MS;
        failAll(new Error('screen helper exited'));
    });
    child.on('error', () => {}); // 'exit' handles cleanup
}

// Resolves to a screen object, or null if the helper is unavailable / failed.
async function getScreen(sessionId) {
    start();
    if (!child || !ready) return null;
    const id = nextId++;
    const session = sessionId && sessionId !== 'undefined' ? String(sessionId) : null;
    try {
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error('timeout'));
            }, TIMEOUT_MS);
            pending.set(id, { resolve, reject, timer });
            child.stdin.write(JSON.stringify({ id, session, lines: LINES }) + '\n');
        });
    } catch {
        return null;
    }
}

// Plain text of a screen (soft-wrapped rows joined), for copy / alerts / fallback consumers.
function screenToText(screen) {
    let out = '';
    screen.lines.forEach((row, i) => {
        out += row.r.map(r => r.t).join('');
        if (!row.w && i < screen.lines.length - 1) out = out.replace(/\s+$/, '') + '\n';
    });
    return out.replace(/\s+$/, '');
}

start();

module.exports = { getScreen, screenToText };
