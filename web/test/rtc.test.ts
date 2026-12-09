import { describe, expect, it } from 'vitest';
import { tuneOpus } from '../src/lib/rtc.ts';

const sdp = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111 63', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1', 'a=rtpmap:63 red/48000/2', 'a=fmtp:63 111/111', ''].join('\r\n');

describe('tuneOpus', () => {
  it('asks for in-band FEC and 40 kbit/s on the Opus line only, keeping the other parameters', () => {
    const out = tuneOpus(sdp).split('\r\n');
    expect(out).toContain('a=fmtp:111 minptime=10;useinbandfec=1;maxaveragebitrate=40000');
    expect(out).toContain('a=fmtp:63 111/111');
    expect(out.length).toBe(sdp.split('\r\n').length);
  });

  it('replaces values already there, and leaves an SDP without Opus alone', () => {
    expect(tuneOpus(sdp.replace('useinbandfec=1', 'useinbandfec=0;maxaveragebitrate=20000'))).toContain('a=fmtp:111 minptime=10;useinbandfec=1;maxaveragebitrate=40000');
    const video = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\n';
    expect(tuneOpus(video)).toBe(video);
  });
});
