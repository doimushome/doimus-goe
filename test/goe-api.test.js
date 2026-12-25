"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { GoeApi, mapGoeData, normalizeHost } = require("../goe-api");

const CHARGING = {
  car: 2,
  err: 0,
  amp: 16,
  ama: 16,
  acu: 16,
  nrg: [230.1, 230.0, 230.2, 0, 16.0, 16.0, 16.0, 3680, 3680, 3680, 0, 11040, 99, 99, 99, 0],
  wh: 1234.5,
  eto: 5424260,
  tma: [30.5, 28.0],
  fwv: "055.8",
  sse: "123456",
  frc: 0,
  rssi: -47,
  pgrid: -500,
  ppv: 1200,
  pakku: 0,
};

test("mapGoeData maps a charging session", () => {
  const state = mapGoeData(CHARGING);
  assert.equal(state.online, true);
  assert.equal(state.connector_status, "charging");
  assert.equal(state.charging, true);
  assert.equal(state.outlet_in_use, true);
  assert.equal(state.on, true);
  assert.equal(state.error, false);
  assert.equal(state.error_code, 0);
  assert.equal(state.power, 11040);
  assert.equal(state.current, 16);
  assert.equal(state.voltage, 230.1);
  assert.equal(state.session_energy_wh, 1234.5);
  assert.equal(state.lifetime_energy_kwh, 5424.26);
  assert.equal(state.board_temperature, 30.5);
  assert.equal(state.case_temperature, 28);
  assert.equal(state.wifi_rssi, -47);
  assert.equal(state.grid_power, -500);
  assert.equal(state.solar_power, 1200);
  assert.equal(state.battery_power, 0);
  assert.equal(state.firmware_version, "055.8");
  assert.equal(state.max_current, 16);
  assert.equal(state.min_current, 6);
  assert.equal(state.max_current_limit, 16);
});

test("mapGoeData maps idle, waiting, complete and error car states", () => {
  const idle = mapGoeData({ ...CHARGING, car: 1, nrg: [230, 230, 230, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
  assert.equal(idle.connector_status, "idle");
  assert.equal(idle.charging, false);
  assert.equal(idle.outlet_in_use, false);
  assert.equal(idle.on, false);
  assert.equal(idle.power, 0);

  const waiting = mapGoeData({ ...CHARGING, car: 3 });
  assert.equal(waiting.connector_status, "waiting_for_ev");
  assert.equal(waiting.outlet_in_use, true);

  const complete = mapGoeData({ ...CHARGING, car: 4 });
  assert.equal(complete.connector_status, "finishing");
  assert.equal(complete.outlet_in_use, true);

  const carError = mapGoeData({ ...CHARGING, car: 5 });
  assert.equal(carError.connector_status, "error");
  assert.equal(carError.error, true);
  assert.equal(carError.outlet_in_use, false);

  const deviceError = mapGoeData({ ...CHARGING, err: 2 });
  assert.equal(deviceError.connector_status, "error");
  assert.equal(deviceError.error, true);
  assert.equal(deviceError.error_code, 2);
});

test("mapGoeData tracks the forced charging state", () => {
  const forcedOn = mapGoeData({ ...CHARGING, car: 1, frc: 2 });
  assert.equal(forcedOn.on, true);
  const forcedOff = mapGoeData({ ...CHARGING, car: 2, frc: 1 });
  assert.equal(forcedOff.on, false);
  assert.equal(forcedOff.charging, true);
});

test("mapGoeData handles a sparse status payload", () => {
  const state = mapGoeData({});
  assert.equal(state.connector_status, "unknown");
  assert.equal(state.on, false);
  assert.equal(state.charging, false);
  assert.equal(state.power, undefined);
  assert.equal(state.max_current_limit, 32);
});

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

test("GoeApi reads /api/status and writes /api/set", async () => {
  const requests = [];
  let setReply = { amp: true, frc: true };
  const server = await listen((req, res) => {
    requests.push(req.url);
    if (req.url.startsWith("/api/status")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(CHARGING));
      return;
    }
    if (req.url.startsWith("/api/set")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(setReply));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const api = new GoeApi(`127.0.0.1:${server.address().port}`);
    const data = await api.getStatus();
    assert.equal(data.car, 2);
    assert.match(requests[0], /\/api\/status\?filter=.*car/);

    await api.setCurrent(12);
    await api.setCharging(true);
    await api.setCharging(false);
    assert.equal(requests[1], "/api/set?amp=12");
    assert.equal(requests[2], "/api/set?frc=2");
    assert.equal(requests[3], "/api/set?frc=1");

    setReply = { amp: "value out of range" };
    await assert.rejects(() => api.setCurrent(16), /rejected amp=16: value out of range/);
  } finally {
    server.close();
  }
});

test("GoeApi rejects invalid values, HTTP errors and serializes requests", async () => {
  let active = 0;
  let maxActive = 0;
  const server = await listen((req, res) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    setTimeout(() => {
      active -= 1;
      if (req.url.startsWith("/api/status")) {
        res.writeHead(200);
        res.end(JSON.stringify(CHARGING));
      } else {
        res.writeHead(500);
        res.end("boom");
      }
    }, 25);
  });
  try {
    const api = new GoeApi(`127.0.0.1:${server.address().port}`);
    await assert.rejects(() => api.setCurrent(3), /between 6 and 32/);
    await assert.rejects(() => api.setCurrent(12), /HTTP 500/);
    await Promise.all([api.getStatus(), api.getStatus()]);
    assert.equal(maxActive, 1, "requests are serialized");
  } finally {
    server.close();
  }
});

test("GoeApi requires a host and normalizes a full URL", () => {
  assert.throws(() => new GoeApi(""), /IP address first/);
  assert.equal(normalizeHost("http://192.168.1.60/"), "192.168.1.60");
});
