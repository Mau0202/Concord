const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (_, response) => response.sendFile(path.join(__dirname, 'public', 'index.html')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const rooms = new Map();
const avatars = ['🦊', '🐺', '🐻', '🐯', '🦉', '🐸', '🐙', '🦄', '🐼', '🦁', '🐝', '🦖'];
const colors = ['#f59e0b', '#ef4444', '#ec4899', '#a855f7', '#6366f1', '#0ea5e9', '#14b8a6', '#22c55e'];
const aliases = ['Aurora', 'Brasa', 'Cometa', 'Nébula', 'Vento', 'Faísca', 'Cosmo', 'Íris', 'Luar', 'Sol'];

function id() { return Math.random().toString(36).slice(2, 10); }
function pick(items) { return items[Math.floor(Math.random() * items.length)]; }
function profile(socket) { return { peerId: socket.id, name: socket.name, avatar: socket.avatar, color: socket.color }; }
function safeSend(socket, message) { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); }
function broadcast(room, message, except) { for (const client of room.values()) if (client !== except) safeSend(client, message); }

function leave(socket) {
  if (!socket.room) return;
  const room = rooms.get(socket.room);
  if (room) {
    room.delete(socket.id);
    broadcast(room, { type: 'peer-left', peerId: socket.id }, socket);
    if (!room.size) rooms.delete(socket.room);
  }
  socket.room = null;
}

wss.on('connection', (socket) => {
  socket.id = id();
  socket.isAlive = true;
  socket.on('pong', () => { socket.isAlive = true; });
  socket.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    if (data.type === 'join') {
      leave(socket);
      const roomId = String(data.room || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 32);
      const suppliedName = String(data.name || '').trim().slice(0, 30);
      if (!roomId) return safeSend(socket, { type: 'error', message: 'Código da sala inválido.' });
      const room = rooms.get(roomId) || new Map();
      if (room.size >= 12) return safeSend(socket, { type: 'error', message: 'Esta sala já está cheia.' });
      socket.room = roomId;
      socket.name = suppliedName || `${pick(aliases)}-${Math.floor(100 + Math.random() * 900)}`;
      socket.avatar = pick(avatars);
      socket.color = pick(colors);
      const peers = [...room.values()].map(profile);
      rooms.set(roomId, room);
      room.set(socket.id, socket);
      safeSend(socket, { type: 'welcome', peerId: socket.id, name: socket.name, avatar: socket.avatar, color: socket.color, peers });
      broadcast(room, { type: 'peer-joined', ...profile(socket) }, socket);
    }
    if (data.type === 'signal' && socket.room && data.to) {
      const peer = rooms.get(socket.room)?.get(data.to);
      if (peer) safeSend(peer, { type: 'signal', from: socket.id, payload: data.payload });
    }
    if (data.type === 'nudge' && socket.room && data.to) {
      const peer = rooms.get(socket.room)?.get(data.to);
      if (peer) safeSend(peer, { type: 'nudge', fromName: socket.name });
    }
    if (data.type === 'chat' && socket.room) {
      const text = String(data.text || '').trim().slice(0, 1000);
      if (text) broadcast(rooms.get(socket.room), { type: 'chat', from: socket.id, name: socket.name, avatar: socket.avatar, color: socket.color, text, at: Date.now() });
    }
  });
  socket.on('close', () => leave(socket));
});

const heartbeat = setInterval(() => {
  wss.clients.forEach(socket => {
    if (!socket.isAlive) return socket.terminate();
    socket.isAlive = false;
    socket.ping();
  });
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

const port = process.env.PORT || 3000;
server.listen(port, () => console.log(`Concord em http://localhost:${port}`));
