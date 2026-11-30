const { execFile } = require('child_process');

// Run an AppleScript. Dynamic values (session ids, commands, keys) are passed
// as argv instead of being spliced into the script source, so quotes,
// backslashes and raw control bytes (ESC, ^C, CR...) reach iTerm untouched.
const runAppleScript = (script, args = []) => {
    return new Promise((resolve, reject) => {
        execFile('osascript', ['-e', script, ...args.map(String)], { maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(stdout.trim());
        });
    });
};

// Script that looks up the session whose id is argv[1] (bound as `s`) and runs
// `body` on it. If no session matches, `fallback` runs instead.
const withSession = (body, fallback = '') => `
on run argv
    set sid to item 1 of argv
    tell application "iTerm"
        try
            repeat with w in windows
                repeat with t in tabs of w
                    repeat with s in sessions of t
                        if ((id of s) as string) is sid then
                            ${body}
                        end if
                    end repeat
                end repeat
            end repeat
        on error
        end try
        ${fallback}
    end tell
end run`;

const sid = (sessionId) => (sessionId && sessionId !== 'undefined') ? String(sessionId) : '';

// Delay between typing text and pressing Enter. Claude Code (and other TUIs)
// treat a large chunk that ends in CR as a paste and keep the CR as a newline,
// so Enter has to arrive as a separate write.
const SUBMIT_DELAY = 0.15;

const iterm = {
    // Get all windows, tabs, and sessions
    getState: async () => {
        const script = `
            set output to ""
            tell application "iTerm"
                try
                    set winCount to count of windows
                    repeat with wIdx from 1 to winCount
                        set w to window wIdx
                        set winId to (id of w) as string
                        set isF to (frontmost of w) as string
                        try
                            set b to bounds of w
                            set output to output & "W:" & winId & ":" & isF & ":" & (item 1 of b) & ":" & (item 2 of b) & ":" & (item 3 of b) & ":" & (item 4 of b) & "\\n"
                        on error
                            set output to output & "W:" & winId & ":" & isF & ":0:0:800:600\\n"
                        end try
                        
                        try
                            set tabCount to count of tabs of w
                            set ct to current tab of w
                            repeat with tIdx from 1 to tabCount
                                set t to tab tIdx of w
                                if t is ct then
                                    set isS to "true"
                                else
                                    set isS to "false"
                                end if
                                set output to output & "T:" & tIdx & ":" & winId & "-" & tIdx & ":" & isS & "\\n"

                                try
                                    set sessCount to count of sessions of t
                                    repeat with sIdx from 1 to sessCount
                                        set s to session sIdx of t
                                        set sessId to (id of s) as string
                                        set sessName to (name of s) as string
                                        set output to output & "S:" & sessId & ":" & sessName & "\\n"
                                    end repeat
                                on error
                                end try
                            end repeat
                        on error
                        end try
                    end repeat
                on error errMsg
                    set output to "ERROR:" & errMsg
                end try
            end tell
            return output
        `;
        try {
            const result = await runAppleScript(script);
            if (result.startsWith('ERROR:')) return [];
            return parseState(result);
        } catch (err) {
            return [];
        }
    },

    // Get content of a specific session (truncated for performance)
    getContent: async (sessionId) => {
        const truncate = `
            if (count of cont) > 5000 then
                return text -5000 thru -1 of cont
            else
                return cont
            end if`;
        const script = withSession(
            `set cont to contents of s
            ${truncate}`,
            `set cont to contents of current session of current window
            ${truncate}`
        );
        try {
            return await runAppleScript(script, [sid(sessionId)]);
        } catch (err) {
            return "";
        }
    },

    // Type `command` into the session, then press Enter as a separate write.
    executeCommand: async (sessionId, command) => {
        const typeAndSubmit = (target) => `
            tell ${target} to write text (item 2 of argv) newline NO
            delay ${SUBMIT_DELAY}
            tell ${target} to write text (character id 13) newline NO
            return "OK"`;
        const script = withSession(typeAndSubmit('s'), typeAndSubmit('current session of current window'));
        return runAppleScript(script, [sid(sessionId), String(command)]);
    },

    newTab: async (windowId) => {
        if (windowId) {
            const script = `
                on run argv
                    tell application "iTerm"
                        repeat with w in windows
                            if ((id of w) as string) is (item 1 of argv) then
                                tell w to create tab with default profile
                                exit repeat
                            end if
                        end repeat
                    end tell
                end run
            `;
            return runAppleScript(script, [windowId]);
        }
        return runAppleScript(`tell application "iTerm" to tell current window to create tab with default profile`);
    },

    switchTab: async (direction) => {
        direction = direction === 'prev' ? 'prev' : 'next';
        const script = `
            tell application "iTerm"
                tell current window
                    set tabCount to count of tabs
                    set ct to current tab
                    repeat with i from 1 to tabCount
                        if tab i is ct then
                            if "${direction}" is "next" then
                                set newIdx to (i mod tabCount) + 1
                            else
                                set newIdx to ((i - 2 + tabCount) mod tabCount) + 1
                            end if
                            select tab newIdx
                            exit repeat
                        end if
                    end repeat
                end tell
            end tell
        `;
        return runAppleScript(script);
    },

    closeTab: async () => {
        const script = `
            tell application "iTerm"
                tell current session of current window
                    close
                end tell
            end tell
        `;
        return runAppleScript(script);
    },

    focus: async (windowId, tabIndex) => {
        if (!windowId) return;
        const script = `
            on run argv
                set tabIdx to (item 2 of argv) as integer
                tell application "iTerm"
                    activate
                    repeat with w in windows
                        if ((id of w) as string) is (item 1 of argv) then
                            select w
                            if tabIdx is not 0 then
                                select tab tabIdx of w
                            end if
                            exit repeat
                        end if
                    end repeat
                end tell
            end run
        `;
        return runAppleScript(script, [windowId, parseInt(tabIndex, 10) || 0]);
    },

    // Set iTerm tab color via escape sequences written to session TTY
    setTabColor: async (sessionId, r, g, b) => {
        if (!sid(sessionId)) return;
        const [R, G, B] = [r, g, b].map(v => Math.max(0, Math.min(255, parseInt(v, 10) || 0)));
        const script = withSession(`
            set ttyPath to tty of s
            do shell script "printf '\\\\033]6;1;bg;red;brightness;${R}\\\\007\\\\033]6;1;bg;green;brightness;${G}\\\\007\\\\033]6;1;bg;blue;brightness;${B}\\\\007' > " & quoted form of ttyPath
            return`);
        return runAppleScript(script, [sid(sessionId)]);
    },

    // Send raw text / control bytes to a session (Ctrl+C, ESC, arrows...). No Enter appended.
    sendKeys: async (sessionId, keys) => {
        const script = withSession(
            `tell s to write text (item 2 of argv) newline NO
            return`,
            `tell current session of current window to write text (item 2 of argv) newline NO`
        );
        return runAppleScript(script, [sid(sessionId), String(keys)]);
    },

    getScreenSize: async () => {
        try {
            const result = await runAppleScript(`tell application "Finder" to get bounds of window of desktop`);
            const parts = result.split(',').map(s => parseInt(s.trim()));
            return { width: parts[2] || 1470, height: parts[3] || 956 };
        } catch {
            return { width: 1470, height: 956 };
        }
    },

    renameSession: async (sessionId, name) => {
        if (!sid(sessionId)) return;
        const script = withSession(`
            set name of s to (item 2 of argv)
            return "OK"`);
        return runAppleScript(script, [sid(sessionId), String(name)]);
    }
};

function parseState(raw) {
    if (!raw) return [];
    const lines = raw.split('\n');
    const state = [];
    let currentWindow = null;
    let currentTab = null;

    lines.forEach(line => {
        if (line.startsWith('W:')) {
            const parts = line.substring(2).split(':');
            const bounds = parts.length >= 6 ? {
                x: parseInt(parts[2]) || 0,
                y: parseInt(parts[3]) || 0,
                w: (parseInt(parts[4]) || 800) - (parseInt(parts[2]) || 0),
                h: (parseInt(parts[5]) || 600) - (parseInt(parts[3]) || 0),
            } : { x: 0, y: 0, w: 800, h: 600 };
            currentWindow = { id: parts[0].trim(), isFront: parts[1] === 'true', tabs: [], bounds };
            state.push(currentWindow);
        } else if (line.startsWith('T:')) {
            const parts = line.substring(2).split(':');
            currentTab = { index: parseInt(parts[0]), id: parts[1], isSelected: parts[2] === 'true', sessions: [] };
            if (currentWindow) currentWindow.tabs.push(currentTab);
        } else if (line.startsWith('S:')) {
            const parts = line.substring(2).split(':');
            const session = { id: parts[0], name: parts.slice(1).join(':').trim() };
            if (currentTab) currentTab.sessions.push(session);
        }
    });
    return state;
}

module.exports = iterm;
