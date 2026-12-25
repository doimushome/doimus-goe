"use strict";

const { GoeApi, mapGoeData } = require("./goe-api");
const { discoverGoe } = require("./goe-discovery");

// doimus-goe — local integration for go-eCharger EV chargers. It uses the
// charger's local HTTP API v2 (enabled in the go-e app): reads /api/status
// and writes /api/set. No account or cloud service is involved.

const MIN_POLL_MS = 5000;
const MAX_POLL_CONFIG_MS = 300000;
const DEFAULT_POLL_MS = 10000;
const MAX_BACKOFF_MS = 120000;
const ACTION_DISCOVERY_BUDGET_MS = 12000;
const START_DISCOVERY_BUDGET_MS = 20000;

const CAPABILITIES = [
  "on", "online", "outlet_in_use", "connector_status", "charging", "error",
  "error_code", "power", "current", "voltage", "session_energy_wh",
  "lifetime_energy_kwh", "max_current", "min_current", "max_current_limit",
  "board_temperature", "case_temperature", "wifi_rssi", "grid_power",
  "solar_power", "battery_power", "firmware_version",
];

const UI_DESCRIPTOR = {
  sections: [
    {
      title: "EV Charger",
      rows: [
        { type: "toggle", key: "on", label: "Charging" },
        {
          type: "stepper",
          key: "max_current",
          label: "Max current",
          min_key: "min_current",
          max_key: "max_current_limit",
          step: 1,
          unit: "A",
        },
        { type: "value", key: "connector_status", label: "Status" },
        { type: "value", key: "power", label: "Power", unit: "W" },
        { type: "value", key: "session_energy_wh", label: "Session energy", unit: "Wh" },
        { type: "value", key: "current", label: "Current", unit: "A" },
        { type: "value", key: "voltage", label: "Voltage", unit: "V" },
        { type: "value", key: "lifetime_energy_kwh", label: "Lifetime energy", unit: "kWh" },
        { type: "value", key: "board_temperature", label: "Board temperature", unit: "°C" },
        { type: "value", key: "case_temperature", label: "Case temperature", unit: "°C" },
        { type: "value", key: "grid_power", label: "Grid power", unit: "W" },
        { type: "value", key: "solar_power", label: "Solar power", unit: "W" },
        { type: "value", key: "battery_power", label: "Battery power", unit: "W" },
        { type: "value", key: "wifi_rssi", label: "Wi-Fi signal", unit: "dBm" },
        { type: "value", key: "firmware_version", label: "Firmware" },
      ],
    },
  ],
};

let active = null;
let savedApi = null;
let disposeCommand = null;
let disposeAction = null;
let log = (level, message) => {};

const defaultClientFactory = (cfg) => new GoeApi(cfg.ip);
const defaultDiscovery = (budgetMs) => discoverGoe(budgetMs);
let makeClient = defaultClientFactory;
let discovery = defaultDiscovery;

function safeId(value) {
  return String(value == null ? "" : value).trim().replace(/[^A-Za-z0-9_-]/g, "-") || "charger";
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const ip = String(cfg.ip || "").trim();
  const configuredSeconds = Number(cfg.pollInterval);
  const pollMs =
    Number.isFinite(configuredSeconds) && configuredSeconds > 0
      ? Math.max(MIN_POLL_MS, Math.min(MAX_POLL_CONFIG_MS, configuredSeconds * 1000))
      : DEFAULT_POLL_MS;
  return {
    ip,
    name: String(cfg.name || "").trim() || "go-e Charger",
    pollMs,
  };
}

function ensureDevice(current, raw, state) {
  const idSource = raw.sse != null && String(raw.sse).trim() ? String(raw.sse).trim() : current.ip;
  const deviceId = `goe-${safeId(idSource)}`;
  current.meta = {
    minCurrent: state.min_current || 6,
    maxCurrentLimit: state.max_current_limit || 32,
  };

  if (!current.deviceId || current.deviceId !== deviceId) {
    current.api.registerDevice({
      id: deviceId,
      name: current.cfg.name,
      type: "car_charger",
      capabilities: CAPABILITIES,
      state,
      metadata: { icon: "car_charger", ui: UI_DESCRIPTOR },
    });
    current.deviceId = deviceId;
    log("info", `Registered charger ${raw.sse || current.ip}`);
  }
}

async function pollOnce(current) {
  if (!current || current.stopped || current.inflight || !current.client) return null;
  current.inflight = true;
  try {
    const raw = await current.client.getStatus();
    if (current.stopped) return null;
    const state = mapGoeData(raw);
    ensureDevice(current, raw, state);
    current.offlineLogged = false;
    current.backoff = current.baseMs;
    current.api.updateDeviceState(current.deviceId, state);
    return state;
  } catch (err) {
    if (!current.stopped) {
      const message = err && err.message ? err.message : String(err);
      if (!current.offlineLogged) {
        log("warn", `Read failed: ${message}`);
        current.offlineLogged = true;
      } else {
        log("debug", `Read failed: ${message}`);
      }
      if (current.deviceId) {
        try {
          current.api.updateDeviceState(current.deviceId, {
            online: false,
            connector_status: "offline",
          });
        } catch (_) {}
      }
      current.backoff = Math.min(current.backoff * 2, MAX_BACKOFF_MS);
    }
    return null;
  } finally {
    current.inflight = false;
  }
}

function scheduleNext(current, delayMs) {
  if (!current || current.stopped) return;
  if (current.timer) {
    clearTimeout(current.timer);
    current.timer = null;
  }
  current.timer = setTimeout(async () => {
    current.timer = null;
    if (current.stopped) return;
    await pollOnce(current);
    if (!current.stopped) scheduleNext(current, current.backoff);
  }, delayMs);
  current.timer.unref(); // a pending poll must not keep the process alive
}

function pollSoon(current) {
  if (!current || current.stopped) return;
  scheduleNext(current, 1500);
}

async function testConfig() {
  const cfg = readConfig(savedApi && typeof savedApi.getConfig === "function" ? savedApi.getConfig() : {});
  if (!cfg.ip) return { ok: false, message: "Set the charger IP address first." };
  try {
    const client = makeClient({ ip: cfg.ip });
    const raw = await client.getStatus();
    const state = mapGoeData(raw);
    const power = state.power != null ? `, ${Math.round(state.power)} W` : "";
    return {
      ok: true,
      message: `Connected — ${state.connector_status}${power}.`,
    };
  } catch (err) {
    return { ok: false, message: `Could not reach ${cfg.ip}: ${err.message || err}` };
  }
}

async function discoverCandidates() {
  try {
    const found = await discovery(ACTION_DISCOVERY_BUDGET_MS);
    const list = Array.isArray(found) ? found : [];
    return {
      candidates: list
        .filter((candidate) => candidate && candidate.ip)
        .map((candidate) => ({ name: candidate.name || candidate.ip, ip: candidate.ip })),
    };
  } catch (err) {
    return { candidates: [], message: err.message || "Discovery failed" };
  }
}

async function handleAction(action) {
  if (action === "testConfig") return testConfig();
  if (action === "discover") return discoverCandidates();
  throw new Error(`unknown action: ${action}`);
}

async function handleCommand(deviceId, key, value) {
  const current = active;
  if (!current || current.stopped || !current.client) return;
  if (deviceId !== current.deviceId) return;

  try {
    if (key === "on") {
      await current.client.setCharging(Boolean(value));
    } else if (key === "max_current") {
      if (value === null || value === undefined || value === "") {
        throw new Error("Invalid current value");
      }
      const requested = Math.round(Number(value));
      if (!Number.isFinite(requested)) throw new Error("Invalid current value");
      const min = (current.meta && current.meta.minCurrent) || 6;
      const max = (current.meta && current.meta.maxCurrentLimit) || 32;
      const capped = Math.max(min, Math.min(max, requested));
      await current.client.setCurrent(capped);
      try {
        current.api.updateDeviceState(deviceId, { max_current: capped });
      } catch (_) {}
    } else {
      return;
    }
    pollSoon(current);
  } catch (err) {
    log("warn", `${key} failed: ${err.message || err}`);
    throw err;
  }
}

async function start(config, api) {
  stop();
  savedApi = api;
  log = (level, message) => api.log(level, `[go-e] ${message}`);
  disposeAction = api.onAction(handleAction);
  disposeCommand = api.onCommand(handleCommand);

  const current = {
    api,
    cfg: readConfig(config),
    ip: "",
    client: null,
    deviceId: null,
    meta: {},
    timer: null,
    baseMs: DEFAULT_POLL_MS,
    backoff: DEFAULT_POLL_MS,
    inflight: false,
    stopped: false,
    offlineLogged: false,
  };
  active = current;

  let ip = current.cfg.ip;
  if (!ip) {
    log("info", "No charger IP configured; scanning for a go-eCharger...");
    let found = [];
    try {
      found = await discovery(START_DISCOVERY_BUDGET_MS);
    } catch (err) {
      log("error", `Discovery failed: ${err.message || err}`);
      return;
    }
    if (current.stopped) return;
    const candidate = Array.isArray(found) ? found.find((item) => item && item.ip) : null;
    if (!candidate) {
      log("error", "Charger IP address is required and no go-eCharger was found on the network.");
      return;
    }
    ip = candidate.ip;
    log("info", `Auto-discovered go-eCharger at ${ip}`);
  }
  if (current.stopped) return;

  current.ip = ip;
  current.client = makeClient({ ip });
  current.baseMs = current.cfg.pollMs;
  current.backoff = current.baseMs;

  await pollOnce(current);
  if (current.stopped) return;
  scheduleNext(current, current.backoff);
}

async function setConfig(config) {
  const api = savedApi;
  if (!api) return;
  stop();
  await start(config, api);
}

function stop() {
  if (active) {
    active.stopped = true; // a late poll can no longer re-arm a timer or publish
    if (active.timer) clearTimeout(active.timer);
    active = null;
  }
  if (disposeCommand) {
    try {
      disposeCommand();
    } catch (_) {}
    disposeCommand = null;
  }
  if (disposeAction) {
    try {
      disposeAction();
    } catch (_) {}
    disposeAction = null;
  }
  savedApi = null;
  log = () => {};
}

// Test seams: swap the transport factory / discovery. Never called by the hub.
function __setClientFactory(factory) {
  makeClient = factory || defaultClientFactory;
}

function __setDiscovery(fn) {
  discovery = fn || defaultDiscovery;
}

function __pollOnce() {
  return pollOnce(active);
}

module.exports = {
  start,
  setConfig,
  stop,
  __setClientFactory,
  __setDiscovery,
  __pollOnce,
};
