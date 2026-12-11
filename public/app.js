const $ = (id) => document.getElementById(id);
const lobby = $('lobby'), roomView = $('roomView'), nameInput = $('name'), roomInput = $('room');
const profiles = new Map(), peers = new Map(), pendingCandidates = new Map();
const rtcConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
let socket, roomId, myId, myProfile, screenStream, micStream, reconnectTimer;
let intentionallyLeaving = false, listenerMuted = false, reconnectAttempt = 0;

const initialRoom = new URLSearchParams(location.search).get('room');
if (initialRoom) roomInput.value = initialRoom;
applyHue(Number(localStorage.getItem('concord-hue') || 48));

function cleanRoom(value) { return value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32); }
function randomRoom() {
  const values = new Uint32Array(2);
  crypto.getRandomValues(values);
  return [...values].map(value => value.toString(36).padStart(7, '0')).join('-');
}
function send(data) { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data)); }
function setStatus(text) { $('status').textContent = text; }
function applyHue(hue) {
  const safeHue = Math.max(0, Math.min(360, Number(hue) || 0));
  document.documentElement.style.setProperty('--gold', `hsl(${safeHue} 90% 60%)`);
  document.documentElement.style.setProperty('--gold-soft', `hsl(${safeHue} 100% 84%)`);
  document.documentElement.style.setProperty('--edge', `hsl(${safeHue} 52% 32%)`);
  if ($('themeHue')) $('themeHue').value = safeHue;
  if ($('themeHueValue')) $('themeHueValue').textContent = `${safeHue}°`;
  localStorage.setItem('concord-hue', safeHue);
}

function enter(create) {
  roomId = create ? randomRoom() : cleanRoom(roomInput.value);
  if (!roomId) return roomInput.focus();
  intentionallyLeaving = false;
  profiles.clear();
  const name = nameInput.value.trim();
  history.replaceState({}, '', `?room=${roomId}`);
  $('roomTitle').textContent = '# ' + roomId;
  lobby.hidden = true;
  roomView.hidden = false;
  connect(name);
}

function connect(name) {
  clearTimeout(reconnectTimer);
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${protocol}://${location.host}`);
  socket.onopen = () => {
    reconnectAttempt = 0;
    send({ type: 'join', room: roomId, name });
  };
  socket.onclose = () => {
    if (intentionallyLeaving) return;
    resetPeers();
    setStatus('Reconectando…');
    const delay = Math.min(1000 * 2 ** reconnectAttempt++, 8000);
    reconnectTimer = setTimeout(() => connect(name), delay);
  };
  socket.onerror = () => socket.close();
  socket.onmessage = async ({ data }) => {
    const message = JSON.parse(data);
    if (message.type === 'error') return alert(message.message);
    if (message.type === 'welcome') {
      myId = message.peerId;
      myProfile = { name: message.name, avatar: message.avatar, color: message.color };
      message.peers.forEach(peer => {
        profiles.set(peer.peerId, peer);
        createPeer(peer.peerId);
      });
      renderPeople();
      setStatus('Conectado');
    }
    if (message.type === 'peer-joined') {
      profiles.set(message.peerId, message);
      renderPeople();
      createPeer(message.peerId);
      createOffer(message.peerId);
    }
    if (message.type === 'peer-left') removePeer(message.peerId);
    if (message.type === 'signal') await handleSignal(message.from, message.payload);
    if (message.type === 'chat') addMessage(message.from === myId ? 'Você' : message.name, message.text, message.at, message);
    if (message.type === 'nudge') showToast(`${message.fromName} avisou: sua tela parece preta. Verifique a transmissão.`);
  };
}

function resetPeers() {
  peers.forEach(peer => peer.pc.close());
  peers.clear();
  profiles.clear();
  pendingCandidates.clear();
  document.querySelectorAll('.videoCard:not([data-peer="local"])').forEach(card => card.remove());
  document.querySelectorAll('audio[data-peer]').forEach(audio => audio.remove());
  renderPeople();
}

function createPeer(id) {
  if (peers.has(id)) return peers.get(id).pc;
  const pc = new RTCPeerConnection(rtcConfig);
  const peer = { pc, candidates: [] };
  peers.set(id, peer);
  pc.onicecandidate = event => event.candidate && send({ type: 'signal', to: id, payload: { candidate: event.candidate } });
  pc.ontrack = event => {
    const stream = event.streams[0];
    if (stream.getVideoTracks().length) addVideo(id, profiles.get(id)?.name || 'Convidado', stream, profiles.get(id));
    else attachAudio(id, stream);
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'disconnected'].includes(pc.connectionState) && !intentionallyLeaving) {
      setTimeout(() => {
        if (peers.get(id)?.pc === pc && pc.connectionState !== 'connected') {
          removePeer(id);
          createPeer(id);
          createOffer(id);
        }
      }, 2500);
    }
  };
  addLocalTracks(pc);
  return pc;
}

function addLocalTracks(pc) {
  [screenStream, micStream].filter(Boolean).forEach(stream => stream.getTracks().forEach(track => {
    if (!pc.getSenders().some(sender => sender.track === track)) pc.addTrack(track, stream);
  }));
}

async function createOffer(id) {
  const pc = createPeer(id);
  if (pc.signalingState !== 'stable') return;
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ type: 'signal', to: id, payload: { sdp: pc.localDescription } });
  } catch (error) { console.warn('Falha ao negociar conexão', error); }
}

async function handleSignal(from, payload) {
  const pc = createPeer(from);
  try {
    if (payload.sdp) {
      await pc.setRemoteDescription(payload.sdp);
      const queued = pendingCandidates.get(from) || [];
      for (const candidate of queued) await pc.addIceCandidate(candidate);
      pendingCandidates.delete(from);
      if (payload.sdp.type === 'offer') {
        addLocalTracks(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send({ type: 'signal', to: from, payload: { sdp: pc.localDescription } });
      }
    } else if (payload.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(payload.candidate);
      else pendingCandidates.set(from, [...(pendingCandidates.get(from) || []), payload.candidate]);
    }
  } catch (error) { console.warn('Sinal inválido ignorado', error); }
}

function addVideo(id, name, stream, profile = {}) {
  let card = document.querySelector(`[data-peer="${id}"]`);
  if (!card) {
    card = document.createElement('div');
    card.className = 'videoCard';
    card.dataset.peer = id;
    card.innerHTML = '<video autoplay playsinline></video><span></span><label class="volume">🔊<input type="range" min="0" max="1" step="0.05" value="0.8" aria-label="Volume"></label><button class="fullscreen" title="Tela cheia">⛶</button>';
    $('videos').append(card);
    const video = card.querySelector('video'), volume = card.querySelector('input');
    video.muted = id === 'local' || listenerMuted;
    volume.oninput = () => { video.volume = Number(volume.value); video.muted = listenerMuted || video.volume === 0; };
    card.querySelector('.fullscreen').onclick = () => document.fullscreenElement ? document.exitFullscreen() : card.requestFullscreen?.();
    if (id === 'local') card.querySelector('.volume').hidden = true;
  }
  const video = card.querySelector('video');
  video.srcObject = stream;
  const label = card.querySelector('span');
  label.textContent = `${profile.avatar || '●'} ${name}`;
  label.style.borderColor = profile.color || '';
  $('emptyState').hidden = true;
}

function attachAudio(id, stream) {
  let audio = document.querySelector(`audio[data-peer="${id}"]`);
  if (!audio) {
    audio = document.createElement('audio');
    audio.dataset.peer = id;
    audio.autoplay = true;
    $('audioTracks').append(audio);
  }
  audio.muted = listenerMuted;
  audio.srcObject = stream;
}

function removePeer(id) {
  peers.get(id)?.pc.close();
  peers.delete(id);
  profiles.delete(id);
  pendingCandidates.delete(id);
  document.querySelector(`[data-peer="${id}"]`)?.remove();
  document.querySelector(`audio[data-peer="${id}"]`)?.remove();
  renderPeople();
  if (!$('videos').children.length) $('emptyState').hidden = false;
}

function renderPeople() {
  const people = [myProfile, ...profiles.values()].filter(Boolean);
  $('people').textContent = `${people.length} ${people.length === 1 ? 'pessoa' : 'pessoas'} online`;
  $('members').replaceChildren();
  people.forEach((person, index) => {
    const element = document.createElement(index === 0 ? 'span' : 'button');
    element.className = 'member';
    element.style.setProperty('--member-color', person.color || 'var(--gold)');
    element.textContent = `${person.avatar || '●'} ${person.name}${index === 0 ? ' (você)' : ''}`;
    if (index !== 0) {
      element.type = 'button';
      element.title = 'Avisar que a tela parece preta';
      element.onclick = () => send({ type: 'nudge', to: person.peerId });
    }
    $('members').append(element);
  });
}

let toastTimer;
function showToast(text) {
  clearTimeout(toastTimer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6000);
}

async function share() {
  try {
    const height = Number($('quality').value), fps = Number($('fps').value), width = Math.round(height * 16 / 9);
    screenStream = await navigator.mediaDevices.getDisplayMedia({ video: { width: { ideal: width }, height: { ideal: height }, frameRate: { ideal: fps, max: fps } }, audio: true });
    addVideo('local', 'Você', screenStream, myProfile);
    peers.forEach((_, id) => { addLocalTracks(peers.get(id).pc); createOffer(id); });
    screenStream.getVideoTracks()[0].onended = stopShare;
    $('share').hidden = true; $('stop').hidden = false; $('quality').disabled = true; $('fps').disabled = true; $('shareFrame').hidden = false;
    setStatus(`Transmitindo até ${height}p · ${fps} FPS`);
  } catch (error) {
    if (error.name !== 'NotAllowedError') alert('Não foi possível compartilhar: ' + error.message);
  }
}

function stopShare() {
  if (!screenStream) return;
  const tracks = screenStream.getTracks();
  tracks.forEach(track => track.stop());
  screenStream = null;
  $('shareFrame').hidden = true;
  document.querySelector('[data-peer="local"]')?.remove();
  peers.forEach((peer, id) => {
    peer.pc.getSenders().filter(sender => tracks.includes(sender.track)).forEach(sender => peer.pc.removeTrack(sender));
    createOffer(id);
  });
  $('share').hidden = false; $('stop').hidden = true; $('quality').disabled = false; $('fps').disabled = false;
  setStatus('Conectado');
  if (!$('videos').children.length) $('emptyState').hidden = false;
}

async function toggleMic() {
  try {
    if (!micStream) {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      peers.forEach((_, id) => { addLocalTracks(peers.get(id).pc); createOffer(id); });
    } else {
      const enabled = !micStream.getAudioTracks()[0].enabled;
      micStream.getAudioTracks().forEach(track => track.enabled = enabled);
    }
    const active = micStream.getAudioTracks()[0].enabled;
    $('mic').textContent = active ? '🎙 Microfone ligado' : '🎙 Microfone mutado';
    $('mic').classList.toggle('activeControl', active);
  } catch (error) { alert('Não foi possível acessar o microfone: ' + error.message); }
}

function toggleListening() {
  listenerMuted = !listenerMuted;
  document.querySelectorAll('.videoCard:not([data-peer="local"]) video, audio[data-peer]').forEach(media => media.muted = listenerMuted);
  $('listen').textContent = listenerMuted ? '🔇 Ouvir mutado' : '🔊 Ouvir';
  $('listen').classList.toggle('activeControl', listenerMuted);
}

function addMessage(name, text, at = Date.now(), profile = {}) {
  const item = document.createElement('div');
  item.className = 'message';
  item.innerHTML = '<b></b><time></time><p></p>';
  const author = item.querySelector('b');
  author.textContent = `${profile.avatar || '●'} ${name}`;
  author.style.color = profile.color || '';
  item.querySelector('time').textContent = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  item.querySelector('p').textContent = text;
  $('messages').append(item);
  $('messages').scrollTop = $('messages').scrollHeight;
}

$('create').onclick = () => enter(true);
$('join').onclick = () => enter(false);
$('share').onclick = share;
$('stop').onclick = stopShare;
$('mic').onclick = toggleMic;
$('listen').onclick = toggleListening;
$('themeHue').oninput = event => applyHue(event.target.value);
$('copyLink').onclick = async () => {
  await navigator.clipboard.writeText(location.href);
  $('copyLink').textContent = 'Convite copiado!';
  setTimeout(() => $('copyLink').textContent = 'Copiar convite', 1500);
};
$('leave').onclick = () => {
  intentionallyLeaving = true;
  clearTimeout(reconnectTimer);
  stopShare();
  micStream?.getTracks().forEach(track => track.stop());
  micStream = null;
  socket?.close();
  resetPeers();
  roomView.hidden = true; lobby.hidden = false;
  history.replaceState({}, '', location.pathname);
};
$('chatForm').onsubmit = event => {
  event.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  send({ type: 'chat', text });
  $('chatInput').value = '';
};
