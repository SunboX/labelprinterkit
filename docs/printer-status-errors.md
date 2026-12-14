<!--
SPDX-FileCopyrightText: 2026 André Fiedler

SPDX-License-Identifier: CC-BY-SA-4.0
-->

# Printer Status And Media Errors

This project now checks printer status before and after each print job and throws user-facing error messages when the printer reports an issue.

## What Is Checked

`GenericPrinter.print(job)` performs:

1. A pre-flight status request before sending raster data.
2. A post-print status request after sending the final print command.

If either status response reports an error, printing fails with a descriptive `Error`.

## User-Facing Error Messages

The printer status flags are mapped to friendly messages, including:

- `REPLACE_MEDIA`:
  - Example: `Loaded media mismatch: printer has 24mm tape, but this job expects 9mm tape. Load 9mm tape and retry.`
- `NO_MEDIA`:
  - `No tape is loaded. Insert a tape cassette and try again.`
- `COVER_OPEN`:
  - `Printer cover is open. Close the cover and try again.`
- `CUTTER_JAM`:
  - `Printer cutter jam detected. Clear the jam and try again.`
- `OVERHEATING`:
  - `Printer is overheating. Let it cool down, then try again.`
- `WEAK_BATTERY`:
  - `Printer battery is low. Charge or power the printer and try again.`
- `COMMUNICATION_ERROR`, `COMMUNICATION_BUFFER_FULL`, `EXPANSION_BUFFER_FULL`:
  - `Printer reported a communication error. Confirm the message on the printer or switch it off and on, then try again.`
- `END_OF_MEDIA`:
  - `The tape has run out. Insert a new tape cassette and try again.`
- `MEDIA_CANNOT_BE_FED`:
  - `The tape cannot be fed. Check the tape cassette and try again.`
- `HIGH_VOLTAGE_ADAPTER`:
  - `A wrong AC adapter is connected. Use the adapter made for this printer and try again.`
- `PRINTER_TURNED_OFF`, `PRINTER_IN_USE`:
  - `Printer is switched off. Switch it on and try again.` / `Printer is busy with another job. Wait until it has finished and try again.`
- `SYSTEM_ERROR`, `FAN_MOTOR_ERROR`:
  - `Printer reported a hardware error. Switch it off and on, then try again.`

Any other error state, including the status type `ERROR_OCCURRED` without a set error bit, fails with `Printer reported an error (…)`.

There is also a media-width/type mismatch check against the expected job media, even when a specific media error flag is not set.

## Where It Is Implemented

- Status parsing and message mapping: `src/printers.mjs`
- Status constants: `src/constants.mjs`
- Coverage tests: `test/printers.test.mjs`

## UI Behavior

The demo UI already surfaces thrown `Error.message` strings, so these messages are shown to the user without additional UI changes.
