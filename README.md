# Open AIR for Homey

[![Homey SDK 3](https://img.shields.io/badge/Homey_SDK-3-blue)](https://developer.athom.com/)
[![License: GPL-3.0](https://img.shields.io/github/license/RemingtonDev/Homey-Open-AIR)](LICENSE)
[![Last commit](https://img.shields.io/github/last-commit/RemingtonDev/Homey-Open-AIR)](https://github.com/RemingtonDev/Homey-Open-AIR/commits/main)
[![Issues](https://img.shields.io/github/issues/RemingtonDev/Homey-Open-AIR)](https://github.com/RemingtonDev/Homey-Open-AIR/issues)
[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support%20Development-13C3FF?logo=ko-fi&logoColor=white)](https://ko-fi.com/remingtondev)

Control your Open AIR Mini and Open AIR Valve devices directly from Homey.

## About

The [Open AIR](https://github.com/Flamingo-tech/Open-AIR) project provides open-source, ESP32-based controllers that run ESPHome firmware:

- **[Open AIR Mini](https://github.com/Flamingo-tech/Open-AIR/tree/main/Open%20AIR%20Mini)** — smart controller for DucoBox Silent and Orcon MVS-15xx ventilation systems, with environmental sensors (CO2, temperature, humidity, VOC, NOx).
- **[Open AIR Valve](https://github.com/Flamingo-tech/Open-AIR/tree/main/Open%20AIR%20Valve)** — motorized valve controller for zone-based ventilation dampers.

**Buy on Tindie**: [Open AIR Mini](https://www.tindie.com/products/theflamingo/open-air-mini/) | [Open AIR Valve](https://www.tindie.com/products/theflamingo/open-air-valve/)

## Why this app?

As a proud owner of an Open AIR Mini and starting to fiddle with Homey, I wanted to see if I could build a modern, dedicated app that would enable the integration without relying on the generic ESPHome app for Homey, which is barely maintained anymore — its original developer no longer owns a Homey. This app talks directly to the Open AIR Mini over the ESPHome native API, with auto-discovery, sensor auto-detection, and support for both modern encryption and legacy authentication.

## Features

### Mini (ventilation)

- Turn ventilation on/off
- Adjust fan speed (0–100%)
- Auto fan curve: automatic fan speed control based on humidity thresholds, with pause/resume
- Monitor fan RPM
- View temperature readings
- View humidity readings
- View CO2 levels (ppm) — dynamically added when SCD-40 or Senseair S8 is detected
- View VOC Index — dynamically added when SGP-41 is detected
- View NOx Index — dynamically added when SGP-41 is detected
- Multi-sensor slot support: two physical sensor slots (SENSOR 1 and SENSOR 2) are detected automatically. Slot 2+ sensors get sub-capabilities (e.g. "Temperature 2", "Humidity 2").

### Valve (zone damper)

- Open / close valve
- Binary Open / Closed control only
- Monitor live Open / Closed status from the homing sensor
- Re-home valve (button entity)
- Flow card actions: open, close, re-home

## Setup

1. Add the Open AIR Mini device in Homey
2. Select your device from the discovered list, or enter the IP address manually
3. Enter your ESPHome encryption key or password (if configured)
4. The device will be added to your Homey

## Compatibility

The app retries lost connections and devices that are offline at startup. It waits 5, 10, 20 and 40 seconds between attempts, then about a minute. The delay resets once the connection stays up for a minute. If authentication fails, check the key or password in Repair. The app retries those failures about every five minutes.

A valve becomes available once the app can control it and has received a usable position. The Mini needs a fan control. If discovery is incomplete on an established connection, the app retries discovery up to three times. Failed commands are never replayed.

**Tested with:**

- ESPHome 2023.6.5: working (password, encryption key, or both)
- ESPHome 2026.1.4: working (encryption key only; password auth was removed in ESPHome 2026.1.0)
- Open AIR Mini v1.4.1 board
- Temperature/Humidity sensor: SHT-20 (SHT2x) in slot 1 — tested and confirmed working
- Only single-sensor (slot 1) configurations have been tested so far. Dual-sensor (slot 1 + slot 2) is implemented but not yet tested with real hardware.

**Supported but not yet tested** (sensors not available at hand):

- SCD-40: CO2, Temperature, Humidity sensor — implemented, not tested
- SGP-41: VOC Index and NOx Index sensor — implemented, not tested
- Senseair S8: CO2 sensor — implemented, not tested
- SHT-31: Temperature/Humidity sensor — implemented, not tested
- SHT-4X: Temperature/Humidity sensor — implemented, not tested
- Slot 2 sub-capabilities (e.g. "Temperature 2") — implemented, not tested with hardware

> **Note:** ESPHome 2026.x removed API password authentication. Only encryption key is supported for ESPHome 2026.x and newer. The app automatically detects the ESPHome version and uses the appropriate protocol library.

## Requirements

- Open AIR device (Mini or Valve) with ESPHome firmware
- Device must be on the same network as your Homey

<details>
<summary><strong>iOS pairing note (Homey mobile app)</strong></summary>

The pairing flow runs inside a persistent `/pair/?webview=1` wrapper webview. Pairing views (like `credentials.html`) are injected dynamically after the wrapper is already loaded.

Because of this, `window.onHomeyReady` is typically fired *before* a driver view is injected, so view code should not depend on `onHomeyReady` to start.

In this app, the credentials view waits until `window.Homey.emit` (or `window.Homey._cf.emit`) becomes available before enabling "Connect" and calling `getCredentials/setCredentials/createDevice`.

</details>

## License

This project is licensed under the [GNU General Public License v3.0](LICENSE).

### App Store artwork

The store renders use the [Open AIR Valve assembly and Mini V1.5 CAD models by Flamingo-tech](https://github.com/Flamingo-tech/Open-AIR/tree/998875787f24a073d48488c6fc73786dcc02a282) under GPL-3.0. The scene adds materials, lighting, board markings and airflow. Run `uv run generate_images.py` to download the pinned models, verify their checksums and render the three PNG sizes with Blender Cycles. Building the app uses the checked-in PNGs and requires no rendering tools.

## Links

- [Open AIR project](https://github.com/Flamingo-tech/Open-AIR)
- [Open AIR Mini hardware](https://github.com/Flamingo-tech/Open-AIR/tree/main/Open%20AIR%20Mini)
- [Open AIR Valve hardware](https://github.com/Flamingo-tech/Open-AIR/tree/main/Open%20AIR%20Valve)
- [Buy on Tindie](https://www.tindie.com/products/theflamingo/open-air-mini/)
- [Homey App Store](https://homey.app/en-us/app/com.remingtondev.open-air-mini/)
- [Issues & Feedback](https://github.com/RemingtonDev/Homey-Open-AIR/issues)
