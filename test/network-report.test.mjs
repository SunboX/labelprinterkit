// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test'
import assert from 'node:assert/strict'

import { ErrorCodes, StatusCodes } from '../src/index.mjs'
import { NetworkPrinterReport, NetworkReportOids, SnmpClient, SnmpVersion } from '../src/node/index.mjs'
import { NetworkPrinterEmulator } from '../src/node/testing/NetworkPrinterEmulator.mjs'

async function withEmulator(options, run, clientOptions = {}) {
    const emulator = await new NetworkPrinterEmulator(options).start()
    try {
        const snmpClient = new SnmpClient({ port: emulator.snmpPort, timeoutMs: 500, ...clientOptions })
        return await run(emulator, new NetworkPrinterReport({ snmpClient }))
    } finally {
        await emulator.stop()
    }
}

test('NetworkPrinterReport reads identity, state, tape, counters, network and services', async () => {
    await withEmulator({ mediaName: '18mm(0.70")' }, async (emulator, reporter) => {
        const report = await reporter.read(emulator.host)

        assert.deepEqual(report.device, {
            name: 'Brother PT-E550W',
            model: 'PT-E550W',
            serialNumber: 'E0Z000001',
            deviceId: 'MFG:Brother;CMD:PJL;MDL:PT-E550W;CLS:PRINTER;',
            contact: '',
            location: '',
            uptimeSeconds: 6430,
            memoryKilobytes: 6144
        })
        assert.deepEqual(report.firmware, { version: '1.32', networkCard: 'Brother NC-EMULATOR, Firmware Ver.1.00 ,MID 0000' })
        assert.deepEqual(report.state, {
            ready: true,
            consoleText: 'READY',
            deviceStatus: 'running',
            printerStatus: 'idle',
            statusCode: 10001,
            cover: 'closed',
            power: 'AC_ADAPTER'
        })
        assert.deepEqual(report.media, {
            name: '18mm(0.70")',
            width: 18,
            mediaType: 1,
            mediaTypeName: 'LAMINATED_TAPE',
            mediaId: 'W18',
            isKnown: true
        })
        assert.equal(report.status.modelId, 'E550W')
        assert.deepEqual(report.counters, {
            printedPages: 120,
            printedLengthCentimeters: 810,
            entries: [
                { id: 0x00, valid: true, value: 120 },
                { id: 0xd2, valid: true, value: 125 },
                { id: 0x60, valid: true, value: 810 },
                { id: 0x12, valid: false, value: 0 }
            ]
        })
        assert.deepEqual(report.network, {
            nodeName: 'BRW000000000001',
            macAddress: '02:00:00:00:00:01',
            ipAddress: '192.168.0.50',
            subnetMask: '255.255.255.0',
            gateway: '192.168.0.1',
            linkSpeedMbps: 72,
            wireless: { ssid: 'ExampleNet', linkSpeedMbps: 72, authentication: 'wpa2-psk', encryption: 'aes' }
        })
        assert.deepEqual(report.services, {
            tcpPorts: [21, 23, 80, 515, 9100],
            udpPorts: [69, 137, 138, 161, 3702, 5353],
            channels: ['serial', 'lpd', 'raw', 'ftp', 'tftp', 'usb', 'http']
        })
    })
})

test('NetworkPrinterReport works with an SNMPv1 agent', async () => {
    await withEmulator(
        {},
        async (emulator, reporter) => {
            const report = await reporter.read(emulator.host)

            assert.equal(report.state.ready, true)
            assert.equal(report.media.name, '18mm')
            assert.deepEqual(report.services.tcpPorts, [21, 23, 80, 515, 9100])
        },
        { version: SnmpVersion.V1 }
    )
})

test('NetworkPrinterReport shows an error the display reports', async () => {
    await withEmulator({}, async (emulator, reporter) => {
        emulator.setState({ errorHigh: ErrorCodes.COMMUNICATION_ERROR >> 8, statusType: StatusCodes.ERROR_OCCURRED })
        const report = await reporter.read(emulator.host, { includeServices: false })

        assert.equal(report.state.ready, false)
        assert.equal(report.state.consoleText, 'ERROR')
        assert.equal(report.state.deviceStatus, 'down')
        assert.equal(report.state.printerStatus, 'other')
        assert.equal(report.state.statusCode, 80004)
        assert.deepEqual(report.status.errors, ['COMMUNICATION_ERROR'])
        assert.equal(report.services, null)
    })
})

test('NetworkPrinterReport reports an open cover and a printer without wireless network', async () => {
    await withEmulator(
        { ssid: '', errorHigh: ErrorCodes.COVER_OPEN >> 8, counters: [{ id: 0x60, valid: false, value: 0 }] },
        async (emulator, reporter) => {
            const report = await reporter.read(emulator.host, { includeServices: false })

            assert.equal(report.state.cover, 'open')
            assert.equal(report.network.wireless, null)
            // A counter the printer marks as invalid is not reported as a length.
            assert.equal(report.counters.printedLengthCentimeters, null)
        }
    )
})

test('NetworkPrinterReport returns null for devices without a label printer status block', async () => {
    await withEmulator({ labelPrinter: false, name: 'Brother HL-L2350DW' }, async (emulator, reporter) => {
        assert.equal(await reporter.read(emulator.host), null)
    })
})

test('NetworkPrinterReport reads its values in few requests', async () => {
    await withEmulator({}, async (emulator, reporter) => {
        await reporter.read(emulator.host, { includeServices: false })

        // One identifier per object plus the two wireless names, none asked twice.
        assert.equal(emulator.snmpRequests.length, Object.keys(NetworkReportOids).length + 2)
        assert.equal(new Set(emulator.snmpRequests).size, emulator.snmpRequests.length)
    })
})

test('NetworkPrinterReport.parseCounters reads entries up to the end marker and ignores truncated data', () => {
    const bytes = Uint8Array.from([
        0xd2, 0x01, 0x04, 0x00, 0x00, 0x0d, 0x5c, 0x00, 0x01, 0x04, 0x00, 0x00, 0x0d, 0x57, 0x12, 0x00, 0x04, 0, 0, 0, 0, 0xff, 0x60, 0x01
    ])

    assert.deepEqual(NetworkPrinterReport.parseCounters(bytes), [
        { id: 0xd2, valid: true, value: 3420 },
        { id: 0x00, valid: true, value: 3415 },
        { id: 0x12, valid: false, value: 0 }
    ])
    assert.deepEqual(NetworkPrinterReport.parseCounters(Uint8Array.from([0x60, 0x01, 0x04, 0x00, 0x00])), [])
    assert.deepEqual(NetworkPrinterReport.parseCounters(null), [])
})

test('NetworkPrinterReport.parseListeningTcpPorts keeps listening sockets only', () => {
    const table = '1.3.6.1.2.1.6.13.1.1'
    const rows = new Map([
        [`${table}.0.0.0.0.9100.0.0.0.0.0`, { type: 'integer', value: 2 }],
        [`${table}.0.0.0.0.80.0.0.0.0.0`, { type: 'integer', value: 2 }],
        [`${table}.192.168.0.50.9100.192.168.0.20.50000`, { type: 'integer', value: 5 }],
        [`${table}.192.168.0.50.631.192.168.0.20.50001`, { type: 'integer', value: 5 }],
        [`${table}.0.0.0.0`, { type: 'integer', value: 2 }]
    ])

    assert.deepEqual(NetworkPrinterReport.parseListeningTcpPorts(rows), [80, 9100])
})
