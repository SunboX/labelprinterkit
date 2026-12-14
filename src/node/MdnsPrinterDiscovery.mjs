// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import dgram from 'node:dgram'
import os from 'node:os'
import { PrinterModelCodes } from '../constants.mjs'
import { DnsCodec, DnsRecordType } from './DnsCodec.mjs'

const MDNS_GROUP = '224.0.0.251'
const MDNS_PORT = 5353
const LOCAL_DOMAIN = 'local'

/**
 * Service types Brother label printers announce with multicast DNS.
 */
export const PrinterServiceTypes = Object.freeze({
    // Raw print data, the service the network backends talk to (port 9100).
    RAW: '_pdl-datastream._tcp',
    // Line printer daemon (port 515).
    LPD: '_printer._tcp',
    // The built-in web interface (port 80).
    HTTP: '_http._tcp'
})

/**
 * Finds Brother label printers with multicast DNS service discovery (Bonjour).
 * Unlike the SNMP broadcast this also crosses to networks a multicast DNS reflector connects.
 */
export class MdnsPrinterDiscovery {
    #networkInterfaces

    /**
     * @param {{ networkInterfaces?: () => Record<string, Array<object>> }} [options={}]
     */
    constructor({ networkInterfaces } = {}) {
        this.#networkInterfaces = typeof networkInterfaces === 'function' ? networkInterfaces : () => os.networkInterfaces()
    }

    /**
     * Asks for printer services and collects the answers within the time window.
     * The query is sent from an ordinary port and asks for direct answers, so it needs neither
     * port 5353 nor a multicast group membership.
     * @param {{ windowMs?: number, repeats?: number, serviceTypes?: string[], brotherOnly?: boolean, addresses?: string[], port?: number }} [options={}]
     * @returns {Promise<Array<{ name: string, model: string, modelId: string | null, supported: boolean, host: string, hostName: string, port: number | null, adminUrl: string, services: Array<{ type: string, port: number, txt: Record<string, string> }> }>>}
     */
    async discover({
        windowMs = 1500,
        repeats = 2,
        serviceTypes = [PrinterServiceTypes.RAW, PrinterServiceTypes.LPD],
        brotherOnly = true,
        addresses,
        port = MDNS_PORT
    } = {}) {
        const types = serviceTypes.map((type) => MdnsPrinterDiscovery.#qualify(type))
        const unicastTargets = Array.isArray(addresses) && addresses.length ? addresses : null
        // One socket per local network, so the query leaves on every interface and not just the default one.
        const localAddresses = unicastTargets ? [null] : MdnsPrinterDiscovery.resolveLocalAddresses(this.#networkInterfaces())
        const records = []
        const sockets = []

        try {
            for (const localAddress of localAddresses.length ? localAddresses : [null]) {
                const socket = await MdnsPrinterDiscovery.#openSocket(localAddress)
                if (!socket) continue
                socket.on('message', (message, remote) => {
                    try {
                        for (const record of DnsCodec.decodeMessage(message).records) {
                            records.push({ ...record, from: remote.address })
                        }
                    } catch (_error) {
                        // Anything that is not a DNS message is ignored.
                    }
                })
                sockets.push(socket)
            }

            const rounds = Math.max(1, Math.floor(repeats) || 1)
            const pauseMs = Math.floor(windowMs / rounds)
            for (let round = 0; round < rounds; round += 1) {
                // Later rounds also ask for whatever a printer left out of its first answer.
                const questions = [
                    ...types.map((name) => ({ name, type: DnsRecordType.PTR })),
                    ...MdnsPrinterDiscovery.#missingQuestions(records, types)
                ]
                const query = DnsCodec.encodeQuery(questions)
                await Promise.all(
                    sockets.flatMap((socket) =>
                        (unicastTargets || [MDNS_GROUP]).map(
                            (target) => new Promise((resolve) => socket.send(query, port, target, () => resolve()))
                        )
                    )
                )
                await new Promise((resolve) => setTimeout(resolve, pauseMs))
            }
        } finally {
            for (const socket of sockets) {
                MdnsPrinterDiscovery.#closeSocket(socket)
            }
        }

        const printers = MdnsPrinterDiscovery.collectPrinters(records, types)
        return brotherOnly ? printers.filter((printer) => MdnsPrinterDiscovery.#isBrother(printer)) : printers
    }

    /**
     * Builds the printer list from decoded DNS records.
     * @param {Array<{ name: string, type: number, data: unknown, from?: string }>} records
     * @param {string[]} [serviceTypes] fully qualified service types to keep; all known ones by default
     * @returns {Array<{ name: string, model: string, modelId: string | null, supported: boolean, host: string, hostName: string, port: number | null, adminUrl: string, services: Array<{ type: string, port: number, txt: Record<string, string> }> }>}
     */
    static collectPrinters(records, serviceTypes = Object.values(PrinterServiceTypes).map((type) => MdnsPrinterDiscovery.#qualify(type))) {
        const lower = (name) => String(name || '').toLowerCase()
        const find = (type, name) => records.find((record) => record.type === type && lower(record.name) === lower(name))
        const printers = new Map()

        for (const pointer of records.filter(
            (record) => record.type === DnsRecordType.PTR && serviceTypes.some((type) => lower(type) === lower(record.name))
        )) {
            const instance = String(pointer.data)
            const service = find(DnsRecordType.SRV, instance)?.data
            if (!service) continue
            const txt = find(DnsRecordType.TXT, instance)?.data || {}
            // Without an address record the sender of the answer is the printer itself.
            const host = find(DnsRecordType.A, service.target)?.data || pointer.from || ''
            const key = lower(service.target) || host
            const name = instance.slice(0, instance.length - pointer.name.length - 1)
            const type = pointer.name.slice(0, pointer.name.length - LOCAL_DOMAIN.length - 1)

            const printer = printers.get(key) || {
                name,
                model: '',
                modelId: null,
                supported: false,
                host,
                hostName: service.target,
                port: null,
                adminUrl: '',
                services: []
            }
            if (!printer.services.some((entry) => entry.type === type)) {
                printer.services.push({ type, port: service.port, txt })
            }
            if (type === PrinterServiceTypes.RAW) {
                printer.port = service.port
            }
            printer.model ||= txt.usb_mdl || String(txt.ty || '').replace(/^Brother\s+/i, '')
            printer.adminUrl ||= txt.adminurl || ''
            printers.set(key, printer)
        }

        return Array.from(printers.values(), (printer) => {
            const modelId = MdnsPrinterDiscovery.#resolveModelId(printer.model || printer.name)
            return { ...printer, modelId, supported: Boolean(modelId) }
        }).sort((a, b) => a.host.localeCompare(b.host, 'en', { numeric: true }))
    }

    /**
     * Lists the address of every external IPv4 interface.
     * @param {Record<string, Array<{ family?: string | number, internal?: boolean, address?: string }>>} interfaces
     * @returns {string[]}
     */
    static resolveLocalAddresses(interfaces) {
        const addresses = new Set()
        for (const entries of Object.values(interfaces || {})) {
            for (const entry of entries || []) {
                const isIpv4 = entry?.family === 'IPv4' || entry?.family === 4
                if (isIpv4 && !entry.internal && entry.address) {
                    addresses.add(entry.address)
                }
            }
        }
        return Array.from(addresses)
    }

    /**
     * Builds follow-up questions for instances whose service, text or address record is still missing.
     * @param {Array<{ name: string, type: number, data: unknown }>} records
     * @param {string[]} types
     * @returns {Array<{ name: string, type: number }>}
     */
    static #missingQuestions(records, types) {
        const lower = (name) => String(name || '').toLowerCase()
        const has = (type, name) => records.some((record) => record.type === type && lower(record.name) === lower(name))
        const questions = new Map()
        const ask = (name, type) => questions.set(`${type}:${lower(name)}`, { name, type })

        for (const pointer of records.filter(
            (record) => record.type === DnsRecordType.PTR && types.some((type) => lower(type) === lower(record.name))
        )) {
            const instance = String(pointer.data)
            if (!has(DnsRecordType.SRV, instance)) ask(instance, DnsRecordType.SRV)
            if (!has(DnsRecordType.TXT, instance)) ask(instance, DnsRecordType.TXT)
        }
        for (const service of records.filter((record) => record.type === DnsRecordType.SRV)) {
            if (service.data?.target && !has(DnsRecordType.A, service.data.target)) ask(service.data.target, DnsRecordType.A)
        }
        return Array.from(questions.values())
    }

    /**
     * Opens a UDP socket on an ephemeral port, optionally tied to one local network.
     * @param {string | null} localAddress
     * @returns {Promise<import('node:dgram').Socket | null>} `null` when the interface cannot be used
     */
    static async #openSocket(localAddress) {
        const socket = dgram.createSocket('udp4')
        try {
            await new Promise((resolve, reject) => {
                socket.once('error', reject)
                socket.bind(0, localAddress || undefined, () => {
                    socket.off('error', reject)
                    resolve()
                })
            })
            // A failed send on one interface must not end the whole search.
            socket.on('error', () => {})
            if (localAddress) {
                socket.setMulticastInterface(localAddress)
            }
            // Link-local multicast is defined with the highest hop limit.
            socket.setMulticastTTL(255)
            return socket
        } catch (_error) {
            MdnsPrinterDiscovery.#closeSocket(socket)
            return null
        }
    }

    /**
     * Closes a socket and ignores "already closed" failures.
     * @param {import('node:dgram').Socket} socket
     */
    static #closeSocket(socket) {
        try {
            socket.close()
        } catch (_error) {
            // The socket was never bound or is closed already.
        }
    }

    /**
     * Appends the local domain to a service type unless it is there already.
     * @param {string} type
     * @returns {string}
     */
    static #qualify(type) {
        const name = String(type || '').replace(/\.$/, '')
        return name.toLowerCase().endsWith(`.${LOCAL_DOMAIN}`) ? name : `${name}.${LOCAL_DOMAIN}`
    }

    /**
     * True for a printer that announces itself as a Brother device.
     * @param {{ name: string, services: Array<{ txt: Record<string, string> }> }} printer
     * @returns {boolean}
     */
    static #isBrother(printer) {
        const brother = /^brother\b/i
        return (
            brother.test(printer.name) || printer.services.some(({ txt }) => brother.test(txt.usb_mfg || '') || brother.test(txt.ty || ''))
        )
    }

    /**
     * Maps a model name such as `PT-E550W` to the id of the matching printer class.
     * @param {string} model
     * @returns {string | null}
     */
    static #resolveModelId(model) {
        const normalized = String(model || '')
            .toUpperCase()
            .replace(/^BROTHER\s+/, '')
            .replace(/^PT-/, '')
            .replace(/[^A-Z0-9]/g, '')
        return Object.hasOwn(PrinterModelCodes, normalized) ? normalized : null
    }
}
