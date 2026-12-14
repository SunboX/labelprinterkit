// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { Status } from '../printers.mjs'
import { SnmpClient } from './SnmpClient.mjs'

const STATUS_BLOCK_LENGTH = 32
const STATUS_BLOCK_MARKER = 0x80
const COUNTER_LIST_END = 0xff
const COUNTER_HEADER_LENGTH = 3
// Read requests are split so that no answer outgrows one datagram.
const OIDS_PER_REQUEST = 10
const BROTHER_STATUS_CODE_READY = 10001
// Entries of Brother's counter list whose meaning is known.
const COUNTER_ID_PRINTED_PAGES = 0x00
const COUNTER_ID_PRINTED_LENGTH = 0x60

/**
 * Object identifiers of the device report. Everything here is read-only and answered with the
 * default read community. The standard ones come from MIB-II, the Host Resources MIB and the
 * Printer MIB; the others are Brother's private tree.
 */
export const NetworkReportOids = Object.freeze({
    SYS_DESCR: '1.3.6.1.2.1.1.1.0',
    SYS_UPTIME: '1.3.6.1.2.1.1.3.0',
    SYS_CONTACT: '1.3.6.1.2.1.1.4.0',
    SYS_NAME: '1.3.6.1.2.1.1.5.0',
    SYS_LOCATION: '1.3.6.1.2.1.1.6.0',
    LINK_SPEED: '1.3.6.1.2.1.2.2.1.5.1',
    MAC_ADDRESS: '1.3.6.1.2.1.2.2.1.6.1',
    MEMORY_SIZE: '1.3.6.1.2.1.25.2.2.0',
    DEVICE_DESCR: '1.3.6.1.2.1.25.3.2.1.3.1',
    DEVICE_STATUS: '1.3.6.1.2.1.25.3.2.1.5.1',
    PRINTER_STATUS: '1.3.6.1.2.1.25.3.5.1.1.1',
    SERIAL_NUMBER: '1.3.6.1.2.1.43.5.1.1.17.1',
    COVER_STATUS: '1.3.6.1.2.1.43.6.1.1.3.1.1',
    // The loaded tape as text, for example `18mm(0.70")`.
    MEDIA_NAME: '1.3.6.1.2.1.43.8.2.1.12.1.1',
    LIFE_COUNT: '1.3.6.1.2.1.43.10.2.1.4.1.1',
    FIRMWARE_VERSION: '1.3.6.1.2.1.43.15.1.1.6.1.1',
    // What the printer shows as its state, for example `READY` or `ERROR`.
    CONSOLE_TEXT: '1.3.6.1.2.1.43.16.5.1.2.1.1',
    DEVICE_ID: '1.3.6.1.4.1.2435.2.3.9.1.1.7.0',
    BROTHER_STATUS_CODE: '1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.6.0',
    BROTHER_COUNTERS: '1.3.6.1.4.1.2435.2.3.9.4.2.1.5.5.10.0',
    WIRELESS_SSID: '1.3.6.1.4.1.2435.2.4.3.100.11.1.3.0',
    WIRELESS_LINK_SPEED: '1.3.6.1.4.1.2435.2.4.3.100.21.1.3.0',
    WIRELESS_ENCRYPTION_INDEX: '1.3.6.1.4.1.2435.2.4.3.100.21.1.7.0',
    WIRELESS_AUTHENTICATION_INDEX: '1.3.6.1.4.1.2435.2.4.3.100.21.1.8.0',
    NODE_NAME: '1.3.6.1.4.1.2435.2.4.3.1240.1.1.0',
    IP_ADDRESS: '1.3.6.1.4.1.2435.2.4.3.1240.5.2.3.0',
    SUBNET_MASK: '1.3.6.1.4.1.2435.2.4.3.1240.5.2.4.0',
    GATEWAY: '1.3.6.1.4.1.2435.2.4.3.1240.5.2.5.0',
    STATUS_BLOCK: '1.3.6.1.4.1.2435.3.3.9.1.6.1.0'
})

/**
 * Tables the report walks, and the name tables the wireless indexes point into.
 */
export const NetworkReportTables = Object.freeze({
    TCP_CONNECTION_STATE: '1.3.6.1.2.1.6.13.1.1',
    UDP_LOCAL_PORT: '1.3.6.1.2.1.7.5.1.2',
    PRINT_CHANNEL_TYPE: '1.3.6.1.2.1.43.14.1.1.2',
    WIRELESS_ENCRYPTION_NAME: '1.3.6.1.4.1.2435.2.4.3.100.1.1.4.1.3',
    WIRELESS_AUTHENTICATION_NAME: '1.3.6.1.4.1.2435.2.4.3.100.1.1.6.1.3'
})

const DEVICE_STATUS_NAMES = Object.freeze({ 1: 'unknown', 2: 'running', 3: 'warning', 4: 'testing', 5: 'down' })
const PRINTER_STATUS_NAMES = Object.freeze({ 1: 'other', 2: 'unknown', 3: 'idle', 4: 'printing', 5: 'warmup' })
const COVER_STATUS_NAMES = Object.freeze({ 3: 'open', 4: 'closed', 5: 'open', 6: 'closed' })
// Channel types of the Printer MIB that label printers announce.
const PRINT_CHANNEL_NAMES = Object.freeze({
    3: 'serial',
    4: 'parallel',
    5: 'ieee1284',
    8: 'lpd',
    11: 'raw',
    12: 'appsocket',
    13: 'ftp',
    14: 'tftp',
    34: 'usb',
    38: 'bidirectional-tcp',
    42: 'http',
    44: 'ipp'
})
const TCP_STATE_LISTEN = 2

/**
 * Reads everything a Brother label printer tells about itself over SNMP: identity, state,
 * loaded tape, counters, network configuration and the services it offers.
 */
export class NetworkPrinterReport {
    #snmpClient

    /**
     * @param {{ snmpClient?: SnmpClient }} [options={}]
     */
    constructor({ snmpClient } = {}) {
        this.#snmpClient = snmpClient || new SnmpClient()
    }

    /**
     * Reads the report. Returns `null` when the device is not a Brother label printer.
     * @param {string} host
     * @param {{ includeServices?: boolean, port?: number, timeoutMs?: number, retries?: number }} [options={}]
     * @returns {Promise<object | null>}
     */
    async read(host, { includeServices = true, ...snmpOptions } = {}) {
        const values = await this.#getAll(host, Object.values(NetworkReportOids), snmpOptions)
        const statusBytes = NetworkPrinterReport.#normalizeStatusBytes(SnmpClient.toBytes(values.get(NetworkReportOids.STATUS_BLOCK)))
        if (!statusBytes) {
            return null
        }
        const text = (oid) => SnmpClient.toText(values.get(oid))
        const number = (oid) => NetworkPrinterReport.#toNumber(values.get(oid))
        const status = new Status(statusBytes).toSummary()
        const statusCode = number(NetworkReportOids.BROTHER_STATUS_CODE)
        const name = text(NetworkReportOids.DEVICE_DESCR)
        const counters = NetworkPrinterReport.parseCounters(SnmpClient.toBytes(values.get(NetworkReportOids.BROTHER_COUNTERS)))
        const uptimeTicks = number(NetworkReportOids.SYS_UPTIME)

        return {
            host,
            device: {
                name,
                model: name.replace(/^Brother\s+/i, ''),
                serialNumber: text(NetworkReportOids.SERIAL_NUMBER),
                deviceId: text(NetworkReportOids.DEVICE_ID),
                contact: text(NetworkReportOids.SYS_CONTACT),
                location: text(NetworkReportOids.SYS_LOCATION),
                // sysUpTime counts hundredths of a second.
                uptimeSeconds: uptimeTicks == null ? null : Math.floor(uptimeTicks / 100),
                memoryKilobytes: number(NetworkReportOids.MEMORY_SIZE)
            },
            firmware: {
                version: text(NetworkReportOids.FIRMWARE_VERSION),
                networkCard: text(NetworkReportOids.SYS_DESCR).replace(/\s+/g, ' ')
            },
            state: {
                // The status block is authoritative: a printer can show "ERROR" for a state its error bits do not name.
                ready: status.ready && (statusCode == null || statusCode === BROTHER_STATUS_CODE_READY),
                consoleText: text(NetworkReportOids.CONSOLE_TEXT),
                deviceStatus: DEVICE_STATUS_NAMES[number(NetworkReportOids.DEVICE_STATUS)] || null,
                printerStatus: PRINTER_STATUS_NAMES[number(NetworkReportOids.PRINTER_STATUS)] || null,
                statusCode,
                cover: COVER_STATUS_NAMES[number(NetworkReportOids.COVER_STATUS)] || null,
                power: status.powerName
            },
            media: {
                name: text(NetworkReportOids.MEDIA_NAME),
                ...status.media
            },
            status,
            counters: {
                printedPages:
                    number(NetworkReportOids.LIFE_COUNT) ?? NetworkPrinterReport.#counterValue(counters, COUNTER_ID_PRINTED_PAGES),
                // The printer's device information page shows this value as its total print length.
                printedLengthCentimeters: NetworkPrinterReport.#counterValue(counters, COUNTER_ID_PRINTED_LENGTH),
                entries: counters
            },
            network: {
                nodeName: text(NetworkReportOids.NODE_NAME) || text(NetworkReportOids.SYS_NAME),
                macAddress: NetworkPrinterReport.#formatMacAddress(SnmpClient.toBytes(values.get(NetworkReportOids.MAC_ADDRESS))),
                ipAddress: NetworkPrinterReport.#toAddress(values.get(NetworkReportOids.IP_ADDRESS)),
                subnetMask: NetworkPrinterReport.#toAddress(values.get(NetworkReportOids.SUBNET_MASK)),
                gateway: NetworkPrinterReport.#toAddress(values.get(NetworkReportOids.GATEWAY)),
                linkSpeedMbps: NetworkPrinterReport.#scale(number(NetworkReportOids.LINK_SPEED), 1e6),
                wireless: await this.#readWireless(host, values, snmpOptions)
            },
            services: includeServices ? await this.#readServices(host, snmpOptions) : null
        }
    }

    /**
     * Parses Brother's counter list: entries of id, flag, length and a big-endian value, ended by `0xFF`.
     * Id `0x00` is the number of printed labels (it equals the Printer MIB life count) and id `0x60` the
     * total print length in centimetres; the others are passed through as numbers.
     * @param {Uint8Array | null} bytes
     * @returns {Array<{ id: number, valid: boolean, value: number }>}
     */
    static parseCounters(bytes) {
        const entries = []
        if (!bytes) {
            return entries
        }
        let offset = 0
        while (offset + COUNTER_HEADER_LENGTH <= bytes.length && bytes[offset] !== COUNTER_LIST_END) {
            const length = bytes[offset + 2]
            const end = offset + COUNTER_HEADER_LENGTH + length
            if (end > bytes.length) {
                break
            }
            let value = 0
            for (const byte of bytes.subarray(offset + COUNTER_HEADER_LENGTH, end)) {
                value = value * 256 + byte
            }
            entries.push({ id: bytes[offset], valid: bytes[offset + 1] === 1, value })
            offset = end
        }
        return entries
    }

    /**
     * Returns the value of one valid counter entry, or `null` when the printer does not report it.
     * @param {Array<{ id: number, valid: boolean, value: number }>} counters
     * @param {number} id
     * @returns {number | null}
     */
    static #counterValue(counters, id) {
        return counters.find((entry) => entry.id === id && entry.valid)?.value ?? null
    }

    /**
     * Extracts the listening TCP ports from a walk of `tcpConnState`.
     * The index of each row is local address, local port, remote address and remote port.
     * @param {Map<string, { type: string, value: unknown }>} rows
     * @returns {number[]}
     */
    static parseListeningTcpPorts(rows) {
        const ports = new Set()
        for (const [oid, entry] of rows) {
            if (Number(entry.value) !== TCP_STATE_LISTEN) continue
            const index = oid.slice(NetworkReportTables.TCP_CONNECTION_STATE.length + 1).split('.')
            const port = Number(index[4])
            if (index.length === 10 && Number.isInteger(port) && port > 0) {
                ports.add(port)
            }
        }
        return Array.from(ports).sort((a, b) => a - b)
    }

    /**
     * Reads the wireless link details. Returns `null` for a printer without a configured wireless network.
     * @param {string} host
     * @param {Map<string, { type: string, value: unknown }>} values
     * @param {object} snmpOptions
     * @returns {Promise<{ ssid: string, linkSpeedMbps: number | null, authentication: string, encryption: string } | null>}
     */
    async #readWireless(host, values, snmpOptions) {
        const ssid = SnmpClient.toText(values.get(NetworkReportOids.WIRELESS_SSID))
        if (!ssid) {
            return null
        }
        // The printer reports its modes as indexes into its own name tables.
        const encryptionOid = NetworkPrinterReport.#indexOid(
            NetworkReportTables.WIRELESS_ENCRYPTION_NAME,
            values.get(NetworkReportOids.WIRELESS_ENCRYPTION_INDEX)
        )
        const authenticationOid = NetworkPrinterReport.#indexOid(
            NetworkReportTables.WIRELESS_AUTHENTICATION_NAME,
            values.get(NetworkReportOids.WIRELESS_AUTHENTICATION_INDEX)
        )
        let names = new Map()
        try {
            names = await this.#snmpClient.get(host, [encryptionOid, authenticationOid].filter(Boolean), snmpOptions)
        } catch (_error) {
            // The names are a convenience; the link details stay usable without them.
        }
        return {
            ssid,
            // Reported in tenths of a megabit per second.
            linkSpeedMbps: NetworkPrinterReport.#scale(
                NetworkPrinterReport.#toNumber(values.get(NetworkReportOids.WIRELESS_LINK_SPEED)),
                10
            ),
            authentication: SnmpClient.toText(names.get(authenticationOid)),
            encryption: SnmpClient.toText(names.get(encryptionOid))
        }
    }

    /**
     * Reads which services the printer offers.
     * @param {string} host
     * @param {object} snmpOptions
     * @returns {Promise<{ tcpPorts: number[], udpPorts: number[], channels: string[] }>}
     */
    async #readServices(host, snmpOptions) {
        const [tcp, udp, channels] = await Promise.all([
            this.#walkQuietly(host, NetworkReportTables.TCP_CONNECTION_STATE, snmpOptions),
            this.#walkQuietly(host, NetworkReportTables.UDP_LOCAL_PORT, snmpOptions),
            this.#walkQuietly(host, NetworkReportTables.PRINT_CHANNEL_TYPE, snmpOptions)
        ])
        return {
            tcpPorts: NetworkPrinterReport.parseListeningTcpPorts(tcp),
            udpPorts: NetworkPrinterReport.#uniqueNumbers(udp),
            channels: Array.from(
                new Set(NetworkPrinterReport.#uniqueNumbers(channels, false).map((type) => PRINT_CHANNEL_NAMES[type] || `type-${type}`))
            )
        }
    }

    /**
     * Reads many identifiers in a few requests.
     * @param {string} host
     * @param {string[]} oids
     * @param {object} snmpOptions
     * @returns {Promise<Map<string, { type: string, value: unknown }>>}
     */
    async #getAll(host, oids, snmpOptions) {
        const result = new Map()
        for (let offset = 0; offset < oids.length; offset += OIDS_PER_REQUEST) {
            const values = await this.#snmpClient.get(host, oids.slice(offset, offset + OIDS_PER_REQUEST), snmpOptions)
            for (const [oid, entry] of values) {
                result.set(oid, entry)
            }
        }
        return result
    }

    /**
     * Walks a table and treats a failure as "no rows": the service list is optional.
     * @param {string} host
     * @param {string} rootOid
     * @param {object} snmpOptions
     * @returns {Promise<Map<string, { type: string, value: unknown }>>}
     */
    async #walkQuietly(host, rootOid, snmpOptions) {
        try {
            return await this.#snmpClient.walk(host, rootOid, snmpOptions)
        } catch (_error) {
            return new Map()
        }
    }

    /**
     * Validates and trims a status block.
     * @param {Uint8Array | null} bytes
     * @returns {Uint8Array | null}
     */
    static #normalizeStatusBytes(bytes) {
        if (!bytes || bytes.length < STATUS_BLOCK_LENGTH || bytes[0] !== STATUS_BLOCK_MARKER || bytes[1] !== STATUS_BLOCK_LENGTH) {
            return null
        }
        return bytes.slice(0, STATUS_BLOCK_LENGTH)
    }

    /**
     * Builds the identifier of a name-table row from an index value.
     * @param {string} table
     * @param {{ type: string, value: unknown } | undefined} entry
     * @returns {string}
     */
    static #indexOid(table, entry) {
        const index = NetworkPrinterReport.#toNumber(entry)
        return Number.isInteger(index) && index > 0 ? `${table}.${index}` : ''
    }

    /**
     * Returns the numeric value of an entry, or `null` when it is missing or not a number.
     * @param {{ type: string, value: unknown } | undefined} entry
     * @returns {number | null}
     */
    static #toNumber(entry) {
        if (!entry || entry.value == null || entry.value instanceof Uint8Array) {
            return null
        }
        const value = Number(entry.value)
        return Number.isFinite(value) ? value : null
    }

    /**
     * Divides a value, keeping `null` for missing input.
     * @param {number | null} value
     * @param {number} divisor
     * @returns {number | null}
     */
    static #scale(value, divisor) {
        return value == null ? null : value / divisor
    }

    /**
     * Returns an address value as dotted text; an unset address (`0.0.0.0`) becomes an empty string.
     * @param {{ type: string, value: unknown } | undefined} entry
     * @returns {string}
     */
    static #toAddress(entry) {
        const address = entry?.type === 'ip-address' ? String(entry.value) : ''
        return address === '0.0.0.0' ? '' : address
    }

    /**
     * Collects the numeric values of a walk, sorted and without duplicates.
     * @param {Map<string, { type: string, value: unknown }>} rows
     * @param {boolean} [sort=true]
     * @returns {number[]}
     */
    static #uniqueNumbers(rows, sort = true) {
        const numbers = Array.from(
            new Set(Array.from(rows.values(), (entry) => Number(entry.value)).filter((value) => Number.isInteger(value) && value > 0))
        )
        return sort ? numbers.sort((a, b) => a - b) : numbers
    }

    /**
     * Formats a hardware address as colon-separated hex.
     * @param {Uint8Array | null} bytes
     * @returns {string}
     */
    static #formatMacAddress(bytes) {
        if (!bytes || bytes.length !== 6) {
            return ''
        }
        return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(':')
    }
}
