// Shared WebRTC utilities incorporating ecc:architect & ecc:security-reviewer specs

window.LessonRTC = (() => {
  async function fetchIceServers(role) {
    const resp = await fetch('/api/ice-servers', {
      headers: { 'x-studio-role': role },
      credentials: 'same-origin'
    });
    if (!resp.ok) {
      throw new Error(`ICE 서버 조회 실패 (${resp.status})`);
    }
    return resp.json();
  }

  // Opus stereo / raw music audio SDP munging (both Offer & Answer per ecc:architect)
  function mungeOpusRawAudio(sdp, enableRaw) {
    if (!enableRaw || !sdp) return sdp;
    const lines = sdp.split('\r\n');
    let opusPayload = null;
    for (const line of lines) {
      const m = line.match(/^a=rtpmap:(\d+)\s+opus\/48000\/2/i);
      if (m) {
        opusPayload = m[1];
        break;
      }
    }
    if (!opusPayload) return sdp;

    const desired = {
      stereo: '1',
      'sprop-stereo': '1',
      maxaveragebitrate: '160000',
      useinbandfec: '1',
      usedtx: '0',
      minptime: '10'
    };

    let foundFmtp = false;
    const updated = lines.map((line) => {
      if (line.startsWith(`a=fmtp:${opusPayload} `)) {
        foundFmtp = true;
        const prefix = `a=fmtp:${opusPayload} `;
        const kv = {};
        for (const pair of line.slice(prefix.length).split(';')) {
          const [k, v] = pair.trim().split('=');
          if (k) kv[k] = v;
        }
        Object.assign(kv, desired);
        const joined = Object.entries(kv)
          .map(([k, v]) => (v !== undefined ? `${k}=${v}` : k))
          .join(';');
        return `${prefix}${joined}`;
      }
      return line;
    });

    if (!foundFmtp) {
      const idx = updated.findIndex((l) => l.startsWith(`a=rtpmap:${opusPayload} `));
      if (idx !== -1) {
        const joined = Object.entries(desired)
          .map(([k, v]) => `${k}=${v}`)
          .join(';');
        updated.splice(idx + 1, 0, `a=fmtp:${opusPayload} ${joined}`);
      }
    }
    return updated.join('\r\n');
  }

  // Prefer H.264 hardware encoding on iPhone to prevent VP8 software overheating
  function preferH264(sdp) {
    if (!sdp) return sdp;
    const lines = sdp.split('\r\n');
    const videoIndex = lines.findIndex((l) => l.startsWith('m=video '));
    if (videoIndex === -1) return sdp;

    const h264Payloads = [];
    for (let i = videoIndex + 1; i < lines.length; i++) {
      if (lines[i].startsWith('m=')) break;
      const m = lines[i].match(/^a=rtpmap:(\d+)\s+H264\/90000/i);
      if (m) h264Payloads.push(m[1]);
    }
    if (h264Payloads.length === 0) return sdp;

    const parts = lines[videoIndex].split(' ');
    const header = parts.slice(0, 3);
    const payloads = parts.slice(3);
    const reordered = [
      ...h264Payloads.filter((p) => payloads.includes(p)),
      ...payloads.filter((p) => !h264Payloads.includes(p))
    ];
    lines[videoIndex] = [...header, ...reordered].join(' ');
    return lines.join('\r\n');
  }

  async function applyVideoBitrate(pc, maxBitrateBps, degradationPreference = 'maintain-resolution') {
    for (const sender of pc.getSenders()) {
      if (!sender.track || sender.track.kind !== 'video') continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = maxBitrateBps;
        if (degradationPreference) {
          params.degradationPreference = degradationPreference;
        }
        await sender.setParameters(params);
      } catch (e) {
        console.warn('setParameters skipped:', e.message);
      }
    }
  }

  async function detectBluetoothMic() {
    if (!navigator.mediaDevices?.enumerateDevices) return null;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const bt = devices.find(
        (d) =>
          d.kind === 'audioinput' &&
          /airpods|bluetooth|hands-free|buds|wf-|wh-/i.test(d.label || '')
      );
      return bt ? bt.label : null;
    } catch {
      return null;
    }
  }

  async function extractStatsSummary(pc) {
    if (!pc) return null;
    try {
      const stats = await pc.getStats();
      let rttMs = null;
      let connectionType = '확인중';
      let fps = null;
      let width = null;
      let height = null;
      const candidates = new Map();
      let activePair = null;

      stats.forEach((report) => {
        if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
          candidates.set(report.id, report);
        }
        if (report.type === 'candidate-pair' && (report.nominated || report.state === 'succeeded')) {
          if (!activePair || report.currentRoundTripTime !== undefined) {
            activePair = report;
          }
        }
        if (
          (report.type === 'inbound-rtp' || report.type === 'outbound-rtp') &&
          report.kind === 'video'
        ) {
          if (report.framesPerSecond) fps = Math.round(report.framesPerSecond);
          if (report.frameWidth) width = report.frameWidth;
          if (report.frameHeight) height = report.frameHeight;
        }
      });

      if (activePair) {
        if (typeof activePair.currentRoundTripTime === 'number') {
          rttMs = Math.round(activePair.currentRoundTripTime * 1000);
        }
        const local = candidates.get(activePair.localCandidateId);
        const remote = candidates.get(activePair.remoteCandidateId);
        if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') {
          connectionType = 'TURN 릴레이';
        } else if (local?.candidateType) {
          connectionType = `직접 P2P (${local.candidateType})`;
        }
      }

      return { rttMs, connectionType, fps, width, height };
    } catch {
      return null;
    }
  }

  return {
    fetchIceServers,
    mungeOpusRawAudio,
    preferH264,
    applyVideoBitrate,
    detectBluetoothMic,
    extractStatsSummary
  };
})();
