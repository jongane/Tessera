import type { ChatSummaryRequest, ServerAi } from "@tessera/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, apiResponse } from "./client";

// Whether the server admin has set up AI, and which provider it is.
export function useServerAi() {
  return useQuery({
    queryKey: ["server-ai"],
    queryFn: () => api<ServerAi>("/server/ai"),
  });
}

// Project admins only.
export function useSetProjectAi(projectId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) =>
      api<{ enabled: boolean }>(`/projects/${projectId}/ai`, {
        method: "PUT",
        body: { enabled },
      }),
    // Every copy of the project (the list, and by each of its codes).
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["projects"] }),
  });
}

export const SUMMARY_DECLINED = "The AI declined to summarise this chat.";
// The API ends the text with this when the AI declines after some text has
// been written (a NUL character cannot be in a summary itself).
const DECLINED_MARKER = "\u0000";

export const SUMMARY_STOPPED_EARLY = "The summary stopped early. Try again.";

// writing: text is still arriving. done: it ended normally. stopped: the
// person pressed Stop. failed: no text came, or it broke off (`error` says).
export interface SummaryState {
  status: "writing" | "done" | "stopped" | "failed";
  text: string;
  error?: string;
}

// One chat summary at a time: the text as it is written, Stop, and Close.
// Closing (or leaving the chat) stops a summary that is still being written.
export function useChatSummary(chatId: string) {
  const [summary, setSummary] = useState<SummaryState | null>(null);
  const running = useRef<AbortController | null>(null);

  function cancel() {
    running.current?.abort();
    running.current = null;
  }
  useEffect(() => cancel, []);

  async function start(body: ChatSummaryRequest) {
    cancel();
    const control = new AbortController();
    running.current = control;
    const live = () => running.current === control;
    let text = "";
    setSummary({ status: "writing", text });
    try {
      const response = await apiResponse(`/chats/${chatId}/summary`, {
        method: "POST",
        body,
        signal: control.signal,
      });
      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const piece = await reader?.read();
        if (!piece || piece.done) {
          break;
        }
        text += decoder.decode(piece.value, { stream: true });
        if (text.includes(DECLINED_MARKER)) {
          // The half-written text is hidden for good.
          if (live()) {
            setSummary({ status: "failed", text: "", error: SUMMARY_DECLINED });
          }
          return;
        }
        if (live()) {
          setSummary({ status: "writing", text });
        }
      }
      text += decoder.decode();
      if (live()) {
        setSummary({ status: "done", text });
      }
    } catch (error) {
      if (!live()) {
        // Stopped, closed, or replaced by another one.
        return;
      }
      setSummary({
        status: "failed",
        text,
        error:
          error instanceof ApiError ? error.message : SUMMARY_STOPPED_EARLY,
      });
    }
  }

  function stop() {
    cancel();
    setSummary((now) => now && { ...now, status: "stopped" });
  }

  function close() {
    cancel();
    setSummary(null);
  }

  return { summary, start, stop, close };
}
