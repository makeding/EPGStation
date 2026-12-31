import { open } from 'node:fs/promises';
import { getTlvDemux } from '../../../lib/TlvDemux.js';
import type { RecordedTime } from '../../db/IRecordedDB.js';

const NTP_UNIX_EPOCH_MS = 2_208_988_800_000;

export async function probeMmtsRecordingTime(filePath: string): Promise<RecordedTime> {
    const tlv = await getTlvDemux();
    const file = await open(filePath, 'r');
    const probe = new tlv.DurationProbe();
    const head = new tlv.TlvDemuxer({});
    try {
        const { size } = await file.stat({ bigint: true });
        if (!probe.begin(size)) throw new Error(probe.failure());

        // 同じ先頭データから、probe の相対 PTS と放送時計の対応を得る。
        // 末尾への seek を先頭の demuxer に渡さない。
        let headEnd = 0n;
        const buffer = Buffer.allocUnsafe(256 * 1024);
        for (let range = probe.nextRange(); range !== null; range = probe.nextRange()) {
            const end = range.offset + range.length;
            let offset = range.offset;
            while (offset < end) {
                const length = Math.min(buffer.length, Number(end - offset));
                const { bytesRead } = await file.read(buffer, 0, length, Number(offset));
                if (bytesRead === 0) throw new Error('Unexpected MMTS EOF');
                const bytes = buffer.subarray(0, bytesRead);
                const next = offset + BigInt(bytesRead);
                if (offset === headEnd) {
                    head.push(bytes);
                    headEnd = next;
                }
                if (!probe.pushRange(range.requestId, offset, bytes, next === end)) throw new Error(probe.failure());
                offset = next;
            }
        }
        head.flush();
        const clock = head.broadcastClock();
        const start = probe.presentationStart();
        const duration = probe.duration();
        if (duration?.status !== 'complete' || start === null || clock === null) {
            throw new Error(`MMTS timing unavailable: ${probe.failure()}`);
        }
        const origin =
            (Number(clock.broadcastTimeValue) / clock.broadcastTimeTimescale -
                Number(clock.mediaTimeValue) / clock.mediaTimeTimescale) *
                1000 -
            NTP_UNIX_EPOCH_MS;
        const startAt = Math.round(origin + (Number(start.value) * 1000) / start.timescale);
        const durationMs = Math.round((Number(duration.value) * 1000) / duration.timescale);
        return { startAt, endAt: startAt + durationMs, duration: durationMs };
    } finally {
        head.delete();
        probe.delete();
        await file.close();
    }
}
