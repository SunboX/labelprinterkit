<!--
SPDX-FileCopyrightText: 2026 André Fiedler

SPDX-License-Identifier: CC-BY-SA-4.0
-->

# Network Interface Reference

What a Brother P-touch printer offers on its Wi-Fi/LAN interface besides printing, and how the toolkit reads it. Everything on this page was measured on a `PT-E550W` (main firmware 1.32, network card `NC-21024w` firmware 1.00) unless a source is named. Printing itself is described in [network-printing.md](network-printing.md).

All readers on this page run in Node.js (`labelprinterkit/node`). A web page can read none of this; the reasons are listed under [What A Web Page Can Read](#what-a-web-page-can-read).

## Services

| Service | Port | What it offers | Toolkit |
| --- | --- | --- | --- |
| Raw print | TCP `9100` | Accepts raster data. Sends nothing back: no reply to a status request (`ESC i S`), none to PJL queries. | `TcpBackend`, `WebNetworkBackend` |
| SNMP v1/v2c | UDP `161` | Status block, identity, firmware, loaded tape, display text, counters, network and Wi-Fi configuration, list of services. Read community `public`. | `NetworkPrinterProbe`, `NetworkPrinterReport`, `NetworkPrinterDiscovery` |
| DNS service discovery (mDNS) | UDP `5353` | Announces `_pdl-datastream._tcp` (9100), `_printer._tcp` (515) and `_http._tcp` (80). | `MdnsPrinterDiscovery` |
| HTTP | TCP `80` | Web interface. The status page is public, every other page asks for the administrator password. Also the WSD endpoints. | `PrinterWebStatus`, `WsdPrinterClient` |
| WS-Discovery | UDP `3702` | Answers a probe with the address of the WSD device endpoint. | not needed, the endpoint path is fixed |
| LPD | TCP `515` | Line printer daemon. Queue state requests answer `no entries`. | not implemented, see [Open Points](#open-points) |
| FTP | TCP `21` | Banner `FTP print service`. `USER anonymous` logs in without a password; there is no directory listing. | not implemented, see [Open Points](#open-points) |
| Telnet | TCP `23` | Configuration console behind a password. | not used |
| TFTP, NetBIOS | UDP `69`, `137`, `138` | Listed among the open ports; not examined. | not used |

The toolkit only reads: it sends SNMP `GET` and `GETNEXT` requests, HTTP `GET` requests and two read-only SOAP requests. It never logs in and never writes a setting.

## Device Report

`NetworkPrinterReport` collects what SNMP offers in one call:

```js
import { NetworkPrinterReport } from 'labelprinterkit/node'

const report = await new NetworkPrinterReport().read('192.168.0.50')
```

```js
{
  host: '192.168.0.50',
  device: { name: 'Brother PT-E550W', model: 'PT-E550W', serialNumber: 'E0Z000001',
            deviceId: 'MFG:Brother;CMD:PJL;MDL:PT-E550W;CLS:PRINTER;', contact: '', location: '',
            uptimeSeconds: 6430, memoryKilobytes: 6144 },
  firmware: { version: '1.32', networkCard: 'Brother NC-21024w, Firmware Ver.1.00 ,MID …' },
  state: { ready: true, consoleText: 'READY', deviceStatus: 'running', printerStatus: 'idle',
           statusCode: 10001, cover: 'closed', power: 'AC_ADAPTER' },
  media: { name: '18mm(0.70")', width: 18, mediaTypeName: 'LAMINATED_TAPE', mediaId: 'W18', … },
  status: { … },             // Status.toSummary() of the 32-byte status block
  counters: { printedPages: 3415, printedLengthCentimeters: 23117, entries: [{ id: 0, valid: true, value: 3415 }, …] },
  network: { nodeName: 'BRW…', macAddress: '…', ipAddress: '192.168.0.50', subnetMask: '255.255.255.0',
             gateway: '192.168.0.1', linkSpeedMbps: 72,
             wireless: { ssid: '…', linkSpeedMbps: 72, authentication: 'wpa2-psk', encryption: 'aes' } },
  services: { tcpPorts: [21, 23, 80, 515, 9100], udpPorts: [69, 137, …],
              channels: ['serial', 'lpd', 'raw', 'ftp', 'tftp', 'usb', 'http'] }
}
```

`read(host)` returns `null` for a device that is not a Brother label printer. Pass `{ includeServices: false }` to skip the three table walks behind `services`. `network.wireless` is `null` when no wireless network is configured.

`node examples/network_report.mjs [address]` prints the report for one address or for every printer found.

### Where The Values Come From

| Value | Object | Notes |
| --- | --- | --- |
| Status block | `1.3.6.1.4.1.2435.3.3.9.1.6.1.0` | The 32 bytes a USB printer sends for `ESC i S`. Documented by Brother as the network status path. |
| Display text | `prtConsoleDisplayBufferText` `1.3.6.1.2.1.43.16.5.1.2.1.1` | `READY` or `ERROR`, padded to 16 characters. |
| Loaded tape as text | `prtInputMediaName` `1.3.6.1.2.1.43.8.2.1.12.1.1` | For example `18mm(0.70")`. |
| Device and printer state | `hrDeviceStatus`, `hrPrinterStatus` | `running`/`idle` when ready, `down`/`other` in an error state. |
| Brother status code | `1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.6.0` | `10001` when ready; `80004` was seen during a communication error. The same number appears in `prtAlertLocation`. |
| Cover | `prtCoverStatus` `1.3.6.1.2.1.43.6.1.1.3.1.1` | |
| Printed labels | `prtMarkerLifeCount` `1.3.6.1.2.1.43.10.2.1.4.1.1` | Equals counter id `0` of the Brother counter list. |
| Counter list | `1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.10.0` | Entries of id, validity flag, length and a big-endian value, ended by `0xFF`. Id `0x00` is the number of printed labels. Id `0x60` is the total print length in centimetres: it matches the value the printer's device information page shows. The others are passed through. |
| Main firmware version | `prtInterpreterVersion` `1.3.6.1.2.1.43.15.1.1.6.1.1` | The component list (`FP-BOOT`, `FP-MAIN`, …) comes from `NetworkPrinterProbe.readFirmware`. |
| IEEE 1284 device id | `1.3.6.1.4.1.2435.2.3.9.1.1.7.0` | |
| Address, mask, gateway | `1.3.6.1.4.1.2435.2.4.3.1240.5.2.{3,4,5}.0` | |
| Wi-Fi name, speed, security | `1.3.6.1.4.1.2435.2.4.3.100.11.1.3.0`, `…100.21.1.{3,7,8}.0` | Speed in tenths of Mbit/s. Security is an index into the printer's own name tables (`…100.1.1.4.1.3`, `…100.1.1.6.1.3`). |
| Listening services | `tcpConnState`, `udpLocalPort`, `prtChannelType` | |

`SnmpClient.walk(host, rootOid)` reads any other subtree with `GETNEXT` requests.

## Finding Printers With DNS Service Discovery

```js
import { MdnsPrinterDiscovery } from 'labelprinterkit/node'

const printers = await new MdnsPrinterDiscovery().discover()
// [{ name: 'Brother PT-E550W', model: 'PT-E550W', modelId: 'E550W', supported: true,
//    host: '192.168.0.50', hostName: 'BRN….local', port: 9100, adminUrl: 'http://BRN….local./',
//    services: [{ type: '_pdl-datastream._tcp', port: 9100, txt: { … } }, { type: '_printer._tcp', port: 515, txt: { … } }] }]
```

The query leaves from an ordinary UDP port on every local network and asks for a direct answer, so it needs neither port `5353` nor a multicast group membership. `port` is the raw print port, ready for `TcpBackend` or `WebNetworkBackend`. Text record keys are lower-cased (`usb_mdl`, `pdl`, `adminurl`, …); the printer announces `pdl=application/vnd.brother-hbp`.

Compared with `NetworkPrinterDiscovery` (SNMP broadcast): DNS service discovery does not need SNMP and also crosses networks joined by an mDNS reflector, but it does not return status, serial number or firmware. Use `NetworkPrinterProbe.inspect(host)` or `NetworkPrinterReport.read(host)` on a found address for those.

## Public Status Page

```js
import { PrinterWebStatus } from 'labelprinterkit/node'

const page = await new PrinterWebStatus().read('192.168.0.50')
// { name: 'Brother PT-E550W', deviceStatus: 'READY', deviceStatusLevel: 'ok', emulation: 'Raster',
//   mediaStatus: 'Not Empty', mediaName: '18mm(0.70")', mediaWidth: 18, fields: { … } }
```

This is `/general/status.html`, the only page of the web interface that needs no login, and it does not need SNMP. `deviceStatusLevel` is the marking the page gives the text: `ok`, `warning`, `error` or `etc` according to the printer's style sheet; `error` was observed in an error state.

## WSD

```js
import { WsdPrinterClient } from 'labelprinterkit/node'

const client = new WsdPrinterClient()
await client.readDevice('192.168.0.50')   // manufacturer, modelName, modelNumber, friendlyName, serialNumber, firmwareVersion, …
await client.readPrinter('192.168.0.50')  // { state: 'Idle', stateReason: 'None', queuedJobs: 0, conditions: [], deviceId, printerName, … }
```

Web Services for Devices is what Windows uses to install and monitor network printers. `state` is `Stopped` with the reason `AttentionRequired` in an error state. The interface knows nothing about tapes (media size `unknown`), and `firmwareVersion` is the version of the network card, not of the main firmware.

## More In The Status Block

`Status` reads two more fields of the 32-byte block:

- `status.power` (byte 6, see `PowerState`): `AC_ADAPTER` while the printer runs from its adapter. Brother documents this byte as battery level for the PT-P900 family; the PT-E550W reference calls it reserved, but the printer fills it.
- `status.phaseNumber` (bytes 20/21): detail of the phase. While editing `0` means ready to receive and `1` feeding; while printing `0` means printing.

`ErrorCodes` names every bit of the two error bytes, and `status.ready()` is false for any set bit and for the status type `ERROR_OCCURRED`. Brother's reference for the PT-E550W/P750W lists only seven of the bits; the other names follow the QL and PT-P900 references. `COMMUNICATION_ERROR` (error information 2, bit 2) is marked unused for the PT-E550W, yet that printer sets it, see [Cautions](#cautions).

## What A Web Page Can Read

Nothing. The printer holds the information, but every path to it is closed to a page:

| Source | Why a web page cannot read it |
| --- | --- |
| SNMP, DNS service discovery, WS-Discovery | They use UDP. A page has no UDP sockets. |
| Status page and WSD on port `80` | The printer sends no CORS headers. A `no-cors` request succeeds, but its response is opaque; the SOAP requests would also need a preflight the printer cannot answer. No script, image or style sheet that changes with the printer's state was found in the web interface. |
| FTP, Telnet, LPD | Not HTTP, and their ports (`21`, `23`, `515`) are on the list of ports browsers refuse to connect to. |
| Raw print port `9100` | The printer never sends anything on it. |

In a browser, status is available over USB only (`WebUSBBackend`). `WebNetworkBackend.probe(...)` can tell whether a device answers at an address, nothing more.

## Cautions

- **Send only raster data to port `9100`.** During these measurements the printer entered an error state: display `ERROR`, status type `ERROR_OCCURRED`, error information 2 bit 2, Brother status code `80004`, `hrDeviceStatus` `down`. It followed probes with data that was not a print job (PJL text on port `9100`, and an FTP data connection that was opened and closed without data); which of them triggered it was not isolated. "Initialize" (`ESC @`) over the network did not clear the state. The message had to be confirmed on the printer.
- **FTP data connections:** once a passive data port has been requested it has to be used. Until something connects to it, every further request is answered with `450 Data connection busy`.
- **`status.printing` after a job:** see the note in [network-printing.md](network-printing.md#completion-and-errors).

## Open Points

- **Printing over LPD and FTP.** Brother's developer FAQ names "TCP/IP (Port 9100), LPR, FTP" as ways to send commands, and older Brother print server manuals describe both (LPD queue `BINARY_P1`; FTP: log in with any name, switch to binary, send a file). Neither was tried on the PT-E550W, so the toolkit has no backend for them.
- **Counter ids `0xD1` and `0xD2`.** `0xD2` counts up with printing (possibly cuts), `0xD1` did not change during ten labels; their meaning is not documented.
- **`1.3.6.1.4.1.2435.3.3.9.1.6.3.0`**, a second 32-byte block with head mark `0x81`: meaning unknown.
- **Other models.** A `PT-P750W` is expected to behave the same way but was not available.

## Sources

- Brother, _Raster Command Reference PT-E550W/P750W/P710BT_ (status block, error bits): <https://download.brother.com/welcome/docp100064/cv_pte550wp750wp710bt_eng_raster_102.pdf>
- Brother developer FAQ (status over the network is the SNMP object above; protocols for sending commands): <https://support.brother.com/g/s/es/dev/en/command/faq/index.html>
- Brother, _P-touch Template Manual PT-P900 series_ (battery level in byte 6): <https://download.brother.com/welcome/docp100187/cv_ptp900_eng_ptemp_103.pdf>
- Brother, _Raster Command Reference QL-800/810W/820NWB_ (names of the remaining error bits): <https://download.brother.com/welcome/docp100278/cv_ql800_eng_raster_101.pdf>
- WHATWG Fetch, port blocking: <https://fetch.spec.whatwg.org/#port-blocking>
