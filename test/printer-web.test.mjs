// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test'
import assert from 'node:assert/strict'

import { ErrorCodes } from '../src/index.mjs'
import { PrinterWebStatus, WsdPrinterClient } from '../src/node/index.mjs'
import { NetworkPrinterEmulator } from '../src/node/testing/NetworkPrinterEmulator.mjs'

async function withEmulator(options, run) {
    const emulator = await new NetworkPrinterEmulator(options).start()
    try {
        return await run(emulator)
    } finally {
        await emulator.stop()
    }
}

test('PrinterWebStatus reads display text and loaded tape from the public status page', async () => {
    await withEmulator({ mediaName: '18mm(0.70")' }, async (emulator) => {
        const status = await new PrinterWebStatus().read(emulator.host, { port: emulator.httpPort })

        assert.deepEqual(status, {
            name: 'Brother PT-E550W',
            deviceStatus: 'READY',
            deviceStatusLevel: 'ok',
            emulation: 'Raster',
            mediaStatus: 'Not Empty',
            mediaName: '18mm(0.70")',
            mediaWidth: 18,
            fields: { Emulation: 'Raster', 'Media Status': 'Not Empty', 'Media Type': '18mm(0.70")' }
        })
    })
})

test('PrinterWebStatus reports an error state and an empty cassette bay', async () => {
    await withEmulator({ mediaWidth: 0, errorLow: ErrorCodes.NO_MEDIA }, async (emulator) => {
        const status = await new PrinterWebStatus().read(emulator.host, { port: emulator.httpPort })

        assert.equal(status.deviceStatus, 'ERROR')
        assert.equal(status.deviceStatusLevel, 'error')
        assert.equal(status.mediaStatus, 'Empty')
        assert.equal(status.mediaName, '')
        assert.equal(status.mediaWidth, null)
    })
})

test('PrinterWebStatus rejects pages that are not the status page', async () => {
    const page = (status, body) => async () => new Response(body, { status })

    assert.equal(PrinterWebStatus.parse('<html><body>Login</body></html>'), null)
    assert.equal(PrinterWebStatus.parse(null), null)
    await assert.rejects(new PrinterWebStatus({ fetch: page(200, '<html></html>') }).read('192.168.0.50'), /returned no status page/)
    await assert.rejects(new PrinterWebStatus({ fetch: page(404, 'Not Found') }).read('192.168.0.50'), /HTTP 404/)
})

test('PrinterWebStatus asks for English labels on the given port', async () => {
    const calls = []
    const reader = new PrinterWebStatus({
        fetch: async (url, options) => {
            calls.push([url, options.headers['Accept-Language']])
            return new Response('<div id="moni_data"><span class="moni moniOk">READY</span></div>')
        }
    })

    assert.equal((await reader.read('192.168.0.50')).deviceStatus, 'READY')
    assert.deepEqual(calls, [['http://192.168.0.50:80/general/status.html', 'en']])
})

test('WsdPrinterClient reads the device description', async () => {
    await withEmulator({}, async (emulator) => {
        const device = await new WsdPrinterClient().readDevice(emulator.host, { port: emulator.httpPort })

        assert.deepEqual(device, {
            manufacturer: 'Brother',
            modelName: 'Brother PT-E550W',
            modelNumber: 'PT-E550W',
            friendlyName: 'Brother PT-E550W [000000000001]',
            firmwareVersion: '1.00',
            serialNumber: 'E0Z000001',
            presentationUrl: `http://${emulator.host}:${emulator.httpPort}/`,
            category: 'Printers'
        })
    })
})

test('WsdPrinterClient reads the print service state', async () => {
    await withEmulator({}, async (emulator) => {
        const client = new WsdPrinterClient()
        const idle = await client.readPrinter(emulator.host, { port: emulator.httpPort })

        assert.deepEqual(idle, {
            state: 'Idle',
            stateReason: 'None',
            queuedJobs: 0,
            conditions: [],
            deviceId: 'MFG:Brother;CMD:PJL;MDL:PT-E550W;CLS:PRINTER;',
            printerName: 'Brother PT-E550W Printer',
            memoryKilobytes: 6144
        })

        emulator.setState({ errorHigh: ErrorCodes.COVER_OPEN >> 8 })
        const stopped = await client.readPrinter(emulator.host, { port: emulator.httpPort })
        assert.equal(stopped.state, 'Stopped')
        assert.equal(stopped.stateReason, 'AttentionRequired')
        assert.deepEqual(stopped.conditions, [{ name: 'Unknown', severity: 'Critical' }])
    })
})

test('WsdPrinterClient reports SOAP faults and HTTP errors', async () => {
    const fault =
        '<s:Envelope><s:Body><s:Fault><s:Reason><s:Text xml:lang="en">The action is not supported</s:Text></s:Reason></s:Fault></s:Body></s:Envelope>'

    await assert.rejects(
        new WsdPrinterClient({ fetch: async () => new Response(fault, { status: 500 }) }).readDevice('192.168.0.50'),
        /The action is not supported/
    )
    await assert.rejects(
        new WsdPrinterClient({ fetch: async () => new Response('', { status: 404 }) }).readPrinter('192.168.0.50'),
        /HTTP 404/
    )
})
