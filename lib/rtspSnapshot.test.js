'use strict';

const { expect } = require('chai');
const { createKeyedQueue, createRtspUrl, getCameraCodec, isH265, h265SnapshotArguments, rtspPreviewArguments } = require('../build/lib/rtspSnapshot.js');

describe('rtspSnapshot', () => {
    it('reads the codec reported by Surveillance Station', () => {
        expect(getCameraCodec({videoType: 'H.265'}, {})).to.equal('H.265');
        expect(getCameraCodec({detailInfo: {camVideoType: 'HEVC'}}, {})).to.equal('HEVC');
        expect(getCameraCodec({videoCodec: 6}, {6: 'H265'})).to.equal('H265');
    });

    it('only identifies H.265 and HEVC codecs', () => {
        expect(isH265('H.265')).to.equal(true);
        expect(isH265('H265')).to.equal(true);
        expect(isH265('HEVC')).to.equal(true);
        expect(isH265('H.264')).to.equal(false);
    });

    it('uses the streaming credentials from Synology\'s RTSP path', () => {
        const camera = {
            id: 16,
            linkRtspOverHttpPath: 'rtsp://nas/webman/rtsp.cgi?Sms=16.unicast&DsId=0&StmKey=stream-key',
            linkRtspPath: 'rtsp://syno:stream-key@nas:554/Sms=16.unicast'
        };
        expect(createRtspUrl(camera, 'nas'))
            .to.equal('rtsp://syno:stream-key@nas:554/Sms=16.unicast');
    });

    it('fails clearly when no RTSP stream path is available', () => {
        expect(() => createRtspUrl({id: 16}, 'nas'))
            .to.throw('RTSP-over-HTTP path is not available yet');
    });

    it('requires streaming credentials in the RTSP path', () => {
        const camera = {
            id: 16,
            linkRtspOverHttpPath: 'rtsp://nas/path?StmKey=stream-key',
            linkRtspPath: 'rtsp://nas:554/Sms=16.unicast'
        };
        expect(() => createRtspUrl(camera, 'nas'))
            .to.throw('Synology did not provide RTSP streaming credentials');
    });

    it('serializes queued tasks per camera while allowing different cameras independently', async () => {
        const enqueue = createKeyedQueue();
        const events = [];
        let releaseFirst;
        const first = enqueue(16, () => new Promise(resolve => {
            events.push('first-start');
            releaseFirst = () => {
                events.push('first-end');
                resolve();
            };
        }));
        const second = enqueue(16, async () => events.push('second'));
        const otherCamera = enqueue(17, async () => events.push('other-camera'));

        await otherCamera;
        expect(enqueue.isBusy(16)).to.equal(true);
        expect(enqueue.isBusy(17)).to.equal(false);
        expect(events).to.deep.equal(['first-start', 'other-camera']);
        releaseFirst();
        await Promise.all([first, second]);
        expect(enqueue.isBusy(16)).to.equal(false);
        expect(events).to.deep.equal(['first-start', 'other-camera', 'first-end', 'second']);
    });
    it('reuses the manual command but encodes a scaled in-memory JPEG for previews', () => {
        const rtsp = 'rtsp://user:token@nas:554/Sms=11.unicast';
        const common = ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', rtsp, '-frames:v', '1', '-q:v', '2'];
        expect(h265SnapshotArguments(rtsp, '/test/snapshotCam_11.jpg')).to.deep.equal([...common, '-y', '/test/snapshotCam_11.jpg']);
        expect(h265SnapshotArguments(rtsp)).to.deep.equal([...common, '-vf', "scale='min(1920,iw)':-2", '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1']);
    });

    it('applies strict HEVC decoding before input without changing H.264 or manual snapshots', () => {
        const url = 'rtsp://synthetic';
        const legacy = rtspPreviewArguments(url);
        expect(legacy).to.deep.equal(['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-threads', '2', '-i', url, '-an', '-sn', '-dn', '-vf', "fps=4,scale='min(1280,iw)':-2", '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1']);
        const hevc = rtspPreviewArguments(url, true);
        expect(hevc.slice(hevc.indexOf('-threads') + 2, hevc.indexOf('-i'))).to.deep.equal(['-fflags', '+discardcorrupt', '-err_detect', 'explode', '-flags:v', '-output_corrupt']);
        expect(hevc[hevc.indexOf('-vf') + 1]).to.include("select='isnan(prev_selected_t)").and.not.include("fps=4");
        expect(hevc[hevc.indexOf('-fps_mode') + 1]).to.equal('passthrough');
        expect(h265SnapshotArguments(url, '/test/snapshot.jpg')).not.to.include('-err_detect');
    });

});
