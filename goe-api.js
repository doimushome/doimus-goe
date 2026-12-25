"use strict";

const { httpFetch } = require("./http");

const REQUEST_TIMEOUT_MS = 8000;
const STATUS_FILTER = "car,err,amp,ama,nrg,wh,eto,tma,fwv,sse,frc,rssi,pgrid,ppv,pakku";

// carState enum from the go-e API v2 key reference.
const CAR_STATES = new Map([
  [0, { status: "unknown", connected: false }],
  [1, { status: "idle", connected: false }],
  [2, { status: "charging", connected: true }],
  [3, { status: "waiting_for_ev", connected: true }],
  [4, { status: "finishing", connected: true }],
  [5, { status: "error", connected: false }],
]);

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toInt(value) {
  const n = toNumber(value);
  return n === null ? null : Math.round(n);
}

function round(value, places = 1) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function normalizeHost(host) {
  return String(host || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function mapGoeData(raw) {
  const carCode = toInt(raw.car);
  const errCode = toInt(raw.err);
  const forceState = toInt(raw.frc);
  const known = CAR_STATES.get(carCode);
  const error = carCode === 5 || (errCode !== null && errCode !== 0);
  const connected = known ? known.connected : false;

  const state = {
    on: forceState === 2 || (forceState === 0 && carCode === 2),
    online: true,
    connector_status: error ? "error" : known ? known.status : "unknown",
    charging: carCode === 2,
    error,
    outlet_in_use: connected,
    min_current: 6,
  };

  const maxLimit = toInt(raw.ama);
  state.max_current_limit = Math.max(6, Math.min(32, maxLimit === null ? 32 : maxLimit));
  if (errCode !== null) state.error_code = errCode;
  const maxCurrent = toInt(raw.amp);
  if (maxCurrent !== null) state.max_current = Math.max(0, Math.min(32, maxCurrent));

  if (Array.isArray(raw.nrg)) {
    const voltage = toNumber(raw.nrg[0]);
    if (voltage !== null) state.voltage = Math.max(0, round(voltage, 1));
    const current = toNumber(raw.nrg[4]);
    if (current !== null) state.current = Math.max(0, round(current, 1));
    const power = toNumber(raw.nrg[11]);
    if (power !== null) state.power = Math.max(0, round(power, 1));
  }

  const sessionWh = toNumber(raw.wh);
  if (sessionWh !== null) state.session_energy_wh = Math.max(0, round(sessionWh, 1));
  const totalWh = toNumber(raw.eto);
  if (totalWh !== null) state.lifetime_energy_kwh = round(Math.max(0, totalWh) / 1000, 2);

  if (Array.isArray(raw.tma)) {
    const board = toNumber(raw.tma[0]);
    if (board !== null) state.board_temperature = round(board, 1);
    const enclosure = toNumber(raw.tma[1]);
    if (enclosure !== null) state.case_temperature = round(enclosure, 1);
  }

  const rssi = toNumber(raw.rssi);
  if (rssi !== null) state.wifi_rssi = Math.round(rssi);

  for (const [key, field] of [
    ["grid_power", "pgrid"],
    ["solar_power", "ppv"],
    ["battery_power", "pakku"],
  ]) {
    const value = toNumber(raw[field]);
    if (value !== null) state[key] = round(value, 1);
  }

  if (typeof raw.fwv === "string" && raw.fwv.trim()) state.firmware_version = raw.fwv.trim();
  return state;
}

class GoeApi {
  constructor(host, options = {}) {
    this.host = normalizeHost(host);
    if (!this.host) throw new Error("Set the charger IP address first.");
    this._timeout = Number(options.timeoutMs) || REQUEST_TIMEOUT_MS;
    this._fetch = options.fetchImpl || httpFetch;
    this._queue = Promise.resolve();
  }

  get baseUrl() {
    return `http://${this.host}`;
  }

  // Serialize reads and writes: the charger's ESP32 web server handles one
  // request at a time comfortably.
  _serial(run) {
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  async getStatus() {
    return this._serial(async () => {
      let res;
      try {
        res = await this._fetch(`${this.baseUrl}/api/status?filter=${STATUS_FILTER}`, {
          signal: AbortSignal.timeout(this._timeout),
        });
      } catch (err) {
        throw new Error(`go-e request failed: ${err.message || err}`);
      }
      if (!res.ok) throw new Error(`The charger returned HTTP ${res.status}`);
      let data;
      try {
        data = await res.json();
      } catch (_) {
        throw new Error("The charger returned invalid JSON");
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("The charger returned an unexpected response");
      }
      return data;
    });
  }

  // Writes are not retried: a lost acknowledgement does not prove the charger
  // failed to execute the command.
  async _write(key, value) {
    return this._serial(async () => {
      const query = new URLSearchParams([[key, JSON.stringify(value)]]);
      const url = `${this.baseUrl}/api/set?${query.toString()}`;
      let res;
      try {
        res = await this._fetch(url, { signal: AbortSignal.timeout(this._timeout) });
      } catch (err) {
        throw new Error(`go-e request failed: ${err.message || err}`);
      }
      if (!res.ok) throw new Error(`The charger returned HTTP ${res.status}`);
      let body;
      try {
        body = JSON.parse(await res.text());
      } catch (_) {
        throw new Error("The charger returned an unexpected response to a command");
      }
      const result = body ? body[key] : undefined;
      if (result !== true) {
        const detail = typeof result === "string" ? `: ${result}` : "";
        throw new Error(`The charger rejected ${key}=${value}${detail}`);
      }
    });
  }

  async setCharging(on) {
    return this._write("frc", on ? 2 : 1);
  }

  async setCurrent(amps) {
    const value = Number(amps);
    if (!Number.isFinite(value) || value < 6 || value > 32) {
      throw new Error("Current must be between 6 and 32 A");
    }
    return this._write("amp", Math.round(value));
  }
}

module.exports = {
  GoeApi,
  mapGoeData,
  normalizeHost,
};
