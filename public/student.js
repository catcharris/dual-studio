(() => {
  const els = {
    knockScreen: document.getElementById('knockScreen'),
    studentNameInput: document.getElementById('studentNameInput'),
    knockBtn: document.getElementById('knockBtn'),
    knockStatus: document.getElementById('knockStatus'),
    classScreen: document.getElementById('classScreen'),
    zoomBanner: document.getElementById('zoomBanner'),
    zoomBannerLink: document.getElementById('zoomBannerLink'),
    studentStage: document.getElementById('studentStage'),
    remoteCam2Video: document.getElementById('remoteCam2Video'),
    cam2WaitMsg: document.getElementById('cam2WaitMsg'),
    tileCam2Label: document.getElementById('tileCam2Label'),
    remoteTeacherVideo: document.getElementById('remoteTeacherVideo'),
    remoteTeacherAudioSink: document.getElementById('remoteTeacherAudioSink'),
    studentLocalVideo: document.getElementById('studentLocalVideo'),
    studentMicBtn: document.getElementById('studentMicBtn'),
    studentCamBtn: document.getElementById('studentCamBtn'),
    toggleChatBtn: document.getElementById('toggleChatBtn'),
    closeChatBtn: document.getElementById('closeChatBtn'),
    studentChatPanel: document.getElementById('studentChatPanel'),
    studentChatMessages: document.getElementById('studentChatMessages'),
    studentChatForm: document.getElementById('studentChatForm'),
    studentChatInput: document.getElementById('studentChatInput'),
    chatToast: document.getElementById('chatToast'),
    studentReconnectBtn: document.getElementById('studentReconnectBtn'),
    layoutToggleBtn: document.getElementById('layoutToggleBtn'),
    flipHandBtn: document.getElementById('flipHandBtn'),
    audioCheckBtn: document.getElementById('audioCheckBtn'),
    syncDelayRange: document.getElementById('syncDelayRange'),
    syncDelayVal: document.getElementById('syncDelayVal'),
    studentStatsBadge: document.getElementById('studentStatsBadge')
  };

  const inviteToken = window.location.pathname.split('/join/')[1]?.split('/')[0] || '';
  let socket = null;
  let iceServers = [];
  let localStream = null;
  let micEnabled = true;
  let camEnabled = true;
  let sideBySide = false;
  let handRotated = false;
  let studioMode = 'music';

  let teacherPc = null;
  let teacherIceQueue = [];
  let cam2Pc = null;
  let cam2IceQueue = [];
  let resolveClassroomReady = null;
  const classroomReadyPromise = new Promise((r) => {
    resolveClassroomReady = r;
  });

  // Web Audio DelayNode pipeline to align Teacher Laptop Audio with iPhone Video (ecc:architect)
  let audioCtx = null;
  let delayNode = null;
  let audioSourceNode = null;
  let currentDelayMs = Number(localStorage.getItem('ls_sync_delay_ms') || 120);
  els.syncDelayRange.value = String(currentDelayMs);
  els.syncDelayVal.textContent = `+${currentDelayMs}ms`;

  function setupDelayedAudio(stream) {
    // Always attach to muted <audio> sink to avoid Chrome remote-stream silent WebAudio bug
    els.remoteTeacherAudioSink.srcObject = stream;
    els.remoteTeacherAudioSink.muted = true;
    els.remoteTeacherAudioSink.play().catch(() => {});

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!audioCtx) {
        audioCtx = new AudioCtx();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      if (audioSourceNode) {
        try { audioSourceNode.disconnect(); } catch {}
      }
      audioSourceNode = audioCtx.createMediaStreamSource(stream);
      if (!delayNode) {
        delayNode = audioCtx.createDelay(1.0);
        delayNode.connect(audioCtx.destination);
      }
      delayNode.delayTime.setValueAtTime(currentDelayMs / 1000, audioCtx.currentTime);
      audioSourceNode.connect(delayNode);
    } catch (e) {
      // Fallback: unmute direct audio element if Web Audio fails
      console.warn('WebAudio delay fallback:', e.message);
      els.remoteTeacherAudioSink.muted = false;
    }
  }

  function renderMode(mode) {
    studioMode = mode;
    els.tileCam2Label.textContent =
      mode === 'art' ? '📱 선생님 작업면 (오버헤드)' : '📱 선생님 손 / 건반';
  }

  async function initStudentMedia() {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } },
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false
      }
    });
    els.studentLocalVideo.srcObject = localStream;
  }

  function closeTeacherPc() {
    if (teacherPc) {
      try { teacherPc.close(); } catch {}
      teacherPc = null;
    }
    teacherIceQueue = [];
  }

  function closeCam2Pc() {
    if (cam2Pc) {
      try { cam2Pc.close(); } catch {}
      cam2Pc = null;
    }
    cam2IceQueue = [];
    els.remoteCam2Video.srcObject = null;
    els.remoteCam2Video.classList.add('hidden');
    els.cam2WaitMsg.classList.remove('hidden');
  }

  async function handleSignal({ from, fromRole, type, data }) {
    await classroomReadyPromise;
    // 1) Signals from Teacher (Teacher is offerer)
    if (fromRole === 'teacher') {
      if (type === 'offer') {
        closeTeacherPc();
        const pc = new RTCPeerConnection({ iceServers });
        teacherPc = pc;

        if (localStream) {
          localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
        }

        pc.onicecandidate = (e) => {
          if (e.candidate) {
            socket.emit('signal', { to: from, type: 'ice', data: e.candidate });
          }
        };

        pc.ontrack = (e) => {
          const stream = e.streams[0] || new MediaStream([e.track]);
          if (e.track.kind === 'video') {
            els.remoteTeacherVideo.srcObject = stream;
          } else if (e.track.kind === 'audio') {
            setupDelayedAudio(stream);
          }
        };

        const rawOn = studioMode === 'music';
        const remoteDesc = { ...data, sdp: LessonRTC.mungeOpusRawAudio(data.sdp, rawOn) };
        await pc.setRemoteDescription(new RTCSessionDescription(remoteDesc));
        while (teacherIceQueue.length) {
          await pc.addIceCandidate(new RTCIceCandidate(teacherIceQueue.shift())).catch(() => {});
        }
        const answer = await pc.createAnswer();
        answer.sdp = LessonRTC.mungeOpusRawAudio(answer.sdp, rawOn);
        await pc.setLocalDescription(answer);
        socket.emit('signal', { to: from, type: 'answer', data: pc.localDescription });
      } else if (type === 'ice' && data) {
        if (teacherPc && teacherPc.remoteDescription) {
          await teacherPc.addIceCandidate(new RTCIceCandidate(data)).catch(() => {});
        } else {
          teacherIceQueue.push(data);
        }
      }
      return;
    }

    // 2) Signals from Cam 2 (Cam 2 is offerer, video-only)
    if (fromRole === 'cam2') {
      if (type === 'offer') {
        closeCam2Pc();
        const pc = new RTCPeerConnection({ iceServers });
        cam2Pc = pc;

        pc.onicecandidate = (e) => {
          if (e.candidate) {
            socket.emit('signal', { to: from, type: 'ice', data: e.candidate });
          }
        };

        pc.ontrack = (e) => {
          const stream = e.streams[0] || new MediaStream([e.track]);
          els.remoteCam2Video.srcObject = stream;
          els.remoteCam2Video.classList.remove('hidden');
          els.cam2WaitMsg.classList.add('hidden');
        };

        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
            closeCam2Pc();
          }
        };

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
    }
  }

  // Periodic connection stats badge
  setInterval(async () => {
    if (!teacherPc) return;
    const s = await LessonRTC.extractStatsSummary(teacherPc);
    if (s) {
      const rtt = s.rttMs !== null ? `${s.rttMs}ms` : '-';
      els.studentStatsBadge.textContent = `${s.connectionType} · ${rtt}`;
      els.studentStatsBadge.className = 'badge live';
    }
  }, 2500);

  // Sync Delay Slider
  els.syncDelayRange.addEventListener('input', (e) => {
    currentDelayMs = Number(e.target.value);
    els.syncDelayVal.textContent = `+${currentDelayMs}ms`;
    localStorage.setItem('ls_sync_delay_ms', String(currentDelayMs));
    if (delayNode && audioCtx) {
      delayNode.delayTime.setValueAtTime(currentDelayMs / 1000, audioCtx.currentTime);
    }
  });

  // 3-Second Chirp Loopback Check (ecc:architect speaker leakage awareness)
  els.audioCheckBtn.addEventListener('click', async () => {
    if (!localStream) return;
    els.audioCheckBtn.disabled = true;
    els.audioCheckBtn.textContent = '측정중...';
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = audioCtx || new AudioCtx();
      if (ctx.state === 'suspended') await ctx.resume();

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      const micSrc = ctx.createMediaStreamSource(localStream);
      micSrc.connect(analyser);

      // Play brief 880Hz chime
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.setValueAtTime(880, ctx.currentTime);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();

      let peak = 0;
      const buf = new Uint8Array(analyser.frequencyBinCount);
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 80));
        analyser.getByteFrequencyData(buf);
        const maxVal = Math.max(...buf);
        if (maxVal > peak) peak = maxVal;
      }
      osc.stop();
      micSrc.disconnect();

      if (peak > 135) {
        alert('스피커 소리가 마이크에 들어오고 있습니다. 음악 레슨 원음 품질을 위해 유선 이어폰 사용을 권장합니다.');
      } else {
        alert('오디오 상태 양호! 하울링 위험이 낮습니다.');
      }
    } catch (e) {
      alert('오디오 체크 실패: ' + e.message);
    } finally {
      els.audioCheckBtn.disabled = false;
      els.audioCheckBtn.textContent = '🔊 이어폰 체크';
    }
  });

  els.studentMicBtn.addEventListener('click', () => {
    micEnabled = !micEnabled;
    localStream?.getAudioTracks().forEach((t) => (t.enabled = micEnabled));
    els.studentMicBtn.textContent = micEnabled ? '🎙️ 마이크 ON' : '🔇 마이크 OFF';
    els.studentMicBtn.classList.toggle('btn-danger', !micEnabled);
  });

  els.studentCamBtn.addEventListener('click', () => {
    camEnabled = !camEnabled;
    localStream?.getVideoTracks().forEach((t) => (t.enabled = camEnabled));
    els.studentCamBtn.textContent = camEnabled ? '📷 카메라 ON' : '🚫 카메라 OFF';
    els.studentCamBtn.classList.toggle('btn-danger', !camEnabled);
  });

  els.layoutToggleBtn.addEventListener('click', () => {
    sideBySide = !sideBySide;
    els.studentStage.classList.toggle('side-by-side', sideBySide);
    els.layoutToggleBtn.textContent = sideBySide ? '▣ 손캠 크게' : '◫ 나란히 보기';
  });

  els.flipHandBtn.addEventListener('click', () => {
    handRotated = !handRotated;
    els.remoteCam2Video.classList.toggle('rotate-180', handRotated);
  });

  let unreadCount = 0;
  let toastTimer = null;

  function renderChatToggleLabel() {
    els.toggleChatBtn.textContent = unreadCount > 0 ? `💬 채팅 (${unreadCount})` : '💬 채팅';
  }

  function appendStudentChat({ fromRole, senderName, text, ts }) {
    const empty = els.studentChatMessages.querySelector('.chat-empty');
    if (empty) empty.remove();

    const bubble = document.createElement('div');
    bubble.className = `chat-bubble${fromRole === 'student' ? ' mine' : ''}`;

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
    els.studentChatMessages.appendChild(bubble);
    els.studentChatMessages.scrollTop = els.studentChatMessages.scrollHeight;

    // Show toast + increment badge if panel is closed and message is from teacher
    if (els.studentChatPanel.classList.contains('hidden') && fromRole === 'teacher') {
      unreadCount += 1;
      renderChatToggleLabel();
      els.chatToast.textContent = `💬 선생님: ${text}`;
      els.chatToast.classList.remove('hidden');
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => els.chatToast.classList.add('hidden'), 4500);
    }
  }

  els.toggleChatBtn.addEventListener('click', () => {
    const isHidden = els.studentChatPanel.classList.toggle('hidden');
    if (!isHidden) {
      unreadCount = 0;
      renderChatToggleLabel();
      els.chatToast.classList.add('hidden');
      els.studentChatInput.focus();
    }
  });

  els.closeChatBtn.addEventListener('click', () => {
    els.studentChatPanel.classList.add('hidden');
  });

  els.studentChatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = els.studentChatInput.value.trim();
    if (!text || !socket) return;
    socket.emit('lesson-chat', { text });
    els.studentChatInput.value = '';
  });

  els.studentReconnectBtn.addEventListener('click', () => {
    if (!socket) return;
    els.studentReconnectBtn.textContent = '재연결 중...';
    socket.emit('request-reconnect');
    setTimeout(() => (els.studentReconnectBtn.textContent = '🔄 재연결'), 1500);
  });

  async function enterClassroom(mode) {
    renderMode(mode);
    const iceData = await LessonRTC.fetchIceServers('student');
    iceServers = iceData.iceServers;
    try {
      await initStudentMedia();
    } catch (e) {
      alert('카메라/마이크 권한이 필요합니다: ' + e.message);
    }
    els.knockScreen.classList.add('hidden');
    els.classScreen.classList.remove('hidden');
    resolveClassroomReady();
  }

  function connectSocket() {
    socket = io({ auth: { role: 'student' } });

    socket.on('awaiting-admit', () => {
      els.knockStatus.textContent = '선생님 화면에 입장 요청을 보냈습니다. 승인 대기 중...';
    });

    socket.on('student-admitted', async ({ mode }) => {
      await enterClassroom(mode);
    });

    socket.on('student-rejected', () => {
      els.knockStatus.textContent = '선생님이 입장을 거절했습니다.';
      els.knockBtn.disabled = false;
    });

    socket.on('student-evicted', () => {
      alert('다른 기기에서 입장했거나 연결이 종료되었습니다.');
      window.location.reload();
    });

    socket.on('studio-closed', ({ reason }) => {
      alert(reason || '레슨이 종료되었습니다.');
      window.location.href = '/';
    });

    socket.on('studio-mode-updated', ({ mode }) => renderMode(mode));

    socket.on('cam2-orientation', ({ rotate180 }) => {
      handRotated = rotate180;
      els.remoteCam2Video.classList.toggle('rotate-180', handRotated);
    });

    socket.on('zoom-fallback', ({ url }) => {
      if (url && url.startsWith('https://')) {
        els.zoomBannerLink.href = url;
        els.zoomBanner.classList.remove('hidden');
      }
    });

    socket.on('lesson-chat', appendStudentChat);

    socket.on('roster', (roster) => {
      if (!roster.cam2 && cam2Pc) closeCam2Pc();
    });

    socket.on('signal', handleSignal);
  }

  els.knockBtn.addEventListener('click', async () => {
    // Unlock AudioContext on user gesture (critical for iOS Safari & Chrome autoplay)
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!audioCtx) audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') await audioCtx.resume();
    } catch {}

    els.knockBtn.disabled = true;
    els.knockStatus.textContent = '입장 요청 중...';
    try {
      const resp = await fetch('/api/invite/knock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          inviteToken,
          name: els.studentNameInput.value
        }),
        credentials: 'same-origin'
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || '입장 실패');
      renderMode(data.mode);
      connectSocket();
    } catch (e) {
      els.knockStatus.textContent = e.message;
      els.knockBtn.disabled = false;
    }
  });
})();
