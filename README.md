# doimus-goe

Doimus plugin for **go-eCharger** EV chargers (HOME+ / HOMEfix / Gemini / Gemini flex / PRO) using the charger's **local HTTP API v2** — no go-e cloud account is needed.

## Setup

1. In the go-e app, enable the local HTTP API v2:
   - App v4: **Settings → Connection → API Settings → Allow local HTTP API v2**.
   - App v3: **Internet → Advanced settings → Access to /api/status and /api/set** (Allow local HTTP API v2).
2. Install the plugin in Doimus and open its settings.
3. Enter the charger's LAN IP address (e.g. `192.168.1.60`) or tap **Scan** to find it on your network. If the field is left empty, the plugin scans the LAN at start.
4. Save (the app runs the connection test). The charger appears as an **EV Charger** (`car_charger`) device.
5. Keep the charger on your trusted LAN — the local API has no authentication, so do not expose it to the internet.

## Config

| Field | Required | Description |
|---|---|---|
| Charger IP address | no | LAN address of the go-eCharger. **Scan** fills it; left empty, the plugin scans the network on start. |
| Name | no | Device name (default `go-e Charger`). |
| Poll interval (seconds) | no | How often to read the local API (default 10, range 5–300). |

## Devices

Each charger is registered as a `car_charger` device:

| Capability / state | Description |
|---|---|
| `on` (toggle) | **Charging** switch: on forces charging (`frc=2`), off stops it (`frc=1`). |
| `max_current` (stepper) | Requested charging current (`amp`, 6–32 A), bounded by the charger's maximum (`ama`). |
| `connector_status` | `idle`, `waiting_for_ev`, `charging`, `finishing`, `error`, `offline`, `unknown`. |
| `charging` | Car is charging (`car=2`). |
| `outlet_in_use` | Car is connected. |
| `power` / `current` / `voltage` | Total charging power (W), L1 current (A) and L1 voltage (V) from the `nrg` array. |
| `session_energy_wh` / `lifetime_energy_kwh` | Energy since car connected (`wh`) and lifetime energy (`eto`). |
| `max_current` / `min_current` / `max_current_limit` | Requested current and its bounds (A). |
| `board_temperature` / `case_temperature` | Internal temperature sensors (`tma`, °C). |
| `grid_power` / `solar_power` / `battery_power` | Optional PV-surplus inputs (`pgrid`, `ppv`, `pakku`) when reported. |
| `wifi_rssi` / `firmware_version` | Wi-Fi signal (dBm) and firmware version. |
| `error` / `error_code` | Fault flag and the go-e error code (`err`). |

## Notes and limitations

- **Local only:** talks to the charger's HTTP API (`/api/status` and `/api/set`) with no authentication. Keep it on your trusted LAN.
- **HTTP API v2 must be enabled** in the go-e app, or the charger answers no requests.
- **Serialized requests:** reads and writes are sent one at a time; the charger's web server is small.
- **Writes are not retried:** the charger answers `true`/error per key; a lost acknowledgement can still mean the command executed.
- **Fronius Wattpilot:** shares go-e hardware/API roots and works where the unit exposes the same HTTP API v2. Some Wattpilot firmwares only expose the undocumented WebSocket API, which this plugin does not cover yet.
- **Charge control:** the Charging toggle writes go-e `frc` (force state Off/On); it does not use `frc=0` (neutral/automatic).
- **Model coverage:** written against the documented go-eCharger API v2 keys. PV-surplus feeding (`ids`) and phase switching are not exposed yet.
- **Not affiliated with go-e.** This is an independent Doimus plugin.

## References

Protocol references consulted (independent implementation, no upstream code included):

- [go-eCharger API v2 documentation](https://github.com/goecharger/go-eCharger-API-v2)
- [Home Assistant go-e APIv2 integration](https://github.com/marq24/ha-goecharger-api2)
- [homeassistant-goecharger-mqtt](https://github.com/syssi/homeassistant-goecharger-mqtt)

## Tests

```bash
npm test
```

## License

MIT — see [LICENSE.md](./LICENSE.md). Protocol references are credited in [NOTICE](./NOTICE).
