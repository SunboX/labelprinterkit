<!--
SPDX-FileCopyrightText: 2026 André Fiedler

SPDX-License-Identifier: CC-BY-SA-4.0
-->

### Labelprinterkit (JavaScript, WebUSB/WebBluetooth/Network)

Browser-ready label printing toolkit for Brother P-Touch devices. Everything is ESM (`.mjs`) and async/await friendly. Backends: WebUSB, WebBluetooth (for BLE-capable models or adapters) and network printing over Wi-Fi/LAN, straight from the browser or from Node.js.

NPM package: [`labelprinterkit`](https://www.npmjs.com/package/labelprinterkit)

Live production use: [`labelprinter.app`](https://labelprinter.app/)

#### Quickstart

```bash
npm install labelprinterkit
```

```js
// main.mjs (served over https or localhost)
import {
    P700,
    Job,
    Media,
    Resolution,
    Label,
    TextItem,
    BoxItem,
    WebUSBBackend,
    WebBluetoothBackend,
    getLibraryVersion
} from 'labelprinterkit'

async function connectBackend(mode = 'usb') {
    if (mode === 'usb') {
        // USB printer class (07h). Must be triggered by a user gesture.
        return WebUSBBackend.requestDevice({ filters: [{ classCode: 7 }] })
    }
    if (mode === 'ble') {
        // Provide the BLE service/characteristic UUIDs for your device.
        return WebBluetoothBackend.requestDevice({
            serviceUuid: '0000xxxx-0000-1000-8000-00805f9b34fb',
            writeCharacteristicUuid: '0000yyyy-0000-1000-8000-00805f9b34fb',
            notifyCharacteristicUuid: '0000zzzz-0000-1000-8000-00805f9b34fb',
            filters: [{ namePrefix: 'PT-' }]
        })
    }
    throw new Error('Unknown backend mode')
}

async function printSample() {
    const backend = await connectBackend('usb') // or "ble"
    const media = Media.W12
    const resolution = Resolution.LOW

    // Row heights should sum to media.printArea so Job.addPage() accepts the page width.
    const rowAHeight = Math.floor(media.printArea * 0.58)
    const rowBHeight = media.printArea - rowAHeight
    const rowA = new BoxItem(rowAHeight, [new TextItem(rowAHeight, 'First line', '28px sans-serif')])
    const rowB = new BoxItem(rowBHeight, [new TextItem(rowBHeight, 'Second line', '22px sans-serif')])
    const label = new Label(resolution, rowA, rowB)

    const job = new Job(media, { resolution })
    job.addPage(label)

    const printer = new P700(backend) // P750W/E500/E550W are available shims too
    await printer.print(job)
}

printSample().catch(console.error)
```

Runtime version access:

```js
import { getLibraryVersion } from 'labelprinterkit'

console.log(getLibraryVersion()) // "1.1.0"
```

For a richer layout with a QR code, see `examples/complex_label_with_qrcode.mjs` (uses the `qrcode` ESM from jsdelivr and exposes `window.printLabel` you can wire to a button). An interactive editor with drag-to-reorder, resizing, font/QR editing, and label size controls lives in `examples/complex_label_with_frontend/index.html` (served over https/localhost).

## Run the web editor locally

```bash
npm install
PORT=3000 npm start
# then open http://localhost:3000/examples/complex_label_with_frontend/
npm test
```

The Express server (`examples/server.mjs`) serves the repo as static files; the editor is under `/examples/complex_label_with_frontend/`. Use a Chromium-based browser with WebUSB/WebBluetooth enabled. When using BLE, populate the UUID fields in the UI for your device. Printing still requires a user gesture (click) to grant device access. You can also set a custom media length (mm) in the UI; it converts to dots using the selected resolution’s Y DPI and enforces the protocol minimums.

The editor uses dedicated Web Workers for preview rendering (`preview-render.worker.mjs`) and raster/compression print preparation (`print-prep.worker.mjs`). If worker APIs are unavailable, it falls back to main-thread rendering/preparation.

#### API highlights

-   `Label`, `TextItem`, `BoxItem` (from `src/label.mjs`): Canvas-based layout helpers. You can also use `Page.fromImageData(...)` if you already have a bitmap.
-   `Job` (from `src/job.mjs`): Validates media width/resolution, supports auto-cut, chain printing, and special tape flags.
-   Printers (from `src/printers.mjs`): Implements the Brother raster protocol with PackBits compression.
-   `Status.mediaDetails` and `PrinterErrorCode.MEDIA_MISMATCH` (from `src/printers.mjs`): inspect unsupported loaded cassette details without parsing human-readable error strings.
-   `getLibraryVersion()` / `LIBRARY_VERSION` (from `src/version.mjs`): Runtime library version access.
-   Backends:
    -   `WebUSBBackend` for USB printer class devices.
    -   `WebBluetoothBackend` for BLE devices when you supply the service/characteristic UUIDs and enable notifications.
    -   `WebNetworkBackend` for Wi-Fi/LAN printers straight from the browser, without a server or proxy.
    -   `TcpBackend` (from `labelprinterkit/node`) for Wi-Fi/LAN printers directly from Node.js.
-   Network helpers (from `labelprinterkit/node`): `NetworkPrinterDiscovery` finds printers with an SNMP broadcast, `NetworkPrinterProbe` reads model, serial number, firmware versions and loaded tape.
-   Device information (from `labelprinterkit/node`): `NetworkPrinterReport` reads state, display text, loaded tape, counters, network and Wi-Fi details and the offered services; `MdnsPrinterDiscovery` finds printers with DNS service discovery (Bonjour); `PrinterWebStatus` reads the printer's public status page; `WsdPrinterClient` reads the WSD device and printer description.

#### Network printing (Wi-Fi/LAN)

```js
// Browser: the job goes to the printer's raw port as an HTTP request, no server in between
import { E550W, WebNetworkBackend } from 'labelprinterkit'

await new E550W(new WebNetworkBackend({ host: '192.168.0.50' })).print(job)
```

```js
// Node.js
import { E550W } from 'labelprinterkit'
import { NetworkPrinterDiscovery, TcpBackend } from 'labelprinterkit/node'

const [printer] = await new NetworkPrinterDiscovery().discover()
console.log(printer.name, printer.host, printer.firmwareVersion) // "Brother PT-E550W" "192.168.0.50" "1.32"
await new E550W(new TcpBackend({ host: printer.host })).print(job)
```

From a public HTTPS page the browser path needs Chrome or Edge 142 or newer, where the user allows the site to reach devices on the local network. It has no return channel: no status, no discovery. Those need SNMP and are available from Node.js; `node examples/network_discover.mjs` lists the printers on your network with model, serial number, firmware and loaded tape. See [Network Printing](docs/network-printing.md) for the details.

#### Documentation

-   [Docs Index](docs/README.md)
-   [Getting Started](docs/getting-started.md)
-   [Layout And Pages](docs/layout-and-pages.md)
-   [Job And Media](docs/job-and-media.md)
-   [Printers And Status](docs/printers-and-status.md)
-   [Backends](docs/backends.md)
-   [Network Printing](docs/network-printing.md)
-   [Network Interface Reference](docs/network-interface.md)
-   [Constants Reference](docs/constants-reference.md)
-   [Raster And Compression](docs/raster-and-compression.md)
-   [Printer Status Errors](docs/printer-status-errors.md)

#### Notes

-   WebUSB/WebBluetooth require a secure context (https or localhost) and a user gesture to request devices/ports.
-   Fonts come from whatever your page loads; adjust the CSS font stack you pass into `TextItem`.
-   If you need to debug output, use `bitmapToImageData` from `src/page.mjs` to visualize the raster data in a canvas.
-   Print mismatches now include structured `error.details.loadedMedia` / `error.details.expectedMedia` payloads so callers can localize or enrich tape mismatch messages.

#### License

This project is available under two licensing options:

##### 1. Open-source license

Source code, examples, and tests are licensed under the GNU General Public License v3.0 or later (`GPL-3.0-or-later`).

You may use, modify, and distribute this project under the GPL. If you distribute modified versions or larger works based on this project, they must comply with the GPL, including source-code availability requirements.

Documentation is licensed under Creative Commons Attribution-ShareAlike 4.0 (`CC-BY-SA-4.0`) unless otherwise marked.

##### 2. Commercial/proprietary license

For use in closed-source, proprietary, or otherwise GPL-incompatible products, a separate commercial license is required.

Commercial licensing contact: https://github.com/SunboX

##### Attribution / notices

Copyright (C) 2026 André Fiedler.

Copyright, license, attribution, and source-origin notices must be preserved as required by the GPL and the notice files in this repository. See `NOTICE.md` and `COMMERCIAL-LICENSE.md` for details.
