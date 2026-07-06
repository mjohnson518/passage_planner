"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  ReactNode,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { useAuth } from "./AuthContext";
import { logger } from "../lib/logger";

interface PlanningUpdate {
  type:
    | "planning_started"
    | "agent_active"
    | "planning_completed"
    | "planning_error";
  planningId: string;
  agent?: string;
  status?: string;
  plan?: any;
  error?: string;
  request?: any;
}

interface AgentStatus {
  name: string;
  status: string;
  message?: string;
}

interface SocketContextType {
  connected: boolean;
  agentStatuses: Record<string, AgentStatus>;
  currentPlanningId: string | null;
  subscribe: (handler: (update: PlanningUpdate) => void) => void;
  unsubscribe: (handler: (update: PlanningUpdate) => void) => void;
}

const SocketContext = createContext<SocketContextType | undefined>(undefined);

/**
 * Convert an http(s) orchestrator URL to a ws(s) WebSocket URL. The
 * production orchestrator serves a raw `ws` WebSocketServer (not socket.io),
 * so we speak the native WebSocket protocol and exchange plain JSON messages.
 */
function toWebSocketUrl(httpUrl: string, token?: string | null): string {
  let wsBase = httpUrl;
  if (wsBase.startsWith("https://")) {
    wsBase = "wss://" + wsBase.slice("https://".length);
  } else if (wsBase.startsWith("http://")) {
    wsBase = "ws://" + wsBase.slice("http://".length);
  }
  wsBase = wsBase.replace(/\/$/, "");
  // Pass the auth token as a query param so the server can associate the
  // socket with a user without an extra round-trip (server ignores it today
  // but this keeps the client forward-compatible with authenticated sockets).
  if (token) {
    wsBase += `/ws?token=${encodeURIComponent(token)}`;
  } else {
    wsBase += "/ws";
  }
  return wsBase;
}

export function SocketProvider({ children }: { children: ReactNode }) {
  const { session } = useAuth();
  const accessToken = session?.access_token ?? null;

  const [connected, setConnected] = useState(false);
  const [agentStatuses, setAgentStatuses] = useState<
    Record<string, AgentStatus>
  >({});
  const [currentPlanningId, setCurrentPlanningId] = useState<string | null>(
    null,
  );
  const handlersRef = useRef<Set<(update: PlanningUpdate) => void>>(new Set());
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptsRef = useRef(0);
  const closedByUnmountRef = useRef(false);

  useEffect(() => {
    closedByUnmountRef.current = false;

    const httpUrl =
      process.env.NEXT_PUBLIC_ORCHESTRATOR_URL || "http://localhost:8080";

    const handlePlanningUpdate = (update: PlanningUpdate) => {
      switch (update.type) {
        case "planning_started":
          setCurrentPlanningId(update.planningId);
          setAgentStatuses({});
          break;

        case "agent_active":
          if (update.agent) {
            setAgentStatuses((prev) => ({
              ...prev,
              [update.agent!]: {
                name: update.agent!,
                status: "active",
                message: update.status,
              },
            }));
          }
          break;

        case "planning_completed":
          setAgentStatuses((prev) => {
            const updated = { ...prev };
            Object.keys(updated).forEach((key) => {
              updated[key] = { ...updated[key], status: "complete" };
            });
            return updated;
          });
          break;

        case "planning_error":
          setAgentStatuses({});
          break;
      }

      // Notify all subscribed handlers
      handlersRef.current.forEach((handler) => handler(update));
    };

    const connect = () => {
      if (closedByUnmountRef.current) {
        return;
      }

      let socket: WebSocket;
      try {
        socket = new WebSocket(toWebSocketUrl(httpUrl, accessToken));
      } catch (error: any) {
        logger.error("WebSocket construction failed", {
          error: error?.message,
        });
        scheduleReconnect();
        return;
      }

      socketRef.current = socket;

      socket.onopen = () => {
        attemptsRef.current = 0;
        setConnected(true);
        // Send the auth token as the first message as well, for servers that
        // authenticate via an initial frame rather than the query param.
        if (accessToken) {
          try {
            socket.send(
              JSON.stringify({ type: "authenticate", token: accessToken }),
            );
          } catch {
            // Non-fatal: server may not require an auth frame.
          }
        }
      };

      socket.onmessage = (event) => {
        try {
          const update = JSON.parse(event.data) as PlanningUpdate;
          if (update && typeof update.type === "string") {
            handlePlanningUpdate(update);
          }
        } catch {
          // Ignore non-JSON / keepalive frames.
        }
      };

      socket.onerror = () => {
        // The close handler drives reconnection; keep this quiet to avoid
        // noisy logs on expected disconnects.
        logger.warn("WebSocket error");
      };

      socket.onclose = () => {
        setConnected(false);
        socketRef.current = null;
        scheduleReconnect();
      };
    };

    const scheduleReconnect = () => {
      if (closedByUnmountRef.current) {
        return;
      }
      if (reconnectTimerRef.current) {
        return;
      }
      attemptsRef.current += 1;
      // Exponential backoff capped at 30s. No hard attempt cap — a mariner's
      // live agent/status feed must keep trying to reconnect indefinitely.
      const delay = Math.min(30000, 1000 * 2 ** Math.min(attemptsRef.current, 5));
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        connect();
      }, delay);
    };

    connect();

    return () => {
      closedByUnmountRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const socket = socketRef.current;
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onerror = null;
        socket.onclose = null;
        socket.close();
      }
      socketRef.current = null;
      setConnected(false);
    };
  }, [accessToken]);

  const subscribe = useCallback((handler: (update: PlanningUpdate) => void) => {
    handlersRef.current.add(handler);
  }, []);

  const unsubscribe = useCallback(
    (handler: (update: PlanningUpdate) => void) => {
      handlersRef.current.delete(handler);
    },
    [],
  );

  const value = useMemo(
    () => ({
      connected,
      agentStatuses,
      currentPlanningId,
      subscribe,
      unsubscribe,
    }),
    [connected, agentStatuses, currentPlanningId, subscribe, unsubscribe],
  );

  return (
    <SocketContext.Provider value={value}>{children}</SocketContext.Provider>
  );
}

export function useSocket() {
  const context = useContext(SocketContext);
  if (context === undefined) {
    throw new Error("useSocket must be used within a SocketProvider");
  }
  return context;
}
