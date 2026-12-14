// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import os from 'node:os'
import { BROTHER_ENTERPRISE_OID_PREFIX, BrotherSnmpOids, NetworkPrinterProbe } from './NetworkPrinterProbe.mjs'
import { SnmpClient } from './SnmpClient.mjs'

/**
 * Finds Brother label printers on the local networks with an SNMP broadcast.
 */
export class NetworkPrinterDiscovery {
    #snmpClient
    #probe
    #networkInterfaces

    /**
     * @param {{ snmpClient?: SnmpClient, probe?: NetworkPrinterProbe, networkInterfaces?: () => Record<string, Array<object>> }} [options={}]
     */
    constructor({ snmpClient, probe, networkInterfaces } = {}) {
        this.#snmpClient = snmpClient || new SnmpClient()
        this.#probe = probe || new NetworkPrinterProbe({ snmpClient: this.#snmpClient })
        this.#networkInterfaces = typeof networkInterfaces === 'function' ? networkInterfaces : () => os.networkInterfaces()
    }

    /**
     * Broadcasts on every local IPv4 network and inspects each Brother device that answers.
     * @param {{ windowMs?: number, includeFirmware?: boolean, addresses?: string[], port?: number }} [options={}]
     * @returns {Promise<object[]>}
     */
    async discover({ windowMs = 1500, includeFirmware = true, addresses, port } = {}) {
        const targets = Array.isArray(addresses) && addresses.length ? addresses : NetworkPrinterDiscovery.resolveBroadcastAddresses(this.#networkInterfaces())
        const responders = await this.#snmpClient.broadcast(targets, [BrotherSnmpOids.SYS_OBJECT_ID], { windowMs, port })
        const brotherAddresses = responders
            .filter((responder) =>
                String(responder.values.get(BrotherSnmpOids.SYS_OBJECT_ID)?.value || '').startsWith(BROTHER_ENTERPRISE_OID_PREFIX)
            )
            .map((responder) => responder.address)

        const printers = await Promise.all(
            brotherAddresses.map(async (address) => {
                try {
                    return await this.#probe.inspect(address, { includeFirmware })
                } catch (_error) {
                    // A device that stops answering between broadcast and inspection is simply left out.
                    return null
                }
            })
        )
        return printers.filter(Boolean).sort((a, b) => NetworkPrinterDiscovery.#compareAddresses(a.host, b.host))
    }

    /**
     * Derives the directed broadcast address of every external IPv4 interface.
     * @param {Record<string, Array<{ family?: string | number, internal?: boolean, address?: string, netmask?: string }>>} interfaces
     * @returns {string[]}
     */
    static resolveBroadcastAddresses(interfaces) {
        const addresses = new Set()
        for (const entries of Object.values(interfaces || {})) {
            for (const entry of entries || []) {
                const isIpv4 = entry?.family === 'IPv4' || entry?.family === 4
                if (!isIpv4 || entry.internal) continue
                const address = NetworkPrinterDiscovery.#parseIpv4(entry.address)
                const netmask = NetworkPrinterDiscovery.#parseIpv4(entry.netmask)
                if (!address || !netmask) continue
                // Host bits all set: address OR inverted netmask.
                addresses.add(address.map((octet, index) => (octet | (~netmask[index] & 0xff)) & 0xff).join('.'))
            }
        }
        return Array.from(addresses)
    }

    /**
     * Parses dotted IPv4 notation.
     * @param {string | undefined} value
     * @returns {number[] | null}
     */
    static #parseIpv4(value) {
        const parts = String(value || '').split('.')
        if (parts.length !== 4) return null
        const octets = parts.map((part) => Number(part))
        return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255) ? octets : null
    }

    /**
     * Orders IPv4 addresses numerically so the list is stable between scans.
     * @param {string} left
     * @param {string} right
     * @returns {number}
     */
    static #compareAddresses(left, right) {
        const a = NetworkPrinterDiscovery.#parseIpv4(left) || []
        const b = NetworkPrinterDiscovery.#parseIpv4(right) || []
        for (let index = 0; index < 4; index += 1) {
            const difference = (a[index] ?? 0) - (b[index] ?? 0)
            if (difference !== 0) return difference
        }
        return 0
    }
}
