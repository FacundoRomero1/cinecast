import { WebSocket } from 'ws';

export interface ConnectedClient {
  ws?: WebSocket | undefined;
  roomId: string;
  deviceId: string;
  deviceName: string;
  deviceType: 'screen' | 'remote' | 'hybrid';
  lastSeen: number;
  isAlive?: boolean | undefined;
  lastPingSent?: number | undefined;
  connected?: boolean | undefined;
  disconnectedAt?: number | undefined;
}

export type PlaybackCommandPayload = Record<string, unknown>;
export type PlaybackStatePayload = Record<string, unknown>;

export type CommandCseq = number | string;

export interface QueuedCommand {
  seq: number;
  cseq?: CommandCseq | undefined;
  id: string;
  roomId: string;
  fromDevice: string;
  targetDeviceId?: string | undefined;
  command: PlaybackCommandPayload;
  timestamp: number;
}

export interface RemoteJoinEvent {
  seq: number;
  deviceId: string;
  deviceName: string;
  timestamp: number;
  isNewJoin?: boolean;
}

export interface ActiveDeviceSummary {
  id: string;
  name: string;
  type: string;
  lastSeen: number;
  roomId: string;
  connected: boolean;
  disconnectedAt?: number | undefined;
}

// Map of roomId -> Map<deviceId, ConnectedClient>
export const rooms = new Map<string, Map<string, ConnectedClient>>();

// Also keep a global registry of all active devices on this server so phone & PC always find each other
export const globalDevices = new Map<string, ConnectedClient>();

// Seguimiento por dispositivo del último seq entregado y del seq al unirse de cero
export const lastDeliveredSeqByDevice = new Map<string, number>();
export const firstJoinSeqByDevice = new Map<string, number>();
export const commandSeqById = new Map<string, number>();
export const commandFirstSeenAtById = new Map<string, number>();
export const serverSessionEpochByDevice = new Map<string, number>();

// Store latest playback state strictly per room (never leak across households on shared cloud servers)
export const roomPlaybackStates = new Map<string, PlaybackStatePayload>();
export let globalLatestPlaybackState: PlaybackStatePayload | null = null;
export let globalStateSeq = 0;

export const EMPTY_PLAYBACK_STATE: PlaybackStatePayload = {
  mediaId: null,
  episodeId: null,
  mediaItem: null,
  episodeItem: null,
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  isStandby: true,
};

// Circular buffer of recent commands for HTTP polling fallback
export let commandSeqCounter = 0;
export const commandHistory: QueuedCommand[] = [];
export const seenCommandIds = new Set<string>();

export const LAUNCH_ACTIONS = new Set<string>([
  'playMedia',
  'playDiscoveredMovie',
  'playSpotifyTrack',
  'playYouTubeVideo',
  'playYouTube',
  'randomEpisode',
  'switchHub',
  'switchTab',
  'changeServer',
  'selectServer',
  'jumpToEpisode',
  'nextEpisode',
  'prevEpisode',
]);

export function isLaunchAction(action: unknown): boolean {
  return typeof action === 'string' && LAUNCH_ACTIONS.has(action);
}

// Track latest remote connection event per room so screens polling via HTTP wake up only for their own room
export let latestRemoteJoinEvent: RemoteJoinEvent | null = null;
export const latestRemoteJoinByRoom = new Map<string, RemoteJoinEvent>();

export function getLatestRemoteJoinForRoom(roomId: string): RemoteJoinEvent | null {
  return latestRemoteJoinByRoom.get(roomId) || null;
}

export function setLatestRemoteJoinForRoom(roomId: string, event: RemoteJoinEvent | null): void {
  if (!event) latestRemoteJoinByRoom.delete(roomId);
  else latestRemoteJoinByRoom.set(roomId, event);
  latestRemoteJoinEvent = event;
}

export function getOrCreateRoom(roomId: string): Map<string, ConnectedClient> {
  let existing = rooms.get(roomId);
  if (!existing) {
    existing = new Map<string, ConnectedClient>();
    rooms.set(roomId, existing);
  }
  return existing;
}

export function getActiveScreenInfo(): {
  activeScreenRoomId: string | null;
  activeScreensCount: number;
  screens: Array<{ deviceId: string; deviceName: string; roomId: string }>;
} {
  const now = Date.now();
  const screens: Array<{ deviceId: string; deviceName: string; roomId: string }> = [];
  globalDevices.forEach((client) => {
    if (client.deviceType !== 'screen' && client.deviceType !== 'hybrid') return;
    const isAlive = client.ws
      ? client.ws.readyState === WebSocket.OPEN && !client.disconnectedAt
      : !client.disconnectedAt && now - client.lastSeen <= 8000;
    if (!isAlive) return;
    screens.push({
      deviceId: client.deviceId,
      deviceName: client.deviceName,
      roomId: client.roomId,
    });
  });
  return {
    activeScreenRoomId: screens[0]?.roomId ?? null,
    activeScreensCount: screens.length,
    screens,
  };
}

export function hasActiveScreenInRoom(roomId: string): boolean {
  const room = rooms.get(roomId);
  if (!room) return false;
  const now = Date.now();
  for (const client of room.values()) {
    if (client.deviceType !== 'screen' && client.deviceType !== 'hybrid') continue;
    if (client.ws) {
      if (client.ws.readyState === WebSocket.OPEN && !client.disconnectedAt) return true;
    } else if (!client.disconnectedAt && now - client.lastSeen <= 8000) {
      return true;
    }
  }
  return false;
}

export function getActiveDevicesForRoom(roomId: string): ActiveDeviceSummary[] {
  const now = Date.now();
  const byId = new Map<string, ActiveDeviceSummary>();
  const room = rooms.get(roomId);
  if (!room) return [];
  room.forEach((client) => {
    let isConnected = false;
    let discAt: number | undefined = client.disconnectedAt;

    if (client.ws) {
      if (client.ws.readyState === WebSocket.OPEN && !client.disconnectedAt) {
        isConnected = true;
      } else {
        discAt = client.disconnectedAt || client.lastSeen || now;
        if (now - discAt > 8000) return;
        isConnected = false;
      }
    } else if (client.disconnectedAt) {
      if (now - client.disconnectedAt > 8000) return;
      isConnected = false;
    } else {
      if (now - client.lastSeen > 8000) return;
      isConnected = true;
    }

    byId.set(client.deviceId, {
      id: client.deviceId,
      name: client.deviceName,
      type: client.deviceType,
      lastSeen: client.lastSeen,
      roomId: client.roomId,
      connected: isConnected,
      disconnectedAt: isConnected ? undefined : discAt,
    });
  });
  return Array.from(byId.values());
}

export function getAllActiveDevicesList(): ActiveDeviceSummary[] {
  const now = Date.now();
  const byId = new Map<string, ActiveDeviceSummary>();
  globalDevices.forEach((client) => {
    let isConnected = false;
    let discAt: number | undefined = client.disconnectedAt;

    if (client.ws) {
      if (client.ws.readyState === WebSocket.OPEN && !client.disconnectedAt) {
        isConnected = true;
      } else {
        discAt = client.disconnectedAt || client.lastSeen || now;
        if (now - discAt > 8000) {
          return;
        }
        isConnected = false;
      }
    } else if (client.disconnectedAt) {
      if (now - client.disconnectedAt > 8000) {
        return;
      }
      isConnected = false;
    } else {
      if (now - client.lastSeen > 8000) {
        return;
      }
      isConnected = true;
    }

    byId.set(client.deviceId, {
      id: client.deviceId,
      name: client.deviceName,
      type: client.deviceType,
      lastSeen: client.lastSeen,
      roomId: client.roomId,
      connected: isConnected,
      disconnectedAt: isConnected ? undefined : discAt,
    });
  });
  return Array.from(byId.values());
}

export function prune(): void {
  const now = Date.now();
  const roomsToBroadcast = new Set<string>();
  globalDevices.forEach((client, id) => {
    const wsClosed =
      Boolean(client.disconnectedAt) ||
      Boolean(client.ws && (client.ws.readyState === WebSocket.CLOSED || client.ws.readyState === WebSocket.CLOSING));
    if (wsClosed) {
      if (!client.disconnectedAt) {
        client.disconnectedAt = client.lastSeen || now;
        client.connected = false;
      }
      if (now - client.disconnectedAt > 8000) {
        globalDevices.delete(id);
        const r = rooms.get(client.roomId);
        r?.delete(id);
        roomsToBroadcast.add(client.roomId);
      }
      return;
    }

    const httpExpired = !client.ws && now - client.lastSeen > 8000;
    if (httpExpired) {
      globalDevices.delete(id);
      const r = rooms.get(client.roomId);
      r?.delete(id);
      roomsToBroadcast.add(client.roomId);
    }
  });
  roomsToBroadcast.forEach((roomId) => {
    if (!hasActiveScreenInRoom(roomId)) {
      roomPlaybackStates.delete(roomId);
    }
    broadcastRoomDevices(roomId);
  });
}

let activePruneTimer: ReturnType<typeof setInterval> | null = null;

export function startPruneTimer(): () => void {
  if (!activePruneTimer) {
    activePruneTimer = setInterval(prune, 1000);
    if (typeof activePruneTimer.unref === 'function') {
      activePruneTimer.unref();
    }
  }
  return () => {
    if (activePruneTimer) {
      clearInterval(activePruneTimer);
      activePruneTimer = null;
    }
  };
}

export function broadcastRoomDevices(roomId: string): void {
  const deviceList = getActiveDevicesForRoom(roomId);
  const payload = JSON.stringify({
    type: 'device_list',
    roomId,
    devices: deviceList,
  });

  const room = rooms.get(roomId);
  if (!room) return;
  room.forEach((client) => {
    if (client.ws && client.ws.readyState === WebSocket.OPEN) {
      try {
        client.ws.send(payload);
      } catch (_) {}
    }
  });
}

export function recordAndBroadcastCommand(
  roomId: string,
  fromDevice: string,
  command: PlaybackCommandPayload,
  targetDeviceId?: string,
  msgId?: string,
  cseq?: CommandCseq
): { delivered: boolean; screenCount: number } {
  const uniqueId = msgId || `cmd_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const rawCseq = cseq ?? (command as any)?.cseq;
  const resolvedCseq: CommandCseq | undefined =
    typeof rawCseq === 'number' || typeof rawCseq === 'string' ? rawCseq : undefined;
  const actionName = typeof (command as any)?.action === 'string' ? (command as any).action : '';
  const isLaunch = isLaunchAction(actionName);
  const serverNow = Date.now();

  const isDuplicate = seenCommandIds.has(uniqueId);
  if (!isDuplicate) {
    seenCommandIds.add(uniqueId);
    commandFirstSeenAtById.set(uniqueId, serverNow);
    if (seenCommandIds.size > 500) {
      const first = seenCommandIds.values().next().value;
      if (first) {
        seenCommandIds.delete(first);
        commandSeqById.delete(first);
        commandFirstSeenAtById.delete(first);
      }
    }

    commandSeqCounter += 1;
    commandSeqById.set(uniqueId, commandSeqCounter);
    const queued: QueuedCommand = {
      seq: commandSeqCounter,
      cseq: resolvedCseq,
      id: uniqueId,
      roomId,
      fromDevice,
      targetDeviceId,
      command,
      timestamp: serverNow,
    };
    commandHistory.push(queued);
    if (commandHistory.length > 250) commandHistory.shift();
  }

  // La antigüedad se calcula exclusivamente con el reloj del servidor (ignorar reloj del celular)
  const firstSeenAt = commandFirstSeenAtById.get(uniqueId) ?? serverNow;
  const serverAgeMs = Math.max(0, serverNow - firstSeenAt);
  if (isLaunch && command && typeof command === 'object') {
    (command as any).issuedAt = firstSeenAt;
    (command as any).serverAgeMs = serverAgeMs;
    if ((command as any).payload && typeof (command as any).payload === 'object' && 'issuedAt' in (command as any).payload) {
      (command as any).payload.issuedAt = firstSeenAt;
    }
  }

  if (isLaunch && serverAgeMs > 10000) {
    return { delivered: false, screenCount: 0 };
  }

  const cmdSeq = commandSeqById.get(uniqueId) ?? commandSeqCounter;

  const forwardPayload = JSON.stringify({
    type: 'command',
    id: uniqueId,
    seq: cmdSeq,
    cseq: resolvedCseq,
    issuedAt: isLaunch ? firstSeenAt : undefined,
    serverAgeMs: isLaunch ? serverAgeMs : undefined,
    fromDevice,
    command,
  });

  let screensReached = 0;
  const room = rooms.get(roomId);
  room?.forEach((client) => {
    const isScreen = client.deviceType === 'screen' || client.deviceType === 'hybrid';
    const matchesTarget = targetDeviceId ? client.deviceId === targetDeviceId : isScreen;
    const minAllowedSeq = firstJoinSeqByDevice.get(client.deviceId) ?? 0;
    if (
      client.roomId === roomId &&
      client.deviceId !== fromDevice &&
      matchesTarget &&
      cmdSeq > minAllowedSeq &&
      client.ws &&
      client.ws.readyState === WebSocket.OPEN &&
      !client.disconnectedAt
    ) {
      try {
        client.ws.send(forwardPayload);
        screensReached++;
      } catch (_) {}
    }
  });

  return { delivered: screensReached > 0, screenCount: screensReached };
}

export function recordAndBroadcastState(
  roomId: string,
  fromDevice: string,
  state: PlaybackStatePayload
): void {
  roomPlaybackStates.set(roomId, state);
  globalStateSeq += 1;

  const statePayload = JSON.stringify({
    type: 'sync_state',
    fromDevice,
    state,
    stateSeq: globalStateSeq,
  });

  const room = rooms.get(roomId);
  room?.forEach((client) => {
    if (client.roomId === roomId && client.deviceId !== fromDevice && client.ws && client.ws.readyState === WebSocket.OPEN) {
      try {
        client.ws.send(statePayload);
      } catch (_) {}
    }
  });
}

export function setLatestRemoteJoin(event: RemoteJoinEvent | null): void {
  latestRemoteJoinEvent = event;
}

export function incrementCommandSeq(): number {
  commandSeqCounter += 1;
  return commandSeqCounter;
}

const lastRoomPresenceByKey = new Map<string, number>();

export function recordRoomPresence(roomId: string, deviceId: string, now = Date.now()): void {
  if (!roomId || !deviceId) return;
  lastRoomPresenceByKey.set(`${roomId}:${deviceId}`, now);
}

export function shouldNotifyRemoteJoin(
  roomId: string,
  deviceId: string,
  isReconnect = false,
  now = Date.now()
): boolean {
  if (isReconnect) return false;
  const lastSeen = lastRoomPresenceByKey.get(`${roomId}:${deviceId}`);
  if (typeof lastSeen === 'number' && now - lastSeen <= 60000) {
    return false;
  }
  return true;
}

export function debugSyncLog(event: string, data: Record<string, unknown>): void {
  if (process.env.CINECAST_DEBUG_SYNC !== '1') return;
  try {
    console.log(JSON.stringify({ tag: 'CINECAST_DEBUG_SYNC', ts: Date.now(), event, ...data }));
  } catch (_) {}
}
