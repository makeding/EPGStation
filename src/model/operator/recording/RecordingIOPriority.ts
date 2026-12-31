import type { WriteStream } from 'node:fs';
import { readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type ILogger from '../../ILogger.js';
import { parseLinuxMountInfo } from '../storage/StorageMountDiscovery.js';

// 開いたファイルのマウントを使う。録画中に設定やマウントが変わっても、
// 既存の録画は同じ書き込み先を保護し、新しい録画だけが新しい保存先を使う。
async function recordingDevice(fd: number): Promise<string | undefined> {
    const info = await readFile(`/proc/self/fdinfo/${fd}`, 'utf8');
    const mountId = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
    const mounts = await readFile('/proc/self/mountinfo', 'utf8');
    const line = mounts.split('\n').find(entry => entry.startsWith(`${mountId} `));
    if (!line) return;
    const [mount] = parseLinuxMountInfo(line);
    if (!mount.source.startsWith('/dev/')) return;

    // Btrfs の mountinfo の 0:N ではなく実デバイスを参照する。
    // io.latency はパーティションではなくディスク単位で設定する。
    const name = basename(await realpath(mount.source));
    const block = await realpath(join('/sys/class/block', name));
    const disk = (await readdir(block)).includes('partition') ? dirname(block) : block;
    return (await readFile(join(disk, 'dev'), 'utf8')).trim();
}

interface RecordingRate {
    bytesPerSecond: number;
}

const disks = new Map<string, RecordingDisk>();

class RecordingDisk {
    readonly rates = new Set<RecordingRate>();
    private pending = false;
    private dirty = false;
    private failed = false;
    private original?: string;
    private applied?: number;
    private previous?: { bytes: number; operations: number };
    private requestBytes?: number;

    constructor(
        private readonly device: string,
        private readonly cgroup: string,
        private readonly log: ILogger,
    ) {}

    // 同じディスクの更新を直列化し、処理中に届いた変更は最新の合計だけを反映する。
    public update(): void {
        if (this.failed && this.rates.size > 0) return;
        this.dirty = true;
        if (this.pending) return;
        this.pending = true;
        void this.apply()
            .catch(error => {
                this.failed = true;
                this.log.system.warn(`Recording I/O priority failed for ${this.device}: ${String(error)}`);
            })
            .finally(() => {
                this.pending = false;
                if (this.dirty) this.update();
                else if (this.rates.size === 0) disks.delete(this.device);
            });
    }

    private async apply(): Promise<void> {
        this.dirty = false;
        const latency = join(this.cgroup, 'io.latency');
        if (this.rates.size === 0) {
            if (this.applied !== undefined) await writeFile(latency, `${this.device} target=${this.original}`);
            this.applied = undefined;
            this.original = undefined;
            return;
        }

        // 同じディスクの最初の録画で元の設定を保存し、最後のファイルが閉じたときに戻す。
        if (this.original === undefined) {
            const settings = await readFile(latency, 'utf8');
            const entry = settings.split('\n').find(line => line.startsWith(this.device + ' '));
            this.original = entry?.split('target=')[1] ?? 'max';
        }

        // 入力ビットレートの合計に 20% の余裕を加え、実測のブロック I/O
        // 1 回分の時間に換算する。io.latency は同階層の競合を抑える目標で、
        // 最低帯域を保証するものではない。小さな I/O でも HDD のシーク時間を確保する。
        let bytesPerSecond = 0;
        for (const rate of this.rates) bytesPerSecond += rate.bytesPerSecond;
        const requested = Math.ceil(bytesPerSecond * 1.2);
        const stats = await readFile(join(this.cgroup, 'io.stat'), 'utf8');
        const line = stats.split('\n').find(entry => entry.startsWith(this.device + ' '));
        if (line) {
            const fields = Object.fromEntries(
                line
                    .split(' ')
                    .slice(1)
                    .map(field => field.split('=')),
            );
            const bytes = Number(fields.wbytes);
            const operations = Number(fields.wios);
            const written = bytes - (this.previous?.bytes ?? 0);
            const count = operations - (this.previous?.operations ?? 0);
            if (written > 0 && count > 0) this.requestBytes = written / count;
            this.previous = { bytes, operations };
        }
        if (this.dirty) return;
        const budget =
            this.requestBytes && requested ? Math.floor((this.requestBytes * 1_000_000) / requested) : 75_000;
        const previousTarget = this.original === 'max' ? Infinity : Number(this.original);
        const target = Math.min(previousTarget, Math.max(20_000, Math.min(100_000, budget)));
        if (this.applied === target) return;
        await writeFile(latency, `${this.device} target=${target}`);
        this.applied = target;
    }
}

/** 録画ファイル単位で入力を集計し、書き込み完了・キャンセル・失敗のいずれも close で解除する。 */
export function trackRecordingIO(
    writer: WriteStream,
    fd: number | undefined,
    log: ILogger,
): ((bytes: number) => void) | undefined {
    const cgroup = process.env.EPGSTATION_RECORDING_CGROUP;
    if (process.platform !== 'linux' || !cgroup) return;

    const rate: RecordingRate = { bytesPerSecond: 0 };
    let disk: RecordingDisk | undefined;
    const attach = async (descriptor: number): Promise<void> => {
        const device = await recordingDevice(descriptor);
        if (!device || writer.closed) return;
        const active = disks.get(device) ?? new RecordingDisk(device, cgroup, log);
        disk = active;
        disks.set(device, active);
        active.rates.add(rate);
        writer.once('close', () => {
            active.rates.delete(rate);
            active.update();
        });
        active.update();
    };
    const open = (descriptor: number): void => {
        void attach(descriptor).catch(error => log.system.warn(`Recording device discovery failed: ${String(error)}`));
    };
    if (fd !== undefined) open(fd);
    else writer.once('open', open);

    // タイマーや追加のストリームを使わず、フィルター適用後の入力を到着時に集計する。
    let start = performance.now();
    let bytes = 0;
    return size => {
        bytes += size;
        const now = performance.now();
        if (now - start < 1000) return;
        rate.bytesPerSecond = (bytes * 1000) / (now - start);
        bytes = 0;
        start = now;
        disk?.update();
    };
}
