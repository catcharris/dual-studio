(() => {
  const els = {
    waitingScreen: document.getElementById('waitingScreen'),
    waitTitle: document.getElementById('waitTitle'),
    myMatchCode: document.getElementById('myMatchCode'),
    waitDesc: document.getElementById('waitDesc'),
    retryBtn: document.getElementById('retryBtn'),
    liveScreen: document.getElementById('liveScreen'),
    camPreview: document.getElementById('camPreview'),
    liveBadge: document.getElementById('liveBadge'),
    switchLensBtn: document.getElementById('switchLensBtn'),
    rotateBtn: document.getElementById('rotateBtn'),
    dimBtn: document.getElementById('dimBtn'),
    stopBtn: document.getElementById('stopBtn'),
    dimCurtain: document.getElementById('dimCurtain')
  };

  let socket = null;
  let iceServers = [];
  let camStream = null;
  let facingMode = 'environment';
  let rotated = false;
  let wakeLock = null;

  // Star topology: cam2 sends video-only to teacher (framing preview) and student (main hand/desk view)
  const peerConns = new Map(); // targetSocketId -> { pc, iceQueue, role }

  function detectDeviceLabel() {
    const ua = navigator.userAgent;
    if (/iPhone/i.test(ua)) return 'iPhone 카메라';
    if (/iPad/i.test(ua)) return 'iPad 카메라';
    if (/Android/i.test(ua)) return 'Android 카메라';
    return '모바일/보조 카메라';
  }

  async function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
    } catch {}
  }

  // Strictly VIDEO ONLY (audio: false) -> ZERO mic popup, ZERO howling, ZERO iOS audio session conflict
  async function startCamera(nextFacing = facingMode) {
    facingMode = nextFacing;
    const constraints = {
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 1280, max: 1280 },
        height: { ideal: 720, max: 720 },
        frameRate: { ideal: 30, max: 30 }
      },
      audio: false
    };

    const nextStream = await navigator.mediaDevices.getUserMedia(constraints);
    if (camStream) {
      camStream.getTracks().forEach((t) => t.stop());
    }
    camStream = nextStream;
    els.camPreview.srcObject = camStream;

    const vTrack = camStream.getVideoTracks()[0];
    if (vTrack) {
      vTrack.onended = () => {
        els.liveBadge.textContent = '⚠️ 카메라 중단됨 (탭해 복구)';
        els.liveBadge.className = 'badge warn';
      };
    }

    // Replace track on all active outbound peer connections
    for (const { pc } of peerConns.values()) {
      for (const sender of pc.getSenders()) {
        if (sender.track?.kind === 'video' && vTrack) {
          await sender.replaceTrack(vTrack).catch(() => {});
        }
      }
    }
  }

  function closePeer(targetId) {
    const entry = peerConns.get(targetId);
    if (entry) {
      try { entry.pc.close(); } catch {}
      peerConns.delete(targetId);
    }
  }

  async function connectToTarget(targetId, targetRole) {
    if (!targetId || !camStream) return;
    if (peerConns.has(targetId)) return;

    const pc = new RTCPeerConnection({ iceServers });
    const entry = { pc, iceQueue: [], role: targetRole };
    peerConns.set(targetId, entry);

    camStream.getVideoTracks().forEach((track) => {
      pc.addTrack(track, camStream);
    });

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        socket.emit('signal', { to: targetId, type: 'ice', data: e.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        // Student gets 1.8 Mbps sharp hand view; Teacher preview gets 1.0 Mbps (saves Wi-Fi & iPhone heat)
        const bps = targetRole === 'student' ? 1_800_000 : 1_000_000;
        LessonRTC.applyVideoBitrate(pc, bps, 'maintain-resolution');
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        closePeer(targetId);
      }
    };

    const offer = await pc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
    offer.sdp = LessonRTC.preferH264(offer.sdp);
    await pc.setLocalDescription(offer);
    socket.emit('signal', { to: targetId, type: 'offer', data: pc.localDescription });
  }

  async function syncRoster(roster) {
    const wanted = new Map();
    if (roster.teacher) wanted.set(roster.teacher, 'teacher');
    if (roster.student) wanted.set(roster.student, 'student');

    for (const existingId of Array.from(peerConns.keys())) {
      if (!wanted.has(existingId)) closePeer(existingId);
    }
    for (const [id, r] of wanted.entries()) {
      await connectToTarget(id, r);
    }

    const targets = [];
    if (roster.teacher) targets.push('강사');
    if (roster.student) targets.push('학생');
    els.liveBadge.textContent = `● LIVE → ${targets.join(' + ') || '대기'}`;
    els.liveBadge.className = 'badge live';
  }

  async function enterLiveMode() {
    const iceData = await LessonRTC.fetchIceServers('cam2');
    iceServers = iceData.iceServers;
    await startCamera('environment');
    await requestWakeLock();
    els.waitingScreen.classList.add('hidden');
    els.liveScreen.classList.remove('hidden');
  }

  // Re-acquire wake lock & camera when returning from background on iOS
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible' && !els.liveScreen.classList.contains('hidden')) {
      await requestWakeLock();
      const track = camStream?.getVideoTracks()[0];
      if (!track || track.readyState === 'ended') {
        await startCamera(facingMode).catch(() => {});
      }
    }
  });

  // UI controls
  els.switchLensBtn.addEventListener('click', async () => {
    const next = facingMode === 'environment' ? 'user' : 'environment';
    try {
      await startCamera(next);
    } catch (e) {
      alert('카메라 전환 실패: ' + e.message);
    }
  });

  els.rotateBtn.addEventListener('click', () => {
    rotated = !rotated;
    els.camPreview.classList.toggle('rotate-180', rotated);
    socket?.emit('cam2-orientation', { rotate180: rotated });
  });

  els.dimBtn.addEventListener('click', () => {
    els.dimCurtain.classList.remove('hidden');
  });

  const wakeDim = (e) => {
    e.preventDefault();
    els.dimCurtain.classList.add('hidden');
  };
  els.dimCurtain.addEventListener('click', wakeDim);
  els.dimCurtain.addEventListener('touchend', wakeDim);

  els.stopBtn.addEventListener('click', () => {
    for (const id of Array.from(peerConns.keys())) closePeer(id);
    camStream?.getTracks().forEach((t) => t.stop());
    socket?.disconnect();
    els.liveScreen.classList.add('hidden');
    els.waitingScreen.classList.remove('hidden');
    els.waitTitle.textContent = '2번 카메라 연결이 종료되었습니다';
    els.myMatchCode.textContent = '종료';
    els.waitDesc.textContent = '다시 연결하려면 강사 노트북의 새 QR을 스캔하세요.';
  });

  // Boot: read #t=<token> from URL fragment and strip immediately (ecc:security-reviewer)
  async function boot() {
    const hash = window.location.hash || '';
    const m = hash.match(/t=([^&]+)/);
    const token = m ? decodeURIComponent(m[1]) : '';
    if (window.location.hash) {
      history.replaceState(null, '', '/cam');
    }

    if (token) {
      try {
        const resp = await fetch('/api/pair/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, deviceLabel: detectDeviceLabel() }),
          credentials: 'same-origin'
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || 'QR 페어링 실패');
        els.myMatchCode.textContent = data.matchCode;
      } catch (e) {
        els.waitTitle.textContent = 'QR 연결 실패';
        els.myMatchCode.textContent = '만료';
        els.waitDesc.textContent = e.message;
        return;
      }
    } else {
      // Allow reload recovery if session cookie already exists
      els.myMatchCode.textContent = '재연결';
    }

    socket = io({ auth: { role: 'cam2' } });

    socket.on('connect_error', () => {
      els.waitTitle.textContent = '세션이 만료되었습니다';
      els.myMatchCode.textContent = '만료';
      els.waitDesc.textContent = '강사 노트북에서 새 QR을 발급해 다시 스캔해 주세요.';
    });

    let lastRoster = null;

    socket.on('cam2-approved', async () => {
      try {
        await enterLiveMode();
        if (lastRoster) await syncRoster(lastRoster);
      } catch (e) {
        els.waitTitle.textContent = '카메라 권한이 필요합니다';
        els.waitDesc.textContent = e.message;
      }
    });

    socket.on('cam2-rejected', () => {
      els.waitTitle.textContent = '강사가 연결을 거절했습니다';
      els.myMatchCode.textContent = '거절';
      els.waitDesc.textContent = '새 QR을 발급해 다시 시도해 주세요.';
    });

    socket.on('cam2-evicted', () => {
      els.stopBtn.click();
    });

    socket.on('studio-closed', () => {
      els.stopBtn.click();
    });

    socket.on('cam2-orientation', ({ rotate180 }) => {
      rotated = rotate180;
      els.camPreview.classList.toggle('rotate-180', rotated);
    });

    socket.on('roster', async (roster) => {
      lastRoster = roster;
      if (camStream) {
        await syncRoster(roster);
      }
    });

    socket.on('reconnect-cam2', async () => {
      for (const id of Array.from(peerConns.keys())) closePeer(id);
      if (lastRoster && camStream) {
        await syncRoster(lastRoster);
      }
    });

    socket.on('signal', async ({ from, type, data }) => {
      const entry = peerConns.get(from);
      if (!entry) return;
      if (type === 'answer') {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(data));
        while (entry.iceQueue.length) {
          await entry.pc.addIceCandidate(new RTCIceCandidate(entry.iceQueue.shift())).catch(() => {});
        }
      } else if (type === 'ice' && data) {
        if (entry.pc.remoteDescription) {
          await entry.pc.addIceCandidate(new RTCIceCandidate(data)).catch(() => {});
        } else {
          entry.iceQueue.push(data);
        }
      }
    });
  }

  boot();
})();
