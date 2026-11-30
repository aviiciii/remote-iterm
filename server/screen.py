"""Styled screen reader for remote-iterm.

AppleScript only exposes a session's plain text. iTerm2's Python API also gives
per-cell styles (colors, bold, faint...) and the real cursor position, which the
phone needs to show things like Claude Code's dim suggestion text and where the
cursor actually is.

Protocol: newline-delimited JSON over stdin/stdout.
  request:  {"id": 1, "session": "<GUID or null for current>", "lines": 150}
  response: {"id": 1, "ok": true, "screen": {...}} | {"id": 1, "ok": false, "error": "..."}

screen = {
  "lines":  [{"r": [run, ...], "w": 1?}, ...],  # w=1: soft-wrapped, continues on next row
  "cursor": {"row": i, "col": j} | null,       # col: UTF-16 offset into the row's text (JS indexing)
  "cols":   <terminal width>
}
run = {"t": text, "fg": "#rrggbb" | 0-255, "bg": ..., "b": 1, "f": 1, "i": 1, "u": 1, "v": 1}
       (b=bold f=faint i=italic u=underline v=inverse; keys omitted when off/default)

Requires iTerm2 > Settings > General > Magic > "Enable Python API".
"""

import asyncio
import json
import sys

import iterm2
from iterm2 import api_pb2
from iterm2.util import CoordRange, Point, WindowedCoordRange

HARD_EOL = api_pb2.LineContents.Continuation.Value("CONTINUATION_HARD_EOL")


def color(style, prefix):
    """Encode fg/bg color of a CellStyle proto: '#rrggbb', palette index, or None (default)."""
    if style.HasField(prefix + "Rgb"):
        c = getattr(style, prefix + "Rgb")
        return "#%02x%02x%02x" % (c.red, c.green, c.blue)
    if style.HasField(prefix + "Standard"):
        return getattr(style, prefix + "Standard")
    return None  # alternate (default / reversed default) or unset


def style_key(style):
    if style is None:
        return {}
    k = {}
    fg, bg = color(style, "fg"), color(style, "bg")
    if fg is not None:
        k["fg"] = fg
    if bg is not None:
        k["bg"] = bg
    for flag, name in (("b", "bold"), ("f", "faint"), ("i", "italic"), ("u", "underline"), ("v", "inverse")):
        if getattr(style, name, False):
            k[flag] = 1
    return k


def u16len(text):
    """Length in UTF-16 code units, i.e. JavaScript string indexing."""
    return len(text.encode("utf-16-le")) // 2


def encode_line(line, cursor_x=None):
    """Turn a LineContents proto into runs. Returns (row, cursor_col_or_None)."""
    # Expand per-cell code point counts and styles (both run-length encoded).
    cell_lens = []
    for cppc in line.code_points_per_cell:
        cell_lens.extend([cppc.num_code_points] * cppc.repeats)
    styles = []
    for st in line.style:
        styles.extend([st] * st.repeats)

    cps = list(line.text)  # Python str indexes by code point, matching num_code_points
    runs = []
    offset = 0
    out_len = 0
    cursor_col = None
    for x, n in enumerate(cell_lens):
        if cursor_x is not None and x == cursor_x:
            cursor_col = out_len
        text = "".join(cps[offset:offset + n])
        offset += n
        if n == 0:
            continue  # right half of a wide character
        text = text.replace("\x00", " ")
        key = style_key(styles[x] if x < len(styles) else None)
        if runs and runs[-1][1] == key:
            runs[-1][0].append(text)
        else:
            runs.append([[text], key])
        out_len += u16len(text)
    if cursor_x is not None and cursor_col is None:
        cursor_col = out_len + max(0, cursor_x - len(cell_lens))

    row = {"r": [dict(t="".join(parts), **key) for parts, key in runs]}
    if line.continuation != HARD_EOL:
        row["w"] = 1
    return row, cursor_col


async def read_screen(connection, app, session_id, want_lines):
    session = app.get_session_by_id(session_id) if session_id else None
    if session is None and session_id:
        await app.async_refresh()  # session created after we connected
        session = app.get_session_by_id(session_id)
    if session is None:
        if session_id:
            raise LookupError("session not found")
        window = app.current_terminal_window
        if window is None:
            raise LookupError("no window")
        session = window.current_tab.current_session

    async with iterm2.Transaction(connection):
        info = await session.async_get_line_info()
        total = info.scrollback_buffer_height + info.mutable_area_height
        count = min(want_lines, total)
        first = info.overflow + total - count
        rng = WindowedCoordRange(CoordRange(Point(0, first), Point(0, first + count)))
        resp = await iterm2.rpc.async_get_screen_contents(connection, session.session_id, rng, True)

    buf = resp.get_buffer_response
    if buf.status != api_pb2.GetBufferResponse.Status.Value("OK"):
        raise RuntimeError(api_pb2.GetBufferResponse.Status.Name(buf.status))

    start = buf.windowed_coord_range.coord_range.start.y
    cursor_row = buf.cursor.y - start
    lines, cursor = [], None
    for i, line in enumerate(buf.contents):
        row, col = encode_line(line, buf.cursor.x if i == cursor_row else None)
        if col is not None:
            cursor = {"row": i, "col": col}
        lines.append(row)
    return {"lines": lines, "cursor": cursor, "cols": session.grid_size.width}


async def main(connection):
    app = await iterm2.async_get_app(connection)
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader(limit=1 << 20)
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)

    def reply(obj):
        sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()

    reply({"ready": True})
    while True:
        raw = await reader.readline()
        if not raw:
            return  # parent closed stdin
        try:
            req = json.loads(raw)
        except ValueError:
            continue
        try:
            screen = await read_screen(connection, app, req.get("session"), int(req.get("lines") or 150))
            reply({"id": req.get("id"), "ok": True, "screen": screen})
        except Exception as e:  # report and keep serving
            reply({"id": req.get("id"), "ok": False, "error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    iterm2.run_until_complete(main)
