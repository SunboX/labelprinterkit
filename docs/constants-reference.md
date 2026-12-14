<!--
SPDX-FileCopyrightText: 2026 André Fiedler

SPDX-License-Identifier: CC-BY-SA-4.0
-->

# Constants Reference

## Resolution

- `Resolution.LOW`: `180x180`, min length `31`.
- `Resolution.HIGH`: `180x320`, min length `62`.

Use the same resolution on `Job` and pages.

## Media

`Media` includes predefined tape widths (`W3_5`, `W6`, `W9`, `W12`, `W18`, `W24`) plus sentinels:

- `Media.NO_MEDIA`
- `Media.UNSUPPORTED_MEDIA`

Use `getMedia(width, mediaType)` for mapping raw status values to a media profile.

## Status And Error Enums

- `ErrorCodes`: one name for each of the 16 error bits: `NO_MEDIA`, `REPLACE_MEDIA`, `COVER_OPEN`, `CUTTER_JAM`, `OVERHEATING`, `WEAK_BATTERY`, `HIGH_VOLTAGE_ADAPTER`, `COMMUNICATION_ERROR`, `END_OF_MEDIA`, `MEDIA_CANNOT_BE_FED`, `SYSTEM_ERROR`, etc. Brother documents only the first seven for the PT-E550W/P750W; the others follow the references of related models.
- `PowerState`: `BATTERY_FULL`, `BATTERY_HALF`, `BATTERY_LOW`, `BATTERY_CHARGE_REQUIRED`, `AC_ADAPTER`, `UNKNOWN` (byte 6 of the status block).
- `StatusCodes`: `STATUS_REPLY`, `PRINTING_DONE`, `ERROR_OCCURRED`, etc.
- `NotificationCodes`: `NOT_AVAILABLE`, `COVER_OPEN`, `COVER_CLOSED`.
- `PhaseTypes`: `EDITING` (ready to receive), `PRINTING`.

## Printer Models

- `PrinterModelCodes`: model byte of the status block for `H500`, `E500`, `E550W`, `P700`, `P750W`.
- `getPrinterModelId(code)`: maps a model byte to the printer class id, or `null`.

## Media/Color Enums

- `MediaType`: laminated/non-laminated/heat-shrink/incompatible.
- `TapeColor`: tape cassette color codes from status payload.
- `TextColor`: text color codes from status payload.

## Printer Mode Flags

- `VariousModesSettings`: `AUTO_CUT`, `MIRROR_PRINTING`.
- `AdvancedModeSettings`: `HALF_CUT`, `CHAIN_PRINTING`, `SPECIAL_TAPE`, `HIGH_RESOLUTION`, `BUFFER_CLEARING`.

## Version API

- `LIBRARY_VERSION`: Current library version string.
- `getLibraryVersion()`: Returns `LIBRARY_VERSION`.
