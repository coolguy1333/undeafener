/*
 * Copyright (c) 2026 Lawson Fingland (https://github.com/coolguy1333)
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * VoiceLeveler: a Vencord user plugin for Vesktop.
 * Levels every person in a voice call by moving their Discord user volume.
 * Only works where Discord plays voices with Web Audio (Vesktop / Discord in a browser).
 */

import * as DataStore from "@api/DataStore";
import { isPluginEnabled } from "@api/PluginManager";
import { definePluginSettings, Settings } from "@api/Settings";
import { Button } from "@components/Button";
import { Paragraph } from "@components/Paragraph";
import definePlugin, { OptionType } from "@utils/types";
import { findStoreLazy } from "@webpack";
import { FluxDispatcher, MediaEngineStore, React, UserStore } from "@webpack/common";

import { Host, Leveler, OutputLike, VoiceInfo } from "./leveler";

const TRIMS_KEY = "VoiceLeveler_trims";
const ORIGINALS_KEY = "VoiceLeveler_originals";

const SpeakingStore = findStoreLazy("SpeakingStore");

let trims: Record<string, number> = {};
let originals: Record<string, number> = {};
let leveler: Leveler | null = null;

const settings = definePluginSettings({
    target: {
        type: OptionType.SLIDER,
        description: "How loud everyone should be (dBFS while speaking). Higher is louder.",
        markers: [-36, -32, -28, -24, -20, -16, -14],
        default: -22,
        stickToMarkers: false,
    },
    maxBoost: {
        type: OptionType.SLIDER,
        description: "Most a quiet person may be raised (dB above 100 %). Over 100 % needs the VolumeBooster plugin.",
        markers: [0, 3, 6, 9, 12, 15, 18],
        default: 12,
        stickToMarkers: false,
    },
    maxCut: {
        type: OptionType.SLIDER,
        description: "Most a loud person may be lowered (dB below 100 %)",
        markers: [0, 3, 6, 9, 12, 15, 18, 24],
        default: 15,
        stickToMarkers: false,
    },
    speed: {
        type: OptionType.SLIDER,
        description: "Seconds of speech it takes to follow a change. Lower reacts faster but moves more.",
        markers: [1, 2, 3, 4, 6, 8, 10],
        default: 3,
        stickToMarkers: false,
    },
    respectManual: {
        type: OptionType.BOOLEAN,
        description: "When you move someone's volume slider yourself, keep them that much louder or quieter than the target",
        default: true,
    },
    limiter: {
        type: OptionType.BOOLEAN,
        description: "Stop boosted voices from clipping (a limiter after each person's volume, needs VolumeBooster)",
        default: true,
    },
    status: {
        type: OptionType.COMPONENT,
        component: StatusPanel,
    },
});

function dispatchVolume(userId: string, volume: number) {
    FluxDispatcher.dispatch({ type: "AUDIO_SET_LOCAL_VOLUME", context: "default", userId, volume });
}

function* callOutputs(): Iterable<[string, OutputLike]> {
    const engine: any = MediaEngineStore.getMediaEngine?.();
    const conns: Iterable<any> | undefined = engine?.connections;
    if (conns == null) return;
    for (const conn of conns) {
        if (conn?.context !== "default" || conn.destroyed || conn.outputs == null) continue;
        for (const id of Object.keys(conn.outputs)) yield [id, conn.outputs[id]];
    }
}

const host: Host = {
    settings: () => {
        const s = settings.store;
        return { target: s.target, maxBoost: s.maxBoost, maxCut: s.maxCut, speed: s.speed, respectManual: s.respectManual, limiter: s.limiter };
    },
    outputs: callOutputs,
    selfId: () => UserStore.getCurrentUser()?.id,
    getVolume: id => MediaEngineStore.getLocalVolume(id, "default" as any),
    setVolume: dispatchVolume,
    maxVolume: () => isPluginEnabled("VolumeBooster")
        ? 200 * (Settings.plugins.VolumeBooster?.multiplier ?? 2)
        : 100,
    isSpeaking: id => {
        try { return SpeakingStore.isSpeaking(id, "default"); } catch { return undefined; }
    },
    trims: () => trims,
    saveTrim: (id, db) => {
        if (db === 0) delete trims[id]; else trims[id] = db;
        DataStore.set(TRIMS_KEY, trims);
    },
    saveOriginal: (id, volume) => {
        if (id in originals) return;
        originals[id] = volume;
        DataStore.set(ORIGINALS_KEY, originals);
    },
};

function restoreVolumes() {
    for (const [id, vol] of Object.entries(originals)) dispatchVolume(id, vol);
    originals = {};
    trims = {};
    DataStore.set(ORIGINALS_KEY, originals);
    DataStore.set(TRIMS_KEY, trims);
    leveler?.reset();
}

function nameOf(id: string) {
    const u: any = UserStore.getUser(id);
    return u?.globalName ?? u?.username ?? id;
}

const fmt = (db: number | null, plus = false) =>
    db == null ? "…" : `${plus && db > 0 ? "+" : ""}${db.toFixed(1)} dB`;

function StatusPanel() {
    const [rows, setRows] = React.useState<VoiceInfo[]>([]);
    const [restored, setRestored] = React.useState(0);
    React.useEffect(() => {
        const t = setInterval(() => setRows(leveler?.info() ?? []), 500);
        return () => clearInterval(t);
    }, []);
    const changed = Object.keys(originals).length;
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <Paragraph>
                {leveler?.running
                    ? rows.length ? "People in your call:" : "Nobody to level right now (join a call)."
                    : "The plugin is off."}
            </Paragraph>
            {rows.map(r => (
                <Paragraph key={r.userId}>
                    {r.speaking ? "🔊" : "🔈"} <b>{nameOf(r.userId)}</b>: speaks at {fmt(r.level)}
                    {" → comes out at "}{fmt(r.out)}. Volume {r.volume} % ({fmt(20 * Math.log10(Math.max(r.volume, 1) / 100), true)})
                    {r.capped && `, at the ${host.maxVolume()} % limit`}
                    {r.playing != null && r.playing !== r.volume && `, but ${r.playing} % is playing`}
                    {r.playing == null && ", VolumeBooster not playing it (over 100 % does nothing)"}
                    {r.trim !== 0 && `, your offset ${fmt(r.trim, true)}`}
                    {r.limiting < -0.5 && `, limiter ${fmt(r.limiting)}`}
                </Paragraph>
            ))}
            <Paragraph>
                Highest volume that really plays: {host.maxVolume()} % ({fmt(20 * Math.log10(host.maxVolume() / 100), true)}).
                Raise it with VolumeBooster's multiplier.
            </Paragraph>
            <Paragraph>
                {changed} {changed === 1 ? "person's volume has" : "people's volumes have"} been changed by the leveler.
                The button puts them back the way they were and forgets your offsets.
                While the plugin is on, they are levelled again once they talk.
            </Paragraph>
            <div>
                <Button disabled={changed === 0} onClick={() => { restoreVolumes(); setRestored(restored + 1); }}>
                    Put back the volumes from before levelling
                </Button>
            </div>
        </div>
    );
}

export default definePlugin({
    name: "VoiceLeveler",
    description: "Evens out how loud everyone in a voice call is by moving their user volumes, only while they speak. Vesktop / web only.",
    authors: [{ name: "coolguy1333", id: 0n }],
    tags: ["Voice", "Utility"],
    settings,

    async start() {
        trims = await DataStore.get(TRIMS_KEY) ?? {};
        originals = await DataStore.get(ORIGINALS_KEY) ?? {};
        leveler = new Leveler(host);
        leveler.start();
    },

    stop() {
        leveler?.stop();
        leveler = null;
    },

    /** for the console: Vencord.Plugins.plugins.VoiceLeveler.state() */
    state() {
        return leveler?.info().map(r => ({ name: nameOf(r.userId), ...r })) ?? [];
    },
});
