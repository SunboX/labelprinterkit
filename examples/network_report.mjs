// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

// Prints what a Brother label printer tells about itself over the network (Node.js):
//   node examples/network_report.mjs                # searches with DNS service discovery
//   node examples/network_report.mjs 192.168.0.50   # asks one address
import { MdnsPrinterDiscovery, NetworkPrinterReport, PrinterWebStatus, WsdPrinterClient } from '../src/node/index.mjs'

const hosts = process.argv[2] ? [process.argv[2]] : (await new MdnsPrinterDiscovery().discover()).map((printer) => printer.host)

if (!hosts.length) {
    console.log('No label printers answered. Pass the address of the printer as an argument.')
}

/**
 * Runs an optional read and returns `null` when the printer does not offer it.
 * @param {() => Promise<object>} read
 * @returns {Promise<object | null>}
 */
async function attempt(read) {
    try {
        return await read()
    } catch (_error) {
        return null
    }
}

for (const host of hosts) {
    const report = await new NetworkPrinterReport().read(host)
    if (!report) {
        console.log(`${host}: not a Brother label printer`)
        continue
    }
    const { device, firmware, state, media, counters, network, services } = report
    const wireless = network.wireless
    const web = await attempt(() => new PrinterWebStatus().read(host))
    const wsd = await attempt(() => new WsdPrinterClient().readPrinter(host))

    console.log(`${device.name} at ${host}`)
    console.log(`  serial ${device.serialNumber}, firmware ${firmware.version}, up for ${Math.round(device.uptimeSeconds / 60)} min`)
    console.log(
        `  state: ${state.consoleText} (${state.ready ? 'ready' : `not ready, errors: ${report.status.errors.join(', ') || 'none named'}`}), cover ${state.cover}`
    )
    console.log(
        `  power: ${String(state.power || 'unknown')
            .toLowerCase()
            .replaceAll('_', ' ')}`
    )
    console.log(
        `  tape: ${media.name || 'none'}; ${String(report.status.textColorName).toLowerCase()} on ${String(report.status.tapeColorName).toLowerCase()}`
    )
    const length = counters.printedLengthCentimeters == null ? '' : `, ${(counters.printedLengthCentimeters / 100).toFixed(2)} m of tape`
    console.log(`  printed labels: ${counters.printedPages}${length}`)
    console.log(`  network: ${network.ipAddress} via ${network.gateway || 'no gateway'}, ${network.nodeName} (${network.macAddress})`)
    if (wireless) {
        console.log(`  Wi-Fi: "${wireless.ssid}", ${wireless.linkSpeedMbps} Mbit/s, ${wireless.authentication}/${wireless.encryption}`)
    }
    console.log(`  services: TCP ${services.tcpPorts.join(', ')}; print channels ${services.channels.join(', ')}`)
    if (web) {
        console.log(`  web page: ${web.deviceStatus}, ${web.mediaStatus}, ${web.mediaName}`)
    }
    if (wsd) {
        console.log(`  WSD: ${wsd.state}${wsd.stateReason && wsd.stateReason !== 'None' ? ` (${wsd.stateReason})` : ''}`)
    }
}
