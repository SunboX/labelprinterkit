<!--
SPDX-FileCopyrightText: 2026 André Fiedler

SPDX-License-Identifier: CC-BY-SA-4.0
-->

# Network Printing (Wi-Fi/LAN)

Brother P-touch models with a network interface (for example `PT-E550W`, `PT-P750W`) can be printed to over the network: from a web page with `WebNetworkBackend`, and from Node.js with `TcpBackend`. Discovery, firmware versions and status need SNMP and are therefore available in Node.js only. This page explains how the toolkit talks to the printers and which parts run where.

Everything else the interface offers (loaded tape as text, display text, counters, Wi-Fi details, DNS service discovery, the public status page, WSD) is described in [network-interface.md](network-interface.md).

## How A Network Printer Is Addressed

| Purpose | Protocol | Notes |
| --- | --- | --- |
| Print data | Raw TCP, port `9100` | Same raster byte stream as over USB. The port accepts data only; it never answers a status request. |
| Status | SNMP (UDP `161`), `1.3.6.1.4.1.2435.3.3.9.1.6.1.0` | Returns the same 32-byte status block a USB printer sends for `ESC i S`. |
| Identity | SNMP standard MIBs | Device name (`hrDeviceDescr`), serial number (`prtGeneralSerialNumber`), node name (`sysName`), MAC address. |
| Firmware | SNMP, `…2435.3.3.9.1.6.4.0` and `…6.5.0` | Reading the count rewinds a list; each read of the entry returns the next component (`FP-BOOT`, `FP-MAIN`, `FP-FONT`, …). |
| Discovery | SNMP broadcast | Devices whose `sysObjectID` is under the Brother enterprise prefix `1.3.6.1.4.1.2435` and which expose the status block. |

The printer must have SNMP v1/v2c enabled with the read community `public` (the factory default).

These identifiers were verified on a `PT-E550W` (main firmware 1.32). Other models are expected to behave the same way but have not been tested.

## Printing From Node.js

Node.js-only modules live behind a separate entry point so the browser bundle stays free of socket code:

```js
import { E550W, Job, Media, Page, Resolution } from 'labelprinterkit'
import { NetworkPrinterDiscovery, TcpBackend } from 'labelprinterkit/node'

const [printer] = await new NetworkPrinterDiscovery().discover()
console.log(printer.name, printer.host, printer.firmwareVersion, printer.status.media)

const job = new Job(Media.W18, { resolution: Resolution.LOW })
job.addPage(Page.fromImageData(imageData, Resolution.LOW))

await new E550W(new TcpBackend({ host: printer.host })).print(job)
```

`print(...)` resolves when the printer has finished printing, and rejects when the printer reports an error before or during the print.

### Discovery Result

`NetworkPrinterDiscovery.discover()` and `NetworkPrinterProbe.inspect(host)` return plain objects:

```js
{
  host: '192.168.0.50',
  port: 9100,
  name: 'Brother PT-E550W',
  model: 'PT-E550W',
  modelId: 'E550W',          // printer class id, or null when the toolkit has no class for the model
  supported: true,
  serialNumber: '…',
  nodeName: 'BRW…',
  macAddress: 'ac:50:…',
  networkInterface: 'Brother NC-21024w, Firmware Ver.1.00 ,MID …',
  firmwareVersion: '1.32',   // version of the FP-MAIN component
  firmware: [{ name: 'FP-MAIN', id: 'MAIN', version: '1.32', raw: 'V0132ALL_USA' }, …],
  status: { ready, printing, errors, media, tapeColorName, textColorName, bytes, … }
}
```

Discovery sends an SNMP broadcast to every local IPv4 network and repeats it within the search window, because single broadcast frames get lost easily on Wi-Fi. Networks that filter broadcasts (guest Wi-Fi, some VLAN setups) will not return results; use `inspect(host)` with a known address there.

## Printing From A Browser

A web page cannot open TCP or UDP sockets, but it can send an HTTP request. `WebNetworkBackend` uses that to print directly, without a server, proxy or browser extension:

```js
import { E550W, WebNetworkBackend } from 'labelprinterkit'

const backend = new WebNetworkBackend({ host: '192.168.0.50' }) // IPv4 address or host name, for example BRW….local
await new E550W(backend).print(job)
```

### How It Works

The job is sent as the body of an HTTP `POST` to the printer's raw print port (`http://<host>:9100/`). The printer does not speak HTTP; it reads everything as a byte stream:

1. The request line and headers arrive first. They are not valid raster commands.
2. The body starts with 65,536 NUL bytes. NUL is the protocol's "invalidate" command, and the run is longer than the largest payload a raster command can announce (a 16-bit length), so whatever command the header text may have started by accident is finished and discarded.
3. The regular job follows, beginning with "initialize" (`ESC @`), which clears the printer's buffer.

The request uses `mode: 'no-cors'`, so no preflight is sent (a printer could not answer one), and `targetAddressSpace: 'local'`, which marks it as a local network request for Chrome.

Verified on a `PT-E550W` (main firmware 1.32): from a page on `http://localhost` with Chrome 156, and from a public `https://` page with Chrome 158 after allowing local network access. Other models have not been tested.

### What This Transport Cannot Do

- **No status.** Nothing can be read back from the print port, and SNMP needs UDP. `getStatus()` resolves to `null`, and the printer classes skip the media and error checks. A wrong tape width or an open cover shows on the printer only.
- **No discovery.** The address must be known. The printer shows it in its network settings; its mDNS name is `BRW` + MAC address + `.local` on Wi-Fi.
- **No confirmation.** The printer never answers. `print(...)` resolves when the request is still open after `acceptMs` (4 seconds by default), which means the connection was taken. A request that fails earlier rejects with `PRINTER_UNREACHABLE`.

### Tape Check

The printer checks the tape itself. Every job carries the expected tape width and type in its print information command (`ESC i z`, both marked as valid). A `PT-E550W` that has another width loaded prints nothing, reports "replace media" (error information 2, bit 0) and shows a message on its display ("Bandkassette gewechselt!" on a German device).

- The message has to be confirmed on the printer. Until then the printer stays in the error state. A job sent in the meantime is not lost: in the test it was printed as soon as the message had been confirmed.
- The printer keeps the connection open in this case, so a browser cannot tell a refused job from a printed one.
- Applications should therefore name the expected tape before they send a job over this transport, and explain the printer's message.

`WebNetworkBackend.probe({ host })` checks whether a device answers on the printer's web server (port `80`) and returns `{ reachable, permission, blocked }`; `blocked` is true when nothing answered on a public page whose local network permission is denied. `WebNetworkBackend.resolveWebInterfaceUrl(host)` gives the address of that web page, which shows state and loaded tape to a person.

### One Connection At A Time

The printer serves a single connection on its print port. A second connection is only read after the first one was closed, and the printer does not close it on its own. The backend therefore:

- keeps the request open for the estimated print time (`holdBaseMs` + raster lines × `holdPerLineMs` + pages × `holdPerPageMs`; 8 s + 15 ms + 3 s by default) and aborts it afterwards, and
- holds back the next job for the same printer until then, so a job is never cut short.

Pass `onDeliveryError` to learn about a connection that fails after the job was handed over (`CONNECTION_LOST`).

### Browser Requirements

| Page is served from | Requirement |
| --- | --- |
| `http://localhost` or another local address | Any current browser with `fetch`. |
| A public `https://` site | Chrome or Edge 142 or newer. The browser asks once whether the site may connect to devices on the local network. Requests to private IP addresses, `.local` names and requests marked with `targetAddressSpace` are then exempt from mixed-content blocking. |
| A public `https://` site in other browsers | Not possible: the request is blocked as mixed content. |

On a public page the backend first sends a harmless request to the printer's web server while the permission is still undecided, so the browser's question is answered before a print job is on its way. A request that fails on a public page with a denied permission rejects with `ACCESS_BLOCKED`; `WebNetworkBackend.queryPermission()` returns the current state (`granted`, `denied`, `prompt` or `unsupported`).

The reported state never stops a request on its own: the browser decides by letting the request pass or not. Embedded browsers (Electron and others) report `denied` for every permission although a local page may reach the local network.

### Safety Notes

- The backend sends the job to the address it is given and to no other. Take that address from the user, not from documents or links that others can supply.
- The request can do no more than any form on any web page could do in older browsers; the local network permission exists to put the user in control of it.

## Completion And Errors

`TcpBackend` and `WebNetworkBackend` extend `BufferedJobBackend`:

- `write(...)` collects the job; nothing is sent while the pre-flight status check can still fail.
- The job is sent when the printer class asks for the post-print status.

`TcpBackend` then polls the SNMP status until the printer leaves the printing phase (`status.printing`), reports an error, or `completionTimeoutMs` (10 minutes by default) expires. Pass `waitForCompletion: false` to return right after the job has been handed over, and call `backend.waitUntilIdle()` yourself if needed.

`WebNetworkBackend` has no status to poll and returns as described above.

Observed on a `PT-E550W` (main firmware 1.32): about 60 seconds after a job has finished, the status block reports the printing phase again although the printer is idle, and keeps doing so until the next job arrives. Treat `status.printing` as meaningful only around a job you have just sent, not as a general "busy" flag.

## Developing Without Hardware

`NetworkPrinterEmulator` answers the SNMP reads (including table walks), DNS service discovery questions and the web requests the toolkit sends, and records raw print jobs, all on loopback ports:

```js
import { NetworkPrinterEmulator } from 'labelprinterkit/src/node/testing/NetworkPrinterEmulator.mjs'

const emulator = await new NetworkPrinterEmulator({ mediaWidth: 12, printDurationMs: 500 }).start()
// emulator.host, emulator.snmpPort, emulator.rawPort, emulator.mdnsPort, emulator.httpPort,
// emulator.receivedJobs, emulator.setState({ errorLow: 0x04 })
await emulator.stop()
```

Point `SnmpClient` at `emulator.snmpPort`, `TcpBackend` or `WebNetworkBackend` at `emulator.rawPort`, `MdnsPrinterDiscovery.discover({ addresses: [emulator.host], port: emulator.mdnsPort })` at the responder, and `PrinterWebStatus` or `WsdPrinterClient` at `emulator.httpPort`.
