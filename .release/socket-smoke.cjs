const assert=require('node:assert/strict'), {once}=require('node:events'), {createServer}=require('node:http'), {setTimeout:delay}=require('node:timers/promises'), path=require('node:path');
const dist=path.resolve('dist'),modules=require('node:module').createRequire(path.resolve('package.json')), event='wpp_message_reaction',syntheticRoom='socket-qa:chat:75';let io,client;
require(path.join(dist,'register-events.js'));
async function run(){
  const auth = require(path.join(dist, "services/auth.service.js")).default;
  const whatsapp = require(path.join(dist, "services/whatsapp.service.js")).default;
  const internal = require(path.join(dist, "services/internal.service.js")).default;
  const service = require(path.join(dist, "services/socket.service.js")).default;
  const controller = require(path.join(dist, "controllers/socket.controller.js")).default;
  auth.fetchSessionData = async token => {
    assert.equal(token, "synthetic-token");
    return { instance: "socket-qa", userId: 12, role: "ADMIN", sectorId: 2 };
  };
  auth.initOnlineSession = auth.finishOnlineSession = async () => {};
  whatsapp.getChatsBySession = async () => ({ chats: [{ instance: "socket-qa", id: 75 }] });
  whatsapp.getUserWallets = async () => [];
  internal.getInternalChatsBySession = async () => ({ chats: [] });

  const express = modules("express");
  const app = express();
  app.use(express.json());
  app.use("/api/ws", controller.routes);
  const server = createServer(app);
  io = new (modules("socket.io").Server)(server);
  service.setServer(io);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  client = modules("socket.io-client").io(base, {
    auth: { token: "synthetic-token" }, transports: ["websocket"], autoConnect: false, reconnection: false
  });
  const connected = once(client, "connect", { signal: AbortSignal.timeout(3500) });
  client.connect();
  await connected;
  for (let tries = 0; tries < 50 && !io.sockets.sockets.get(client.id)?.rooms.has(syntheticRoom); tries++) await delay(20);
  assert.ok(io.sockets.sockets.get(client.id)?.rooms.has(syntheticRoom));

  const receive = async (room, payload) => fetch(base + "/api/ws/emit/" + encodeURIComponent(room) + "/" + event, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(1500)
  });
  const seen = [];
  client.on(event, payload => seen.push(payload));
  const reaction = String.fromCodePoint(0x1f44d);
  const reactedAt = new Date().toISOString();
  const applied = { messageId: 123, messageType: "wpp", clientId: 456, reaction, reactionsUpdatedAt: reactedAt,
    reactions: [{ actorId: "synthetic", emoji: reaction, fromMe: false, reactedAt }] };
  const removed = { ...applied, reaction: "", reactions: [] };
  assert.equal((await receive(syntheticRoom, applied)).status, 200);
  assert.equal((await receive(syntheticRoom, removed)).status, 200);
  assert.equal((await receive("socket-qa:chat:76", applied)).status, 200);
  for (let tries = 0; tries < 50 && seen.length < 2; tries++) await delay(20);
  assert.deepEqual(seen, [applied, removed]);
}
run().catch(e=>{console.error(e.message);process.exitCode=1}).finally(async()=>{client?.disconnect();if(io)await new Promise(r=>io.close(r));});
