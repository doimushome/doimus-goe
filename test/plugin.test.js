"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../index");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

const CHARGING_RAW = {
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

function makeFakeApi() {
  return {
    registered: [],
    updates: [],
    logs: [],
    config: {},
    log(level, msg) {
      this.logs.push({ level, msg });
    },
    registerDevice(device) {
      this.registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      this.updates.push({ deviceId, state });
    },
    getConfig() {
      return this.config;
    },
    onCommand(handler) {
      this.commandHandler = handler;
      return () => {
        if (this.commandHandler === handler) this.commandHandler = null;
      };
    },
    onAction(handler) {
      this.actionHandler = handler;
      return () => {
        if (this.actionHandler === handler) this.actionHandler = null;
      };
    },
  };
}

function makeFakeClient(raw = CHARGING_RAW) {
  return {
    calls: [],
    raw: clone(raw),
    fail: null,
    async getStatus() {
      this.calls.push(["read"]);
      if (this.fail) throw new Error(this.fail);
      return clone(this.raw);
    },
    async setCharging(value) {
      this.calls.push(["setCharging", value]);
    },
    async setCurrent(amps) {
      this.calls.push(["setCurrent", amps]);
    },
  };
}

async function setup(config, fake = makeFakeClient()) {
  const api = makeFakeApi();
  api.config = config;
  plugin.__setDiscovery(async () => []);
  plugin.__setClientFactory(() => fake);
  await plugin.start(config, api);
  return { api, fake };
}

test.afterEach(() => {
  plugin.stop();
  plugin.__setClientFactory(null);
  plugin.__setDiscovery(null);
});

test("registers a car_charger device with controls and state", async () => {
  const { api } = await setup({ ip: "192.168.1.60", name: "Garage go-e" });

  assert.equal(api.registered.length, 1);
  const device = api.registered[0];
  assert.equal(device.id, "goe-123456");
  assert.equal(device.name, "Garage go-e");
  assert.equal(device.type, "car_charger");
  for (const key of ["on", "max_current", "connector_status", "power", "session_energy_wh", "lifetime_energy_kwh"]) {
    assert.ok(device.capabilities.includes(key), `capability ${key}`);
  }
  assert.equal(device.state.connector_status, "charging");
  assert.equal(device.state.power, 11040);

  const rows = device.metadata.ui.sections[0].rows;
  assert.equal(rows.find((row) => row.key === "on").type, "toggle");
  const stepper = rows.find((row) => row.key === "max_current");
  assert.equal(stepper.type, "stepper");
  assert.equal(stepper.min_key, "min_current");
  assert.equal(stepper.max_key, "max_current_limit");
  assert.equal(stepper.unit, "A");
  assert.ok(rows.find((row) => row.key === "connector_status" && row.type === "value"));

  const last = api.updates.at(-1);
  assert.equal(last.deviceId, "goe-123456");
  assert.equal(last.state.session_energy_wh, 1234.5);
});

test("maps app commands onto the charger's set API", async () => {
  const { api, fake } = await setup({ ip: "192.168.1.60" });
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "on", true);
  await api.commandHandler(deviceId, "on", false);
  await api.commandHandler(deviceId, "max_current", 50);
  await api.commandHandler(deviceId, "max_current", 2);
  await api.commandHandler(deviceId, "max_current", 10);
  await api.commandHandler(deviceId, "unknown_key", 1);
  await api.commandHandler("other-device", "on", true);

  assert.deepEqual(fake.calls.filter((c) => c[0] !== "read"), [
    ["setCharging", true],
    ["setCharging", false],
    ["setCurrent", 16],
    ["setCurrent", 6],
    ["setCurrent", 10],
  ]);
  assert.ok(api.updates.some((entry) => entry.state.max_current === 16));
});

test("command failure is logged and rethrown", async () => {
  const fake = makeFakeClient();
  const { api } = await setup({ ip: "192.168.1.60" }, fake);
  fake.setCharging = async () => {
    throw new Error("The charger rejected frc=2");
  };

  await assert.rejects(
    () => api.commandHandler(api.registered[0].id, "on", true),
    /rejected frc=2/,
  );
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /failed/.test(entry.msg)));
});

test("publishes offline state and throttles the warning while unreachable", async () => {
  const fake = makeFakeClient();
  const { api } = await setup({ ip: "192.168.1.60" }, fake);

  fake.fail = "ECONNREFUSED";
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.online, false);
  assert.equal(api.updates.at(-1).state.connector_status, "offline");
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);

  await plugin.__pollOnce();
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);
  assert.equal(api.logs.filter((entry) => entry.level === "debug").length, 1);
});

test("setConfig tears down the old instance and starts with the new config", async () => {
  const first = makeFakeClient(CHARGING_RAW);
  const second = makeFakeClient({ ...CHARGING_RAW, sse: "654321" });
  const api = makeFakeApi();
  const config = { ip: "10.0.0.1", pollInterval: 300 };
  api.config = config;
  plugin.__setDiscovery(async () => []);
  plugin.__setClientFactory((cfg) => (cfg.ip === "10.0.0.2" ? second : first));

  await plugin.start(config, api);
  await plugin.setConfig({ ip: "10.0.0.2", pollInterval: 300 });

  assert.equal(api.registered.length, 2);
  assert.equal(api.registered[0].id, "goe-123456");
  assert.equal(api.registered[1].id, "goe-654321");
  assert.equal(api.registered[1].name, "go-e Charger");
});

test("testConfig reports the charger state or a readable failure", async () => {
  const api = makeFakeApi();
  api.config = { ip: "192.168.1.60" };
  plugin.__setDiscovery(async () => []);
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(api.config, api);

  const ok = await api.actionHandler("testConfig");
  assert.equal(ok.ok, true);
  assert.match(ok.message, /charging/);
  assert.match(ok.message, /11040 W/);

  plugin.stop();
  const apiNoIp = makeFakeApi();
  apiNoIp.config = {};
  plugin.__setDiscovery(async () => []);
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(apiNoIp.config, apiNoIp);
  const missing = await apiNoIp.actionHandler("testConfig");
  assert.equal(missing.ok, false);
  assert.match(missing.message, /IP address/);

  plugin.stop();
  const apiFail = makeFakeApi();
  apiFail.config = { ip: "192.168.1.60" };
  const fake = makeFakeClient();
  fake.getStatus = async () => {
    throw new Error("timeout");
  };
  plugin.__setDiscovery(async () => []);
  plugin.__setClientFactory(() => fake);
  await plugin.start(apiFail.config, apiFail);
  const failed = await apiFail.actionHandler("testConfig");
  assert.equal(failed.ok, false);
  assert.match(failed.message, /timeout/);

  await assert.rejects(() => apiFail.actionHandler("nope"), /unknown action/);
});

test("discover action returns candidates and handles failures", async () => {
  const api = makeFakeApi();
  plugin.__setClientFactory(() => makeFakeClient());
  plugin.__setDiscovery(async () => [{ ip: "192.168.1.61", name: "go-e 123456" }]);
  await plugin.start({ ip: "192.168.1.60", pollInterval: 300 }, api);
  const found = await api.actionHandler("discover");
  assert.deepEqual(found, { candidates: [{ name: "go-e 123456", ip: "192.168.1.61" }] });

  plugin.stop();
  plugin.__setClientFactory(() => makeFakeClient());
  plugin.__setDiscovery(async () => {
    throw new Error("scan failed");
  });
  const api2 = makeFakeApi();
  await plugin.start({ ip: "192.168.1.60", pollInterval: 300 }, api2);
  const failed = await api2.actionHandler("discover");
  assert.deepEqual(failed, { candidates: [], message: "scan failed" });
});

test("starts from auto-discovery when no IP is configured", async () => {
  const seen = [];
  plugin.__setDiscovery(async () => [{ ip: "192.168.1.77", name: "go-e 123456" }]);
  plugin.__setClientFactory((cfg) => {
    seen.push(cfg.ip);
    return makeFakeClient();
  });
  const api = makeFakeApi();
  await plugin.start({ pollInterval: 300 }, api);
  assert.deepEqual(seen, ["192.168.1.77"]);
  assert.equal(api.registered.length, 1);

  plugin.stop();
  plugin.__setDiscovery(async () => []);
  plugin.__setClientFactory((cfg) => {
    seen.push(cfg.ip);
    return makeFakeClient();
  });
  const api2 = makeFakeApi();
  await plugin.start({ pollInterval: 300 }, api2);
  assert.equal(api2.registered.length, 0);
  assert.deepEqual(seen, ["192.168.1.77"]);
  assert.ok(api2.logs.some((entry) => entry.level === "error"));
});

test("stop is idempotent and disposes handlers", async () => {
  plugin.stop();
  const { api } = await setup({ ip: "192.168.1.60" });
  assert.ok(api.commandHandler);
  assert.ok(api.actionHandler);
  plugin.stop();
  assert.equal(api.commandHandler, null);
  assert.equal(api.actionHandler, null);
  plugin.stop();
});
