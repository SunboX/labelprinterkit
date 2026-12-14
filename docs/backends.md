<!--
SPDX-FileCopyrightText: 2026 André Fiedler

SPDX-License-Identifier: CC-BY-SA-4.0
-->

# Backends

Backends provide transport I/O for printer classes.

## Backend Contract

Printer code relies on:

- `write(Uint8Array | ArrayLike<number>): Promise<void>`
- `read(count: number): Promise<Uint8Array | null>`

Optional helpers:

- `open()`
- `close()`
- `getStatus()` (custom shortcut; if present, printer uses it)

## WebUSBBackend

`WebUSBBackend.requestDevice({ filters })`:

- Prompts user to select a USB device.
- Opens device and claims interface.
- Defaults to USB printer class filter (`classCode: 7`).

Options:

- `outEndpoint` default `0x02`
- `inEndpoint` default `0x81`
- `interfaceNumber` default `0`

## WebBluetoothBackend

`WebBluetoothBackend.requestDevice(...)` requires:

- `serviceUuid`
- `writeCharacteristicUuid`

Optional:

- `notifyCharacteristicUuid`
- `readCharacteristicUuid`
- `filters`

Behavior:

- If notify characteristic is used, incoming bytes are buffered from notifications.
- `read(count)` resolves from that buffer (or direct read characteristic if configured).

## Network Backends

Network printers accept print data on raw TCP port `9100` but never answer there. Both network backends therefore extend `BufferedJobBackend`: writes are collected, sent as one job, and `getStatus()` replaces `read(...)`.

### WebNetworkBackend (browser)

`new WebNetworkBackend({ host, port?, fetch?, onDeliveryError? })` prints straight from a web page by sending the job as an HTTP request to the raw print port. No server or proxy is involved.

- `host`: IPv4 address or host name of the printer
- `port` default `9100`
- `getStatus()` resolves to `null`: this transport has no return channel, so there are no media or error checks.
- `acceptMs` default `4000`: `print(...)` resolves when the request is still open after this time.
- `holdBaseMs` / `holdPerLineMs` / `holdPerPageMs` defaults `8000` / `15` / `3000`: how long the connection is kept before it is closed. The next job for the same printer waits for that.
- `WebNetworkBackend.probe({ host })` returns `{ reachable, permission, blocked }`.
- `WebNetworkBackend.queryPermission()` returns the browser's local network permission state.
- `WebNetworkBackend.normalizeHost(host)` validates an address; `resolveWebInterfaceUrl(host)` returns the address of the printer's own web page.
- Failures are `WebNetworkError` with a `code`: `INVALID_HOST`, `ACCESS_BLOCKED`, `PRINTER_UNREACHABLE`, `UNEXPECTED_RESPONSE`, `CONNECTION_LOST`.

### TcpBackend (Node.js)

`new TcpBackend({ host, port?, probe?, connectTimeoutMs? })` from `labelprinterkit/node` prints without a browser and reads the status over SNMP.

Completion options:

- `waitForCompletion` default `true`: `getStatus()` after a job returns only once printing has ended, so `print(...)` reports errors that occur during the print.
- `completionTimeoutMs` default `600000`
- `pollIntervalMs` default `500`
- `startGraceMs` default `2500`: how long an idle status is not yet taken as "finished" right after the job was sent.

See `network-printing.md` for how the browser transport works, its limits and browser requirements, and for discovery from Node.js.

## Environment Notes

- WebUSB and WebBluetooth require browser support and secure context.
- Device selection must run from a user gesture (click/tap).
- Network printing from a public HTTPS page needs Chrome or Edge 142 or newer and the user's permission for local network access; from `localhost` it works in any current browser.
