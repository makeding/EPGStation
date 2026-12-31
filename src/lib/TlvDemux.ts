import type createTlvDemuxModule from 'tlvdemux';

let modulePromise: Promise<createTlvDemuxModule.TlvDemuxModule> | undefined;

export function getTlvDemux(): Promise<createTlvDemuxModule.TlvDemuxModule> {
    modulePromise ??= import('tlvdemux').then(module => module.default());
    return modulePromise;
}
