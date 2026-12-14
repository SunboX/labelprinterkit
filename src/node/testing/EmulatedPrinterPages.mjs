// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Builds the documents an emulated label printer serves over HTTP: the public status page and
 * the replies of its WSD endpoints, each reduced to the parts the toolkit reads.
 */
export class EmulatedPrinterPages {
    /**
     * Builds the status page of the web interface.
     * @param {{ name: string, mediaName: string, mediaLoaded: boolean, ready: boolean }} state
     * @returns {string}
     */
    static statusPage({ name, mediaName, mediaLoaded, ready }) {
        const display = (ready ? 'READY' : 'ERROR').padEnd(16)
        return (
            `<!DOCTYPE html><html><head><title>${name}</title></head><body><div id="modelName"><h1>${name}</h1></div>` +
            `<form method="post" action="/general/status.html"><input type="password" id="LogBox" name="pw" /></form>` +
            `<dl class="items"><dt>Device&#32;Status</dt><dd><div id="moni_data"><span class="moni moni${ready ? 'Ok' : 'Error'}">${display}</span></div></dd></dl>` +
            `<dl class="items"><dt>Emulation</dt><dd>Raster</dd><dt>Media&#32;Status</dt><dd>${mediaLoaded ? 'Not&#32;Empty' : 'Empty'}</dd>` +
            `<dt>Media&#32;Type</dt><dd>${mediaName}</dd></dl></body></html>`
        )
    }

    /**
     * Builds the reply to a WS-Transfer Get of the device description.
     * @param {{ name: string, serialNumber: string, host: string, port: number }} state
     * @returns {string}
     */
    static deviceMetadata({ name, serialNumber, host, port }) {
        const model = name.replace(/^Brother\s+/, '')
        return EmulatedPrinterPages.#envelope(
            `<wsdp:ThisDevice><wsdp:FriendlyName xml:lang="en-US">${name} [000000000001]</wsdp:FriendlyName>` +
                `<wsdp:FirmwareVersion>1.00</wsdp:FirmwareVersion><wsdp:SerialNumber>${serialNumber}</wsdp:SerialNumber></wsdp:ThisDevice>` +
                `<wsdp:ThisModel><wsdp:Manufacturer xml:lang="en-US">Brother</wsdp:Manufacturer><wsdp:ModelName xml:lang="en-US">${name}</wsdp:ModelName>` +
                `<wsdp:ModelNumber>${model}</wsdp:ModelNumber><wsdp:PresentationUrl>http://${host}:${port}/</wsdp:PresentationUrl>` +
                `<pnpx:DeviceCategory xmlns:pnpx="http://schemas.microsoft.com/windows/pnpx/2005/10">Printers</pnpx:DeviceCategory></wsdp:ThisModel>`
        )
    }

    /**
     * Builds the reply to a WS-Print GetPrinterElements request.
     * @param {{ name: string, ready: boolean, printing: boolean }} state
     * @returns {string}
     */
    static printerElements({ name, ready, printing }) {
        const model = name.replace(/^Brother\s+/, '')
        const condition = ready
            ? ''
            : `<wprt:ActiveCondition><wprt:DeviceCondition Id="3"><wprt:Name>Unknown</wprt:Name><wprt:Component><wprt:Group>PrintService</wprt:Group>` +
              `<wprt:Name>UNKNOWN</wprt:Name></wprt:Component><wprt:Severity>Critical</wprt:Severity></wprt:DeviceCondition></wprt:ActiveCondition>`
        return EmulatedPrinterPages.#envelope(
            `<wprt:GetPrinterElementsResponse><wprt:PrinterElements>` +
                `<wprt:ElementData Name="wprt:PrinterStatus" Valid="true"><wprt:PrinterStatus>` +
                `<wprt:PrinterState>${printing ? 'Processing' : ready ? 'Idle' : 'Stopped'}</wprt:PrinterState>` +
                `<wprt:PrinterPrimaryStateReason>${ready ? 'None' : 'AttentionRequired'}</wprt:PrinterPrimaryStateReason>` +
                `<wprt:QueuedJobCount>0</wprt:QueuedJobCount>${condition}</wprt:PrinterStatus></wprt:ElementData>` +
                `<wprt:ElementData Name="wprt:PrinterDescription" Valid="true"><wprt:PrinterDescription>` +
                `<wprt:DeviceId>MFG:Brother;CMD:PJL;MDL:${model};CLS:PRINTER;</wprt:DeviceId>` +
                `<wprt:PrinterName xml:lang="en-US">${name} Printer</wprt:PrinterName></wprt:PrinterDescription></wprt:ElementData>` +
                `<wprt:ElementData Name="wprt:PrinterConfiguration" Valid="true"><wprt:PrinterConfiguration><wprt:Storage>` +
                `<wprt:StorageEntry Name="Random Access Memory"><wprt:Type>RAM</wprt:Type><wprt:Size>6144</wprt:Size></wprt:StorageEntry>` +
                `</wprt:Storage></wprt:PrinterConfiguration></wprt:ElementData>` +
                `</wprt:PrinterElements></wprt:GetPrinterElementsResponse>`
        )
    }

    /**
     * Builds a SOAP fault, as sent for an action the endpoint does not support.
     * @returns {string}
     */
    static fault() {
        return EmulatedPrinterPages.#envelope(
            `<SOAP-ENV:Fault><SOAP-ENV:Reason><SOAP-ENV:Text xml:lang="en">The action is not supported</SOAP-ENV:Text></SOAP-ENV:Reason></SOAP-ENV:Fault>`
        )
    }

    /**
     * Wraps a SOAP body the way the printer does.
     * @param {string} body
     * @returns {string}
     */
    static #envelope(body) {
        return (
            `<?xml version="1.0" encoding="UTF-8"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" ` +
            `xmlns:wsdp="http://schemas.xmlsoap.org/ws/2006/02/devprof" xmlns:wprt="http://schemas.microsoft.com/windows/2006/08/wdp/print">` +
            `<SOAP-ENV:Body>${body}</SOAP-ENV:Body></SOAP-ENV:Envelope>`
        )
    }
}
