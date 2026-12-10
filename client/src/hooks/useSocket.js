import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { getServerUrl } from '../utils/serverUrl.js';

export function createSocketClient(url = getServerUrl()) {
  return io(url, {
    autoConnect: false,
    transports: ['websocket', 'polling'],
    withCredentials: true,
  });
}

export default function useSocket({ onConnect, onDisconnect } = {}) {
  const callbacks = useRef({ onConnect, onDisconnect });
  const [socket, setSocket] = useState(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  callbacks.current = { onConnect, onDisconnect };

  useEffect(() => {
    let client;
    try {
      client = createSocketClient();
    } catch (socketError) {
      setError(socketError.message);
      return undefined;
    }

    client.on('connect', () => {
      setConnected(true);
      setError('');
      callbacks.current.onConnect?.(client);
    });
    client.on('disconnect', (reason) => {
      setConnected(false);
      callbacks.current.onDisconnect?.(client, reason);
    });
    client.on('connect_error', (connectError) => {
      setError(`Could not connect to the pairing service: ${connectError.message}`);
    });
    setSocket(client);

    return () => {
      client.disconnect();
    };
  }, []);

  return { socket, connected, error };
}
