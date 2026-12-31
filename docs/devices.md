# Devices & families

ForgeFX is **not FM3-only.** FM3 is the current development target; the design supports the
wider Fractal range. How a new device is added depends on its protocol *family*.

## Shared, portable core

Every Fractal unit uses the same SysEx envelope and a 7-bit packing scheme:

```
F0 00 01 74 <model> <fn> <body…> <checksum> F7      checksum = XOR(F0…body) & 0x7F
```

That layer (`FractalSysex`) is device-agnostic. What differs per device: the **model byte**,
**value encoding**, **grid**, **channels/scenes**, and the **parameter IDs** (paramIds are *not*
reusable across model bytes).

## gen-3 family — a profile, not new code

**Axe-Fx III (`0x10`), FM3 (`0x11`), FM9 (`0x12`)** share one codec — the Huffman preset/grid
decode (`Fm3PresetCodec`) and the write ops (`Fm3Device`) already implemented. They differ only
in a `DeviceProfile` (`FractalDevices`):

| Device | Model | Grid | Channels | Scenes |
|--------|-------|------|----------|--------|
| FM3 | `0x11` | 4×12 | A–D | 8 |
| FM9 | `0x12` | 6×14 | A–D | 8 |
| Axe-Fx III | `0x10` | 6×14 | A–D | 8 |

Select one with `--model fm9` (defaults to `fm3`); the decoder also auto-detects the model from
each preset dump. Adding another gen-3 sibling = one row in the registry.

> Cosmetic follow-up: the `Fm3Device` / `Fm3PresetCodec` names will become family-generic
> (`FractalDevice` / `Gen3PresetCodec`) — tracked in [#18](https://github.com/sKuhLight/ForgeFX/issues/18).

## Other families — separate codecs

These share the envelope but have their own preset format + write opcodes and use separate codecs:

- **Axe-Fx II XL+** (`0x07`, gen-2): driver with grid, X/Y channels and parameter writes.
- **Axe-Fx II XL** (`0x06`, gen-2): experimental driver for the active preset name and block positions
  (`GET /preset/grid`), the active slot and name (`GET /preset`), stored preset names
  (`GET /preset/locations` and `GET /presets/:n`), and selection (`POST /preset/select`).
  Selection replaces the edit buffer and can discard unsaved changes. It is fire-and-forget: the response
  reports `confirmed: false`; subsequent reads report the active slot independently. Current-slot reads
  have been checked on one XL slot; other firmware and slots have not been independently verified.
  Block parameters are read through `GET /preset/blocks/:eid/params`, and bypass states through
  `GET /preset/blocks`. X/Y selection and
  parameter names and calibration use the existing Axe-Fx II catalog and have not yet been independently
  checked against the XL panel. Unknown formats are reported as unavailable; uncalibrated values are raw.
  Parameter values, lists (including the effect type) and block bypass can be edited. Raw wire values are
  written with fn `0x02` and read back; no display calibration is applied. Writes go to the block's active
  X/Y channel; channel selection is not supported. A Delay feedback knob, an LFO type, a Delay bypass and a
  Chorus effect type and mix were checked on one XL; other parameters, channel Y and wah writes have not
  been verified on the device.
  The modifier on a catalog-marked assignable parameter can be read via
  `GET /preset/blocks/:eid/params/:paramId/modifier`; its source and field labels come from the device.
  Reading Wah 1 Control with an External 1 modifier has been checked against one XL. Modifier edits are
  not supported. Wah minimum and maximum frequencies, resonance and tracking are individually read from
  the device's display values; 400 Hz, 2,000 Hz and 5.74 were checked on one XL. Tracking was also read
  individually, but has not yet been compared with the device's display. When the first three are readable,
  an illustrative wah response shows the sweep endpoints, not the actual pedal position or a measured curve.
  Other values and firmware remain unverified.
  Grid editing is experimental: isolated shunts and Chorus 1 were placed and removed on one XL; removal
  of a Chorus feeding a shunt also removed its outgoing cable. Routing writes on that unit did not return
  an ACK; the driver checks the resulting grid instead. The block catalog is derived from the gen-2
  catalog: other blocks and instances, destination removal, and complex edits have not been verified on
  this XL. A failed multi-step edit may leave partial changes, and removing or moving a block and undoing
  it may not restore its settings. Saving to a slot (`POST /preset/store`, fn `0x1D`) succeeds only when the
  unit returns an OK acknowledgement. On one XL, a preset saved to an empty slot reread with the same name, grid,
  bypass states and Amp, Drive and Delay parameters. Backup is not supported.
  Restart the server after rebuilding `forgefx-midi`.
- **AM4 / gen-1** (`0x15`): linear 4 slots, no grid, Q16 values.

The portable core + the device-profile pattern carry over; the preset/write codec is per family.
