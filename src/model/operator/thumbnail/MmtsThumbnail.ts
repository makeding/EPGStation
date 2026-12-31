import { createReadStream } from 'node:fs';
import { getTlvDemux } from '../../../lib/TlvDemux.js';

/** 設定位置の前後の RAP だけを比較し、FFmpeg に渡す Annex B の 1 枚を返す。 */
export async function readMmtsThumbnail(filePath: string, position: number, signal: AbortSignal): Promise<Buffer> {
    const tlv = await getTlvDemux();
    let trackId: bigint | undefined;
    let target: number | undefined;
    let distance = Infinity;
    let frame: Buffer | undefined;
    let reached = false;
    const demuxer = new tlv.TlvDemuxer({
        onAccessUnitView(unit) {
            if (reached || unit.codec !== 'hevc') return;
            trackId ??= unit.trackId;
            if (unit.trackId !== trackId) return;
            const pts = Number(unit.ptsValue) / unit.ptsTimescale;
            target ??= pts + position;
            if (!unit.randomAccess) return;
            if (Math.abs(pts - target) < distance) {
                // WASM の view はコールバックを抜けると失効する。
                frame = Buffer.from(unit.data);
                distance = Math.abs(pts - target);
            }
            reached = pts >= target;
        },
    });
    try {
        for await (const bytes of createReadStream(filePath, { highWaterMark: 256 * 1024, signal })) {
            demuxer.push(bytes);
            if (reached) break;
        }
        if (!reached) demuxer.flush();
        if (!frame) throw new Error('No HEVC random access frame in MMTS');
        return frame;
    } finally {
        demuxer.delete();
    }
}
