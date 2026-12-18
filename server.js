const crypto = require('crypto');
const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  pingTimeout: 20000,
  pingInterval: 10000,
  transports: ['websocket', 'polling']
});

app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));

// =====================================================
// Security Headers (ecc:security-reviewer Must-Have #8)
// =====================================================
app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Permissions-Policy',
    'camera=(self), microphone=(self), display-capture=(), geolocation=()'
  );
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// =====================================================
// Helpers: CSPRNG, Hashing, Cookies, Rate Limiting
// =====================================================
function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function randomMatchCode() {
  return String(crypto.randomInt(100, 1000));
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function setSessionCookie(res, name, value, maxAgeSec, req) {
  const isSecure =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    process.env.NODE_ENV === 'production';
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isSecure) parts.push('Secure');
  const prev = res.getHeader('Set-Cookie');
  if (!prev) {
    res.setHeader('Set-Cookie', parts.join('; '));
  } else if (Array.isArray(prev)) {
    res.setHeader('Set-Cookie', [...prev, parts.join('; ')]);
  } else {
    res.setHeader('Set-Cookie', [prev, parts.join('; ')]);
  }
}

function sanitizeDisplayName(raw) {
  const cleaned = String(raw || '')
    .replace(/[<>&"'`]/g, '')
    .trim()
    .slice(0, 20);
  return cleaned || '학생';
}

function sanitizeHttpsUrl(raw) {
  if (!raw) return '';
  try {
    const parsed = new URL(String(raw).trim());
    if (parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

// Simple sliding-window in-memory rate limiter
const rateBuckets = new Map();
function checkRateLimit(key, maxCount, windowMs) {
  const now = Date.now();
  const list = rateBuckets.get(key) || [];
  const fresh = list.filter((ts) => now - ts < windowMs);
  if (fresh.length >= maxCount) {
    rateBuckets.set(key, fresh);
    return false;
  }
  fresh.push(now);
  rateBuckets.set(key, fresh);
  return true;
}

// =====================================================
// In-Memory State (Prototype — DB-ready structure)
// =====================================================
// studioId -> {
//   id, mode ('music'|'art'), createdAt, closedAt,
//   inviteHash, inviteTokenPlain (only for teacher UI),
//   zoomFallbackUrl,
//   slots: { teacher: socketId|null, cam2: socketId|null, student: socketId|null },
//   approvedStudentSessionHash: string|null,
//   pendingCam2: Map<sessionHash, { sessionId, matchCode, deviceLabel, createdAt, socketId }>,
//   pendingStudents: Map<sessionHash, { sessionId, name, createdAt, socketId }>,
//   iceIssueCount: number
// }
const studios = new Map();

// inviteHash -> studioId
const inviteIndex = new Map();

// pairTokenHash -> { studioId, matchCode, expiresAt, usedAt }
const pairTokens = new Map();

// sessionHash -> { role: 'teacher'|'cam2'|'student', studioId, approved, name, createdAt, expiresAt }
const sessions = new Map();

function createSession({ role, studioId, approved, name = '', ttlSec = 14400 }) {
  const token = randomToken(32);
  const hash = sha256(token);
  sessions.set(hash, {
    hash,
    role,
    studioId,
    approved: Boolean(approved),
    name,
    createdAt: Date.now(),
    expiresAt: Date.now() + ttlSec * 1000
  });
  return { token, hash };
}

function getSessionFromCookie(req, cookieName) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[cookieName];
  if (!token) return null;
  const hash = sha256(token);
  const sess = sessions.get(hash);
  if (!sess) return null;
  if (Date.now() > sess.expiresAt) {
    sessions.delete(hash);
    return null;
  }
  return sess;
}

function getAnyActiveSession(req) {
  // Check explicit role hint header or cookie priority
  const roleHint = req.headers['x-studio-role'];
  if (roleHint === 'teacher') return getSessionFromCookie(req, 'ls_teacher');
  if (roleHint === 'cam2') return getSessionFromCookie(req, 'ls_cam2');
  if (roleHint === 'student') return getSessionFromCookie(req, 'ls_student');
  return (
    getSessionFromCookie(req, 'ls_teacher') ||
    getSessionFromCookie(req, 'ls_cam2') ||
    getSessionFromCookie(req, 'ls_student')
  );
}

// Periodic garbage collection for expired tokens/sessions (every 5 min)
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pairTokens.entries()) {
    if (now > v.expiresAt + 60000) pairTokens.delete(k);
  }
  for (const [k, v] of sessions.entries()) {
    if (now > v.expiresAt) sessions.delete(k);
  }
  for (const [k, v] of rateBuckets.entries()) {
    if (v.length === 0 || now - v[v.length - 1] > 120000) rateBuckets.delete(k);
  }
}, 5 * 60 * 1000);

// =====================================================
// ICE / TURN Provisioning (Protected by Approved Session)
// =====================================================
const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

async function fetchShortLivedIceServers() {
  const cfKeyId = process.env.CF_TURN_KEY_ID;
  const cfApiToken = process.env.CF_TURN_API_TOKEN;
  if (cfKeyId && cfApiToken) {
    try {
      const resp = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${cfKeyId}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfApiToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ ttl: 3600 }) // 1 hour short TTL per ecc:security-reviewer
        }
      );
      if (resp.ok) {
        const data = await resp.json();
        const cfServers = Array.isArray(data.iceServers)
          ? data.iceServers
          : data.iceServers
          ? [data.iceServers]
          : [];
        if (cfServers.length > 0) {
          return [...cfServers, ...DEFAULT_STUN_SERVERS];
        }
      }
    } catch (e) {
      console.warn('Cloudflare TURN fetch error:', e.message);
    }
  }
  return DEFAULT_STUN_SERVERS;
}

function getBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http');
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

// =====================================================
// HTTP Routes
// =====================================================
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, studios: studios.size });
});

// Clean page routes
app.get('/studio', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'studio.html'));
});

app.get('/cam', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'cam.html'));
});

app.get('/join/:inviteToken', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'student.html'));
});

// 1) Create Studio (Teacher)
app.post('/api/studios', (req, res) => {
  const ip = req.ip || 'unknown';
  if (!checkRateLimit(`create:${ip}`, 15, 60000)) {
    return res.status(429).json({ error: '요청이 너무 많습니다. 잠시 후 다시 시도하세요.' });
  }
  const mode = req.body?.mode === 'art' ? 'art' : 'music';
  const studioId = randomToken(16);
  const inviteToken = randomToken(18); // 144-bit CSPRNG
  const inviteHash = sha256(inviteToken);

  const studio = {
    id: studioId,
    mode,
    createdAt: Date.now(),
    closedAt: null,
    inviteHash,
    inviteTokenPlain: inviteToken,
    zoomFallbackUrl: '',
    slots: { teacher: null, cam2: null, student: null },
    approvedStudentSessionHash: null,
    pendingCam2: new Map(),
    pendingStudents: new Map(),
    iceIssueCount: 0
  };
  studios.set(studioId, studio);
  inviteIndex.set(inviteHash, studioId);

  const teacherSess = createSession({
    role: 'teacher',
    studioId,
    approved: true,
    name: '강사',
    ttlSec: 14400
  });
  setSessionCookie(res, 'ls_teacher', teacherSess.token, 14400, req);

  const baseUrl = getBaseUrl(req);
  res.status(201).json({
    studioId,
    mode,
    studentInviteUrl: `${baseUrl}/join/${inviteToken}`
  });
});

// 2) Get current Teacher Studio state (reload safe)
app.get('/api/studios/current', (req, res) => {
  const sess = getSessionFromCookie(req, 'ls_teacher');
  if (!sess) return res.status(401).json({ error: '활성 스튜디오 세션이 없습니다.' });
  const studio = studios.get(sess.studioId);
  if (!studio || studio.closedAt) {
    return res.status(404).json({ error: '종료되었거나 없는 스튜디오입니다.' });
  }
  const baseUrl = getBaseUrl(req);
  res.json({
    studioId: studio.id,
    mode: studio.mode,
    studentInviteUrl: `${baseUrl}/join/${studio.inviteTokenPlain}`,
    zoomFallbackUrl: studio.zoomFallbackUrl,
    slots: {
      cam2: Boolean(studio.slots.cam2),
      student: Boolean(studio.slots.student)
    }
  });
});

// 3) Update Studio settings (mode, zoom fallback link)
app.post('/api/studios/settings', (req, res) => {
  const sess = getSessionFromCookie(req, 'ls_teacher');
  if (!sess) return res.status(401).json({ error: '권한이 없습니다.' });
  const studio = studios.get(sess.studioId);
  if (!studio || studio.closedAt) return res.status(404).json({ error: '스튜디오 없음' });

  if (req.body?.mode === 'music' || req.body?.mode === 'art') {
    studio.mode = req.body.mode;
    io.to(studio.id).emit('studio-mode-updated', { mode: studio.mode });
  }
  if (typeof req.body?.zoomFallbackUrl === 'string') {
    const clean = sanitizeHttpsUrl(req.body.zoomFallbackUrl);
    if (req.body.zoomFallbackUrl.trim() && !clean) {
      return res.status(400).json({ error: 'Zoom 링크는 https:// 로 시작해야 합니다.' });
    }
    studio.zoomFallbackUrl = clean;
  }
  res.json({ ok: true, mode: studio.mode, zoomFallbackUrl: studio.zoomFallbackUrl });
});

// 4) Generate 60s One-Time QR Pair Token (Teacher only)
app.post('/api/studios/pair-token', async (req, res) => {
  const sess = getSessionFromCookie(req, 'ls_teacher');
  if (!sess) return res.status(401).json({ error: '강사 인증이 필요합니다.' });
  const studio = studios.get(sess.studioId);
  if (!studio || studio.closedAt) return res.status(404).json({ error: '스튜디오 없음' });

  const ip = req.ip || 'unknown';
  if (!checkRateLimit(`pairgen:${ip}`, 20, 60000)) {
    return res.status(429).json({ error: 'QR 발급 요청이 너무 많습니다.' });
  }

  const rawToken = randomToken(32); // 256-bit CSPRNG
  const tokenHash = sha256(rawToken);
  const matchCode = randomMatchCode();
  const expiresAt = Date.now() + 60 * 1000; // 60s TTL

  pairTokens.set(tokenHash, {
    studioId: studio.id,
    matchCode,
    expiresAt,
    usedAt: null
  });

  // Fragment (#t=...) keeps token out of HTTP logs & Referer (ecc:security-reviewer)
  const baseUrl = getBaseUrl(req);
  const pairUrl = `${baseUrl}/cam#t=${rawToken}`;
  const qrDataUrl = await QRCode.toDataURL(pairUrl, {
    width: 240,
    margin: 2,
    color: { dark: '#0f172a', light: '#ffffff' }
  });

  res.json({
    qrDataUrl,
    expiresInSec: 60,
    expiresAt
  });
});

// 5) Atomic Claim of One-Time QR Pair Token (iPhone Cam 2)
app.post('/api/pair/claim', (req, res) => {
  const ip = req.ip || 'unknown';
  if (!checkRateLimit(`pairclaim:${ip}`, 10, 60000)) {
    return res.status(429).json({ error: '시도 횟수를 초과했습니다. 새 QR을 발급하세요.' });
  }

  const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!rawToken || rawToken.length < 20) {
    return res.status(400).json({ error: '유효하지 않은 페어링 토큰입니다.' });
  }

  const tokenHash = sha256(rawToken);
  const record = pairTokens.get(tokenHash);
  const now = Date.now();
  if (!record || record.usedAt !== null || now > record.expiresAt) {
    return res.status(410).json({ error: '만료되었거나 이미 사용된 QR입니다. 새 QR을 스캔하세요.' });
  }

  // Atomic consumption (single-threaded Node event loop)
  record.usedAt = now;

  const studio = studios.get(record.studioId);
  if (!studio || studio.closedAt) {
    return res.status(404).json({ error: '종료된 스튜디오입니다.' });
  }

  const deviceLabel = String(req.body?.deviceLabel || '모바일 카메라')
    .replace(/[<>&"'`]/g, '')
    .slice(0, 40);

  // Scoped cam2 cookie — NOT approved until Teacher verifies 3-digit matchCode!
  const camSess = createSession({
    role: 'cam2',
    studioId: studio.id,
    approved: false,
    name: deviceLabel,
    ttlSec: 14400
  });
  setSessionCookie(res, 'ls_cam2', camSess.token, 14400, req);

  studio.pendingCam2.set(camSess.hash, {
    sessionHash: camSess.hash,
    matchCode: record.matchCode,
    deviceLabel,
    createdAt: now,
    socketId: null
  });

  res.json({
    ok: true,
    studioId: studio.id,
    matchCode: record.matchCode,
    mode: studio.mode
  });
});

// 6) Student Invite Verification + Device Binding (Zero-Install Link)
app.post('/api/invite/knock', (req, res) => {
  const ip = req.ip || 'unknown';
  if (!checkRateLimit(`knock:${ip}`, 15, 60000)) {
    return res.status(429).json({ error: '입장 요청이 너무 많습니다.' });
  }

  const inviteToken = typeof req.body?.inviteToken === 'string' ? req.body.inviteToken.trim() : '';
  const name = sanitizeDisplayName(req.body?.name);
  const inviteHash = sha256(inviteToken);
  const studioId = inviteIndex.get(inviteHash);
  if (!studioId) {
    return res.status(404).json({ error: '유효하지 않거나 만료된 레슨 링크입니다.' });
  }
  const studio = studios.get(studioId);
  if (!studio || studio.closedAt) {
    return res.status(410).json({ error: '이미 종료된 레슨입니다.' });
  }

  // Check if same bound student browser is reloading/rejoining
  const existingSess = getSessionFromCookie(req, 'ls_student');
  if (
    existingSess &&
    existingSess.studioId === studio.id &&
    existingSess.approved &&
    studio.approvedStudentSessionHash === existingSess.hash
  ) {
    existingSess.name = name;
    return res.json({
      ok: true,
      studioId: studio.id,
      mode: studio.mode,
      approved: true,
      name
    });
  }

  // New browser -> create waiting student session (requires Teacher approval)
  const studentSess = createSession({
    role: 'student',
    studioId: studio.id,
    approved: false,
    name,
    ttlSec: 14400
  });
  setSessionCookie(res, 'ls_student', studentSess.token, 14400, req);

  studio.pendingStudents.set(studentSess.hash, {
    sessionHash: studentSess.hash,
    name,
    createdAt: Date.now(),
    socketId: null
  });

  res.json({
    ok: true,
    studioId: studio.id,
    mode: studio.mode,
    approved: false,
    name
  });
});

// 7) Close Studio (Teacher revokes invite & disconnects everyone)
app.post('/api/studios/close', (req, res) => {
  const sess = getSessionFromCookie(req, 'ls_teacher');
  if (!sess) return res.status(401).json({ error: '권한 없음' });
  const studio = studios.get(sess.studioId);
  if (!studio) return res.status(404).json({ error: '스튜디오 없음' });

  studio.closedAt = Date.now();
  inviteIndex.delete(studio.inviteHash);
  io.to(studio.id).emit('studio-closed', { reason: '강사가 스튜디오를 종료했습니다.' });
  res.json({ ok: true });
});

// 8) Protected ICE/TURN Endpoint (ecc:security-reviewer Must-Have #5)
app.get('/api/ice-servers', async (req, res) => {
  const ip = req.ip || 'unknown';
  if (!checkRateLimit(`ice-ip:${ip}`, 20, 60000)) {
    return res.status(429).json({ error: 'ICE 요청 제한 초과' });
  }

  const sess = getAnyActiveSession(req);
  if (!sess || !sess.approved) {
    return res.status(403).json({ error: '승인된 활성 스튜디오 세션만 ICE 서버를 요청할 수 있습니다.' });
  }

  const studio = studios.get(sess.studioId);
  if (!studio || studio.closedAt) {
    return res.status(403).json({ error: '종료된 스튜디오입니다.' });
  }

  if (!checkRateLimit(`ice-sess:${sess.hash}`, 6, 60000)) {
    return res.status(429).json({ error: '세션당 ICE 요청 제한 초과' });
  }
  if (studio.iceIssueCount >= 40) {
    return res.status(429).json({ error: '스튜디오 최대 ICE 발급 한도를 초과했습니다.' });
  }
  studio.iceIssueCount += 1;

  const iceServers = await fetchShortLivedIceServers();
  const hasTurn = iceServers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => typeof u === 'string' && (u.startsWith('turn:') || u.startsWith('turns:')));
  });

  res.json({ iceServers, hasTurn });
});

// =====================================================
// Socket.IO Authenticated Signaling (Star Topology)
// =====================================================
io.use((socket, next) => {
  const requestedRole = socket.handshake.auth?.role;
  const cookies = parseCookies(socket.handshake.headers.cookie);

  let cookieName = null;
  if (requestedRole === 'teacher') cookieName = 'ls_teacher';
  else if (requestedRole === 'cam2') cookieName = 'ls_cam2';
  else if (requestedRole === 'student') cookieName = 'ls_student';
  else return next(new Error('invalid_role'));

  const token = cookies[cookieName];
  if (!token) return next(new Error('no_session'));
  const hash = sha256(token);
  const sess = sessions.get(hash);
  if (!sess || sess.role !== requestedRole || Date.now() > sess.expiresAt) {
    return next(new Error('invalid_session'));
  }

  const studio = studios.get(sess.studioId);
  if (!studio || studio.closedAt) {
    return next(new Error('studio_closed'));
  }

  socket.data.sessionHash = hash;
  socket.data.role = sess.role;
  socket.data.studioId = sess.studioId;
  next();
});

function emitRoomRoster(studio) {
  io.to(studio.id).emit('roster', {
    teacher: studio.slots.teacher,
    cam2: studio.slots.cam2,
    student: studio.slots.student,
    mode: studio.mode
  });
}

io.on('connection', (socket) => {
  const { role, studioId, sessionHash } = socket.data;
  const studio = studios.get(studioId);
  const sess = sessions.get(sessionHash);
  if (!studio || !sess) {
    socket.disconnect(true);
    return;
  }

  // ---- ROLE: TEACHER ----
  if (role === 'teacher') {
    if (studio.slots.teacher && studio.slots.teacher !== socket.id) {
      io.sockets.sockets.get(studio.slots.teacher)?.disconnect(true);
    }
    studio.slots.teacher = socket.id;
    socket.join(studio.id);
    emitRoomRoster(studio);

    // Replay any pending approval requests to teacher on reconnect
    for (const reqInfo of studio.pendingCam2.values()) {
      socket.emit('cam2-approval-request', {
        sessionHash: reqInfo.sessionHash,
        matchCode: reqInfo.matchCode,
        deviceLabel: reqInfo.deviceLabel
      });
    }
    for (const reqInfo of studio.pendingStudents.values()) {
      socket.emit('student-knock', {
        sessionHash: reqInfo.sessionHash,
        name: reqInfo.name
      });
    }
  }

  // ---- ROLE: CAM 2 (iPhone) ----
  if (role === 'cam2') {
    if (!sess.approved) {
      const pending = studio.pendingCam2.get(sessionHash);
      if (pending) {
        pending.socketId = socket.id;
        if (studio.slots.teacher) {
          io.to(studio.slots.teacher).emit('cam2-approval-request', {
            sessionHash: pending.sessionHash,
            matchCode: pending.matchCode,
            deviceLabel: pending.deviceLabel
          });
        }
      }
      socket.emit('awaiting-approval');
    } else {
      // Already approved cam2 reconnecting
      if (studio.slots.cam2 && studio.slots.cam2 !== socket.id) {
        io.sockets.sockets.get(studio.slots.cam2)?.disconnect(true);
      }
      studio.slots.cam2 = socket.id;
      socket.join(studio.id);
      socket.emit('cam2-approved', { studioId: studio.id });
      emitRoomRoster(studio);
    }
  }

  // ---- ROLE: STUDENT ----
  if (role === 'student') {
    if (!sess.approved) {
      const pending = studio.pendingStudents.get(sessionHash);
      if (pending) {
        pending.socketId = socket.id;
        if (studio.slots.teacher) {
          io.to(studio.slots.teacher).emit('student-knock', {
            sessionHash: pending.sessionHash,
            name: pending.name
          });
        }
      }
      socket.emit('awaiting-admit');
    } else {
      // Already approved bound browser rejoining
      if (studio.slots.student && studio.slots.student !== socket.id) {
        io.sockets.sockets.get(studio.slots.student)?.disconnect(true);
      }
      studio.slots.student = socket.id;
      socket.join(studio.id);
      socket.emit('student-admitted', { studioId: studio.id, mode: studio.mode });
      emitRoomRoster(studio);
    }
  }

  // ---- TEACHER APPROVAL ACTIONS ----
  socket.on('approve-cam2', ({ sessionHash: targetHash, approve }) => {
    if (role !== 'teacher') return;
    const pending = studio.pendingCam2.get(targetHash);
    if (!pending) return;
    studio.pendingCam2.delete(targetHash);

    const targetSess = sessions.get(targetHash);
    const targetSock = pending.socketId ? io.sockets.sockets.get(pending.socketId) : null;

    if (!approve || !targetSess) {
      if (targetSock) {
        targetSock.emit('cam2-rejected');
        targetSock.disconnect(true);
      }
      sessions.delete(targetHash);
      return;
    }

    // Evict previous cam2 slot (hard limit: 1 cam2 per studio)
    if (studio.slots.cam2 && studio.slots.cam2 !== pending.socketId) {
      const prevSock = io.sockets.sockets.get(studio.slots.cam2);
      if (prevSock) {
        prevSock.emit('cam2-evicted');
        prevSock.disconnect(true);
      }
    }

    targetSess.approved = true;
    if (targetSock) {
      studio.slots.cam2 = targetSock.id;
      targetSock.join(studio.id);
      targetSock.emit('cam2-approved', { studioId: studio.id });
    }
    emitRoomRoster(studio);
  });

  socket.on('disconnect-cam2', () => {
    if (role !== 'teacher') return;
    if (studio.slots.cam2) {
      const camSock = io.sockets.sockets.get(studio.slots.cam2);
      if (camSock) {
        camSock.emit('cam2-evicted');
        camSock.disconnect(true);
      }
      studio.slots.cam2 = null;
      emitRoomRoster(studio);
    }
  });

  socket.on('admit-student', ({ sessionHash: targetHash, admit }) => {
    if (role !== 'teacher') return;
    const pending = studio.pendingStudents.get(targetHash);
    if (!pending) return;
    studio.pendingStudents.delete(targetHash);

    const targetSess = sessions.get(targetHash);
    const targetSock = pending.socketId ? io.sockets.sockets.get(pending.socketId) : null;

    if (!admit || !targetSess) {
      if (targetSock) {
        targetSock.emit('student-rejected');
        targetSock.disconnect(true);
      }
      sessions.delete(targetHash);
      return;
    }

    // Hard limit: 1 student per 1:1 lesson room
    if (studio.slots.student && studio.slots.student !== pending.socketId) {
      const prevSock = io.sockets.sockets.get(studio.slots.student);
      if (prevSock) {
        prevSock.emit('student-evicted');
        prevSock.disconnect(true);
      }
    }

    targetSess.approved = true;
    studio.approvedStudentSessionHash = targetHash;
    if (targetSock) {
      studio.slots.student = targetSock.id;
      targetSock.join(studio.id);
      targetSock.emit('student-admitted', { studioId: studio.id, mode: studio.mode });
    }
    emitRoomRoster(studio);
  });

  // ---- LESSON CHAT (Teacher <-> Approved Student) ----
  socket.on('lesson-chat', ({ text }) => {
    const currentSess = sessions.get(sessionHash);
    if (!currentSess || !currentSess.approved) return;
    if (role !== 'teacher' && role !== 'student') return;
    if (!checkRateLimit(`chat:${sessionHash}`, 30, 60000)) return;

    const cleanText = String(text || '').trim().slice(0, 300);
    if (!cleanText) return;

    io.to(studio.id).emit('lesson-chat', {
      fromRole: role,
      senderName: role === 'teacher' ? '선생님' : (currentSess.name || '학생'),
      text: cleanText,
      ts: Date.now()
    });
  });

  // ---- ONE-CLICK RECONNECT REQUEST ----
  socket.on('request-reconnect', () => {
    const currentSess = sessions.get(sessionHash);
    if (!currentSess || !currentSess.approved) return;
    if (role !== 'teacher' && role !== 'student') return;
    if (studio.slots.teacher && studio.slots.student) {
      io.to(studio.slots.teacher).emit('reconnect-student', {
        studentSocketId: studio.slots.student
      });
    }
    if (studio.slots.cam2) {
      io.to(studio.slots.cam2).emit('reconnect-cam2');
    }
  });

  // ---- ZOOM FALLBACK BROADCAST (tucked in troubleshooting drawer) ----
  socket.on('trigger-zoom-fallback', () => {
    if (role !== 'teacher') return;
    if (!studio.zoomFallbackUrl) return;
    if (studio.slots.student) {
      io.to(studio.slots.student).emit('zoom-fallback', {
        url: studio.zoomFallbackUrl
      });
    }
  });

  // ---- CAM2 ROTATION / FLIP SYNC ----
  socket.on('cam2-orientation', ({ rotate180 }) => {
    if (role !== 'cam2' && role !== 'teacher') return;
    if (!sess.approved) return;
    io.to(studio.id).emit('cam2-orientation', { rotate180: Boolean(rotate180) });
  });

  // ---- TELEMETRY RELAY (Teacher HUD) ----
  socket.on('telemetry', (payload) => {
    if (!sess.approved) return;
    if (studio.slots.teacher && role !== 'teacher') {
      io.to(studio.slots.teacher).emit('peer-telemetry', {
        fromRole: role,
        stats: payload
      });
    }
  });

  // ---- WEBRTC SIGNALING (Strict Role & Approval Enforcement) ----
  socket.on('signal', ({ to, type, data }) => {
    const currentSess = sessions.get(sessionHash);
    if (!currentSess || !currentSess.approved) return;
    if (!to || typeof to !== 'string') return;

    // Verify target is an active member of the exact same studio
    const activeIds = Object.values(studio.slots).filter(Boolean);
    if (!activeIds.includes(to)) return;

    io.to(to).emit('signal', {
      from: socket.id,
      fromRole: role,
      type,
      data
    });
  });

  socket.on('disconnect', () => {
    if (studio.slots.teacher === socket.id) studio.slots.teacher = null;
    if (studio.slots.cam2 === socket.id) studio.slots.cam2 = null;
    if (studio.slots.student === socket.id) studio.slots.student = null;
    studio.pendingCam2.delete(sessionHash);
    studio.pendingStudents.delete(sessionHash);
    emitRoomRoster(studio);
  });
});

const PORT = process.env.PORT || 3100;
server.listen(PORT, () => {
  console.log(`Lesson Studio Prototype listening on http://localhost:${PORT}`);
});
