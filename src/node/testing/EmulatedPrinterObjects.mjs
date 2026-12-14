// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { NetworkReportOids, NetworkReportTables } from '../NetworkPrinterReport.mjs'

const STATUS_CODE_READY = 10001
const STATUS_CODE_ERROR = 80004
const COVER_OPEN_ERROR_BIT = 0x10

/**
 * Builds the SNMP objects an emulated label printer answers besides its status block and firmware list.
 */
export class EmulatedPrinterObjects {
    /**
     * Returns every object of the device report for the given emulator state.
     * @param {object} options emulator options
     * @param {{ ready: boolean, printing: boolean }} state
     * @returns {Map<string, { type: string, value: unknown }>}
     */
    static build(options, { ready, printing }) {
        const text = (value) => ({ type: 'octet-string', value })
        const integer = (value) => ({ type: 'integer', value })
        const address = (value) => ({ type: 'ip-address', value })
        const objects = new Map([
            [NetworkReportOids.SYS_UPTIME, { type: 'time-ticks', value: options.uptimeSeconds * 100 }],
            [NetworkReportOids.SYS_CONTACT, text(options.contact)],
            [NetworkReportOids.SYS_LOCATION, text(options.location)],
            [NetworkReportOids.LINK_SPEED, { type: 'gauge', value: options.linkSpeedMbps * 1e6 }],
            [NetworkReportOids.MEMORY_SIZE, integer(6144)],
            [NetworkReportOids.DEVICE_STATUS, integer(ready ? 2 : 5)],
            [NetworkReportOids.PRINTER_STATUS, integer(printing ? 4 : ready ? 3 : 1)],
            [NetworkReportOids.COVER_STATUS, integer(options.errorHigh & COVER_OPEN_ERROR_BIT ? 3 : 4)],
            [NetworkReportOids.MEDIA_NAME, text(options.mediaName ?? (options.mediaWidth ? `${options.mediaWidth}mm` : ''))],
            [NetworkReportOids.LIFE_COUNT, { type: 'counter', value: options.printedPages }],
            [NetworkReportOids.FIRMWARE_VERSION, text('1.32')],
            // The real device pads the display text to sixteen characters.
            [NetworkReportOids.CONSOLE_TEXT, text((ready ? 'READY' : 'ERROR').padEnd(16))],
            [NetworkReportOids.DEVICE_ID, text(`MFG:Brother;CMD:PJL;MDL:${options.name.replace(/^Brother\s+/, '')};CLS:PRINTER;`)],
            [NetworkReportOids.BROTHER_STATUS_CODE, integer(ready ? STATUS_CODE_READY : STATUS_CODE_ERROR)],
            [NetworkReportOids.BROTHER_COUNTERS, { type: 'octet-string', value: EmulatedPrinterObjects.#buildCounters(options) }],
            [NetworkReportOids.NODE_NAME, text(options.nodeName)],
            [NetworkReportOids.IP_ADDRESS, address(options.ipAddress)],
            [NetworkReportOids.SUBNET_MASK, address('255.255.255.0')],
            [NetworkReportOids.GATEWAY, address(options.gateway)]
        ])

        if (options.ssid) {
            objects.set(NetworkReportOids.WIRELESS_SSID, text(options.ssid))
            objects.set(NetworkReportOids.WIRELESS_LINK_SPEED, integer(options.linkSpeedMbps * 10))
            objects.set(NetworkReportOids.WIRELESS_ENCRYPTION_INDEX, integer(4))
            objects.set(NetworkReportOids.WIRELESS_AUTHENTICATION_INDEX, integer(12))
            objects.set(`${NetworkReportTables.WIRELESS_ENCRYPTION_NAME}.4`, text('aes'))
            objects.set(`${NetworkReportTables.WIRELESS_AUTHENTICATION_NAME}.12`, text('wpa2-psk'))
        }
        for (const port of options.tcpPorts) {
            objects.set(`${NetworkReportTables.TCP_CONNECTION_STATE}.0.0.0.0.${port}.0.0.0.0.0`, integer(2))
        }
        // An established connection (state 5) is not a listening service.
        objects.set(`${NetworkReportTables.TCP_CONNECTION_STATE}.${options.ipAddress}.9100.192.168.0.20.50000`, integer(5))
        for (const port of options.udpPorts) {
            objects.set(`${NetworkReportTables.UDP_LOCAL_PORT}.0.0.0.0.${port}`, integer(port))
        }
        options.channelTypes.forEach((type, index) => {
            objects.set(`${NetworkReportTables.PRINT_CHANNEL_TYPE}.1.${index + 1}`, integer(type))
        })
        return objects
    }

    /**
     * Encodes the counter list: id, validity flag, length and a big-endian value per entry, ended by `0xFF`.
     * @param {{ printedPages: number, counters: Array<{ id: number, valid?: boolean, value: number }> }} options
     * @returns {number[]}
     */
    static #buildCounters(options) {
        const entries = [{ id: 0x00, valid: true, value: options.printedPages }, ...options.counters]
        const bytes = entries.flatMap(({ id, valid = true, value }) => [
            id,
            valid ? 1 : 0,
            4,
            (value >>> 24) & 0xff,
            (value >>> 16) & 0xff,
            (value >>> 8) & 0xff,
            value & 0xff
        ])
        return [...bytes, 0xff]
    }
}
