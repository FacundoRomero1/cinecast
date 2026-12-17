import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocket } from 'ws';
import {
  EMPTY_PLAYBACK_STATE,
  rooms,
  globalDevices,
  lastDeliveredSeqByDevice,
  roomPlaybackStates,
  globalStateSeq,
  commandSeqCounter,
  commandHistory,
  getOrCreateRoom,
  getActiveDevicesForRoom,
  getActiveScreenInfo,
  getLatestRemoteJoinForRoom,
  hasActiveScreenInRoom,
  broadcastRoomDevices,
  isLaunchAction,
  recordAndBroadcastCommand,
  recordAndBroadcastState,
  incrementCommandSeq,
  setLatestRemoteJoinForRoom,
  recordRoomPresence,
  shouldNotifyRemoteJoin,
  debugSyncLog,
  type CommandCseq,
  type ConnectedClient,
  type PlaybackCommandPayload,
  type PlaybackStatePayload,
} from '../rooms.js';

interface JoinBody {
  roomId?: string;
  deviceId?: string;
  deviceName?: string;
  deviceType?: 'screen' | 'remote' | 'hybrid';
}

interface CommandBody {
  roomId?: string;
  fromDevice?: string;
  targetDeviceId?: string;
  command?: PlaybackCommandPayload;
  id?: string;
  cseq?: CommandCseq;
}

interface StateBody {
  roomId?: string;
  fromDevice?: string;
  state?: PlaybackStatePayload;
}

function getBuildIdFromDisk(): string {
  const candidates = [
    path.join(process.cwd(), 'dist', 'build-id.txt'),
    path.join(process.cwd(), 'cinecast', 'dist', 'build-id.txt'),
  ];
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(dir, '../../../../dist/build-id.txt'));
  } catch (_) {}

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const text = fs.readFileSync(p, 'utf8').trim();
        if (text) return text;
      }
    } catch (_) {}
  }
  return 'desconocido';
}

export function createSyncRouter(): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    const isLocalLanServer =
      !process.env.RENDER &&
      process.env.CINECAST_REQUIRE_LICENSE !== '1';
    const screenInfo = isLocalLanServer ? getActiveScreenInfo() : null;
    res.json({
      status: 'ok',
      embedded: true,
      buildId: getBuildIdFromDisk(),
      roomsCount: rooms.size,
      devicesCount: globalDevices.size,
      commandSeq: commandSeqCounter,
      ...(screenInfo
        ? {
            activeScreenRoomId: screenInfo.activeScreenRoomId || 'cine-home-1',
            activeScreensCount: screenInfo.activeScreensCount,
          }
        : {}),
      timestamp: new Date().toISOString(),
    });
  });

  router.post('/sync/join', (req, res) => {
    const body = (req.body || {}) as JoinBody;
    let { roomId = 'cine-home-1' } = body;
    const { deviceId, deviceName, deviceType } = body;
    if (!deviceId) {
      res.status(400).json({ error: 'deviceId required' });
      return;
    }

    const isLocalLanServer =
      !process.env.RENDER &&
      process.env.CINECAST_REQUIRE_LICENSE !== '1';
    if (isLocalLanServer && deviceType === 'remote' && !hasActiveScreenInRoom(roomId)) {
      const screenInfo = getActiveScreenInfo();
      if (screenInfo.activeScreenRoomId && screenInfo.activeScreenRoomId !== roomId) {
        roomId = screenInfo.activeScreenRoomId;
      }
    }

    const now = Date.now();
    const isNewJoin =
      deviceType === 'remote' ? shouldNotifyRemoteJoin(roomId, deviceId, false, now) : false;
    recordRoomPresence(roomId, deviceId, now);

    const existing = globalDevices.get(deviceId);
    if (existing && existing.roomId !== roomId) {
      const oldRoom = rooms.get(existing.roomId);
      if (oldRoom) {
        oldRoom.delete(deviceId);
        broadcastRoomDevices(existing.roomId);
      }
    }
    const room = getOrCreateRoom(roomId);
    const client: ConnectedClient = existing
      ? Object.assign(existing, {
          roomId,
          deviceName: deviceName || existing.deviceName || 'Dispositivo',
          deviceType: deviceType || existing.deviceType || 'hybrid',
          lastSeen: now,
        })
      : {
          ws: undefined,
          roomId,
          deviceId,
          deviceName: deviceName || 'Dispositivo',
          deviceType: deviceType || 'hybrid',
          lastSeen: now,
        };
    room.set(deviceId, client);
    globalDevices.set(deviceId, client);
    debugSyncLog('http_join', {
      roomId,
      deviceId,
      deviceName: client.deviceName,
      deviceType: client.deviceType,
      isNewJoin,
    });

    if (deviceType === 'remote') {
      if (isNewJoin) {
        const seq = incrementCommandSeq();
        setLatestRemoteJoinForRoom(roomId, {
          seq,
          deviceId,
          deviceName: client.deviceName,
          timestamp: now,
          isNewJoin: true,
        });
      }
      const joinAlert = JSON.stringify({
        type: 'remote_connected',
        fromDevice: deviceId,
        deviceName: client.deviceName,
        isNewJoin,
      });
      room.forEach((c) => {
        if (c.roomId === roomId && c.deviceId !== deviceId && c.ws && c.ws.readyState === WebSocket.OPEN) {
          try {
            c.ws.send(joinAlert);
          } catch (_) {}
        }
      });
    }

    broadcastRoomDevices(roomId);
    const roomState = hasActiveScreenInRoom(roomId)
      ? roomPlaybackStates.get(roomId) || null
      : { ...EMPTY_PLAYBACK_STATE, screenSessionId: `empty_${now}`, stateSeq: 0 };
    res.json({
      ok: true,
      seq: commandSeqCounter,
      devices: getActiveDevicesForRoom(roomId),
      state: roomState,
    });
  });

  router.post('/sync/command', (req, res) => {
    const body = (req.body || {}) as CommandBody;
    const { roomId = 'cine-home-1', fromDevice, targetDeviceId, command, id } = body;
    if (!command) {
      res.status(400).json({ error: 'command required' });
      return;
    }

    const existing = fromDevice ? globalDevices.get(fromDevice) : undefined;
    if (existing) existing.lastSeen = Date.now();

    const result = recordAndBroadcastCommand(roomId, fromDevice || 'remote_http', command, targetDeviceId, id, body.cseq);
    res.json({
      ok: true,
      seq: commandSeqCounter,
      issuedAt: (command as any)?.issuedAt,
      serverAgeMs: (command as any)?.serverAgeMs,
      ack: result.delivered ? { id, delivered: true } : undefined,
      nack: !result.delivered ? { id, reason: 'sin-pantalla' } : undefined,
    });
  });

  router.post('/sync/state', (req, res) => {
    const body = (req.body || {}) as StateBody;
    const { roomId = 'cine-home-1', fromDevice, state } = body;
    if (!state) {
      res.status(400).json({ error: 'state required' });
      return;
    }

    const existing = fromDevice ? globalDevices.get(fromDevice) : undefined;
    if (existing) existing.lastSeen = Date.now();

    recordAndBroadcastState(roomId, fromDevice || 'screen_http', state);
    res.json({ ok: true, stateSeq: globalStateSeq });
  });

  router.get('/sync/poll', (req, res) => {
    const roomId = typeof req.query.roomId === 'string' && req.query.roomId ? req.query.roomId : 'cine-home-1';
    const deviceId = typeof req.query.deviceId === 'string' ? req.query.deviceId : '';
    const deviceName = typeof req.query.deviceName === 'string' ? req.query.deviceName : '';
    const rawType = typeof req.query.deviceType === 'string' ? req.query.deviceType : '';
    const deviceType: 'screen' | 'remote' | 'hybrid' =
      rawType === 'screen' || rawType === 'remote' || rawType === 'hybrid' ? rawType : 'hybrid';
    const rawSince = typeof req.query.since === 'string' ? req.query.since : '0';
    const sinceSeq = parseInt(rawSince, 10) || 0;

    if (deviceId) {
      const existing = globalDevices.get(deviceId);
      if (existing) {
        existing.lastSeen = Date.now();
        existing.connected = true;
        existing.disconnectedAt = undefined;
        if (deviceName) existing.deviceName = deviceName;
        if (rawType) existing.deviceType = deviceType;
      } else {
        const room = getOrCreateRoom(roomId);
        const client: ConnectedClient = {
          roomId,
          deviceId,
          deviceName: deviceName || 'Dispositivo',
          deviceType,
          lastSeen: Date.now(),
          connected: true,
        };
        room.set(deviceId, client);
        globalDevices.set(deviceId, client);
        lastDeliveredSeqByDevice.set(deviceId, commandSeqCounter);
      }
    }

    const now = Date.now();
    if (deviceId) {
      recordRoomPresence(roomId, deviceId, now);
    }
    const baseline = deviceId
      ? (lastDeliveredSeqByDevice.has(deviceId)
          ? Math.max(sinceSeq, lastDeliveredSeqByDevice.get(deviceId) || 0)
          : commandSeqCounter)
      : sinceSeq;

    const newCommands = commandHistory
      .filter(
        (c) =>
          c.roomId === roomId &&
          c.seq > baseline &&
          c.fromDevice !== deviceId &&
          (!deviceId ||
            (now - c.timestamp < 15000 &&
              (!isLaunchAction((c.command as any)?.action) || now - c.timestamp < 5000)))
      )
      .map((c) => ({
        ...c,
        serverAgeMs: Math.max(0, now - c.timestamp),
      }));
    if (deviceId && newCommands.length > 0) {
      const maxSeq = Math.max(...newCommands.map((c) => c.seq));
      lastDeliveredSeqByDevice.set(deviceId, Math.max(baseline, maxSeq));
    }

    const latestJoinForRoom = getLatestRemoteJoinForRoom(roomId);
    const remoteJoined =
      latestJoinForRoom &&
      latestJoinForRoom.seq > sinceSeq &&
      latestJoinForRoom.deviceId !== deviceId
        ? latestJoinForRoom
        : null;

    const roomState = hasActiveScreenInRoom(roomId)
      ? roomPlaybackStates.get(roomId) || null
      : { ...EMPTY_PLAYBACK_STATE, screenSessionId: 'empty', stateSeq: 0 };

    res.json({
      seq: commandSeqCounter,
      devices: getActiveDevicesForRoom(roomId),
      state: roomState,
      commands: newCommands,
      remoteJoined,
    });
  });

  router.get('/rooms/:roomId/devices', (req, res) => {
    const roomId = String(req.params.roomId || 'cine-home-1');
    res.json({ devices: getActiveDevicesForRoom(roomId) });
  });

  router.post('/sync/chaos/terminate-client', (req, res) => {
    const { deviceId, role } = (req.body || {}) as { deviceId?: string; role?: string };
    let terminated = false;
    globalDevices.forEach((client) => {
      if ((deviceId && client.deviceId === deviceId) || (role && client.deviceType === role)) {
        if (client.ws) {
          try {
            client.ws.terminate();
            terminated = true;
          } catch (_) {}
        }
      }
    });
    res.json({ ok: true, terminated });
  });

  return router;
}
