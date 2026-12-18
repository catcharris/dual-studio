(() => {
  const els = {
    modeBadge: document.getElementById('modeBadge'),
    modeSwitchLink: document.getElementById('modeSwitchLink'),
    turnBadge: document.getElementById('turnBadge'),
    toggleMicBtn: document.getElementById('toggleMicBtn'),
    toggleCamBtn: document.getElementById('toggleCamBtn'),
    rawAudioBtn: document.getElementById('rawAudioBtn'),
    closeStudioBtn: document.getElementById('closeStudioBtn'),
    btWarning: document.getElementById('btWarning'),
    btName: document.getElementById('btName'),
    localVideo: document.getElementById('localVideo'),
    cam2Video: document.getElementById('cam2Video'),
    cam2Placeholder: document.getElementById('cam2Placeholder'),
    cam2Label: document.getElementById('cam2Label'),
    cam2StatusBadge: document.getElementById('cam2StatusBadge'),
    cam2ApprovalBox: document.getElementById('cam2ApprovalBox'),
    cam2ReqDevice: document.getElementById('cam2ReqDevice'),
    cam2MatchCode: document.getElementById('cam2MatchCode'),
    approveCam2Btn: document.getElementById('approveCam2Btn'),
    rejectCam2Btn: document.getElementById('rejectCam2Btn'),
    qrBox: document.getElementById('qrBox'),
    qrImg: document.getElementById('qrImg'),
    qrTimer: document.getElementById('qrTimer'),
    refreshQrBtn: document.getElementById('refreshQrBtn'),
    cam2ConnectedControls: document.getElementById('cam2ConnectedControls'),
    flipCam2Btn: document.getElementById('flipCam2Btn'),
    disconnectCam2Btn: document.getElementById('disconnectCam2Btn'),
    studentVideo: document.getElementById('studentVideo'),
    studentAudio: document.getElementById('studentAudio'),
    studentPlaceholder: document.getElementById('studentPlaceholder'),
    studentLabel: document.getElementById('studentLabel'),
    studentStatusBadge: document.getElementById('studentStatusBadge'),
    studentKnockBox: document.getElementById('studentKnockBox'),
    knockStudentName: document.getElementById('knockStudentName'),
    admitStudentBtn: document.getElementById('admitStudentBtn'),
    denyStudentBtn: document.getElementById('denyStudentBtn'),
    inviteUrlInput: document.getElementById('inviteUrlInput'),
    copyInviteBtn: document.getElementById('copyInviteBtn'),
    openStudentPreviewBtn: document.getElementById('openStudentPreviewBtn'),
    zoomUrlInput: document.getElementById('zoomUrlInput'),
    saveZoomBtn: document.getElementById('saveZoomBtn'),
    sendZoomFallbackBtn: document.getElementById('sendZoomFallbackBtn'),
    chatMessages: document.getElementById('chatMessages'),
    chatForm: document.getElementById('chatForm'),
    chatInput: document.getElementById('chatInput'),
    reconnectAllBtn: document.getElementById('reconnectAllBtn'),
    statQrTime: document.getElementById('statQrTime'),
    statCam2Res: document.getElementById('statCam2Res'),
    statStudentNet: document.getElementById('statStudentNet'),
    statAudioSettings: document.getElementById('statAudioSettings')
  };

  let studioState = null;
  let socket = null;
  let iceServers = [];
  let localStream = null;
  let rawAudioEnabled = true;
  let micEnabled = true;
  let camEnabled = true;
  let cam2Rotated = false;

  let cam2Pc = null;
  let cam2PeerId = null;
  let cam2IceQueue = [];

  let studentPc = null;
  let studentPeerId = null;
  let studentIceQueue = [];

  let pendingCam2Hash = null;
  let pendingStudentHash = null;
  let qrCountdownTimer = null;
  let qrExpiresAt = 0;
  let cam2ApprovedAt = 0;

  function renderMode(mode) {
    if (mode === 'art') {
      els.modeBadge.textContent = '🎨 드로잉 · 캘리';
      els.cam2Label.textContent = cam2PeerId
        ? '📱 2번 카메라 (작업면 오버헤드) · LIVE'
        : '📱 2번 카메라 (작업면 오버헤드) · 대기중';
    } else {
      els.modeBadge.textContent = '🎹 음악 레슨';
      els.cam2Label.textContent = cam2PeerId
        ? '📱 2번 카메라 (손/건반) · LIVE'
        : '📱 2번 카메라 (손/건반) · 대기중';
    }
  }

  async function initLocalMedia(useRaw) {
    const audioConstraints = useRaw
      ? {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: { ideal: 2 },
          sampleRate: { ideal: 48000 }
        }
      : {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        };

    const newStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: audioConstraints
    });

    if (localStream) {
      localStream.getTracks().forEach((t) => t.stop());
    }
    localStream = newStream;
    localStream.getAudioTracks().forEach((t) => (t.enabled = micEnabled));
    localStream.getVideoTracks().forEach((t) => (t.enabled = camEnabled));
    els.localVideo.srcObject = localStream;

    // Report actual applied audio settings (ecc:architect real verification)
    const aTrack = localStream.getAudioTracks()[0];
    if (aTrack && aTrack.getSettings) {
      const s = aTrack.getSettings();
      const ec = s.echoCancellation ? 'ON' : 'OFF';
      const ns = s.noiseSuppression ? 'ON' : 'OFF';
      const agc = s.autoGainControl ? 'ON' : 'OFF';
      els.statAudioSettings.textContent = `EC:${ec} NS:${ns} AGC:${agc}`;
    }

    const btLabel = await LessonRTC.detectBluetoothMic();
    if (btLabel) {
      els.btName.textContent = btLabel;
      els.btWarning.classList.remove('hidden');
    } else {
      els.btWarning.classList.add('hidden');
    }

    // Replace tracks on active student peer connection if connected
    if (studentPc) {
      const newVideo = localStream.getVideoTracks()[0];
      const newAudio = localStream.getAudioTracks()[0];
      for (const sender of studentPc.getSenders()) {
        if (sender.track?.kind === 'video' && newVideo) await sender.replaceTrack(newVideo);
        if (sender.track?.kind === 'audio' && newAudio) await sender.replaceTrack(newAudio);
      }
    }
  }

  async function refreshQr() {
    try {
      const resp = await fetch('/api/studios/pair-token', {
        method: 'POST',
        credentials: 'same-origin'
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'QR 발급 실패');
      els.qrImg.src = data.qrDataUrl;
      qrExpiresAt = data.expiresAt;
      if (qrCountdownTimer) clearInterval(qrCountdownTimer);
      qrCountdownTimer = setInterval(() => {
        const left = Math.max(0, Math.ceil((qrExpiresAt - Date.now()) / 1000));
        els.qrTimer.textContent = left > 0 ? `${left}초` : '만료됨';
        if (left === 0) {
          clearInterval(qrCountdownTimer);
        }
      }, 500);
    } catch (e) {
      els.qrTimer.textContent = e.message;
    }
  }

  function closeCam2Pc() {
    if (cam2Pc) {
      try { cam2Pc.close(); } catch {}
      cam2Pc = null;
    }
    cam2PeerId = null;
    cam2IceQueue = [];
    els.cam2Video.srcObject = null;
    els.cam2Video.classList.add('hidden');
    els.cam2Placeholder.classList.remove('hidden');
    els.cam2ConnectedControls.classList.add('hidden');
    els.qrBox.classList.remove('hidden');
    els.cam2StatusBadge.textContent = '미연결';
    els.cam2StatusBadge.className = 'badge';
    els.statCam2Res.textContent = '-';
    renderMode(studioState?.mode || 'music');
  }

  function closeStudentPc() {
    if (studentPc) {
      try { studentPc.close(); } catch {}
      studentPc = null;
    }
    studentPeerId = null;
    studentIceQueue = [];
    els.studentVideo.srcObject = null;
    els.studentAudio.srcObject = null;
    els.studentVideo.classList.add('hidden');
    els.studentPlaceholder.classList.remove('hidden');
    els.studentStatusBadge.textContent = '대기중';
    els.studentStatusBadge.className = 'badge';
    els.studentLabel.textContent = '🎓 학생 화면 · 대기중';
    els.statStudentNet.textContent = '-';
  }

  function createCam2ReceiverPc(fromId) {
    closeCam2Pc();
    cam2PeerId = fromId;
    const pc = new RTCPeerConnection({ iceServers });
    cam2Pc = pc;

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        socket.emit('signal', { to: fromId, type: 'ice', data: e.candidate });
      }
    };

    pc.ontrack = (e) => {
      const stream = e.streams[0] || new MediaStream([e.track]);
      els.cam2Video.srcObject = stream;
      els.cam2Video.classList.remove('hidden');
      els.cam2Placeholder.classList.add('hidden');
      els.qrBox.classList.add('hidden');
      els.cam2ConnectedControls.classList.remove('hidden');
      els.cam2StatusBadge.textContent = 'LIVE';
      els.cam2StatusBadge.className = 'badge live';
      renderMode(studioState?.mode || 'music');

      if (cam2ApprovedAt > 0) {
        const elapsedSec = ((Date.now() - cam2ApprovedAt) / 1000).toFixed(1);
        els.statQrTime.textContent = `${elapsedSec}초`;
        cam2ApprovedAt = 0;
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        closeCam2Pc();
      }
    };

    return pc;
  }

  async function startOfferToStudent(targetStudentId) {
    closeStudentPc();
    studentPeerId = targetStudentId;
    const pc = new RTCPeerConnection({ iceServers });
    studentPc = pc;

    if (localStream) {
      localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        socket.emit('signal', { to: targetStudentId, type: 'ice', data: e.candidate });
      }
    };

    pc.ontrack = (e) => {
      const stream = e.streams[0] || new MediaStream([e.track]);
      if (e.track.kind === 'video') {
        els.studentVideo.srcObject = stream;
        els.studentVideo.classList.remove('hidden');
        els.studentPlaceholder.classList.add('hidden');
      } else if (e.track.kind === 'audio') {
        els.studentAudio.srcObject = stream;
        els.studentAudio.play().catch(() => {});
      }
      els.studentStatusBadge.textContent = '수업중';
      els.studentStatusBadge.className = 'badge live';
      els.studentLabel.textContent = '🎓 학생 화면 · LIVE';
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        LessonRTC.applyVideoBitrate(pc, 1_000_000, 'maintain-framerate');
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        closeStudentPc();
      }
    };

    const offer = await pc.createOffer();
    offer.sdp = LessonRTC.mungeOpusRawAudio(offer.sdp, rawAudioEnabled);
    await pc.setLocalDescription(offer);
    socket.emit('signal', { to: targetStudentId, type: 'offer', data: pc.localDescription });
  }

  async function handleSignal({ from, fromRole, type, data }) {
    // 1) Signals from Cam 2 (cam2 is offerer)
    if (fromRole === 'cam2') {
      if (type === 'offer') {
        const pc = createCam2ReceiverPc(from);
        await pc.setRemoteDescription(new RTCSessionDescription(data));
        while (cam2IceQueue.length) {
          await pc.addIceCandidate(new RTCIceCandidate(cam2IceQueue.shift())).catch(() => {});
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('signal', { to: from, type: 'answer', data: pc.localDescription });
      } else if (type === 'ice' && data) {
        if (cam2Pc && cam2Pc.remoteDescription) {
          await cam2Pc.addIceCandidate(new RTCIceCandidate(data)).catch(() => {});
        } else {
          cam2IceQueue.push(data);
        }
      }
      return;
    }

    // 2) Signals from Student (teacher is offerer)
    if (fromRole === 'student') {
      if (type === 'answer' && studentPc) {
        const patched = { ...data, sdp: LessonRTC.mungeOpusRawAudio(data.sdp, rawAudioEnabled) };
        await studentPc.setRemoteDescription(new RTCSessionDescription(patched));
        while (studentIceQueue.length) {
          await studentPc.addIceCandidate(new RTCIceCandidate(studentIceQueue.shift())).catch(() => {});
        }
      } else if (type === 'ice' && data) {
        if (studentPc && studentPc.remoteDescription) {
          await studentPc.addIceCandidate(new RTCIceCandidate(data)).catch(() => {});
        } else {
          studentIceQueue.push(data);
        }
      }
    }
  }

  // Periodic live telemetry HUD update (every 2s)
  setInterval(async () => {
    if (cam2Pc) {
      const s = await LessonRTC.extractStatsSummary(cam2Pc);
      if (s && s.width) {
        els.statCam2Res.textContent = `${s.width}x${s.height} · ${s.fps ?? '-'}fps`;
      }
    }
    if (studentPc) {
      const s = await LessonRTC.extractStatsSummary(studentPc);
      if (s) {
        const rtt = s.rttMs !== null ? `${s.rttMs}ms` : '-';
        els.statStudentNet.textContent = `${s.connectionType} / ${rtt}`;
      }
    }
  }, 2000);

  // UI Event Bindings
  els.toggleMicBtn.addEventListener('click', () => {
    micEnabled = !micEnabled;
    localStream?.getAudioTracks().forEach((t) => (t.enabled = micEnabled));
    els.toggleMicBtn.textContent = micEnabled ? '🎙️ 마이크 ON' : '🔇 마이크 OFF';
    els.toggleMicBtn.classList.toggle('btn-danger', !micEnabled);
  });

  els.toggleCamBtn.addEventListener('click', () => {
    camEnabled = !camEnabled;
    localStream?.getVideoTracks().forEach((t) => (t.enabled = camEnabled));
    els.toggleCamBtn.textContent = camEnabled ? '📷 카메라 ON' : '🚫 카메라 OFF';
    els.toggleCamBtn.classList.toggle('btn-danger', !camEnabled);
  });

  els.rawAudioBtn.addEventListener('click', async () => {
    rawAudioEnabled = !rawAudioEnabled;
    els.rawAudioBtn.textContent = rawAudioEnabled ? '🎵 원음 ON' : '🗣️ 일반 음성';
    els.rawAudioBtn.classList.toggle('btn-green', rawAudioEnabled);
    try {
      await initLocalMedia(rawAudioEnabled);
      if (studentPeerId) {
        await startOfferToStudent(studentPeerId);
      }
    } catch (e) {
      alert('오디오 모드 전환 실패: ' + e.message);
    }
  });

  els.modeSwitchLink.addEventListener('click', async () => {
    const nextMode = studioState.mode === 'music' ? 'art' : 'music';
    const resp = await fetch('/api/studios/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: nextMode }),
      credentials: 'same-origin'
    });
    if (resp.ok) {
      studioState.mode = nextMode;
      renderMode(nextMode);
    }
  });

  els.refreshQrBtn.addEventListener('click', refreshQr);

  els.approveCam2Btn.addEventListener('click', () => {
    if (!pendingCam2Hash) return;
    cam2ApprovedAt = Date.now();
    socket.emit('approve-cam2', { sessionHash: pendingCam2Hash, approve: true });
    pendingCam2Hash = null;
    els.cam2ApprovalBox.classList.add('hidden');
  });

  els.rejectCam2Btn.addEventListener('click', () => {
    if (!pendingCam2Hash) return;
    socket.emit('approve-cam2', { sessionHash: pendingCam2Hash, approve: false });
    pendingCam2Hash = null;
    els.cam2ApprovalBox.classList.add('hidden');
  });

  els.flipCam2Btn.addEventListener('click', () => {
    cam2Rotated = !cam2Rotated;
    els.cam2Video.classList.toggle('rotate-180', cam2Rotated);
    socket.emit('cam2-orientation', { rotate180: cam2Rotated });
  });

  els.disconnectCam2Btn.addEventListener('click', () => {
    socket.emit('disconnect-cam2');
    closeCam2Pc();
    refreshQr();
  });

  els.admitStudentBtn.addEventListener('click', () => {
    if (!pendingStudentHash) return;
    socket.emit('admit-student', { sessionHash: pendingStudentHash, admit: true });
    pendingStudentHash = null;
    els.studentKnockBox.classList.add('hidden');
  });

  els.denyStudentBtn.addEventListener('click', () => {
    if (!pendingStudentHash) return;
    socket.emit('admit-student', { sessionHash: pendingStudentHash, admit: false });
    pendingStudentHash = null;
    els.studentKnockBox.classList.add('hidden');
  });

  els.copyInviteBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.inviteUrlInput.value);
      els.copyInviteBtn.textContent = '✓ 복사됨';
      setTimeout(() => (els.copyInviteBtn.textContent = '링크 복사'), 1800);
    } catch {
      els.inviteUrlInput.select();
      document.execCommand('copy');
    }
  });

  els.openStudentPreviewBtn.addEventListener('click', () => {
    if (els.inviteUrlInput.value) {
      window.open(els.inviteUrlInput.value, '_blank', 'noopener,noreferrer');
    }
  });

  els.saveZoomBtn.addEventListener('click', async () => {
    const resp = await fetch('/api/studios/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zoomFallbackUrl: els.zoomUrlInput.value }),
      credentials: 'same-origin'
    });
    const data = await resp.json();
    if (!resp.ok) {
      alert(data.error || '저장 실패');
      return;
    }
    els.saveZoomBtn.textContent = '✓ 저장됨';
    setTimeout(() => (els.saveZoomBtn.textContent = '저장'), 1500);
  });

  els.sendZoomFallbackBtn.addEventListener('click', async () => {
    if (!els.zoomUrlInput.value.trim()) {
      alert('먼저 Zoom 링크를 입력하고 저장해 주세요.');
      return;
    }
    await fetch('/api/studios/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ zoomFallbackUrl: els.zoomUrlInput.value }),
      credentials: 'same-origin'
    });
    socket.emit('trigger-zoom-fallback');
    els.sendZoomFallbackBtn.textContent = '✓ 전송됨';
    setTimeout(() => (els.sendZoomFallbackBtn.textContent = '학생에게 보내기'), 2000);
  });

  function appendChatMessage({ fromRole, senderName, text, ts }) {
    const empty = els.chatMessages.querySelector('.chat-empty');
    if (empty) empty.remove();

    const bubble = document.createElement('div');
    bubble.className = `chat-bubble${fromRole === 'teacher' ? ' mine' : ''}`;

    const meta = document.createElement('div');
    meta.className = 'chat-meta';
    const timeStr = new Date(ts || Date.now()).toLocaleTimeString('ko-KR', {
      hour: '2-digit',
      minute: '2-digit'
    });
    meta.textContent = `${senderName} · ${timeStr}`;

    const body = document.createElement('div');
    body.textContent = text;

    bubble.append(meta, body);
    els.chatMessages.appendChild(bubble);
    els.chatMessages.scrollTop = els.chatMessages.scrollHeight;
  }

  els.chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.chatInput.value.trim();
    if (!text || !socket) return;
    socket.emit('lesson-chat', { text });
    els.chatInput.value = '';
  });

  document.querySelectorAll('.quick-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const text = btn.dataset.quick;
      if (text && socket) socket.emit('lesson-chat', { text });
    });
  });

  els.reconnectAllBtn.addEventListener('click', () => {
    if (!socket) return;
    els.reconnectAllBtn.textContent = '재연결 중...';
    socket.emit('request-reconnect');
    setTimeout(() => (els.reconnectAllBtn.textContent = '🔄 빠른 재연결'), 1500);
  });

  els.closeStudioBtn.addEventListener('click', async () => {
    if (!confirm('스튜디오를 종료하고 모든 연결과 초대 링크를 무효화할까요?')) return;
    await fetch('/api/studios/close', { method: 'POST', credentials: 'same-origin' });
    window.location.href = '/';
  });

  // Bootstrap Studio
  async function boot() {
    const resp = await fetch('/api/studios/current', { credentials: 'same-origin' });
    if (!resp.ok) {
      window.location.href = '/';
      return;
    }
    studioState = await resp.json();
    rawAudioEnabled = studioState.mode === 'music';
    els.rawAudioBtn.textContent = rawAudioEnabled ? '🎵 원음 ON' : '🗣️ 일반 음성';
    els.rawAudioBtn.classList.toggle('btn-green', rawAudioEnabled);
    els.inviteUrlInput.value = studioState.studentInviteUrl;
    els.zoomUrlInput.value = studioState.zoomFallbackUrl || '';
    renderMode(studioState.mode);

    const iceData = await LessonRTC.fetchIceServers('teacher');
    iceServers = iceData.iceServers;
    els.turnBadge.textContent = iceData.hasTurn ? 'Cloudflare TURN 활성' : 'STUN (로컬/Wi-Fi)';
    els.turnBadge.className = iceData.hasTurn ? 'badge live' : 'badge info';

    try {
      await initLocalMedia(rawAudioEnabled);
    } catch (e) {
      alert('카메라/마이크 권한이 필요합니다: ' + e.message);
    }

    await refreshQr();

    socket = io({ auth: { role: 'teacher' } });

    socket.on('cam2-approval-request', ({ sessionHash, matchCode, deviceLabel }) => {
      pendingCam2Hash = sessionHash;
      els.cam2ReqDevice.textContent = `${deviceLabel} 연결 요청`;
      els.cam2MatchCode.textContent = matchCode;
      els.cam2ApprovalBox.classList.remove('hidden');
    });

    socket.on('student-knock', ({ sessionHash, name }) => {
      pendingStudentHash = sessionHash;
      els.knockStudentName.textContent = name;
      els.studentKnockBox.classList.remove('hidden');
    });

    socket.on('roster', async (roster) => {
      if (!roster.cam2 && cam2Pc) {
        closeCam2Pc();
        refreshQr();
      }
      if (roster.student && roster.student !== studentPeerId) {
        await startOfferToStudent(roster.student);
      } else if (!roster.student && studentPc) {
        closeStudentPc();
      }
    });

    socket.on('cam2-orientation', ({ rotate180 }) => {
      cam2Rotated = rotate180;
      els.cam2Video.classList.toggle('rotate-180', cam2Rotated);
    });

    socket.on('lesson-chat', appendChatMessage);

    socket.on('reconnect-student', async ({ studentSocketId }) => {
      if (studentSocketId) {
        await startOfferToStudent(studentSocketId);
      }
    });

    socket.on('signal', handleSignal);
  }

  boot();
})();
