// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import dgram from 'node:dgram'
import http from 'node:http'
import net from 'node:net'
import { MediaType, PhaseTypes, PowerState, PrinterModelCodes, StatusCodes, TapeColor, TextColor } from '../../constants.mjs'
import { DnsCodec, DnsRecordType } from '../DnsCodec.mjs'
import { PrinterServiceTypes } from '../MdnsPrinterDiscovery.mjs'
import { BrotherSnmpOids } from '../NetworkPrinterProbe.mjs'
import { SnmpClient } from '../SnmpClient.mjs'
import { SnmpCodec, SnmpErrorStatus, SnmpPduType, SnmpVersion } from '../SnmpCodec.mjs'
import { EmulatedPrinterObjects } from './EmulatedPrinterObjects.mjs'
import { EmulatedPrinterPages } from './EmulatedPrinterPages.mjs'

const STATUS_BLOCK_LENGTH = 32
const FIRMWARE_BLOCK_LENGTH = 128
const LPD_PORT = 515

/**
 * Loopback stand-in for a Brother network label printer: answers the SNMP reads the toolkit
 * performs, announces itself over DNS service discovery, serves the public status page and the
 * WSD endpoints, and records everything sent to the raw print port. Meant for tests and for
 * developing without hardware.
 */
export class NetworkPrinterEmulator {
    #options
    #udpSocket = null
    #mdnsSocket = null
    #tcpServer = null
    #httpServer = null
    #connections = new Set()
    #firmwareCursor = 0
    #receivedJobs = []
    #snmpRequests = []
    #dropSnmpRequests = 0
    #printingUntil = 0

    /**
     * @param {{ name?: string, modelCode?: number, serialNumber?: string, nodeName?: string, mediaWidth?: number, mediaType?: number, mediaName?: string, errorLow?: number, errorHigh?: number, statusType?: number, power?: number, firmware?: Array<{ name: string, raw: string }>, labelPrinter?: boolean, enterpriseOid?: string, printDurationMs?: number, printedPages?: number, counters?: Array<{ id: number, valid?: boolean, value: number }>, ipAddress?: string, gateway?: string, ssid?: string, linkSpeedMbps?: number, uptimeSeconds?: number, contact?: string, location?: string, tcpPorts?: number[], udpPorts?: number[], channelTypes?: number[], mdnsFullAnswers?: boolean }} [options={}]
     */
    constructor(options = {}) {
        this.#options = {
            name: 'Brother PT-E550W',
            modelCode: PrinterModelCodes.E550W,
            serialNumber: 'E0Z000001',
            nodeName: 'BRW000000000001',
            mediaWidth: 18,
            mediaType: MediaType.LAMINATED_TAPE,
            // Text of the loaded tape as the printer words it; derived from the width when not given.
            mediaName: null,
            errorLow: 0x00,
            errorHigh: 0x00,
            statusType: StatusCodes.STATUS_REPLY,
            power: PowerState.AC_ADAPTER,
            firmware: [
                { name: 'FP-BOOT', raw: 'V0100ALL_USA' },
                { name: 'FP-MAIN', raw: 'V0132ALL_USA' }
            ],
            labelPrinter: true,
            enterpriseOid: '1.3.6.1.4.1.2435.2.3.9.1',
            // How long the printing phase is reported after a job arrived.
            printDurationMs: 0,
            printedPages: 120,
            // Further entries of the counter list; id 0 (printed pages) is always present.
            counters: [
                { id: 0xd2, value: 125 },
                // Total print length in centimetres.
                { id: 0x60, value: 810 },
                { id: 0x12, valid: false, value: 0 }
            ],
            ipAddress: '192.168.0.50',
            gateway: '192.168.0.1',
            // An empty name stands for a printer without a configured wireless network.
            ssid: 'ExampleNet',
            linkSpeedMbps: 72,
            uptimeSeconds: 6430,
            contact: '',
            location: '',
            tcpPorts: [21, 23, 80, 515, 9100],
            udpPorts: [69, 137, 138, 161, 3702, 5353],
            // Printer MIB channel types: serial, LPD, port 9100, FTP, TFTP, USB, HTTP.
            channelTypes: [3, 8, 11, 13, 14, 34, 42],
            // When false the responder answers only what was asked, like a device that leaves out additional records.
            mdnsFullAnswers: true,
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
     * UDP port of the DNS service discovery responder.
     * @returns {number}
     */
    get mdnsPort() {
        return this.#mdnsSocket?.address().port ?? 0
    }

    /**
     * TCP port of the web interface (status page and WSD endpoints).
     * @returns {number}
     */
    get httpPort() {
        return this.#httpServer?.address()?.port ?? 0
    }

    /**
     * Host name the printer announces over DNS service discovery.
     * @returns {string}
     */
    get hostName() {
        return `${this.#options.nodeName}.local`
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
     * Starts all services on ephemeral loopback ports.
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

        this.#mdnsSocket = dgram.createSocket('udp4')
        this.#mdnsSocket.on('message', (message, remote) => this.#handleDnsMessage(message, remote))
        await new Promise((resolve, reject) => {
            this.#mdnsSocket.once('error', reject)
            this.#mdnsSocket.bind(0, this.host, resolve)
        })

        this.#httpServer = http.createServer((request, response) => this.#handleHttpRequest(request, response))
        await new Promise((resolve, reject) => {
            this.#httpServer.once('error', reject)
            this.#httpServer.listen(0, this.host, resolve)
        })
        return this
    }

    /**
     * Stops all services.
     * @returns {Promise<void>}
     */
    async stop() {
        for (const socket of this.#connections) {
            socket.destroy()
        }
        this.#httpServer?.closeAllConnections()
        await new Promise((resolve) => (this.#httpServer ? this.#httpServer.close(() => resolve()) : resolve()))
        await new Promise((resolve) => (this.#tcpServer ? this.#tcpServer.close(() => resolve()) : resolve()))
        await new Promise((resolve) => (this.#udpSocket ? this.#udpSocket.close(() => resolve()) : resolve()))
        await new Promise((resolve) => (this.#mdnsSocket ? this.#mdnsSocket.close(() => resolve()) : resolve()))
        this.#httpServer = null
        this.#tcpServer = null
        this.#udpSocket = null
        this.#mdnsSocket = null
    }

    /**
     * Changes the reported printer state (loaded tape, error flags, status type, power source).
     * @param {{ mediaWidth?: number, mediaType?: number, mediaName?: string, errorLow?: number, errorHigh?: number, statusType?: number, power?: number }} changes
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
        block[6] = this.#options.power
        block[8] = this.#options.errorLow
        block[9] = this.#options.errorHigh
        block[10] = this.#options.mediaWidth
        block[11] = this.#options.mediaType
        block[18] = this.#options.statusType
        block[19] = Date.now() < this.#printingUntil ? PhaseTypes.PRINTING : PhaseTypes.EDITING
        block[24] = TapeColor.WHITE
        block[25] = TextColor.BLACK
        return block
    }

    /**
     * True while no error is reported.
     * @returns {boolean}
     */
    get #ready() {
        const options = this.#options
        return options.errorLow === 0 && options.errorHigh === 0 && options.statusType !== StatusCodes.ERROR_OCCURRED
    }

    /**
     * Text of the loaded tape as shown on the status page and in the Printer MIB.
     * @returns {string}
     */
    get #mediaName() {
        return this.#options.mediaName ?? (this.#options.mediaWidth ? `${this.#options.mediaWidth}mm` : '')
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
        const isGetNext = request.pduType === SnmpPduType.GET_NEXT_REQUEST
        if (request.pduType !== SnmpPduType.GET_REQUEST && !isGetNext) {
            return
        }
        if (this.#dropSnmpRequests > 0) {
            this.#dropSnmpRequests -= 1
            return
        }

        const varbinds = request.varbinds.map((varbind) => {
            this.#snmpRequests.push(varbind.oid)
            return isGetNext ? this.#resolveNext(varbind.oid) : { oid: varbind.oid, ...this.#resolveValue(varbind.oid) }
        })
        const missingIndex = varbinds.findIndex((varbind) => varbind.type === 'no-such-object' || varbind.type === 'end-of-mib-view')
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
     * Resolves the object that follows the given identifier, as a GETNEXT request asks for.
     * @param {string} oid
     * @returns {{ oid: string, type: string, value: unknown }}
     */
    #resolveNext(oid) {
        const next = this.#listOids().find((candidate) => SnmpClient.compareOids(candidate, oid) > 0)
        return next ? { oid: next, ...this.#resolveValue(next) } : { oid, type: 'end-of-mib-view', value: null }
    }

    /**
     * Lists every identifier the agent answers, in walk order.
     * @returns {string[]}
     */
    #listOids() {
        const oids = [
            BrotherSnmpOids.SYS_DESCR,
            BrotherSnmpOids.SYS_OBJECT_ID,
            BrotherSnmpOids.SYS_NAME,
            BrotherSnmpOids.MAC_ADDRESS,
            BrotherSnmpOids.DEVICE_DESCR,
            BrotherSnmpOids.SERIAL_NUMBER
        ]
        if (this.#options.labelPrinter) {
            oids.push(
                BrotherSnmpOids.STATUS_BLOCK,
                BrotherSnmpOids.FIRMWARE_COUNT,
                BrotherSnmpOids.FIRMWARE_ENTRY,
                ...this.#buildReportObjects().keys()
            )
        }
        return Array.from(new Set(oids)).sort((a, b) => SnmpClient.compareOids(a, b))
    }

    /**
     * Builds the objects of the device report for the current state.
     * @returns {Map<string, { type: string, value: unknown }>}
     */
    #buildReportObjects() {
        return EmulatedPrinterObjects.build(
            { ...this.#options, mediaName: this.#mediaName },
            { ready: this.#ready, printing: Date.now() < this.#printingUntil }
        )
    }

    /**
     * Answers DNS service discovery questions about the raw and the LPD print service.
     * @param {Uint8Array} message
     * @param {{ address: string, port: number }} remote
     */
    #handleDnsMessage(message, remote) {
        let query
        try {
            query = DnsCodec.decodeMessage(message)
        } catch (_error) {
            return
        }
        const options = this.#options
        const lower = (name) => String(name || '').toLowerCase()
        // The first word of the device name is the manufacturer, as in the real announcement.
        const [manufacturer, ...modelWords] = options.name.split(' ')
        const model = modelWords.join(' ')
        const services = [
            {
                type: `${PrinterServiceTypes.RAW}.local`,
                port: this.rawPort,
                txt: {
                    txtvers: '1',
                    pdl: 'application/vnd.brother-hbp',
                    ty: options.name,
                    usb_MFG: manufacturer,
                    usb_MDL: model,
                    adminurl: `http://${this.hostName}./`
                }
            },
            {
                type: `${PrinterServiceTypes.LPD}.local`,
                port: LPD_PORT,
                txt: { txtvers: '1', rp: 'BINARY_P1', ty: options.name, usb_MFG: manufacturer, usb_MDL: model }
            }
        ]
        const records = new Map()
        const add = (record) => records.set(`${record.type}:${lower(record.name)}`, record)

        for (const question of query.questions) {
            for (const service of services) {
                const instance = `${options.name}.${service.type}`
                const asksType = question.type === DnsRecordType.PTR && lower(question.name) === lower(service.type)
                const asksInstance = lower(question.name) === lower(instance)
                if (asksType) {
                    add({ name: service.type, type: DnsRecordType.PTR, data: instance })
                }
                if ((asksType && options.mdnsFullAnswers) || (asksInstance && question.type === DnsRecordType.SRV)) {
                    add({ name: instance, type: DnsRecordType.SRV, data: { port: service.port, target: this.hostName } })
                }
                if ((asksType && options.mdnsFullAnswers) || (asksInstance && question.type === DnsRecordType.TXT)) {
                    add({ name: instance, type: DnsRecordType.TXT, data: service.txt })
                }
                if (asksType && options.mdnsFullAnswers) {
                    add({ name: this.hostName, type: DnsRecordType.A, data: this.host })
                }
            }
            if (question.type === DnsRecordType.A && lower(question.name) === lower(this.hostName)) {
                add({ name: this.hostName, type: DnsRecordType.A, data: this.host })
            }
        }
        if (records.size) {
            this.#mdnsSocket?.send(DnsCodec.encodeResponse(Array.from(records.values()), { id: query.id }), remote.port, remote.address)
        }
    }

    /**
     * Serves the public status page and the WSD endpoints; every other page asks for a login like the real device.
     * @param {import('node:http').IncomingMessage} request
     * @param {import('node:http').ServerResponse} response
     */
    #handleHttpRequest(request, response) {
        const chunks = []
        request.on('data', (chunk) => chunks.push(chunk))
        request.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8')
            const path = String(request.url || '/').split('?')[0]
            const state = { name: this.#options.name, ready: this.#ready, printing: Date.now() < this.#printingUntil }
            /**
             * Sends one reply.
             * @param {number} status
             * @param {string} type
             * @param {string} content
             * @param {Record<string, string>} [headers={}]
             */
            const send = (status, type, content, headers = {}) => {
                response.writeHead(status, { 'Content-Type': type, Server: 'debut/1.30', ...headers })
                response.end(content)
            }

            if (request.method === 'GET' && path === '/general/status.html') {
                send(
                    200,
                    'text/html',
                    EmulatedPrinterPages.statusPage({ ...state, mediaName: this.#mediaName, mediaLoaded: this.#options.mediaWidth > 0 })
                )
            } else if (request.method === 'POST' && path === '/WebServices/Device') {
                send(
                    200,
                    'application/soap+xml',
                    EmulatedPrinterPages.deviceMetadata({
                        ...state,
                        serialNumber: this.#options.serialNumber,
                        host: this.host,
                        port: this.httpPort
                    })
                )
            } else if (request.method === 'POST' && path === '/WebServices/PrinterService') {
                const known = body.includes('GetPrinterElements')
                send(
                    known ? 200 : 500,
                    'application/soap+xml',
                    known ? EmulatedPrinterPages.printerElements(state) : EmulatedPrinterPages.fault()
                )
            } else if (path === '/') {
                send(301, 'text/html', '', { Location: '/general/status.html' })
            } else {
                send(302, 'text/html', '', { Location: '/etc/loginerror.html' })
            }
        })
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
        return this.#buildReportObjects().get(oid) || { type: 'no-such-object', value: null }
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
