// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import dgram from 'node:dgram'
import net from 'node:net'
import { MediaType, PhaseTypes, PrinterModelCodes, TapeColor, TextColor } from '../../constants.mjs'
import { BrotherSnmpOids } from '../NetworkPrinterProbe.mjs'
import { SnmpCodec, SnmpErrorStatus, SnmpPduType, SnmpVersion } from '../SnmpCodec.mjs'

const STATUS_BLOCK_LENGTH = 32
const FIRMWARE_BLOCK_LENGTH = 128

/**
 * Loopback stand-in for a Brother network label printer: answers the SNMP reads the toolkit
 * performs and records everything sent to the raw print port. Meant for tests and for
 * developing without hardware.
 */
export class NetworkPrinterEmulator {
    #options
    #udpSocket = null
    #tcpServer = null
    #connections = new Set()
    #firmwareCursor = 0
    #receivedJobs = []
    #snmpRequests = []
    #dropSnmpRequests = 0
    #printingUntil = 0

    /**
     * @param {{ name?: string, modelCode?: number, serialNumber?: string, nodeName?: string, mediaWidth?: number, mediaType?: number, errorLow?: number, errorHigh?: number, firmware?: Array<{ name: string, raw: string }>, labelPrinter?: boolean, enterpriseOid?: string, printDurationMs?: number }} [options={}]
     */
    constructor(options = {}) {
        this.#options = {
            name: 'Brother PT-E550W',
            modelCode: PrinterModelCodes.E550W,
            serialNumber: 'E0Z000001',
            nodeName: 'BRW000000000001',
            mediaWidth: 18,
            mediaType: MediaType.LAMINATED_TAPE,
            errorLow: 0x00,
            errorHigh: 0x00,
            firmware: [
                { name: 'FP-BOOT', raw: 'V0100ALL_USA' },
                { name: 'FP-MAIN', raw: 'V0132ALL_USA' }
            ],
            labelPrinter: true,
            enterpriseOid: '1.3.6.1.4.1.2435.2.3.9.1',
            // How long the printing phase is reported after a job arrived.
            printDurationMs: 0,
            ...options
        }
    }

    /**
     * Address the emulator listens on.
     * @returns {string}
     */
    get host() {
        return '127.0.0.1'
    }

    /**
     * UDP port of the SNMP agent.
     * @returns {number}
     */
    get snmpPort() {
        return this.#udpSocket?.address().port ?? 0
    }

    /**
     * TCP port of the raw print service.
     * @returns {number}
     */
    get rawPort() {
        return this.#tcpServer?.address()?.port ?? 0
    }

    /**
     * Print jobs received so far, one entry per TCP connection.
     * @returns {Uint8Array[]}
     */
    get receivedJobs() {
        return this.#receivedJobs.slice()
    }

    /**
     * Object identifiers requested so far, in order.
     * @returns {string[]}
     */
    get snmpRequests() {
        return this.#snmpRequests.slice()
    }

    /**
     * Starts the SNMP agent and the raw print service on ephemeral loopback ports.
     * @returns {Promise<this>}
     */
    async start() {
        this.#udpSocket = dgram.createSocket('udp4')
        this.#udpSocket.on('message', (message, remote) => this.#handleSnmpMessage(message, remote))
        await new Promise((resolve, reject) => {
            this.#udpSocket.once('error', reject)
            this.#udpSocket.bind(0, this.host, resolve)
        })

        this.#tcpServer = net.createServer((socket) => {
            const chunks = []
            this.#connections.add(socket)
            socket.on('data', (chunk) => chunks.push(chunk))
            socket.on('error', () => {})
            socket.on('close', () => {
                this.#connections.delete(socket)
                this.#receivedJobs.push(new Uint8Array(Buffer.concat(chunks)))
                this.#printingUntil = Date.now() + this.#options.printDurationMs
            })
        })
        await new Promise((resolve, reject) => {
            this.#tcpServer.once('error', reject)
            this.#tcpServer.listen(0, this.host, resolve)
        })
        return this
    }

    /**
     * Stops both services.
     * @returns {Promise<void>}
     */
    async stop() {
        for (const socket of this.#connections) {
            socket.destroy()
        }
        await new Promise((resolve) => (this.#tcpServer ? this.#tcpServer.close(() => resolve()) : resolve()))
        await new Promise((resolve) => (this.#udpSocket ? this.#udpSocket.close(() => resolve()) : resolve()))
        this.#tcpServer = null
        this.#udpSocket = null
    }

    /**
     * Changes the reported printer state (loaded tape, error flags).
     * @param {{ mediaWidth?: number, mediaType?: number, errorLow?: number, errorHigh?: number }} changes
     */
    setState(changes) {
        Object.assign(this.#options, changes)
    }

    /**
     * Makes the agent ignore the next requests, to exercise timeouts and retries.
     * @param {number} count
     */
    dropNextSnmpRequests(count) {
        this.#dropSnmpRequests = Math.max(0, Number(count) || 0)
    }

    /**
     * Builds the 32-byte status block for the current state.
     * @returns {Uint8Array}
     */
    buildStatusBlock() {
        const block = new Uint8Array(STATUS_BLOCK_LENGTH)
        block.set([0x80, 0x20, 0x42, 0x30, this.#options.modelCode, 0x30])
        block[8] = this.#options.errorLow
        block[9] = this.#options.errorHigh
        block[10] = this.#options.mediaWidth
        block[11] = this.#options.mediaType
        block[19] = Date.now() < this.#printingUntil ? PhaseTypes.PRINTING : PhaseTypes.EDITING
        block[24] = TapeColor.WHITE
        block[25] = TextColor.BLACK
        return block
    }

    /**
     * Answers one SNMP request.
     * @param {Uint8Array} message
     * @param {{ address: string, port: number }} remote
     */
    #handleSnmpMessage(message, remote) {
        let request
        try {
            request = SnmpCodec.decodeMessage(message)
        } catch (_error) {
            return
        }
        if (request.pduType !== SnmpPduType.GET_REQUEST) {
            return
        }
        if (this.#dropSnmpRequests > 0) {
            this.#dropSnmpRequests -= 1
            return
        }

        const varbinds = request.varbinds.map((varbind) => {
            this.#snmpRequests.push(varbind.oid)
            return { oid: varbind.oid, ...this.#resolveValue(varbind.oid) }
        })
        const missingIndex = varbinds.findIndex((varbind) => varbind.type === 'no-such-object')
        // SNMPv1 has no per-binding exception values: one unknown identifier fails the whole request.
        const failsWholeRequest = request.version === SnmpVersion.V1 && missingIndex >= 0
        const response = SnmpCodec.encodeMessage({
            version: request.version,
            community: request.community,
            pduType: SnmpPduType.GET_RESPONSE,
            requestId: request.requestId,
            errorStatus: failsWholeRequest ? SnmpErrorStatus.NO_SUCH_NAME : SnmpErrorStatus.NO_ERROR,
            errorIndex: failsWholeRequest ? missingIndex + 1 : 0,
            varbinds: failsWholeRequest ? request.varbinds.map((varbind) => ({ oid: varbind.oid, type: 'null', value: null })) : varbinds
        })
        this.#udpSocket?.send(response, remote.port, remote.address)
    }

    /**
     * Resolves the value of one object identifier.
     * @param {string} oid
     * @returns {{ type: string, value: unknown }}
     */
    #resolveValue(oid) {
        const options = this.#options
        switch (oid) {
            case BrotherSnmpOids.SYS_DESCR:
                return { type: 'octet-string', value: 'Brother NC-EMULATOR, Firmware Ver.1.00  ,MID 0000' }
            case BrotherSnmpOids.SYS_OBJECT_ID:
                return { type: 'oid', value: options.enterpriseOid }
            case BrotherSnmpOids.SYS_NAME:
                return { type: 'octet-string', value: options.nodeName }
            case BrotherSnmpOids.MAC_ADDRESS:
                return { type: 'octet-string', value: [0x02, 0x00, 0x00, 0x00, 0x00, 0x01] }
            case BrotherSnmpOids.DEVICE_DESCR:
                return { type: 'octet-string', value: options.name }
            case BrotherSnmpOids.SERIAL_NUMBER:
                return { type: 'octet-string', value: options.serialNumber }
        }
        if (!options.labelPrinter) {
            return { type: 'no-such-object', value: null }
        }
        if (oid === BrotherSnmpOids.STATUS_BLOCK) {
            return { type: 'octet-string', value: this.buildStatusBlock() }
        }
        if (oid === BrotherSnmpOids.FIRMWARE_COUNT) {
            // Like the real device, reading the count rewinds the firmware list.
            this.#firmwareCursor = 0
            return { type: 'octet-string', value: [options.firmware.length, 0x00] }
        }
        if (oid === BrotherSnmpOids.FIRMWARE_ENTRY) {
            const entry = options.firmware[this.#firmwareCursor]
            this.#firmwareCursor += 1
            return { type: 'octet-string', value: NetworkPrinterEmulator.#buildFirmwareBlock(entry, options.modelCode) }
        }
        return { type: 'no-such-object', value: null }
    }

    /**
     * Builds one 128-byte firmware block; past the end of the list the block is all zero.
     * @param {{ name: string, raw: string } | undefined} entry
     * @param {number} modelCode
     * @returns {Uint8Array}
     */
    static #buildFirmwareBlock(entry, modelCode) {
        const block = new Uint8Array(FIRMWARE_BLOCK_LENGTH)
        if (!entry) {
            return block
        }
        block.set([0x90, 0x80, 0x30, modelCode, 0x30])
        block.set(new TextEncoder().encode(entry.name), 32)
        block.set(new TextEncoder().encode(entry.raw), 64)
        return block
    }
}
