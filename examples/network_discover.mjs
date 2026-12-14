// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

// Lists Brother label printers on the local network (Node.js):
//   node examples/network_discover.mjs
import { NetworkPrinterDiscovery } from '../src/node/index.mjs'

const printers = await new NetworkPrinterDiscovery().discover()

if (!printers.length) {
    console.log('No label printers answered. Check that the printer is on the same network and SNMP is enabled.')
}

for (const printer of printers) {
    const media = printer.status.media
    const loaded = media.width ? `${media.width} mm ${String(media.mediaTypeName || '').toLowerCase().replaceAll('_', ' ')}` : 'no tape'
    console.log(`${printer.name} at ${printer.host}:${printer.port}`)
    console.log(`  serial ${printer.serialNumber}, firmware ${printer.firmwareVersion || 'unknown'}, node ${printer.nodeName}`)
    console.log(`  loaded: ${loaded}; ${printer.status.ready ? 'ready' : `errors: ${printer.status.errors.join(', ')}`}`)
    console.log(`  printer class: ${printer.modelId || 'not supported by this toolkit'}`)
}
