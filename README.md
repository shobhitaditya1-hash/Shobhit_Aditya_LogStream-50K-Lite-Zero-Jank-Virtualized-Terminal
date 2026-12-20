# Log Inspector

A lightweight, dependency-free, dark-themed log viewer for the browser. It streams live server logs at **25 entries per second** and stays smooth with **50,000+ entries** loaded, because only a tiny window of rows (never more than **60 DOM nodes**) exists in the page at any time.

Built with vanilla HTML, CSS and JavaScript. No frameworks, no build step.

## Live Demo

**[Open the live demo](https://YOUR-USERNAME.github.io/log-inspector/)**

![Log Inspector live demo](./screenshots/log_live_demo.png)

## Vercel Link
https://shobhitadityalogstream-50k-lite-zer.vercel.app/

## Features

- **Virtualized scrolling**: constant DOM size regardless of how many logs exist
- **Live streaming** at ~25 logs/second, with Pause / Resume
- **Smart auto-scroll**: sticks to the newest log, releases when you scroll up, and shows a "Jump to Latest" button
- **Level filters**: toggle INFO, WARN, ERROR and DEBUG independently
- **Message search** with highlighted matches, a match counter, and Next / Previous navigation (`Enter` / `Shift+Enter`)
- **Live stats**: Total Logs, Filtered Count and Active DOM Nodes
- **Deterministic mock data** from a seeded random generator, so every run starts with the same history
- Timestamps are displayed in IST (UTC+5:30)

## Project Structure

```
log-inspector/
├── index.html      # mount point (#log-inspector)
├── styles.css      # dark theme and layout
├── app.js          # log generator, virtual scroller, filters, search
└── screenshots/
    └── log_live_demo.png
```

## How It Works (Architecture)

| Piece | Role |
|---|---|
| `logs` | Array of every log entry (each has a precomputed lowercase `searchText`) |
| `filtered` | Array of indexes into `logs` for entries whose level is enabled |
| `matches` | Array of positions inside `filtered` that contain the search query |
| `spacer` | Empty div whose height is `filtered.length * ROW_HEIGHT`, so the scrollbar behaves as if all rows existed |
| `rowLayer` | Holds the real `.log-row` elements and is moved with `translate3d` to the right offset |
| `rows` | The pool of reusable row views |

Key constants in `app.js`: `ROW_HEIGHT = 24`, `OVERSCAN_ROWS = 4`, `MAX_DOM_ROWS = 60`, `STREAM_INTERVAL_MS = 1000 / 25`, `PIN_THRESHOLD_PX = 2`.

---

### Question 01

> Show me how you update `.log-row` elements on scroll. Are you reusing a fixed pool of nodes or re-rendering the visible slice, and how do you guarantee it never goes above 60 nodes even if I zoom out?

**Short answer:** I reuse a pool of nodes. Rows are never re-created on scroll; the same `.log-row` elements are re-pointed at different log entries.

**How it works (`renderRows()`):**

1. On every scroll, `scheduleRender()` queues a single `requestAnimationFrame`, so many scroll events collapse into one render per frame.
2. `renderRows()` works out which slice of `filtered` should be visible, from fixed-height math instead of measuring the DOM:

```js
const first = Math.floor(lastScrollTop / ROW_HEIGHT);
const visible = Math.ceil(viewportHeight / ROW_HEIGHT);
const start = Math.max(0, first - OVERSCAN_ROWS);
let end = Math.min(filtered.length, first + visible + OVERSCAN_ROWS);
if (end - start > MAX_DOM_ROWS) end = start + MAX_DOM_ROWS;   // hard cap
const count = Math.max(0, end - start);
```

3. The whole `rowLayer` is shifted to the slice with one transform, so rows sit at the correct place inside the tall `spacer`:

```js
rowLayer.style.transform = `translate3d(0, ${start * ROW_HEIGHT}px, 0)`;
```

4. The pool (`rows`) is grown or shrunk to exactly `count` nodes (`createRow()` / `rows.pop().el.remove()`). During normal scrolling `count` stays the same, so **no nodes are created or destroyed**.
5. Each pooled row is then rebound to its new entry (`filtered[start + i]`). The text is only rewritten when the row's `logIndex` actually changed, and `setText()` skips the DOM write if the text is already identical. The `is-match` and `is-current` classes are toggled only when their state changes. This keeps DOM writes to a minimum.

**Why it never goes above 60 nodes, even when zooming out:**

- Zooming out makes `viewport.clientHeight` (in CSS pixels) larger. A `ResizeObserver` on the viewport updates `viewportHeight` and triggers a re-render, so the visible row count is recomputed.
- Regardless of how large `visible` becomes, the line `if (end - start > MAX_DOM_ROWS) end = start + MAX_DOM_ROWS` clamps the slice to 60 rows. Since `rows.length` is always set to `count`, the pool can never exceed 60.
- Streaming new logs doesn't add nodes either. `appendLog()` only pushes data into arrays; the DOM is untouched except through `renderRows()`.

**Trade-off (honest note):** at very extreme zoom-out, the viewport can be taller than `60 × 24px = 1440px`. The cap wins over filling the screen, so the bottom of the list may show empty space instead of breaking the 60-node guarantee. At normal zoom levels the pool is small (about 30 nodes in the screenshot above).

---

### Question 02

> While 25 new logs are coming in every second, how does your code know the difference between me scrolling up and your own auto-scroll? Also, how does "Next Match" figure out the exact `scrollTop` when a level filter is turned on?

#### Part A: User scroll vs. auto-scroll

The code keeps a single boolean, `pinned` ("stick to the newest log"), plus `lastScrollTop`, the last scroll position the code knows about.

**Auto-scroll never looks like a user scroll.** When pinned, `renderFrame()` moves the viewport and records that value *before* the browser fires the resulting `scroll` event:

```js
if (pinned) {
  const top = maxScrollTop();
  if (lastScrollTop !== top) {
    viewport.scrollTop = top;
    lastScrollTop = top;       // remember our own move
  }
}
```

When the `scroll` event arrives, `top === lastScrollTop`, so it is not treated as the user scrolling up.

**User scrolling up is detected two ways:**

- `wheel` listener: `if (event.deltaY < 0) pinned = false;` reacts instantly to the mouse wheel / trackpad.
- `scroll` listener: `if (top < lastScrollTop) pinned = false;` catches everything else (scrollbar drag, keyboard, touch), because auto-scroll only ever moves *down*, so any upward movement must come from the user.

**Re-pinning:** the same `scroll` handler sets `pinned = true` when the user scrolls back to within `PIN_THRESHOLD_PX` (2px) of the bottom (`maxScrollTop() - top <= PIN_THRESHOLD_PX`). The **Jump to Latest** button (shown only when `!pinned`) calls `jumpToLatest()`, which sets `pinned = true`.

**While unpinned**, new logs still arrive and the `spacer` grows, but `scrollTop` is not changed, so the rows you are reading stay exactly where they are. The browser does not move `scrollTop` when the content below grows, so no false scroll event is fired.

#### Part B: "Next Match" with a level filter on

Matches are stored as **positions inside the `filtered` list**, not as indexes into the raw `logs` array:

```js
filtered.forEach((logIndex, pos) => {
  if (logs[logIndex].searchText.includes(query)) matches.push(pos);
});
```

- When a level button is toggled, `rebuildFilter()` recomputes `filtered` and immediately calls `rebuildMatches()`. Every match position is therefore always relative to what is currently visible, and `currentMatch` is clamped if the match list shrank. Hidden levels can never be "matched".
- `goToMatch(delta)` steps through `matches` with wrap-around, then calls `revealPosition(pos)`.
- Because every row has the same fixed height, the exact scroll offset is simple arithmetic, with no DOM measuring:

```js
const target = pos * ROW_HEIGHT - (viewportHeight - ROW_HEIGHT) / 2; // centre the row
const top = Math.min(Math.max(target, 0), maxScrollTop());             // clamp
viewport.scrollTop = top;
lastScrollTop = top;
```

- `revealPosition()` first sets `pinned = false` (so live auto-scroll doesn't yank you away from the match) and calls `syncSpacer()` so the scrollable height already matches the filtered list before the offset is computed.
- The current match gets the `is-current` highlight in `renderRows()`, and all other matches get `is-match`.

---

## Tech Stack

HTML5 · CSS3 · Vanilla JavaScript (ES6+), using `requestAnimationFrame`, `ResizeObserver` and CSS transforms.

## License

MIT
