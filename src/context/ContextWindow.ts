import type { ChatMessage, Role } from '../types';
import { estimateMessagesTokens } from './estimateTokens';
import { slidingWindow } from './slidingWindow';

export class ContextWindow {
  private history: ChatMessage[] = [];

  constructor(private readonly maxMessages: number = Number.POSITIVE_INFINITY) {}

  addUserMessage(content: string): ChatMessage {
    return this.add({ role: 'user', content });
  }

  addAssistantMessage(content: string): ChatMessage {
    return this.add({ role: 'assistant', content });
  }

  restore(role: Role, content: string): void {
    this.history.push({ role, content });
  }

  getMessages(): ChatMessage[] {
    return this.history.map((m) => ({ ...m }));
  }

  get length(): number {
    return this.history.length;
  }

  estimateTokens(): number {
    return estimateMessagesTokens(this.history);
  }

  private add(message: ChatMessage): ChatMessage {
    this.history.push(message);
    if (this.history.length > this.maxMessages) this.history = slidingWindow(this.history, this.maxMessages);
    return { ...message };
  }
}
