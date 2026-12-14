// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { randomUUID } from 'node:crypto'

const SOAP_NAMESPACE = 'http://www.w3.org/2003/05/soap-envelope'
const ADDRESSING_NAMESPACE = 'http://schemas.xmlsoap.org/ws/2004/08/addressing'
const PRINT_NAMESPACE = 'http://schemas.microsoft.com/windows/2006/08/wdp/print'
const ACTION_GET = 'http://schemas.xmlsoap.org/ws/2004/09/transfer/Get'
const ACTION_GET_PRINTER_ELEMENTS = `${PRINT_NAMESPACE}/GetPrinterElements`
const DEVICE_PATH = '/WebServices/Device'
const PRINTER_SERVICE_PATH = '/WebServices/PrinterService'

/**
 * Reads device and printer information through Web Services for Devices (WSD), the interface
 * Windows uses to install and monitor network printers. Read-only: nothing is printed or changed.
 */
export class WsdPrinterClient {
    #fetch
    #timeoutMs

    /**
     * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [options={}]
     */
    constructor({ fetch: fetchImplementation, timeoutMs = 6000 } = {}) {
        this.#fetch = fetchImplementation || ((...args) => globalThis.fetch(...args))
        this.#timeoutMs = timeoutMs
    }

    /**
     * Reads the device description.
     * @param {string} host
     * @param {{ port?: number }} [options={}]
     * @returns {Promise<{ manufacturer: string, modelName: string, modelNumber: string, friendlyName: string, firmwareVersion: string, serialNumber: string, presentationUrl: string, category: string }>}
     */
    async readDevice(host, { port = 80 } = {}) {
        const url = `http://${host}:${port}${DEVICE_PATH}`
        const xml = await this.#call(url, ACTION_GET, '')
        const text = (name) => WsdPrinterClient.#text(xml, name)
        return {
            manufacturer: text('Manufacturer'),
            modelName: text('ModelName'),
            modelNumber: text('ModelNumber'),
            friendlyName: text('FriendlyName'),
            // This is the version of the network interface, not of the printer's main firmware.
            firmwareVersion: text('FirmwareVersion'),
            serialNumber: text('SerialNumber'),
            presentationUrl: text('PresentationUrl'),
            category: text('DeviceCategory')
        }
    }

    /**
     * Reads the print service state and description.
     * @param {string} host
     * @param {{ port?: number }} [options={}]
     * @returns {Promise<{ state: string, stateReason: string, queuedJobs: number | null, conditions: Array<{ name: string, severity: string }>, deviceId: string, printerName: string, memoryKilobytes: number | null }>}
     */
    async readPrinter(host, { port = 80 } = {}) {
        const url = `http://${host}:${port}${PRINTER_SERVICE_PATH}`
        const names = ['PrinterStatus', 'PrinterDescription', 'PrinterConfiguration']
        const body = `<wprt:GetPrinterElementsRequest><wprt:RequestedElements>${names.map((name) => `<wprt:Name>wprt:${name}</wprt:Name>`).join('')}</wprt:RequestedElements></wprt:GetPrinterElementsRequest>`
        const xml = await this.#call(url, ACTION_GET_PRINTER_ELEMENTS, body)
        const text = (name) => WsdPrinterClient.#text(xml, name)
        const number = (name) => (text(name) === '' ? null : Number(text(name)))
        const conditions = Array.from(xml.matchAll(/<(?:\w+:)?DeviceCondition\b[\s\S]*?<\/(?:\w+:)?DeviceCondition>/g), ([condition]) => ({
            name: WsdPrinterClient.#text(condition, 'Name'),
            severity: WsdPrinterClient.#text(condition, 'Severity')
        }))
        return {
            // `Idle`, `Processing` or `Stopped`; a stopped printer names the cause in the reason.
            state: text('PrinterState'),
            stateReason: text('PrinterPrimaryStateReason'),
            queuedJobs: number('QueuedJobCount'),
            conditions,
            deviceId: text('DeviceId'),
            printerName: text('PrinterName'),
            memoryKilobytes: number('Size')
        }
    }

    /**
     * Sends one SOAP request and returns the reply.
     * @param {string} url
     * @param {string} action
     * @param {string} body
     * @returns {Promise<string>}
     */
    async #call(url, action, body) {
        const envelope =
            `<?xml version="1.0" encoding="utf-8"?>` +
            `<soap:Envelope xmlns:soap="${SOAP_NAMESPACE}" xmlns:wsa="${ADDRESSING_NAMESPACE}" xmlns:wprt="${PRINT_NAMESPACE}">` +
            `<soap:Header><wsa:To>${url}</wsa:To><wsa:Action>${action}</wsa:Action><wsa:MessageID>urn:uuid:${randomUUID()}</wsa:MessageID>` +
            `<wsa:ReplyTo><wsa:Address>${ADDRESSING_NAMESPACE}/role/anonymous</wsa:Address></wsa:ReplyTo></soap:Header>` +
            `<soap:Body>${body}</soap:Body></soap:Envelope>`
        const response = await this.#fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/soap+xml' },
            body: envelope,
            signal: AbortSignal.timeout(this.#timeoutMs)
        })
        const xml = await response.text()
        if (!response.ok || /<(?:[\w-]+:)?Fault\b/.test(xml)) {
            const reason = WsdPrinterClient.#text(xml, 'Text') || `HTTP ${response.status}`
            throw new Error(`WSD request to ${url} failed: ${reason}`)
        }
        return xml
    }

    /**
     * Returns the text of the first element with the given local name, whatever its namespace prefix.
     * @param {string} xml
     * @param {string} name
     * @returns {string}
     */
    static #text(xml, name) {
        const match = new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([^<]*)</`).exec(xml)
        return match
            ? match[1]
                  .replace(/&lt;/g, '<')
                  .replace(/&gt;/g, '>')
                  .replace(/&quot;/g, '"')
                  .replace(/&apos;/g, "'")
                  .replace(/&amp;/g, '&')
                  .trim()
            : ''
    }
}
