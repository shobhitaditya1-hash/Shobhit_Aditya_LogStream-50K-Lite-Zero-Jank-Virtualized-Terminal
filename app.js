(function () {
  "use strict";

  const ROW_HEIGHT = 24;
  const OVERSCAN_ROWS = 4;
  const MAX_DOM_ROWS = 60;
  const INITIAL_LOG_COUNT = 50000;
  const STREAM_INTERVAL_MS = 1000 / 25;
  const PIN_THRESHOLD_PX = 2;
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const LEVELS = ["INFO", "WARN", "ERROR", "DEBUG"];

  const SOURCES = ["api-gateway", "auth", "billing", "worker", "db", "cache", "scheduler"];

  const TEMPLATES = {
    INFO: [
      "GET /api/v1/users/{n} 200 {ms}ms",
      "Session refreshed for user {n}",
      "Cache warm-up completed in {ms}ms",
      "Job {n} finished successfully",
    ],
    WARN: [
      "Slow query detected: {ms}ms on orders",
      "Retrying request to payments (attempt 2)",
      "Rate limit at 85% for tenant {n}",
    ],
    ERROR: [
      "Upstream timeout after {ms}ms",
      "Failed to parse payload for event {n}",
      "Connection reset by peer on db-replica-{n}",
    ],
    DEBUG: [
      "Resolved route handler in {ms}us",
      "Feature flag checkout_v2 evaluated to true",
      "Serialized {n} records",
    ],
  };

  function createLogGenerator(seed = 20240601) {
    let state = seed >>> 0;
    let nextId = 1;

    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const pick = (items) => items[Math.floor(random() * items.length)];
    const randomInt = (max) => Math.floor(random() * max) + 1;

    const createEntry = (timestamp) => {
      const roll = random();
      const level = roll < 0.6 ? "INFO" : roll < 0.8 ? "DEBUG" : roll < 0.94 ? "WARN" : "ERROR";
      const message = pick(TEMPLATES[level]).replace(/\{(n|ms)\}/g, (_, key) =>
        String(key === "n" ? randomInt(9000) : randomInt(900)),
      );
      const source = pick(SOURCES);
      return {
        id: nextId++,
        timestamp,
        level,
        source,
        message,
        searchText: `${source} ${message}`.toLowerCase(),
      };
    };

    return {
      createHistory(count, endTime) {
        const entries = new Array(count);
        let timestamp = endTime - count * 3;
        for (let i = 0; i < count; i++) {
          timestamp += randomInt(5);
          entries[i] = createEntry(timestamp);
        }
        return entries;
      },
      createLive() {
        return createEntry(Date.now());
      },
    };
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function formatTime(timestamp) {
    return new Date(timestamp + IST_OFFSET_MS).toISOString().slice(11, 23);
  }

  function mountLogInspector(root) {
    const generator = createLogGenerator();
    const logs = generator.createHistory(INITIAL_LOG_COUNT, Date.now() - 1000);

    const enabledLevels = new Set(LEVELS);
    let filtered = [];
    let query = "";
    let matches = [];
    let currentMatch = -1;
    let paused = false;
    let pinned = true;
    let viewportHeight = 0;
    let lastScrollTop = 0;
    let frameQueued = false;
    let streamTimer;
    let rowLayerStart = -1;
    const rows = [];

    const toolbar = el("header", "li-toolbar");
    const statsBar = el("div", "li-stats");
    const stats = {
      total: el("strong", "li-stat-value", "0"),
      filtered: el("strong", "li-stat-value", "0"),
      dom: el("strong", "li-stat-value", "0"),
    };
    const statLabels = { total: "Total Logs", filtered: "Filtered Count", dom: "Active DOM Nodes" };
    for (const key of Object.keys(stats)) {
      const card = el("div", "li-stat");
      card.append(el("span", "li-stat-label", statLabels[key]), stats[key]);
      statsBar.append(card);
    }
    const streamStatus = el("span", "li-status", "Live");

    const controls = el("div", "li-controls");
    const pauseButton = el("button", "li-button li-button--primary", "Pause");
    pauseButton.type = "button";

    const levelGroup = el("div", "li-levels");
    levelGroup.setAttribute("role", "group");
    levelGroup.setAttribute("aria-label", "Filter by level");
    const levelButtons = new Map();
    for (const level of LEVELS) {
      const button = el("button", `li-level-toggle li-level-toggle--${level.toLowerCase()}`, level);
      button.type = "button";
      button.setAttribute("aria-pressed", "true");
      button.classList.add("is-active");
      levelButtons.set(level, button);
      levelGroup.append(button);
    }

    const searchGroup = el("div", "li-search");
    const searchInput = el("input", "li-input");
    searchInput.type = "search";
    searchInput.placeholder = "Search messages";
    searchInput.setAttribute("aria-label", "Search messages");
    const matchCount = el("span", "li-match-count", "No matches");
    const prevButton = el("button", "li-button", "Previous");
    prevButton.type = "button";
    const nextButton = el("button", "li-button", "Next");
    nextButton.type = "button";
    searchGroup.append(searchInput, matchCount, prevButton, nextButton);

    controls.append(streamStatus, pauseButton, levelGroup, searchGroup);
    toolbar.append(statsBar, controls);

    const columnHeader = el("div", "li-column-header");
    for (const title of ["Time", "Level", "Source", "Message"]) {
      columnHeader.append(el("span", null, title));
    }

    const viewport = el("div", "li-viewport");
    viewport.tabIndex = 0;
    viewport.setAttribute("role", "log");
    viewport.setAttribute("aria-label", "Server logs");
    const spacer = el("div", "li-spacer");
    const rowLayer = el("div", "li-rows");
    viewport.append(spacer, rowLayer);

    const jumpButton = el("button", "li-jump", "Jump to Latest");
    jumpButton.type = "button";

    const shell = el("div", "li-shell");
    shell.append(toolbar, columnHeader, viewport, jumpButton);
    root.replaceChildren(shell);

    const totalHeight = () => filtered.length * ROW_HEIGHT;
    const maxScrollTop = () => Math.max(0, totalHeight() - viewportHeight);

    function renderMatchCount() {
      if (matches.length === 0) {
        setText(matchCount, query ? "No matches" : "");
        return;
      }
      setText(
        matchCount,
        currentMatch < 0 ? `${matches.length} matches` : `${currentMatch + 1} / ${matches.length}`,
      );
    }

    function rebuildMatches() {
      matches = [];
      if (query) {
        filtered.forEach((logIndex, pos) => {
          if (logs[logIndex].searchText.includes(query)) matches.push(pos);
        });
      }
      if (matches.length === 0) currentMatch = -1;
      else if (currentMatch >= matches.length) currentMatch = matches.length - 1;
      renderMatchCount();
    }

    function rebuildFilter() {
      const next = [];
      logs.forEach((entry, i) => {
        if (enabledLevels.has(entry.level)) next.push(i);
      });
      filtered = next;
      rebuildMatches();
    }

    function appendLog(entry) {
      logs.push(entry);
      if (!enabledLevels.has(entry.level)) return;
      filtered.push(logs.length - 1);
      if (query && entry.searchText.includes(query)) {
        matches.push(filtered.length - 1);
        renderMatchCount();
      }
    }

    function syncSpacer() {
      spacer.style.height = `${totalHeight()}px`;
    }

    function createRow() {
      const rowEl = el("div", "log-row");
      const time = el("span", "li-cell li-time");
      const level = el("span", "li-level");
      const source = el("span", "li-cell li-source");
      const message = el("span", "li-cell li-message");
      rowEl.append(time, level, source, message);
      return {
        el: rowEl,
        time,
        level,
        source,
        message,
        logIndex: -1,
        levelClass: "",
        isMatch: false,
        isCurrent: false,
      };
    }

    function renderRows() {
      const first = Math.floor(lastScrollTop / ROW_HEIGHT);
      const visible = Math.ceil(viewportHeight / ROW_HEIGHT);
      const start = Math.max(0, first - OVERSCAN_ROWS);
      let end = Math.min(filtered.length, first + visible + OVERSCAN_ROWS);
      if (end - start > MAX_DOM_ROWS) end = start + MAX_DOM_ROWS;
      const count = Math.max(0, end - start);

      if (rowLayerStart !== start) {
        rowLayer.style.transform = `translate3d(0, ${start * ROW_HEIGHT}px, 0)`;
        rowLayerStart = start;
      }

      while (rows.length > count) {
        rows.pop().el.remove();
      }
      while (rows.length < count) {
        const view = createRow();
        rows.push(view);
        rowLayer.append(view.el);
      }

      const currentPos = currentMatch >= 0 ? matches[currentMatch] : -1;
      rows.forEach((view, i) => {
        const pos = start + i;
        const logIndex = filtered[pos];
        const entry = logs[logIndex];
        if (view.logIndex !== logIndex) {
          setText(view.time, formatTime(entry.timestamp));
          setText(view.source, entry.source);
          setText(view.message, entry.message);
          const levelClass = `li-level li-level--${entry.level.toLowerCase()}`;
          if (view.levelClass !== levelClass) {
            view.level.className = levelClass;
            view.levelClass = levelClass;
          }
          setText(view.level, entry.level);
          view.logIndex = logIndex;
        }
        const isMatch = query !== "" && entry.searchText.includes(query);
        if (view.isMatch !== isMatch) {
          view.el.classList.toggle("is-match", isMatch);
          view.isMatch = isMatch;
        }
        const isCurrent = pos === currentPos;
        if (view.isCurrent !== isCurrent) {
          view.el.classList.toggle("is-current", isCurrent);
          view.isCurrent = isCurrent;
        }
      });
    }

    function updateStats() {
      setText(stats.total, logs.length.toLocaleString());
      setText(stats.filtered, filtered.length.toLocaleString());
      setText(stats.dom, rows.length.toString());
      setText(streamStatus, paused ? "Paused" : "Live");
      setText(pauseButton, paused ? "Resume" : "Pause");
      pauseButton.classList.toggle("li-button--primary", paused);
      streamStatus.classList.toggle("is-paused", paused);
      jumpButton.classList.toggle("is-visible", !pinned);
    }

    function renderFrame() {
      frameQueued = false;
      syncSpacer();
      if (pinned) {
        const top = maxScrollTop();
        if (lastScrollTop !== top) {
          viewport.scrollTop = top;
          lastScrollTop = top;
        }
      }
      renderRows();
      updateStats();
    }

    function scheduleRender() {
      if (frameQueued) return;
      frameQueued = true;
      requestAnimationFrame(renderFrame);
    }

    function revealPosition(pos) {
      pinned = false;
      syncSpacer();
      const target = pos * ROW_HEIGHT - (viewportHeight - ROW_HEIGHT) / 2;
      const top = Math.min(Math.max(target, 0), maxScrollTop());
      viewport.scrollTop = top;
      lastScrollTop = top;
      scheduleRender();
    }

    function goToMatch(delta) {
      if (matches.length === 0) return;
      if (currentMatch < 0) {
        currentMatch = delta > 0 ? 0 : matches.length - 1;
      } else {
        currentMatch = (currentMatch + delta + matches.length) % matches.length;
      }
      renderMatchCount();
      revealPosition(matches[currentMatch]);
    }

    function jumpToLatest() {
      pinned = true;
      scheduleRender();
    }

    function startStream() {
      streamTimer = window.setInterval(() => {
        appendLog(generator.createLive());
        scheduleRender();
      }, STREAM_INTERVAL_MS);
    }

    function stopStream() {
      if (streamTimer !== undefined) window.clearInterval(streamTimer);
      streamTimer = undefined;
    }

    pauseButton.addEventListener("click", () => {
      paused = !paused;
      if (paused) stopStream();
      else startStream();
      scheduleRender();
    });

    for (const [level, button] of levelButtons) {
      button.addEventListener("click", () => {
        if (enabledLevels.has(level)) {
          if (enabledLevels.size === 1) return;
          enabledLevels.delete(level);
        } else {
          enabledLevels.add(level);
        }
        button.setAttribute("aria-pressed", String(enabledLevels.has(level)));
        button.classList.toggle("is-active", enabledLevels.has(level));
        rebuildFilter();
        scheduleRender();
      });
    }

    searchInput.addEventListener("input", () => {
      query = searchInput.value.trim().toLowerCase();
      currentMatch = -1;
      rebuildMatches();
      scheduleRender();
    });

    searchInput.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      goToMatch(event.shiftKey ? -1 : 1);
      scheduleRender();
    });

    nextButton.addEventListener("click", () => goToMatch(1));
    prevButton.addEventListener("click", () => goToMatch(-1));
    jumpButton.addEventListener("click", jumpToLatest);

    viewport.addEventListener(
      "wheel",
      (event) => {
        if (event.deltaY < 0) pinned = false;
      },
      { passive: true },
    );

    viewport.addEventListener(
      "scroll",
      () => {
        const top = viewport.scrollTop;
        if (top < lastScrollTop) pinned = false;
        else if (maxScrollTop() - top <= PIN_THRESHOLD_PX) pinned = true;
        lastScrollTop = top;
        scheduleRender();
      },
      { passive: true },
    );

    const resizeObserver = new ResizeObserver(() => {
      viewportHeight = viewport.clientHeight;
      scheduleRender();
    });
    resizeObserver.observe(viewport);

    viewportHeight = viewport.clientHeight;
    rebuildFilter();
    startStream();
    scheduleRender();
  }

  mountLogInspector(document.getElementById("log-inspector"));
})();
