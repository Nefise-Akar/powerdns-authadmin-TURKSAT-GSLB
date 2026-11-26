## lib/lua-gslb

GSLB built on PowerDNS's own LUA records (ADR-0026). Nothing here touches the
database or the network: the switch takes both as ports.

- `types.ts` - the configuration, stored-record and error shapes.
- `validate.ts` - `validateLuaGslbConfig`, the only way untrusted input becomes a
  configuration. User text lands inside Lua source, so dangerous characters are
  rejected, never escaped.
- `generate.ts` - `generateLuaGslbContents`, one `A` and/or `AAAA` content string.
- `address.ts` - member address canonicalization.
- `rrsets.ts` - which types a name holds, and the snapshot of its addresses.
- `eligibility.ts` - which names GSLB may take over.
- `guard.ts` - keeps other write paths off managed names.
- `capability.ts` - what a PowerDNS daemon needs.
- `service.ts` - switch on, change, switch off, and their failure paths.
- `lock.ts` - the per-zone lock.

### Findings: PowerDNS 5.1.5 behaviour to design around

Observed on a local, isolated container with records written through the API
(not the lab):

- When every address is down, `backupSelector` applies to the first group only,
  not to every address. The documentation says "all addresses".
- With `minimumFailures` above 1, an address that has been down from the start
  counts as up until it has failed that many times.
- `failOnIncompleteCheck` must be the string `'true'`; the generator writes that
  and leaves the option out when it is off. A Lua boolean (`true` or `false`)
  makes every query SERVFAIL. With `'true'`, queries are SERVFAIL only until the
  first check has completed.
- Writing LUA records through the API needs `enable-lua-record-updates=yes` in
  addition to `enable-lua-records`; the default answers 422.

From the source, not run:

- HTTPS checks are made with certificate verification off, so an expired,
  self-signed or wrong-name certificate does not mark an address down.
- `ifurlup` follows redirects and requires a final status of 200.
- `backupSelector='empty'` is not known to 5.0, which treats it as `random`.

### Limits worth knowing

- Each row is a single quoted string. The PowerDNS documentation warns that a
  string longer than 255 bytes can be split in the wrong place on a secondary
  that receives the zone by AXFR. The largest configuration here is several
  thousand bytes.
