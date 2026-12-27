import React, { useEffect, useRef, useState } from "react";
import { Bot, Send, Sparkles, Trash2, X } from "lucide-react";
import { askMrTungBrain, type BrainFullContext } from "../core/mrtungBrainChat";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: number;
  suggestions?: string[];
}

const STORAGE_KEY = "tradedna_mrtung_brain_history_v1";

const WELCOME_MSG: ChatMessage = {
  id: "welcome",
  role: "assistant",
  text: "Dạ chào anh! Em là **MrTung Brain** (Local AI • 0ms). Em đã sẵn sàng soi kèo vàng 3 khung, phân tích dòng tiền ngành và theo dõi vị thế đang mở giúp anh ạ.",
  ts: Date.now(),
  suggestions: [
    "Kèo nào ngon nhất lúc này?",
    "Kiểm tra các lệnh đang mở",
    "Ngành nào đang hút tiền mạnh?",
  ],
};

interface MrTungBrainDrawerProps {
  open: boolean;
  onClose: () => void;
  context: Omit<BrainFullContext, "lastDiscussedSymbol" | "lastDiscussedSector" | "lastIntent">;
}

function loadHistory(): ChatMessage[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [WELCOME_MSG];
    const parsed = JSON.parse(raw) as ChatMessage[];
    return Array.isArray(parsed) && parsed.length > 0 ? parsed.slice(-60) : [WELCOME_MSG];
  } catch {
    return [WELCOME_MSG];
  }
}

export const MrTungBrainDrawer: React.FC<MrTungBrainDrawerProps> = ({ open, onClose, context }) => {
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadHistory());
  const [input, setInput] = useState("");
  const [lastSymbol, setLastSymbol] = useState<string | null>(null);
  const [lastSector, setLastSector] = useState<string | null>(null);
  const [lastIntent, setLastIntent] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-60)));
    } catch {
      // Bỏ qua nếu bộ nhớ đầy
    }
  }, [messages]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, open]);

  if (!open) return null;

  const sendQuery = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      text: trimmed,
      ts: Date.now(),
    };

    const reply = askMrTungBrain(trimmed, {
      ...context,
      lastDiscussedSymbol: lastSymbol,
      lastDiscussedSector: lastSector,
      lastIntent,
    });

    if (reply.resolvedSymbol !== undefined) setLastSymbol(reply.resolvedSymbol);
    if (reply.resolvedSector !== undefined) setLastSector(reply.resolvedSector);
    setLastIntent(reply.intent);

    const botMsg: ChatMessage = {
      id: `b-${Date.now() + 1}`,
      role: "assistant",
      text: reply.text,
      ts: Date.now(),
      suggestions: reply.followUpSuggestions,
    };

    setMessages((prev) => [...prev.slice(-58), userMsg, botMsg]);
    setInput("");
  };

  const clearHistory = () => {
    setMessages([{ ...WELCOME_MSG, ts: Date.now() }]);
    setLastSymbol(null);
    setLastSector(null);
    setLastIntent(null);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  };

  const latestAssistantIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") return i;
    }
    return -1;
  })();

  return (
    <div className="fixed bottom-4 right-4 z-50 flex h-[560px] w-[420px] flex-col rounded-2xl border border-primary/40 bg-[#0b0f17]/95 shadow-2xl backdrop-blur-md">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-primary/40 bg-primary/10 text-primary">
            <Bot className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-1.5 text-xs font-extrabold tracking-wide text-primary">
              <span>MRTUNG BRAIN</span>
              <span className="rounded border border-emerald-500/40 px-1 py-0.5 text-[9px] font-semibold text-emerald-400">
                LOCAL • 0MS
              </span>
            </div>
            <div className="text-[10px] text-muted-foreground">
              {lastSymbol ? `Đang neo ngữ cảnh: ${lastSymbol}` : "Lưu lịch sử cục bộ • Hỏi đáp đào sâu"}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={clearHistory}
            title="Xóa lịch sử chat"
            className="rounded-lg p-1.5 text-muted-foreground transition hover:bg-muted/40 hover:text-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-muted-foreground transition hover:bg-muted/40 hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Messages */}
      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto p-3.5 text-xs">
        {messages.map((m, idx) => (
          <div
            key={m.id}
            className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"}`}
          >
            <div
              className={`max-w-[92%] whitespace-pre-line rounded-xl px-3 py-2 leading-relaxed ${
                m.role === "user"
                  ? "border border-primary/40 bg-primary/15 text-foreground"
                  : "border border-border bg-transparent text-foreground/95"
              }`}
            >
              {renderFormattedText(m.text)}
            </div>

            {/* Gợi ý câu hỏi mở đào sâu ngay dưới câu trả lời mới nhất */}
            {m.role === "assistant" &&
              idx === latestAssistantIdx &&
              m.suggestions &&
              m.suggestions.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {m.suggestions.map((sug) => (
                    <button
                      key={sug}
                      onClick={() => sendQuery(sug)}
                      className="flex items-center gap-1 rounded-full border border-primary/35 bg-transparent px-2.5 py-1 text-[10px] font-medium text-primary transition hover:border-primary hover:bg-primary/10"
                    >
                      <Sparkles className="h-2.5 w-2.5" />
                      <span>{sug}</span>
                    </button>
                  ))}
                </div>
              )}
          </div>
        ))}
      </div>

      {/* Input */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          sendQuery(input);
        }}
        className="flex items-center gap-2 border-t border-border p-3"
      >
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Hỏi MrTung Brain (ví dụ: Tại sao, Cắt lỗ ở đâu?)..."
          className="flex-1 rounded-lg border border-border bg-input px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
        />
        <button
          type="submit"
          className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-gold text-primary-foreground shadow-gold transition hover:opacity-95"
        >
          <Send className="h-3.5 w-3.5" />
        </button>
      </form>
    </div>
  );
};

function renderFormattedText(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return (
        <strong key={idx} className="font-bold text-primary">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={idx} className="rounded bg-muted/60 px-1 py-0.5 font-mono text-[11px] text-sky-400">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}
