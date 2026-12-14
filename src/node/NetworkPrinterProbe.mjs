// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { PrinterModelCodes } from '../constants.mjs'
import { Status } from '../printers.mjs'
import { SnmpClient } from './SnmpClient.mjs'

const STATUS_BLOCK_LENGTH = 32
const STATUS_BLOCK_MARKER = 0x80
const FIRMWARE_BLOCK_MARKER = 0x90
const FIRMWARE_NAME_OFFSET = 32
const FIRMWARE_VERSION_OFFSET = 64
const FIRMWARE_FIELD_LENGTH = 16
const MAX_FIRMWARE_ENTRIES = 8

/**
 * Object identifiers used to identify Brother label printers and read their state.
 */
export const BrotherSnmpOids = Object.freeze({
    SYS_DESCR: '1.3.6.1.2.1.1.1.0',
    SYS_OBJECT_ID: '1.3.6.1.2.1.1.2.0',
    SYS_NAME: '1.3.6.1.2.1.1.5.0',
    MAC_ADDRESS: '1.3.6.1.2.1.2.2.1.6.1',
    DEVICE_DESCR: '1.3.6.1.2.1.25.3.2.1.3.1',
    SERIAL_NUMBER: '1.3.6.1.2.1.43.5.1.1.17.1',
    // The same 32-byte block a USB printer returns for `ESC i S`.
    STATUS_BLOCK: '1.3.6.1.4.1.2435.3.3.9.1.6.1.0',
    // Reading the count rewinds the firmware list; each read of the entry returns the next component.
    FIRMWARE_COUNT: '1.3.6.1.4.1.2435.3.3.9.1.6.4.0',
    FIRMWARE_ENTRY: '1.3.6.1.4.1.2435.3.3.9.1.6.5.0'
})

/**
 * Enterprise prefix of Brother devices in `sysObjectID`.
 */
export const BROTHER_ENTERPRISE_OID_PREFIX = '1.3.6.1.4.1.2435.'

/**
 * Reads identity, firmware and status of a Brother label printer over SNMP.
 */
export class NetworkPrinterProbe {
    #snmpClient
    #firmwareReads = new Map()

    /**
     * @param {{ snmpClient?: SnmpClient }} [options={}]
     */
    constructor({ snmpClient } = {}) {
        this.#snmpClient = snmpClient || new SnmpClient()
    }

    /**
     * Reads the raw 32-byte status block.
     * @param {string} host
     * @returns {Promise<Uint8Array>}
     */
    async readStatusBytes(host) {
        const values = await this.#snmpClient.get(host, [BrotherSnmpOids.STATUS_BLOCK])
        const bytes = NetworkPrinterProbe.#normalizeStatusBytes(SnmpClient.toBytes(values.get(BrotherSnmpOids.STATUS_BLOCK)))
        if (!bytes) {
            throw new Error(`Printer at ${host} did not return a status block`)
        }
        return bytes
    }

    /**
     * Reads and parses the printer status.
     * @param {string} host
     * @returns {Promise<Status>}
     */
    async readStatus(host) {
        return new Status(await this.readStatusBytes(host))
    }

    /**
     * Reads everything known about the printer at the given address.
     * Returns `null` when the device answers SNMP but is not a Brother label printer.
     * @param {string} host
     * @param {{ includeFirmware?: boolean, port?: number }} [options={}]
     * @returns {Promise<object | null>}
     */
    async inspect(host, { includeFirmware = true, port = 9100 } = {}) {
        const values = await this.#snmpClient.get(host, [
            BrotherSnmpOids.DEVICE_DESCR,
            BrotherSnmpOids.SERIAL_NUMBER,
            BrotherSnmpOids.SYS_NAME,
            BrotherSnmpOids.SYS_DESCR,
            BrotherSnmpOids.MAC_ADDRESS,
            BrotherSnmpOids.STATUS_BLOCK
        ])
        const statusBytes = NetworkPrinterProbe.#normalizeStatusBytes(SnmpClient.toBytes(values.get(BrotherSnmpOids.STATUS_BLOCK)))
        if (!statusBytes) {
            return null
        }

        const status = new Status(statusBytes).toSummary()
        const name = SnmpClient.toText(values.get(BrotherSnmpOids.DEVICE_DESCR))
        const model = name.replace(/^Brother\s+/i, '')
        const modelId = status.modelId || NetworkPrinterProbe.#resolveModelIdFromName(model)
        const firmware = includeFirmware ? await this.readFirmware(host) : []

        return {
            host,
            port,
            name: name || 'Brother label printer',
            model,
            modelId,
            supported: Boolean(modelId),
            serialNumber: SnmpClient.toText(values.get(BrotherSnmpOids.SERIAL_NUMBER)),
            nodeName: SnmpClient.toText(values.get(BrotherSnmpOids.SYS_NAME)),
            macAddress: NetworkPrinterProbe.#formatMacAddress(SnmpClient.toBytes(values.get(BrotherSnmpOids.MAC_ADDRESS))),
            networkInterface: SnmpClient.toText(values.get(BrotherSnmpOids.SYS_DESCR)).replace(/\s+/g, ' '),
            firmwareVersion: firmware.find((entry) => entry.id === 'MAIN')?.version || '',
            firmware,
            status
        }
    }

    /**
     * Reads the firmware component list (boot loader, main firmware, fonts, ...).
     * @param {string} host
     * @returns {Promise<Array<{ name: string, id: string, version: string, raw: string }>>}
     */
    async readFirmware(host) {
        // The printer keeps one read cursor for the list, so reads for the same host must not interleave.
        const previous = this.#firmwareReads.get(host) || Promise.resolve()
        const current = previous.catch(() => {}).then(() => this.#readFirmwareSequence(host))
        this.#firmwareReads.set(host, current)
        try {
            return await current
        } finally {
            if (this.#firmwareReads.get(host) === current) {
                this.#firmwareReads.delete(host)
            }
        }
    }

    /**
     * Parses one 128-byte firmware block.
     * @param {Uint8Array | null} bytes
     * @returns {{ name: string, id: string, version: string, raw: string } | null}
     */
    static parseFirmwareEntry(bytes) {
        if (!bytes || bytes.length < FIRMWARE_VERSION_OFFSET + FIRMWARE_FIELD_LENGTH || bytes[0] !== FIRMWARE_BLOCK_MARKER) {
            return null
        }
        const name = NetworkPrinterProbe.#readAscii(bytes, FIRMWARE_NAME_OFFSET)
        const raw = NetworkPrinterProbe.#readAscii(bytes, FIRMWARE_VERSION_OFFSET)
        if (!name) {
            return null
        }
        // "V0132ALL_USA" encodes major and minor as two digits each.
        const match = /^V(\d{2})(\d{2})/.exec(raw)
        return {
            name,
            id: name.replace(/^FP-/, ''),
            version: match ? `${Number(match[1])}.${match[2]}` : raw,
            raw
        }
    }

    /**
     * Rewinds the firmware list and reads all entries in order.
     * @param {string} host
     * @returns {Promise<Array<{ name: string, id: string, version: string, raw: string }>>}
     */
    async #readFirmwareSequence(host) {
        const entries = []
        try {
            const countValues = await this.#snmpClient.get(host, [BrotherSnmpOids.FIRMWARE_COUNT])
            const countBytes = SnmpClient.toBytes(countValues.get(BrotherSnmpOids.FIRMWARE_COUNT))
            const count = Math.min(MAX_FIRMWARE_ENTRIES, Number(countBytes?.[0]) || 0)
            for (let index = 0; index < count; index += 1) {
                const entryValues = await this.#snmpClient.get(host, [BrotherSnmpOids.FIRMWARE_ENTRY])
                const entry = NetworkPrinterProbe.parseFirmwareEntry(SnmpClient.toBytes(entryValues.get(BrotherSnmpOids.FIRMWARE_ENTRY)))
                if (!entry) {
                    break
                }
                entries.push(entry)
            }
        } catch (_error) {
            // Firmware details are optional; identity and status stay usable without them.
        }
        return entries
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
     * Falls back to the model name when the status block carries an unknown model code.
     * @param {string} model
     * @returns {string | null}
     */
    static #resolveModelIdFromName(model) {
        const candidate = String(model || '')
            .toUpperCase()
            .replace(/^PT-/, '')
        return Object.hasOwn(PrinterModelCodes, candidate) ? candidate : null
    }

    /**
     * Reads a NUL-terminated ASCII field.
     * @param {Uint8Array} bytes
     * @param {number} offset
     * @returns {string}
     */
    static #readAscii(bytes, offset) {
        let text = ''
        for (const byte of bytes.subarray(offset, offset + FIRMWARE_FIELD_LENGTH)) {
            if (byte === 0) break
            if (byte >= 0x20 && byte < 0x7f) {
                text += String.fromCharCode(byte)
            }
        }
        return text.trim()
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
