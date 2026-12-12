import { Suspense } from "react";
import ChatWorkspace from "./ChatWorkspace";
import "./chat.css";

export default function ChatPage() {
  return (
    <Suspense
      fallback={
        <main className="chat-loading" role="status">
          正在加载创作空间…
        </main>
      }
    >
      <ChatWorkspace />
    </Suspense>
  );
}
