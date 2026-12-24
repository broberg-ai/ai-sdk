# F121 — Review of a provider data notice

## Why
An upstream model provider sent customers a notice about how request data was handled. We check our own traffic in the stated period instead of assuming it was harmless.

## What
1. List our own requests in the period from the aggregator's activity data.
2. Check what those requests contained for credentials.
3. Rotate anything found, with the owner's yes.

Details and results are kept on the cardmem card, because this repo is public.

## Not in scope
Code changes in the SDK. Changing which providers other tools use.

## Reuse
The method from the November 2026 review of a similar notice: activity data first, then the matching session logs.
