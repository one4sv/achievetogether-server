// Duration and waveform are bounded client estimates, not authoritative media analysis.
export function voiceMetadata(raw, files) {
    if (raw === undefined) return new Map();
    const items = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(items) || items.length > 1) throw new Error("Invalid voice metadata");
    const result = new Map();
    for (const item of items) {
        const file = files[item?.index];
        if (!Number.isInteger(item?.index) || !file || item.kind !== "voice" ||
            !Number.isInteger(item.duration_ms) || item.duration_ms < 300 || item.duration_ms > 600000 ||
            !Array.isArray(item.waveform) || item.waveform.length > 48 ||
            item.waveform.some(value => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) ||
            !Buffer.isBuffer(file.buffer) || !file.buffer.length || file.size > 8000000) throw new Error("Invalid voice metadata");
        const mime = file.mimetype.toLowerCase().split(";")[0];
        const b = file.buffer;
        const valid = mime === "audio/mp4" ? b.length >= 12 && b.toString("ascii", 4, 8) === "ftyp" :
            mime === "audio/webm" ? b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3 :
            mime === "audio/ogg" && b.toString("ascii", 0, 4) === "OggS";
        if (!valid) throw new Error("Invalid voice container");
        result.set(item.index, { kind: "voice", duration_ms: item.duration_ms, waveform: item.waveform });
    }
    return result;
}

export function voiceFields(file) {
    return file.kind === "voice" ? { kind: "voice", duration_ms: file.duration_ms, waveform: file.waveform } : {};
}
