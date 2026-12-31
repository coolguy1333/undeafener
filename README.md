# Undeafener

A [Vencord](https://github.com/Vendicated/Vencord) user plugin, for [Vesktop](https://github.com/Vencord/Vesktop), that evens out how loud
everyone in a Discord voice call is. It moves each person's **user volume** (the same slider as
right-click, User Volume), only while they are speaking. In Vencord's plugin list it is called
**VoiceLeveler**.

## How it works

- Measures each remote voice before its volume is applied (Discord web and Vesktop give every user their
  own Web Audio source), so changing the volume never feeds back into the measurement.
- Counts speech only: Discord's speaking indicator, a -55 dBFS gate, and pauses 20 dB under the voice are ignored.
- Follows a voice over `speed` seconds of speech (louder twice as fast), with a shout guard that cuts at once.
- Writes a new volume only when it is 1.5 dB or more off, at most once a second (cuts of 3 dB or more at once).
  Discord saves user volumes to your account, so the learned volume is already there next call.
- If you move someone's slider yourself, that becomes your offset for that person (setting `respectManual`).
- A limiter (setting `limiter`) after each boosted voice stops it clipping.
- Going above 100 % needs the VolumeBooster plugin. The maximum is 200 % times its multiplier.

The plugin's settings page shows each person's measured level and volume live, and has a button that puts
back the volumes from before levelling. From the console: `Vencord.Plugins.plugins.VoiceLeveler.state()`.

If something after Discord also evens out loudness (a compressor or "loudness" effect in your audio mixer),
keep the plugin's target below that one's, or it will turn the boost back down.

## Install

You need Git, Node.js and pnpm. User plugins need your own Vencord build (see Vencord's guide on installing custom plugins).

```sh
git clone https://github.com/Vendicated/Vencord.git
cd Vencord
git clone https://github.com/coolguy1333/undeafener.git src/userplugins/voiceLeveler
pnpm install --frozen-lockfile
pnpm build --standalone --disable-updater
```

Then set Vesktop Settings, Vencord Location to the checkout's `dist` folder, restart Vesktop, and switch on
**VoiceLeveler** (and VolumeBooster) under Plugins.

## Update

With a custom Vencord Location, Vesktop no longer updates Vencord itself. Run
`src/userplugins/voiceLeveler/update-vencord.sh`: it pulls Vencord, rebuilds it, and keeps the old build if
that fails. Restart Vesktop afterwards. To go back to stock, clear the Vencord Location and restart.

## Files

- `leveler.ts`: the logic, with no Discord imports
- `index.tsx`: the Vencord wiring
- `update-vencord.sh`: updates and rebuilds Vencord

## License

Copyright (c) 2026 Lawson Fingland (https://github.com/coolguy1333)

GPL-3.0-or-later, the same license as Vencord. See `LICENSE`. Version 1.0.0 was published under
PolyForm Noncommercial 1.0.0.

## Releases

Versions are vMAJOR.MINOR.PATCH, made by release-please from conventional commits. See `CHANGELOG.md`.
