/**
 * my-pi Observability Dashboard — app.js
 *
 * Vanilla JS, no frameworks, no build step.
 * Connects to GET /stream (SSE), maintains in-memory state, renders two views:
 *   - Swimlane: N sessions as parallel columns (default view)
 *   - Single:   one session vertical timeline
 *
 * Defensive throughout: never throws on unexpected/missing payload fields.
 */

"use strict";

// ─── State ────────────────────────────────────────────────────────────────────

/**
 * sessions: Map<session_id, SessionState>
 *
 * SessionState = {
 *   session_id: string,
 *   project: string,
 *   agent: string,
 *   model: string | null,
 *   provider: string | null,
 *   active: boolean,           // false after session_shutdown / not in presence
 *   root: string,              // session_id of the root (main) session
 *   isRoot: boolean,           // true if this session is itself the main session
 *   endedAt: number | null,    // Date.now() when session went non-live; null if live
 *   events: ObsEvent[],        // ordered by seq
 *   totalTokens: number,
 *   totalCostUsd: number | null,
 *   eventCount: number,
 * }
 */
var sessions = new Map();

/** Global event count across all sessions. */
var globalEventCount = 0;

/** Currently selected session_id for Single view. */
var selectedSessionId = null;

/** Current view: 'swimlane' | 'single' */
var currentView = "swimlane";

/**
 * Group-by mode for swimlane: 'root' | 'project' | 'flat'
 * root    = group by root session (default)
 * project = group by project name
 * flat    = one lane per session, no groups (original behaviour)
 */
var groupByMode = "root";

/**
 * Per-session ended-drawer timers.
 * Map<session_id, timeoutId> — when a session goes non-live we set a 15s timer;
 * if it comes back before firing we cancel it.
 */
var endedTimers = new Map();

/** Delay (ms) before a non-live session is moved to the ended drawer. */
var ENDED_DRAWER_DELAY = 15000;

// ─── SSE connection ──────────────────────────────────────────────────────────

var es = null;
var reconnectTimer = null;
var reconnectDelay = 1000; // ms, doubles on each failure up to 30s

function connectSSE() {
  if (es) {
    try { es.close(); } catch (e) { /* ignore */ }
    es = null;
  }

  setConnStatus("connecting");

  try {
    es = new EventSource("/stream");
  } catch (e) {
    scheduleReconnect();
    return;
  }

  es.onopen = function () {
    reconnectDelay = 1000;
    setConnStatus("live");
  };

  es.onmessage = function (evt) {
    if (!evt.data || evt.data.trim() === "") return;
    var ev = safeParseJSON(evt.data);
    if (!ev || typeof ev !== "object") return;
    // Presence frames carry the authoritative set of live (leased) sessions.
    if (ev.type === "__presence") { handlePresence(ev); return; }
    // Clear frame: the collector wiped its data — reset the dashboard.
    if (ev.type === "__clear") { location.reload(); return; }
    ingestEvent(ev);
  };

  es.onerror = function () {
    setConnStatus("error");
    if (es) { try { es.close(); } catch (e) { /* ignore */ } es = null; }
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  setConnStatus("backoff");
  reconnectTimer = setTimeout(function () {
    reconnectTimer = null;
    connectSSE();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 30000);
}

// ─── Presence (lease-based liveness) ────────────────────────────────────────────

function handlePresence(ev) {
  var list = Array.isArray(ev.sessions) ? ev.sessions : [];
  var live = {};
  for (var i = 0; i < list.length; i++) {
    var s = list[i];
    if (!s || !s.session_id) continue;
    live[s.session_id] = s;
  }
  // A session is live iff the collector currently holds its lease. This replaces
  // the old "live until a session_shutdown arrives" heuristic, which left
  // SIGTERM-killed subagents looking immortal.
  sessions.forEach(function (sess, id) {
    var present = live[id];
    var wasActive = sess.active;
    sess.active = !!present;
    if (present) {
      if (present.agent)   sess.agent   = safeStr(present.agent);
      if (present.project) sess.project = safeStr(present.project);
      // Refresh root/isRoot from presence
      if (present.root)     sess.root    = safeStr(present.root);
      if (present.is_root !== undefined) {
        sess.isRoot = present.is_root === true;
      }
    }
    // Track when a session goes non-live for the ended-drawer timer
    if (wasActive && !sess.active) {
      scheduleEndedDrawer(id);
    } else if (!wasActive && sess.active) {
      cancelEndedDrawer(id);
      promoteToLive(id);
    }
    updateLaneHeader(id);
  });
  renderGlobalStats();
  updateSessionSelector();
}

// ─── Ended-drawer timer helpers ──────────────────────────────────────────────

function scheduleEndedDrawer(session_id) {
  // Cancel any existing timer first
  cancelEndedDrawer(session_id);
  var timer = setTimeout(function () {
    endedTimers.delete(session_id);
    moveToEndedDrawer(session_id);
  }, ENDED_DRAWER_DELAY);
  endedTimers.set(session_id, timer);
}

function cancelEndedDrawer(session_id) {
  var existing = endedTimers.get(session_id);
  if (existing !== undefined) {
    clearTimeout(existing);
    endedTimers.delete(session_id);
  }
}

// ─── Event ingestion ──────────────────────────────────────────────────────────

function ingestEvent(ev) {
  var session_id = safeStr(ev.session_id);
  if (!session_id) return;

  // Upsert session state
  var sess = sessions.get(session_id);
  if (!sess) {
    var rootId = safeStr(ev.root) || session_id;
    var isRoot = ev.is_root === true || safeStr(ev.agent) === "main";
    sess = {
      session_id: session_id,
      project: safeStr(ev.project) || session_id.slice(0, 8),
      agent: safeStr(ev.agent) || "main",
      model: null,
      provider: null,
      active: true,
      root: rootId,
      isRoot: isRoot,
      endedAt: null,
      events: [],
      totalTokens: 0,
      totalCostUsd: null,
      eventCount: 0,
    };
    sessions.set(session_id, sess);
    // New session: add to swimlane
    addOrUpdateSwimlane(session_id);
    // Update session selector
    updateSessionSelector();
  }

  // Keep project + agent up to date
  if (ev.project) sess.project = safeStr(ev.project);
  if (ev.agent)   sess.agent   = safeStr(ev.agent);

  // Keep root/isRoot up to date from events
  if (ev.root)     sess.root   = safeStr(ev.root);
  if (ev.is_root !== undefined) {
    sess.isRoot = ev.is_root === true;
  } else if (ev.agent && !sess.isRoot) {
    // Fallback: agent === "main" implies root
    sess.isRoot = safeStr(ev.agent) === "main";
  }

  // Track model/provider from envelope (updated as events arrive)
  if (ev.model)    sess.model    = safeStr(ev.model);
  if (ev.provider) sess.provider = safeStr(ev.provider);

  // Deduplicate by seq (backlog replay may re-send events we already have)
  var seq = typeof ev.seq === "number" ? ev.seq : -1;
  if (seq >= 0) {
    var dup = false;
    for (var i = sess.events.length - 1; i >= 0; i--) {
      if (sess.events[i].seq === seq) { dup = true; break; }
      if (sess.events[i].seq < seq) break; // past the possible duplicate range
    }
    if (dup) return;
  }

  // Insert in seq order (backlog arrives old-first from server; live events arrive in order)
  insertEventSorted(sess.events, ev);
  sess.eventCount++;
  globalEventCount++;

  // Extract rollup data from specific event types
  applyRollup(sess, ev);

  // Handle session lifecycle
  var evType = safeStr(ev.type);
  var wasActive = sess.active;
  if (evType === "session_shutdown") sess.active = false;
  if (evType === "session_start")    sess.active = true;
  // A session can end via an explicit shutdown event (not just by dropping out of
  // presence), so route those transitions into the ended-drawer flow too.
  if (wasActive && !sess.active) {
    scheduleEndedDrawer(session_id);
    updateSessionSelector();
  } else if (!wasActive && sess.active) {
    cancelEndedDrawer(session_id);
    promoteToLive(session_id);
    updateSessionSelector();
  }

  // Render updates
  renderEventInLane(session_id, ev);
  renderGlobalStats();

  // If this session is selected in Single view, append to timeline
  if (currentView === "single" && session_id === selectedSessionId) {
    appendToTimeline(ev);
  }
}

function insertEventSorted(arr, ev) {
  var seq = typeof ev.seq === "number" ? ev.seq : Infinity;
  // Most events arrive in order — fast path: append
  if (arr.length === 0 || arr[arr.length - 1].seq <= seq) {
    arr.push(ev);
    return;
  }
  // Binary-search insert position
  var lo = 0, hi = arr.length;
  while (lo < hi) {
    var mid = (lo + hi) >>> 1;
    if (arr[mid].seq <= seq) lo = mid + 1; else hi = mid;
  }
  arr.splice(lo, 0, ev);
}

function applyRollup(sess, ev) {
  var payload = ev.payload;
  if (!payload || typeof payload !== "object") return;

  var evType = safeStr(ev.type);
  if (evType === "turn_end") {
    if (typeof payload.tokens === "number") sess.totalTokens += payload.tokens;
    if (typeof payload.costUsd === "number") {
      sess.totalCostUsd = (sess.totalCostUsd || 0) + payload.costUsd;
    }
  }
}

// ─── Swimlane rendering ──────────────────────────────────────────────────────

/**
 * Re-render the entire swimlane from scratch using current groupByMode.
 * Called when the group-by mode changes.
 */
function rerenderSwimlane() {
  var container = document.getElementById("swimlane-container");
  if (!container) return;
  container.innerHTML = "";

  // First pass: create all lanes (placed into live area by default)
  sessions.forEach(function (sess, session_id) {
    addOrUpdateSwimlane(session_id);
  });

  // Second pass: sessions that are already ended get retired immediately
  // (drawer when grouped, hidden when flat) — no need to wait for the 15s timer.
  sessions.forEach(function (sess, session_id) {
    if (!sess.active) {
      moveToEndedDrawer(session_id);
    }
  });

  // Third pass: restore event content for all sessions
  sessions.forEach(function (sess, session_id) {
    var eventsDiv = document.getElementById("lane-events-" + session_id);
    if (!eventsDiv) return;
    eventsDiv.innerHTML = "";
    for (var i = 0; i < sess.events.length; i++) {
      var ev = sess.events[i];
      var evType = safeStr(ev.type);
      if (evType === "turn_start") {
        var divider = document.createElement("div");
        divider.className = "turn-divider";
        var turnIdx = (ev.payload && typeof ev.payload.turnIndex === "number")
          ? ev.payload.turnIndex : "?";
        divider.textContent = "turn " + turnIdx;
        eventsDiv.appendChild(divider);
      }
      eventsDiv.appendChild(buildEventRow(ev, true));
    }
    eventsDiv.scrollTop = eventsDiv.scrollHeight;
  });
}

/**
 * Determine which group key to use for a session based on groupByMode.
 */
function getGroupKey(sess) {
  if (groupByMode === "project") return safeStr(sess.project) || "unknown";
  if (groupByMode === "root")    return safeStr(sess.root) || sess.session_id;
  return null; // flat: no grouping
}

/**
 * Get or create a group container element.
 * Returns the group's live-lanes area element (where lanes are placed).
 */
function getOrCreateGroup(groupKey, refSess) {
  var groupId = "group-" + groupKey.replace(/[^a-z0-9_-]/gi, "_");
  var existing = document.getElementById(groupId);
  if (existing) {
    return document.getElementById("group-lanes-" + groupId);
  }

  var container = document.getElementById("swimlane-container");

  var group = document.createElement("div");
  group.className = "lane-group";
  group.id = groupId;
  group.dataset.groupKey = groupKey;

  // Group header
  var header = document.createElement("div");
  header.className = "lane-group-header";
  header.id = "group-header-" + groupId;
  buildGroupHeaderContent(header, groupKey, refSess);
  group.appendChild(header);

  // Live lanes area
  var liveLanes = document.createElement("div");
  liveLanes.className = "lane-group-lanes";
  liveLanes.id = "group-lanes-" + groupId;
  group.appendChild(liveLanes);

  // Ended drawer (collapsed by default)
  var drawer = document.createElement("div");
  drawer.className = "ended-drawer collapsed";
  drawer.id = "group-drawer-" + groupId;

  var drawerToggle = document.createElement("div");
  drawerToggle.className = "ended-drawer-toggle";
  drawerToggle.id = "group-drawer-toggle-" + groupId;
  drawerToggle.innerHTML =
    '<span class="ended-caret">&#9654;</span>' +
    '<span class="ended-label" id="group-drawer-label-' + groupId + '">Ended (0)</span>';
  drawerToggle.addEventListener("click", function () {
    drawer.classList.toggle("collapsed");
  });

  var drawerLanes = document.createElement("div");
  drawerLanes.className = "ended-drawer-lanes";
  drawerLanes.id = "group-drawer-lanes-" + groupId;

  drawer.appendChild(drawerToggle);
  drawer.appendChild(drawerLanes);
  group.appendChild(drawer);

  container.appendChild(group);
  return liveLanes;
}

/**
 * Build/refresh the textual content of a group header.
 */
function buildGroupHeaderContent(header, groupKey, refSess) {
  header.innerHTML = "";

  var title = document.createElement("span");
  title.className = "lane-group-title";

  if (groupByMode === "root") {
    // Try to find the root session
    var rootSess = sessions.get(groupKey);
    var agentLabel = rootSess ? getDisplayAgent(rootSess) : "main";
    var projectLabel = rootSess ? (safeStr(rootSess.project) || groupKey.slice(0, 8))
                                : (refSess ? safeStr(refSess.project) : groupKey.slice(0, 8));
    title.textContent = agentLabel + " · " + projectLabel;
  } else if (groupByMode === "project") {
    title.textContent = groupKey;
  }

  var summary = document.createElement("span");
  summary.className = "lane-group-summary";
  summary.id = "group-summary-" + groupKey.replace(/[^a-z0-9_-]/gi, "_");
  summary.textContent = getGroupSummary(groupKey);

  header.appendChild(title);
  header.appendChild(summary);
}

/**
 * Compute a summary string like "2 live, 3 ended" for a group.
 */
function getGroupSummary(groupKey) {
  var live = 0;
  var ended = 0;
  sessions.forEach(function (sess) {
    if (getGroupKey(sess) !== groupKey) return;
    if (sess.active) live++; else ended++;
  });
  var parts = [];
  if (live > 0)  parts.push(live + " live");
  if (ended > 0) parts.push(ended + " ended");
  return parts.join(", ") || "idle";
}

/**
 * Refresh the group header summary for the group that owns session_id.
 */
function updateGroupHeader(session_id) {
  var sess = sessions.get(session_id);
  if (!sess) return;
  var groupKey = getGroupKey(sess);
  if (!groupKey) return;

  var safeKey = groupKey.replace(/[^a-z0-9_-]/gi, "_");
  var summaryEl = document.getElementById("group-summary-" + safeKey);
  if (summaryEl) summaryEl.textContent = getGroupSummary(groupKey);

  // Also refresh drawer label count
  var groupId = "group-" + safeKey;
  updateDrawerLabel(groupId);
}

/**
 * Refresh the "Ended (N)" label in a group's drawer.
 */
function updateDrawerLabel(groupId) {
  var drawerLanes = document.getElementById("group-drawer-lanes-" + groupId);
  if (!drawerLanes) return;
  var count = drawerLanes.querySelectorAll(".lane").length;
  var labelEl = document.getElementById("group-drawer-label-" + groupId);
  if (labelEl) labelEl.textContent = "Ended (" + count + ")";
}

function addOrUpdateSwimlane(session_id) {
  var emptyEl = document.getElementById("swimlane-empty");
  if (sessions.size > 0 && emptyEl) {
    emptyEl.style.display = "none";
  }

  // Check if lane already exists — if so just update the header
  var existing = document.getElementById("lane-" + session_id);
  if (existing) {
    updateLaneHeader(session_id);
    return;
  }

  var sess = sessions.get(session_id);
  if (!sess) return;

  var lane = document.createElement("div");
  lane.className = "lane" + (sess.isRoot ? " lane-main" : " lane-sub");
  lane.id = "lane-" + session_id;

  var header = buildLaneHeader(sess);
  lane.appendChild(header);

  var eventsDiv = document.createElement("div");
  eventsDiv.className = "lane-events";
  eventsDiv.id = "lane-events-" + session_id;
  lane.appendChild(eventsDiv);

  if (groupByMode === "flat") {
    // Flat: append directly to swimlane-container
    var container = document.getElementById("swimlane-container");
    container.appendChild(lane);
  } else {
    // Grouped: place in the correct group's live-lanes area
    var groupKey = getGroupKey(sess);
    var liveLanesEl = getOrCreateGroup(groupKey, sess);

    if (sess.isRoot && groupByMode === "root") {
      // Pin main session lane first in its group
      liveLanesEl.insertBefore(lane, liveLanesEl.firstChild);
    } else {
      liveLanesEl.appendChild(lane);
    }

    updateGroupHeader(session_id);
  }
}

/**
 * Move a session lane from the live area into the group's ended drawer.
 */
function moveToEndedDrawer(session_id) {
  var lane = document.getElementById("lane-" + session_id);
  if (!lane) return;

  var sess = sessions.get(session_id);
  if (!sess) return;

  if (groupByMode === "flat") {
    // No group drawer in flat mode — retire the done lane by hiding it.
    lane.classList.add("lane-retired");
    return;
  }

  var groupKey = getGroupKey(sess);
  if (!groupKey) return;

  var safeKey = groupKey.replace(/[^a-z0-9_-]/gi, "_");
  var groupId = "group-" + safeKey;
  var drawerLanes = document.getElementById("group-drawer-lanes-" + groupId);
  if (!drawerLanes) return;

  drawerLanes.appendChild(lane);
  updateDrawerLabel(groupId);
  updateGroupHeader(session_id);
}

/**
 * Move a session lane from the ended drawer back into the live area.
 */
function promoteToLive(session_id) {
  var lane = document.getElementById("lane-" + session_id);
  if (!lane) return;

  var sess = sessions.get(session_id);
  if (!sess) return;

  if (groupByMode === "flat") {
    // Flat mode retires done lanes by hiding them — un-hide on revival.
    lane.classList.remove("lane-retired");
    return;
  }

  var groupKey = getGroupKey(sess);
  if (!groupKey) return;

  var safeKey = groupKey.replace(/[^a-z0-9_-]/gi, "_");
  var groupId = "group-" + safeKey;
  var liveLanes = document.getElementById("group-lanes-" + groupId);
  if (!liveLanes) return;

  // Re-pin main sessions at the top
  if (sess.isRoot && groupByMode === "root") {
    liveLanes.insertBefore(lane, liveLanes.firstChild);
  } else {
    liveLanes.appendChild(lane);
  }

  updateDrawerLabel(groupId);
  updateGroupHeader(session_id);
}

function getDisplayAgent(sess) {
  if (!sess) return "agent";
  if (sess.isRoot) return "main";
  var agent = safeStr(sess.agent) || "agent";
  if (/^you are (an? )?(expert )?coding assistant\b/i.test(agent)) return "agent";
  if (agent === "main") return "agent";
  return agent;
}

function buildLaneHeader(sess) {
  var header = document.createElement("div");
  header.className = "lane-header";
  header.id = "lane-header-" + sess.session_id;

  // Agent / role badge
  var agentBadge = document.createElement("span");
  agentBadge.className = "lane-agent-badge" + (sess.isRoot ? " badge-main" : " badge-sub");
  agentBadge.id = "lane-agent-" + sess.session_id;
  agentBadge.textContent = getDisplayAgent(sess);

  var proj = document.createElement("div");
  proj.className = "lane-project";
  proj.appendChild(agentBadge);
  var projText = document.createTextNode(
    (sess.project ? " " + sess.project : "")
  );
  proj.appendChild(projText);

  var meta = document.createElement("div");
  meta.className = "lane-meta";
  meta.textContent = sess.session_id.slice(0, 16) + (sess.model ? " · " + sess.model : "");

  var statusBadge = document.createElement("span");
  statusBadge.className = "lane-status " + (sess.active ? "active" : "inactive");
  statusBadge.id = "lane-status-" + sess.session_id;
  statusBadge.textContent = sess.active ? "live" : "done";

  var tokens = document.createElement("div");
  tokens.className = "lane-tokens";
  tokens.id = "lane-tokens-" + sess.session_id;
  tokens.textContent = formatRollup(sess);

  header.appendChild(proj);
  header.appendChild(meta);
  header.appendChild(statusBadge);
  header.appendChild(tokens);
  return header;
}

function updateLaneHeader(session_id) {
  var sess = sessions.get(session_id);
  if (!sess) return;

  var agentEl = document.getElementById("lane-agent-" + session_id);
  if (agentEl) {
    agentEl.className = "lane-agent-badge" + (sess.isRoot ? " badge-main" : " badge-sub");
    agentEl.textContent = getDisplayAgent(sess);
  }

  var statusEl = document.getElementById("lane-status-" + session_id);
  if (statusEl) {
    statusEl.className = "lane-status " + (sess.active ? "active" : "inactive");
    statusEl.textContent = sess.active ? "live" : "done";
  }

  var tokensEl = document.getElementById("lane-tokens-" + session_id);
  if (tokensEl) {
    tokensEl.textContent = formatRollup(sess);
  }

  if (groupByMode !== "flat") {
    updateGroupHeader(session_id);
  }
}

function formatRollup(sess) {
  var parts = [];
  if (sess.totalTokens > 0) parts.push(sess.totalTokens.toLocaleString() + " tok");
  if (sess.totalCostUsd !== null) parts.push("$" + sess.totalCostUsd.toFixed(4));
  return parts.join("  ") || "";
}

/**
 * Render a single new event into its lane in the swimlane view.
 * For turn_start we insert a divider before the event.
 */
function renderEventInLane(session_id, ev) {
  addOrUpdateSwimlane(session_id);
  updateLaneHeader(session_id);

  var eventsDiv = document.getElementById("lane-events-" + session_id);
  if (!eventsDiv) return;

  var evType = safeStr(ev.type);

  // Turn start: insert a divider in the lane
  if (evType === "turn_start") {
    var divider = document.createElement("div");
    divider.className = "turn-divider";
    var turnIdx = (ev.payload && typeof ev.payload.turnIndex === "number")
      ? ev.payload.turnIndex : "?";
    divider.textContent = "turn " + turnIdx;
    eventsDiv.appendChild(divider);
  }

  var row = buildEventRow(ev, true); // compact=true for swimlane
  eventsDiv.appendChild(row);

  // Auto-scroll to bottom if near-bottom already
  var scrollThreshold = 80;
  var distFromBottom = eventsDiv.scrollHeight - eventsDiv.scrollTop - eventsDiv.clientHeight;
  if (distFromBottom < scrollThreshold) {
    eventsDiv.scrollTop = eventsDiv.scrollHeight;
  }
}

// ─── Single-session timeline ──────────────────────────────────────────────────

function renderFullTimeline(session_id) {
  var container = document.getElementById("timeline-container");
  var emptyEl = document.getElementById("single-empty");
  container.innerHTML = "";

  if (!session_id) {
    emptyEl.style.display = "";
    container.style.display = "none";
    return;
  }

  var sess = sessions.get(session_id);
  if (!sess || sess.events.length === 0) {
    emptyEl.style.display = "";
    container.style.display = "none";
    return;
  }

  emptyEl.style.display = "none";
  container.style.display = "";

  for (var i = 0; i < sess.events.length; i++) {
    var ev = sess.events[i];
    var evType = safeStr(ev.type);
    if (evType === "turn_start") {
      var divider = document.createElement("div");
      divider.className = "turn-divider";
      var turnIdx = (ev.payload && typeof ev.payload.turnIndex === "number")
        ? ev.payload.turnIndex : "?";
      divider.textContent = "turn " + turnIdx;
      container.appendChild(divider);
    }
    container.appendChild(buildEventRow(ev, false)); // compact=false
  }

  container.scrollTop = container.scrollHeight;
}

function appendToTimeline(ev) {
  var container = document.getElementById("timeline-container");
  var emptyEl = document.getElementById("single-empty");

  emptyEl.style.display = "none";
  container.style.display = "";

  var evType = safeStr(ev.type);
  if (evType === "turn_start") {
    var divider = document.createElement("div");
    divider.className = "turn-divider";
    var turnIdx = (ev.payload && typeof ev.payload.turnIndex === "number")
      ? ev.payload.turnIndex : "?";
    divider.textContent = "turn " + turnIdx;
    container.appendChild(divider);
  }

  var row = buildEventRow(ev, false);
  container.appendChild(row);

  var distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  if (distFromBottom < 80) {
    container.scrollTop = container.scrollHeight;
  }
}

// ─── Event row builder ────────────────────────────────────────────────────────

/**
 * Build a DOM element for a single event.
 * compact=true: skip verbose multi-line content (for swimlane columns).
 * compact=false: show full content (for single timeline).
 */
function buildEventRow(ev, compact) {
  var evType = safeStr(ev.type) || "unknown";
  var payload = (ev.payload && typeof ev.payload === "object") ? ev.payload : {};

  var row = document.createElement("div");
  row.className = "event-row ev-" + cssClass(evType);

  // Error variant for tool_result with isError
  if (evType === "tool_result" && payload.isError === true) {
    row.classList.add("tool-error");
  }

  var iconEl = document.createElement("span");
  iconEl.className = "event-icon";
  iconEl.textContent = eventIcon(evType);

  var bodyEl = document.createElement("div");
  bodyEl.className = "event-body";

  var typeLabel = document.createElement("span");
  typeLabel.className = "event-type-label";
  typeLabel.textContent = evType.replace(/_/g, " ");

  bodyEl.appendChild(typeLabel);

  // Per-type content
  var content = buildEventContent(evType, payload, compact);
  if (content) bodyEl.appendChild(content);

  // Meta line: seq + ts
  if (!compact) {
    var meta = document.createElement("div");
    meta.className = "event-meta";
    var parts = [];
    if (typeof ev.seq === "number") parts.push("#" + ev.seq);
    if (typeof ev.ts === "number") parts.push(formatTime(ev.ts));
    if (ev.model) parts.push(safeStr(ev.model));
    meta.textContent = parts.join("  ");
    bodyEl.appendChild(meta);
  }

  row.appendChild(iconEl);
  row.appendChild(bodyEl);
  return row;
}

function buildEventContent(evType, payload, compact) {
  switch (evType) {
    case "session_start":
    case "session_shutdown":
      return textLine("cwd: " + safeStr(payload.cwd) + "  pid: " + safeNum(payload.pid));

    case "agent_start":
      if (payload.systemPromptSnippet) {
        return textLine(truncate(safeStr(payload.systemPromptSnippet), compact ? 60 : 200));
      }
      return null;

    case "agent_end":
      return null;

    case "turn_start":
      return null; // shown as divider

    case "turn_end": {
      var parts = [];
      if (typeof payload.tokens === "number") parts.push(payload.tokens.toLocaleString() + " tok");
      if (typeof payload.costUsd === "number") parts.push("$" + payload.costUsd.toFixed(4));
      return parts.length ? textLine(parts.join("  ")) : null;
    }

    case "user_message":
      return msgPreview(safeStr(payload.textPreview), compact ? 80 : 400, "msg-preview");

    case "assistant_message":
      return msgPreview(safeStr(payload.textPreview), compact ? 80 : 400, "msg-preview");

    case "thinking":
      return msgPreview(safeStr(payload.thinkingPreview), compact ? 60 : 300, "thinking-preview");

    case "tool_call": {
      var el = document.createElement("div");
      var nameLine = document.createElement("div");
      nameLine.className = "event-content";
      nameLine.textContent = safeStr(payload.toolName);
      el.appendChild(nameLine);
      if (!compact && payload.inputJson) {
        var argsEl = document.createElement("div");
        argsEl.className = "args-preview";
        argsEl.textContent = prettyArgs(safeStr(payload.inputJson));
        el.appendChild(argsEl);
      } else if (compact && payload.toolName) {
        // In compact mode just show truncated tool name + brief args hint
        var hint = argsSummary(safeStr(payload.inputJson));
        if (hint) {
          var hintEl = document.createElement("div");
          hintEl.className = "event-content";
          hintEl.style.opacity = "0.6";
          hintEl.textContent = hint;
          el.appendChild(hintEl);
        }
      }
      return el;
    }

    case "tool_result": {
      var el = document.createElement("div");
      var statusLine = document.createElement("div");
      statusLine.className = "event-content";
      var status = payload.isError === true ? "error" : "ok";
      var toolName = safeStr(payload.toolName);
      var dur = typeof payload.durationMs === "number" ? " " + payload.durationMs + "ms" : "";
      statusLine.textContent = toolName + "  " + status + dur;
      el.appendChild(statusLine);
      if (payload.resultPreview) {
        var preview = document.createElement("div");
        preview.className = "result-preview";
        preview.textContent = truncate(safeStr(payload.resultPreview), compact ? 120 : 500);
        el.appendChild(preview);
      }
      return el;
    }

    case "model_change": {
      var from = safeStr(payload.fromModel) || "?";
      var to = safeStr(payload.toModel) || "?";
      return textLine(from + " → " + to);
    }

    case "compaction": {
      var parts = [];
      if (typeof payload.tokensBefore === "number") parts.push("before: " + payload.tokensBefore.toLocaleString());
      if (typeof payload.tokensAfter === "number")  parts.push("after: "  + payload.tokensAfter.toLocaleString());
      return parts.length ? textLine(parts.join("  ")) : null;
    }

    case "branch_nav": {
      var ref = safeStr(payload.ref) || "(unknown)";
      return textLine("branch: " + ref + "  " + safeStr(payload.cwd));
    }

    case "error": {
      var el = document.createElement("div");
      var msg = document.createElement("div");
      msg.className = "event-content";
      msg.style.color = "var(--red)";
      msg.textContent = safeStr(payload.message);
      el.appendChild(msg);
      if (!compact && payload.stack) {
        var stack = document.createElement("div");
        stack.className = "args-preview";
        stack.style.color = "var(--text-muted)";
        stack.textContent = truncate(safeStr(payload.stack), 500);
        el.appendChild(stack);
      }
      if (payload.origin) {
        var origin = document.createElement("div");
        origin.className = "event-meta";
        origin.textContent = "origin: " + safeStr(payload.origin);
        el.appendChild(origin);
      }
      return el;
    }

    case "boot_snapshot":
      return buildBootSnapshot(payload, compact);

    case "custom": {
      var json = "";
      try { json = JSON.stringify(payload, null, compact ? 0 : 2); } catch (e) { json = "[unparseable]"; }
      return textLine(truncate(json, compact ? 80 : 300));
    }

    default:
      return null;
  }
}

// ─── Boot snapshot collapsible ────────────────────────────────────────────────

function buildBootSnapshot(payload, compact) {
  var panel = document.createElement("div");
  panel.className = "boot-snapshot-panel collapsed";

  var head = document.createElement("div");
  head.className = "boot-snapshot-head";

  var caret = document.createElement("span");
  caret.className = "boot-snapshot-caret";
  caret.textContent = "▶"; // right-pointing triangle

  var title = document.createElement("span");
  title.className = "event-content";
  var toolCount = Array.isArray(payload.toolNames) ? payload.toolNames.length : 0;
  var fileCount = Array.isArray(payload.contextFiles) ? payload.contextFiles.length : 0;
  title.textContent = "boot snapshot — " + toolCount + " tools, " + fileCount + " context files";

  head.appendChild(caret);
  head.appendChild(title);

  var body = document.createElement("div");
  body.className = "boot-snapshot-body";

  // System prompt
  if (payload.systemPromptPreview) {
    var promptTitle = document.createElement("div");
    promptTitle.className = "boot-section-title";
    promptTitle.textContent = "System Prompt";
    body.appendChild(promptTitle);

    var promptPre = document.createElement("pre");
    promptPre.className = "boot-prompt-pre";
    promptPre.textContent = safeStr(payload.systemPromptPreview);
    body.appendChild(promptPre);
  }

  // Tool names
  if (Array.isArray(payload.toolNames) && payload.toolNames.length > 0) {
    var toolTitle = document.createElement("div");
    toolTitle.className = "boot-section-title";
    toolTitle.textContent = "Loaded Tools (" + payload.toolNames.length + ")";
    body.appendChild(toolTitle);

    var toolWrap = document.createElement("div");
    payload.toolNames.forEach(function (name) {
      var pill = document.createElement("span");
      pill.className = "tool-pill";
      pill.textContent = safeStr(name);
      toolWrap.appendChild(pill);
    });
    body.appendChild(toolWrap);
  }

  // Context files
  if (Array.isArray(payload.contextFiles) && payload.contextFiles.length > 0) {
    var cfTitle = document.createElement("div");
    cfTitle.className = "boot-section-title";
    cfTitle.textContent = "Context Files (" + payload.contextFiles.length + ")";
    body.appendChild(cfTitle);

    payload.contextFiles.forEach(function (f) {
      var span = document.createElement("span");
      span.className = "ctx-file";
      span.textContent = safeStr(f);
      body.appendChild(span);
    });
  }

  // Ctx keys (raw)
  if (!compact && Array.isArray(payload.ctxKeys) && payload.ctxKeys.length > 0) {
    var ckTitle = document.createElement("div");
    ckTitle.className = "boot-section-title";
    ckTitle.textContent = "Ctx Keys";
    body.appendChild(ckTitle);

    var ckText = document.createElement("div");
    ckText.className = "event-content";
    ckText.textContent = payload.ctxKeys.join(", ");
    body.appendChild(ckText);
  }

  panel.appendChild(head);
  panel.appendChild(body);

  // Toggle collapse on click
  head.addEventListener("click", function () {
    panel.classList.toggle("collapsed");
  });

  return panel;
}

// ─── Global stats bar ─────────────────────────────────────────────────────────

function renderGlobalStats() {
  var totalTokens = 0;
  var totalCost = null;
  var activeSessions = 0;

  sessions.forEach(function (sess) {
    totalTokens += sess.totalTokens;
    if (sess.totalCostUsd !== null) {
      totalCost = (totalCost || 0) + sess.totalCostUsd;
    }
    if (sess.active) activeSessions++;
  });

  setText("stat-sessions", "sessions: " + activeSessions + "/" + sessions.size);
  setText("stat-events", "events: " + globalEventCount);
  setText("stat-tokens", "tokens: " + (totalTokens > 0 ? totalTokens.toLocaleString() : "0"));
  setText("stat-cost", "cost: " + (totalCost !== null ? "$" + totalCost.toFixed(4) : "—"));
}

// ─── Session selector (Single view) ───────────────────────────────────────────

function updateSessionSelector() {
  var sel = document.getElementById("session-select");
  if (!sel) return;

  var currentVal = sel.value;
  // Rebuild options
  sel.innerHTML = '<option value="">— select —</option>';

  sessions.forEach(function (sess, sid) {
    var opt = document.createElement("option");
    opt.value = sid;
    var roleTag = sess.isRoot ? "main" : (sess.agent || "agent");
    var label = roleTag + " · " + (sess.project || "?") + " · " +
      sid.slice(0, 8) + (sess.active ? " (live)" : " (done)");
    opt.textContent = label;
    sel.appendChild(opt);
  });

  // Restore selection if still valid
  if (currentVal && sessions.has(currentVal)) {
    sel.value = currentVal;
  }
}

// ─── View switching ───────────────────────────────────────────────────────────

function switchView(viewName) {
  currentView = viewName;

  document.querySelectorAll(".view-pane").forEach(function (el) {
    el.classList.remove("active");
  });
  document.querySelectorAll(".view-btn").forEach(function (el) {
    el.classList.toggle("active", el.dataset.view === viewName);
  });

  var pane = document.getElementById("view-" + viewName);
  if (pane) pane.classList.add("active");

  if (viewName === "single" && selectedSessionId) {
    renderFullTimeline(selectedSessionId);
  }
}

// ─── Group-by mode switching ──────────────────────────────────────────────────

function switchGroupBy(mode) {
  if (mode === groupByMode) return;
  groupByMode = mode;

  // Update toggle button active state
  document.querySelectorAll(".groupby-btn").forEach(function (btn) {
    btn.classList.toggle("active", btn.dataset.groupby === mode);
  });

  rerenderSwimlane();
}

// ─── Connection status ────────────────────────────────────────────────────────

function setConnStatus(status) {
  var el = document.getElementById("conn-status");
  if (!el) return;
  el.className = "conn-badge conn-" + status;
  el.textContent = status;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function safeStr(val) {
  if (val === null || val === undefined) return "";
  return String(val);
}

function safeNum(val) {
  if (typeof val === "number") return val;
  var n = Number(val);
  return isNaN(n) ? "" : n;
}

function safeParseJSON(str) {
  try { return JSON.parse(str); } catch (e) { return null; }
}

function truncate(str, maxLen) {
  if (!str) return "";
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen) + "…";
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString();
  } catch (e) {
    return String(ts);
  }
}

function cssClass(evType) {
  // Sanitise type for use as CSS class fragment
  return safeStr(evType).replace(/[^a-z0-9_]/g, "_");
}

function setText(id, text) {
  var el = document.getElementById(id);
  if (el) el.textContent = text;
}

function textLine(txt) {
  var div = document.createElement("div");
  div.className = "event-content";
  div.textContent = truncate(txt, 300);
  return div;
}

function msgPreview(text, maxLen, cls) {
  if (!text) return null;
  var div = document.createElement("div");
  div.className = cls;
  div.textContent = truncate(text, maxLen);
  return div;
}

/**
 * Pretty-print JSON args string, with a fallback to raw string.
 * Caps at 1000 chars to avoid massive DOM nodes.
 */
function prettyArgs(inputJson) {
  if (!inputJson) return "";
  var parsed = safeParseJSON(inputJson);
  if (parsed !== null) {
    try {
      var pretty = JSON.stringify(parsed, null, 2);
      return truncate(pretty, 1000);
    } catch (e) { /* fall through */ }
  }
  return truncate(inputJson, 500);
}

/**
 * One-line args summary for compact (swimlane) mode.
 * Extracts first key/value pair as a hint.
 */
function argsSummary(inputJson) {
  if (!inputJson) return "";
  var parsed = safeParseJSON(inputJson);
  if (!parsed || typeof parsed !== "object") return truncate(inputJson, 50);
  var keys = Object.keys(parsed);
  if (keys.length === 0) return "";
  var key = keys[0];
  var val = parsed[key];
  var valStr = typeof val === "string" ? val : JSON.stringify(val);
  return truncate(key + ": " + valStr, 60);
}

/** Map event type to a single character icon. */
function eventIcon(evType) {
  var icons = {
    session_start:    "S",
    session_shutdown: "X",
    agent_start:      "A",
    agent_end:        "a",
    turn_start:       "T",
    turn_end:         "t",
    user_message:     "U",
    assistant_message:"M",
    thinking:         "~",
    tool_call:        "[",
    tool_result:      "]",
    model_change:     "m",
    compaction:       "C",
    branch_nav:       "B",
    error:            "!",
    boot_snapshot:    "b",
    custom:           "?",
  };
  return icons[evType] || "·";
}

// ─── DOM wiring ───────────────────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", function () {
  // View switcher buttons
  document.querySelectorAll(".view-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      switchView(btn.dataset.view || "swimlane");
    });
  });

  // Group-by toggle buttons
  document.querySelectorAll(".groupby-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      switchGroupBy(btn.dataset.groupby || "root");
    });
  });

  // Session selector
  var sel = document.getElementById("session-select");
  if (sel) {
    sel.addEventListener("change", function () {
      selectedSessionId = sel.value || null;
      renderFullTimeline(selectedSessionId);
    });
  }

  // Start SSE
  connectSSE();
});
